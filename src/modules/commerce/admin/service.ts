import crypto from 'crypto';
import { creditReferralForPaidOrder, refundCreditRedemptionForOrder, voidReferralForOrder } from '../referral/service';
import { queueCommerceEmail } from '../email/service';
import type { Knex } from 'knex';
import CommerceCheckoutService from '../checkout/service';
import { sanitizeProductDescriptionHtml } from '../product-description';
import { isVisibleProductStatus, VISIBLE_PRODUCT_STATUSES } from '../product-status';
import { allowedShipmentStatuses, HANDED_OVER_STATUSES, validatedTrackingUrl } from './shipment-workflow';

const ALL_PRODUCTS_SLUG = 'all-products';
const VIRTUAL_ALL_PRODUCTS_PUBLIC_ID = '00000000-0000-4000-8000-000000000001';

export class CommerceAdminError extends Error {
    constructor(message: string, public readonly statusCode: number) {
        super(message);
        this.name = 'CommerceAdminError';
    }
}

type ProductVariantInput = {
    public_id?: string;
    title: string;
    sku?: string | null;
    barcode?: string | null;
    status?: string;
    price: number;
    compare_at_price?: number | null;
    inventory_quantity?: number;
    selected_options?: Array<{ name: string; value: string; swatch_value?: string | null }>;
};

type ProductInput = {
    public_id?: string;
    slug?: string;
    title: string;
    description_html?: string | null;
    description_text?: string | null;
    vendor?: string | null;
    product_type?: string | null;
    tags?: string[];
    status?: string;
    seo_title?: string | null;
    seo_description?: string | null;
    variants?: ProductVariantInput[];
    media?: Array<{ public_id: string; url?: string; alt_text?: string | null; role?: string; position?: number }>;
    category_public_ids?: string[];
    collection_public_ids?: string[];
};

function slugify(value: string) {
    return value
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 191);
}

function pageValues(query: Record<string, unknown>) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    return { page, limit };
}

async function saveVariantOptions(
    trx: Knex.Transaction,
    productId: number,
    variantId: number,
    options: ProductVariantInput['selected_options'] = []
) {
    await trx('vsq_variant_option_values').where({ variant_id: variantId }).delete();
    let optionPosition = 0;
    for (const selected of options) {
        const name = selected.name.trim();
        const value = selected.value.trim();
        if (!name || !value) continue;

        let option = await trx('vsq_product_options').where({ product_id: productId, name }).first();
        if (!option) {
            const [optionId] = await trx('vsq_product_options').insert({
                product_id: productId,
                name,
                position: optionPosition,
                created_at: new Date(),
                updated_at: new Date()
            });
            option = { id: optionId };
        }

        let optionValue = await trx('vsq_product_option_values')
            .where({ product_option_id: option.id, value })
            .first();
        if (!optionValue) {
            const valuePositionRow = await trx('vsq_product_option_values')
                .where({ product_option_id: option.id })
                .max({ max_position: 'position' })
                .first();
            const [valueId] = await trx('vsq_product_option_values').insert({
                product_option_id: option.id,
                value,
                swatch_value: selected.swatch_value || null,
                position: Number(valuePositionRow?.max_position ?? -1) + 1,
                created_at: new Date(),
                updated_at: new Date()
            });
            optionValue = { id: valueId };
        }
        await trx('vsq_variant_option_values').insert({
            variant_id: variantId,
            product_option_value_id: optionValue.id
        });
        optionPosition += 1;
    }
}

export function normalizeProductMedia(media: NonNullable<ProductInput['media']>) {
    if (media.filter((item) => item.role === 'FEATURED').length > 1) {
        throw new CommerceAdminError('Select only one main product image', 422);
    }
    const featuredIndex = Math.max(0, media.findIndex((item) => item.role === 'FEATURED'));
    const ordered = media.length
        ? [media[featuredIndex], ...media.filter((_, index) => index !== featuredIndex)]
        : [];
    return ordered.map((item, position) => ({ ...item, role: position === 0 ? 'FEATURED' : 'GALLERY', position }));
}

async function saveProductMedia(
    trx: Knex.Transaction,
    productId: number,
    media: NonNullable<ProductInput['media']>
) {
    media = normalizeProductMedia(media);
    const publicIds = media.map((item) => item.public_id);
    if (publicIds.some((id) => !id) || new Set(publicIds).size !== publicIds.length) {
        throw new CommerceAdminError('Product images must have unique uploaded media IDs', 422);
    }

    const assets = publicIds.length
        ? await trx('vsq_media_assets')
            .select('id', 'public_id')
            .whereIn('public_id', publicIds)
            .where({ kind: 'IMAGE', status: 'READY' })
            .whereNull('deleted_at')
        : [];
    if (assets.length !== publicIds.length) {
        throw new CommerceAdminError('One or more product images were not found. Upload the image again.', 422);
    }
    const byPublicId = new Map(assets.map((asset) => [asset.public_id, asset.id]));

    await trx('vsq_product_media').where({ product_id: productId }).delete();
    for (const [index, item] of media.entries()) {
        const mediaId = byPublicId.get(item.public_id)!;
        await trx('vsq_media_assets').where({ id: mediaId }).update({
            alt_text: item.alt_text?.trim() || null,
            updated_at: new Date()
        });
        await trx('vsq_product_media').insert({
            product_id: productId,
            media_asset_id: mediaId,
            role: item.role,
            position: index
        });
    }
}

export default class CommerceAdminService {
    static async searchPublishedProducts(search: string, page: number) {
        return this.products({ search, page, limit: 12, collection_public_id: VIRTUAL_ALL_PRODUCTS_PUBLIC_ID });
    }

    static async products(query: Record<string, unknown>) {
        const { page: requestedPage, limit: requestedLimit } = pageValues(query);
        const limit = Math.floor(requestedLimit);
        const filtered = knexInstance('vsq_products as p').whereNull('p.deleted_at');
        const search = String(query.search || '').trim();
        if (search) {
            filtered.where((builder) => builder
                .whereILike('p.title', `%${search}%`)
                .orWhereILike('p.slug', `%${search}%`)
                .orWhereExists(knexInstance('vsq_product_variants as sv')
                    .select(knexInstance.raw('1'))
                    .whereRaw('sv.product_id = p.id')
                    .whereNull('sv.deleted_at')
                    .whereILike('sv.sku', `%${search}%`)));
        }
        if (query.category_public_id) {
            filtered.whereExists(knexInstance('vsq_product_categories as pc')
                .join('vsq_categories as c', 'c.id', 'pc.category_id')
                .select(knexInstance.raw('1'))
                .whereRaw('pc.product_id = p.id')
                .where('c.public_id', String(query.category_public_id)));
        }
        if (query.collection_public_id) {
            const collectionPublicId = String(query.collection_public_id);
            const selectedCollection = collectionPublicId === VIRTUAL_ALL_PRODUCTS_PUBLIC_ID
                ? { slug: ALL_PRODUCTS_SLUG }
                : await knexInstance('vsq_collections').where({ public_id: collectionPublicId }).first('slug');
            if (selectedCollection?.slug === ALL_PRODUCTS_SLUG) {
                filtered.whereIn('p.status', VISIBLE_PRODUCT_STATUSES).whereNotNull('p.published_at');
            } else {
                filtered.whereExists(knexInstance('vsq_collection_products as cp')
                    .join('vsq_collections as c', 'c.id', 'cp.collection_id')
                    .select(knexInstance.raw('1'))
                    .whereRaw('cp.product_id = p.id')
                    .where('c.public_id', collectionPublicId));
            }
        }

        // Count before pagination, and before the status filter so the tabs show
        // the status breakdown for the current search/category/collection.
        const counts = await filtered.clone().select('p.status')
            .count<Array<{ status: string; total: string | number }>>({ total: 'p.id' }).groupBy('p.status');
        const statusCounts: Record<string, number> = { ALL: 0, ACTIVE: 0, OUT_OF_STOCK: 0, DRAFT: 0, ARCHIVED: 0 };
        for (const row of counts) {
            statusCounts[String(row.status)] = Number(row.total);
            statusCounts.ALL += Number(row.total);
        }
        const status = String(query.status || '').trim();
        if (status) filtered.where('p.status', status);
        const total = status ? (statusCounts[status] || 0) : statusCounts.ALL;
        const page = Math.min(Math.floor(requestedPage), Math.max(1, Math.ceil(total / limit)));

        const sortColumns: Record<string, string> = {
            title: 'p.title',
            price: 'minimum_price',
            variants: 'variant_count',
            status: 'p.status',
            created_at: 'p.created_at',
            updated_at: 'p.updated_at'
        };
        const sortKey = String(query.sort_by || 'created_at');
        const sortColumn = Object.hasOwn(sortColumns, sortKey) ? sortColumns[sortKey] : 'p.created_at';
        const sortDirection = query.sort_direction === 'asc' ? 'asc' : 'desc';
        const thumbnail = knexInstance('vsq_product_media as pm')
            .join('vsq_media_assets as ma', 'ma.id', 'pm.media_asset_id')
            .select('ma.public_url')
            .whereRaw('pm.product_id = p.id')
            .where({ 'ma.kind': 'IMAGE', 'ma.status': 'READY' })
            .whereNull('ma.deleted_at')
            .whereNotNull('ma.public_url')
            .orderByRaw("CASE WHEN pm.role = 'FEATURED' THEN 0 ELSE 1 END")
            .orderBy('pm.position', 'asc')
            .limit(1);
        const dbQuery = filtered.clone()
            .leftJoin('vsq_product_variants as v', function () {
                this.on('v.product_id', '=', 'p.id').andOnNull('v.deleted_at');
            })
            .leftJoin('vsq_variant_prices as vp', function () {
                this.on('vp.variant_id', '=', 'v.id')
                    .andOn('vp.price_list_id', '=', knexInstance.raw('(SELECT id FROM vsq_price_lists WHERE code = ? LIMIT 1)', ['INR_DEFAULT']));
            })
            .select(
                'p.id', 'p.public_id', 'p.slug', 'p.title', 'p.vendor', 'p.product_type', 'p.status',
                'p.published_at', 'p.created_at', 'p.updated_at',
                knexInstance.raw('COUNT(DISTINCT v.id) as variant_count'),
                knexInstance.raw('MIN(vp.amount) as minimum_price'),
                knexInstance.raw('MAX(vp.amount) as maximum_price'),
                thumbnail.as('thumbnail_url')
            )
            .groupBy('p.id');

        if (sortColumn === 'minimum_price') dbQuery.orderByRaw('MIN(vp.amount) IS NULL ASC');
        const products = await dbQuery.orderBy(sortColumn, sortDirection).orderBy('p.id', 'desc')
            .limit(limit).offset((page - 1) * limit);
        const productIds = products.map((product) => product.id);
        const [categories, collections] = productIds.length ? await Promise.all([
            knexInstance('vsq_product_categories as pc')
                .join('vsq_categories as c', 'c.id', 'pc.category_id')
                .select('pc.product_id', 'c.public_id', 'c.name')
                .whereIn('pc.product_id', productIds).orderBy('c.name'),
            knexInstance('vsq_collection_products as cp')
                .join('vsq_collections as c', 'c.id', 'cp.collection_id')
                .select('cp.product_id', 'c.public_id', 'c.title')
                .whereNot('c.slug', ALL_PRODUCTS_SLUG)
                .whereIn('cp.product_id', productIds).orderBy('c.title')
        ]) : [[], []];
        return {
            products: products.map((product) => ({
                ...product,
                id: Number(product.id),
                categories: categories.filter((item) => Number(item.product_id) === Number(product.id))
                    .map(({ public_id, name }) => ({ public_id, name })),
                collections: collections.filter((item) => Number(item.product_id) === Number(product.id))
                    .map(({ public_id, title }) => ({ public_id, title })),
                variant_count: Number(product.variant_count || 0),
                minimum_price: product.minimum_price === null ? null : Number(product.minimum_price),
                maximum_price: product.maximum_price === null ? null : Number(product.maximum_price)
            })),
            pagination: { page, limit, total },
            status_counts: statusCounts
        };
    }

    static async product(publicId: string, db: Knex | Knex.Transaction = knexInstance) {
        const product = await db('vsq_products').where({ public_id: publicId }).whereNull('deleted_at').first();
        if (!product) return null;
        const [variants, media, categories, collections] = await Promise.all([
            db('vsq_product_variants as v')
                .leftJoin('vsq_variant_prices as vp', function () {
                    this.on('vp.variant_id', '=', 'v.id')
                        .andOn('vp.price_list_id', '=', db.raw('(SELECT id FROM vsq_price_lists WHERE code = ? LIMIT 1)', ['INR_DEFAULT']));
                })
                .leftJoin('vsq_inventory_levels as il', function () {
                    this.on('il.variant_id', '=', 'v.id')
                        .andOn('il.location_id', '=', db.raw('(SELECT id FROM vsq_inventory_locations WHERE code = ? LIMIT 1)', ['PRIMARY']));
                })
                .select('v.*', 'vp.amount as price', 'vp.compare_at_amount as compare_at_price', 'il.on_hand as inventory_quantity')
                .where('v.product_id', product.id)
                .whereNull('v.deleted_at')
                .orderBy('v.id', 'asc'),
            db('vsq_product_media as pm')
                .join('vsq_media_assets as ma', 'ma.id', 'pm.media_asset_id')
                .select('ma.public_id', 'ma.public_url as url', 'ma.alt_text', 'ma.byte_size', 'ma.original_byte_size', 'pm.role', 'pm.position')
                .where('pm.product_id', product.id)
                .orderBy('pm.position', 'asc'),
            db('vsq_product_categories as pc')
                .join('vsq_categories as c', 'c.id', 'pc.category_id')
                .select('c.public_id')
                .where('pc.product_id', product.id),
            db('vsq_collection_products as cp')
                .join('vsq_collections as c', 'c.id', 'cp.collection_id')
                .select('c.public_id')
                .whereNot('c.slug', ALL_PRODUCTS_SLUG)
                .where('cp.product_id', product.id)
        ]);
        const variantIds = variants.map((variant) => variant.id);
        const optionRows = variantIds.length
            ? await db('vsq_variant_option_values as vov')
                .join('vsq_product_option_values as pov', 'pov.id', 'vov.product_option_value_id')
                .join('vsq_product_options as po', 'po.id', 'pov.product_option_id')
                .select('vov.variant_id', 'po.name', 'pov.value', 'pov.swatch_value')
                .whereIn('vov.variant_id', variantIds)
            : [];
        return {
            ...product,
            description_html: sanitizeProductDescriptionHtml(product.description_html),
            tags: typeof product.tags === 'string' ? JSON.parse(product.tags) : product.tags,
            variants: variants.map((variant) => ({
                ...variant,
                price: Number(variant.price || 0),
                compare_at_price: variant.compare_at_price === null ? null : Number(variant.compare_at_price),
                inventory_quantity: Number(variant.inventory_quantity || 0),
                selected_options: optionRows
                    .filter((option) => Number(option.variant_id) === Number(variant.id))
                    .map((option) => ({ name: option.name, value: option.value, swatch_value: option.swatch_value }))
            })),
            media,
            category_public_ids: categories.map((category) => category.public_id),
            collection_public_ids: collections.map((collection) => collection.public_id)
        };
    }

    static async saveProduct(input: ProductInput, actorId: number) {
        return knexInstance.transaction(async (trx) => {
            const now = new Date();
            let product = input.public_id
                ? await trx('vsq_products').where({ public_id: input.public_id }).whereNull('deleted_at').forUpdate().first()
                : null;
            const status = input.status || product?.status || 'DRAFT';
            const slug = slugify(input.slug || input.title);
            if (!slug) throw new CommerceAdminError('Product slug is required', 422);

            const conflictingSlug = await trx('vsq_products')
                .select('id')
                .where({ slug })
                .modify((builder) => {
                    if (product?.id) builder.whereNot({ id: product.id });
                })
                .first();
            if (conflictingSlug) throw new CommerceAdminError('Product slug already exists', 409);

            const payload = {
                slug,
                title: input.title.trim(),
                description_html: sanitizeProductDescriptionHtml(input.description_html),
                description_text: input.description_text || null,
                vendor: input.vendor === undefined ? (product?.vendor || null) : (input.vendor?.trim() || null),
                product_type: input.product_type?.trim() || null,
                tags: JSON.stringify(input.tags || []),
                status,
                seo_title: input.seo_title?.trim() || null,
                seo_description: input.seo_description?.trim() || null,
                published_at: isVisibleProductStatus(status) ? product?.published_at || now : null,
                updated_at: now
            };

            if (product) {
                await trx('vsq_products').where({ id: product.id }).update({ ...payload, version: trx.raw('version + 1') });
            } else {
                const [productId] = await trx('vsq_products').insert({
                    public_id: crypto.randomUUID(),
                    ...payload,
                    created_at: now
                });
                product = await trx('vsq_products').where({ id: productId }).first();
            }

            const priceList = await trx('vsq_price_lists').where({ code: 'INR_DEFAULT' }).first();
            const location = await trx('vsq_inventory_locations').where({ code: 'PRIMARY' }).first();
            if (!priceList || !location) throw new CommerceAdminError('Default price list or inventory location is missing', 500);

            const retainedVariantIds: number[] = [];
            for (const variantInput of input.variants || []) {
                let variant = variantInput.public_id
                    ? await trx('vsq_product_variants').where({ public_id: variantInput.public_id, product_id: product!.id }).first()
                    : null;
                const variantPayload = {
                    product_id: product!.id,
                    title: variantInput.title.trim(),
                    sku: variantInput.sku?.trim() || null,
                    barcode: variantInput.barcode?.trim() || null,
                    status: variantInput.status || 'ACTIVE',
                    updated_at: now,
                    deleted_at: null
                };
                if (variant) {
                    await trx('vsq_product_variants').where({ id: variant.id }).update({
                        ...variantPayload,
                        version: trx.raw('version + 1')
                    });
                } else {
                    const [variantId] = await trx('vsq_product_variants').insert({
                        public_id: crypto.randomUUID(),
                        ...variantPayload,
                        created_at: now
                    });
                    variant = { id: variantId };
                }
                retainedVariantIds.push(Number(variant.id));

                await trx('vsq_variant_prices')
                    .insert({
                        price_list_id: priceList.id,
                        variant_id: variant.id,
                        amount: Number(variantInput.price),
                        compare_at_amount: variantInput.compare_at_price ?? null,
                        min_quantity: 1,
                        created_at: now,
                        updated_at: now
                    })
                    .onConflict(['price_list_id', 'variant_id', 'min_quantity'])
                    .merge({
                        amount: Number(variantInput.price),
                        compare_at_amount: variantInput.compare_at_price ?? null,
                        updated_at: now
                    });

                const level = await trx('vsq_inventory_levels')
                    .where({ variant_id: variant.id, location_id: location.id })
                    .forUpdate()
                    .first();
                const suppliedStock: unknown = variantInput.inventory_quantity;
                if (suppliedStock !== undefined && (
                    suppliedStock === null || (typeof suppliedStock === 'string' && !/^\d+$/.test(suppliedStock)) || typeof suppliedStock === 'boolean' ||
                    !Number.isInteger(Number(suppliedStock)) || Number(suppliedStock) < 0 || Number(suppliedStock) > 2147483647
                )) throw new CommerceAdminError(`Stock for ${variantPayload.title} must be a non-negative whole number`, 422);
                const inventoryQuantity = suppliedStock === undefined ? Number(level?.on_hand || 0) : Number(suppliedStock);
                const reserved = Number(level?.reserved || 0);
                if (inventoryQuantity < reserved) {
                    throw new CommerceAdminError(
                        `Cannot set stock for ${variantPayload.title} to ${inventoryQuantity}: ${reserved} units are reserved. Set stock to at least ${reserved}.`,
                        422
                    );
                }
                if (!level) {
                    await trx('vsq_inventory_levels').insert({
                        variant_id: variant.id,
                        location_id: location.id,
                        on_hand: inventoryQuantity,
                        reserved: 0,
                        safety_stock: 0,
                        version: 1,
                        updated_at: now
                    });
                } else if (inventoryQuantity !== Number(level.on_hand)) {
                    await trx('vsq_inventory_levels')
                        .where({ variant_id: variant.id, location_id: location.id })
                        .update({ on_hand: inventoryQuantity, updated_at: now, version: trx.raw('version + 1') });
                }
                const stockDelta = inventoryQuantity - Number(level?.on_hand || 0);
                if (stockDelta !== 0) {
                    await trx('vsq_inventory_movements').insert({
                        variant_id: variant.id,
                        location_id: location.id,
                        type: 'ADJUSTMENT',
                        quantity_delta: stockDelta,
                        balance_after: inventoryQuantity,
                        reference_type: 'PRODUCT',
                        reference_id: product!.public_id,
                        reason: 'Manual stock adjustment in product editor',
                        actor_id: actorId,
                        actor_type: 'STAFF',
                        created_at: now
                    });
                }
                await saveVariantOptions(trx, Number(product!.id), Number(variant.id), variantInput.selected_options);
            }

            if (input.variants) {
                const removedVariants = trx('vsq_product_variants')
                    .where({ product_id: product!.id })
                    .whereNull('deleted_at');
                if (retainedVariantIds.length) removedVariants.whereNotIn('id', retainedVariantIds);
                await removedVariants.update({ status: 'ARCHIVED', deleted_at: now, updated_at: now, version: trx.raw('version + 1') });
            }

            if (input.category_public_ids) {
                const categories = input.category_public_ids.length
                    ? await trx('vsq_categories').select('id').whereIn('public_id', input.category_public_ids)
                    : [];
                if (categories.length !== new Set(input.category_public_ids).size) throw new CommerceAdminError('One or more categories were not found', 422);
                await trx('vsq_product_categories').where({ product_id: product!.id }).delete();
                if (categories.length) await trx('vsq_product_categories').insert(categories.map((category, index) => ({
                    product_id: product!.id,
                    category_id: category.id,
                    is_primary: index === 0,
                    sort_order: index
                })));
            }

            if (input.collection_public_ids) {
                const collections = input.collection_public_ids.length
                    ? await trx('vsq_collections').select('id', 'slug').whereIn('public_id', input.collection_public_ids)
                    : [];
                const ids = [...new Set(input.collection_public_ids)];
                const validIds = ids.filter((id) => id !== VIRTUAL_ALL_PRODUCTS_PUBLIC_ID);
                if (collections.length !== validIds.length) throw new CommerceAdminError('One or more collections were not found', 422);
                await trx('vsq_collection_products').where({ product_id: product!.id }).delete();
                const manualCollections = collections.filter((collection) => collection.slug !== ALL_PRODUCTS_SLUG);
                if (manualCollections.length) await trx('vsq_collection_products').insert(manualCollections.map((collection, index) => ({
                    product_id: product!.id,
                    collection_id: collection.id,
                    sort_order: index
                })));
            }

            if (input.media) await saveProductMedia(trx, Number(product!.id), input.media);
            await trx('vsq_outbox_events').insert({
                event_key: `product.saved:${product!.public_id}:${Date.now()}`,
                aggregate_type: 'PRODUCT',
                aggregate_id: product!.public_id,
                event_type: 'commerce.product.saved',
                event_version: 1,
                payload: JSON.stringify({ product_public_id: product!.public_id, actor_id: actorId }),
                occurred_at: now
            });
            return this.product(product!.public_id, trx);
        });
    }

    static async taxonomy() {
        const [categories, collections, publishedCount] = await Promise.all([
            knexInstance('vsq_categories as c')
                .leftJoin('vsq_product_categories as pc', 'pc.category_id', 'c.id')
                .select('c.*')
                .countDistinct({ product_count: 'pc.product_id' })
                .groupBy('c.id')
                .orderBy('c.sort_order', 'asc')
                .orderBy('c.name', 'asc'),
            knexInstance('vsq_collections as c')
                .leftJoin('vsq_collection_products as cp', 'cp.collection_id', 'c.id')
                .select('c.*')
                .countDistinct({ product_count: 'cp.product_id' })
                .groupBy('c.id')
                .orderBy('c.title', 'asc'),
            knexInstance('vsq_products').whereIn('status', VISIBLE_PRODUCT_STATUSES).whereNotNull('published_at')
                .whereNull('deleted_at').count({ total: 'id' }).first()
        ]);
        const systemCount = Number(publishedCount?.total || 0);
        const normalizedCollections: Array<Record<string, any>> = collections.map((item) => (item as any).slug === ALL_PRODUCTS_SLUG
            ? { ...item, title: 'All Products', status: 'ACTIVE', kind: 'SYSTEM', product_count: systemCount }
            : { ...item, product_count: Number(item.product_count || 0) });
        if (!normalizedCollections.some((item) => item.slug === ALL_PRODUCTS_SLUG)) {
            normalizedCollections.unshift({ id: 0, public_id: VIRTUAL_ALL_PRODUCTS_PUBLIC_ID,
                slug: ALL_PRODUCTS_SLUG, title: 'All Products', status: 'ACTIVE', kind: 'SYSTEM', product_count: systemCount });
        }
        return {
            categories: categories.map((item) => ({ ...item, product_count: Number(item.product_count || 0) })),
            collections: normalizedCollections
        };
    }

    static async saveCategory(input: Record<string, unknown>, publicId?: string) {
        return knexInstance.transaction(async (trx) => {
            const current = publicId ? await trx('vsq_categories').where({ public_id: publicId }).forUpdate().first() : null;
            if (publicId && !current) throw new CommerceAdminError('Category not found', 404);
            const name = String(input.name || '').trim();
            const slug = slugify(String(input.slug || name));
            if (!name || !slug) throw new CommerceAdminError('Category name and slug are required', 422);
            const conflict = await trx('vsq_categories').where({ slug }).modify((builder) => { if (current) builder.whereNot({ id: current.id }); }).first();
            if (conflict) throw new CommerceAdminError('Category slug already exists', 409);
            const payload = {
                name,
                slug,
                description: String(input.description || '').trim() || null,
                status: String(input.status || current?.status || 'DRAFT'),
                sort_order: Number(input.sort_order || 0),
                updated_at: new Date()
            };
            if (current) await trx('vsq_categories').where({ id: current.id }).update(payload);
            else {
                const [id] = await trx('vsq_categories').insert({ public_id: crypto.randomUUID(), ...payload, created_at: new Date() });
                return trx('vsq_categories').where({ id }).first();
            }
            return trx('vsq_categories').where({ id: current.id }).first();
        });
    }

    static async saveCollection(input: Record<string, unknown>, publicId?: string) {
        if (publicId === VIRTUAL_ALL_PRODUCTS_PUBLIC_ID) {
            throw new CommerceAdminError('All Products is a system collection and cannot be edited', 403);
        }
        return knexInstance.transaction(async (trx) => {
            const current = publicId ? await trx('vsq_collections').where({ public_id: publicId }).forUpdate().first() : null;
            if (publicId && !current) throw new CommerceAdminError('Collection not found', 404);
            const title = String(input.title || '').trim();
            const slug = slugify(String(input.slug || title));
            if (current?.slug === ALL_PRODUCTS_SLUG || slug === ALL_PRODUCTS_SLUG || title.toLowerCase() === 'all products') {
                throw new CommerceAdminError('All Products is a system collection and cannot be edited', 403);
            }
            if (!title || !slug) throw new CommerceAdminError('Collection title and slug are required', 422);
            const conflict = await trx('vsq_collections').where({ slug }).modify((builder) => { if (current) builder.whereNot({ id: current.id }); }).first();
            if (conflict) throw new CommerceAdminError('Collection slug already exists', 409);
            const payload = {
                title,
                slug,
                description: String(input.description || '').trim() || null,
                kind: 'MANUAL',
                status: String(input.status || current?.status || 'DRAFT'),
                updated_at: new Date()
            };
            if (current) await trx('vsq_collections').where({ id: current.id }).update(payload);
            else {
                const [id] = await trx('vsq_collections').insert({ public_id: crypto.randomUUID(), ...payload, created_at: new Date() });
                return trx('vsq_collections').where({ id }).first();
            }
            return trx('vsq_collections').where({ id: current.id }).first();
        });
    }

    static async deleteTaxonomy(type: 'categories' | 'collections', publicId: string) {
        if (type === 'collections') {
            if (publicId === VIRTUAL_ALL_PRODUCTS_PUBLIC_ID) {
                throw new CommerceAdminError('All Products is a system collection and cannot be deleted', 403);
            }
            return knexInstance.transaction(async (trx) => {
                const collection = await trx('vsq_collections').where({ public_id: publicId }).forUpdate().first();
                if (!collection) throw new CommerceAdminError('Collection not found', 404);
                if (collection.slug === ALL_PRODUCTS_SLUG) {
                    throw new CommerceAdminError('All Products is a system collection and cannot be deleted', 403);
                }
                await trx('vsq_collections').where({ id: collection.id }).delete();
                return true;
            });
        }
        const table = type === 'categories' ? 'vsq_categories' : 'vsq_collections';
        const removed = await knexInstance(table).where({ public_id: publicId }).delete();
        if (!removed) throw new CommerceAdminError(type === 'categories' ? 'Category not found' : 'Collection not found', 404);
        return true;
    }

    static async customers(query: Record<string, unknown>) {
        const { page, limit } = pageValues(query);
        const filtered = knexInstance('vsq_customers as c').whereNull('c.deleted_at');
        if (String(query.search || '').trim()) {
            const search = `%${String(query.search).trim().toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
            filtered.where((builder) => builder.whereRaw('LOWER(c.email) LIKE ?', [search])
                .orWhereRaw('LOWER(c.phone) LIKE ?', [search])
                .orWhereRaw('LOWER(c.first_name) LIKE ?', [search])
                .orWhereRaw('LOWER(c.last_name) LIKE ?', [search]));
        }
        const dbQuery = filtered.clone()
            .leftJoin('vsq_orders as o', 'o.customer_id', 'c.id')
            .select('c.id', 'c.public_id', 'c.email', 'c.phone', 'c.first_name', 'c.last_name', 'c.status', 'c.last_login_at', 'c.created_at')
            .select(knexInstance.raw('COALESCE((SELECT ca.available_balance_minor FROM vsq_credit_accounts AS ca WHERE ca.customer_id = c.id LIMIT 1), 0) AS available_credits_minor'))
            .countDistinct({ order_count: 'o.id' })
            .sum({ lifetime_value: 'o.grand_total' })
            .groupBy('c.id');
        const total = await filtered.clone().count({ total: 'c.id' }).first();
        const rows = await dbQuery.orderBy('c.id', 'desc').limit(limit).offset((page - 1) * limit);
        return {
            customers: rows.map((row) => ({ ...row, order_count: Number(row.order_count || 0), lifetime_value: Number(row.lifetime_value || 0), available_credits_minor: Number((row as typeof row & { available_credits_minor?: number | string }).available_credits_minor || 0) })),
            pagination: { page, limit, total: Number(total?.total || 0) }
        };
    }

    static async shippingSettings() {
        const [methods, zones, rates] = await Promise.all([
            knexInstance('vsq_shipping_methods').select('*').orderBy('id', 'asc'),
            knexInstance('vsq_shipping_zones').select('*').orderBy('priority', 'asc'),
            knexInstance('vsq_shipping_rates as r')
                .join('vsq_shipping_zones as z', 'z.id', 'r.zone_id')
                .join('vsq_shipping_methods as m', 'm.id', 'r.method_id')
                .select('r.*', 'z.name as zone_name', 'm.code as method_code', 'm.name as method_name')
        ]);
        return { methods, zones, rates: rates.map((rate) => ({ ...rate, amount: Number(rate.amount), free_above_amount: rate.free_above_amount === null ? null : Number(rate.free_above_amount) })) };
    }

    static async updateShippingRate(id: number, input: Record<string, unknown>) {
        return knexInstance.transaction(async (trx) => {
            const rate = await trx('vsq_shipping_rates').where({ id }).forUpdate().first();
            if (!rate) throw new CommerceAdminError('Shipping rate not found', 404);
            await trx('vsq_shipping_rates').where({ id }).update({
                amount: Math.max(0, Number(input.amount)),
                free_above_amount: input.free_above_amount === null || input.free_above_amount === '' ? null : Math.max(0, Number(input.free_above_amount)),
                status: String(input.status || rate.status),
                updated_at: new Date()
            });
            return trx('vsq_shipping_rates').where({ id }).first();
        });
    }

    static async orders(query: Record<string, unknown>) {
        const { page, limit } = pageValues(query);
        const dbQuery = knexInstance('vsq_orders as o')
            .leftJoin('vsq_customers as c', 'c.id', 'o.customer_id')
            .select('o.*', 'c.public_id as customer_public_id', 'c.first_name', 'c.last_name');
        if (String(query.search || '').trim()) {
            const search = `%${String(query.search).trim()}%`;
            dbQuery.where((builder) => builder.whereLike('o.order_number', search).orWhereLike('o.email_snapshot', search));
        }
        if (String(query.order_status || '').trim()) dbQuery.where('o.order_status', String(query.order_status));
        if (String(query.financial_status || '').trim()) dbQuery.where('o.financial_status', String(query.financial_status));
        if (String(query.fulfillment_status || '').trim()) dbQuery.where('o.fulfillment_status', String(query.fulfillment_status));
        const totalRow = await dbQuery.clone().clearSelect().clearOrder().count({ total: 'o.id' }).first();
        const orders = await dbQuery.orderBy('o.placed_at', 'desc').limit(limit).offset((page - 1) * limit);
        return {
            orders: orders.map((order) => ({
                ...order,
                subtotal: Number(order.subtotal),
                shipping_total: Number(order.shipping_total),
                tax_total: Number(order.tax_total),
                grand_total: Number(order.grand_total)
            })),
            pagination: { page, limit, total: Number(totalRow?.total || 0) }
        };
    }

    static async order(publicId: string) {
        const row = await knexInstance('vsq_orders').select('id').where({ public_id: publicId }).first();
        return row ? CommerceCheckoutService.adminOrderById(Number(row.id)) : null;
    }

    static async updateOrderStatus(publicId: string, status: string, actorId: number, note?: string) {
        return knexInstance.transaction(async (trx) => {
            const order = await trx('vsq_orders').where({ public_id: publicId }).forUpdate().first();
            if (!order) throw new CommerceAdminError('Order not found', 404);
            if (status !== 'ACCEPTED' || order.order_status !== 'CONFIRMED' ||
                (order.financial_status !== 'PAID' && order.payment_method !== 'COD')) {
                throw new CommerceAdminError('This order cannot be accepted', 409);
            }
            const now = new Date();
            await trx('vsq_orders').where({ id: order.id }).update({
                order_status: 'ACCEPTED', updated_at: now, version: trx.raw('version + 1')
            });
            await trx('vsq_order_status_history').insert({
                order_id: order.id, status_type: 'ORDER', from_status: order.order_status,
                to_status: 'ACCEPTED', reason: note?.trim() || null,
                actor_id: actorId, actor_type: 'ADMIN', created_at: now
            });
            return CommerceCheckoutService.adminOrderById(Number(order.id), trx);
        });
    }

    static async confirmManualPayment(publicId: string, actorId: number, note?: string) {
        return knexInstance.transaction(async (trx) => {
            const order = await trx('vsq_orders').where({ public_id: publicId }).forUpdate().first();
            if (!order) throw new CommerceAdminError('Order not found', 404);
            if (order.financial_status === 'PAID') return CommerceCheckoutService.adminOrderById(Number(order.id), trx);
            if (!['MANUAL', 'COD'].includes(order.payment_method)) throw new CommerceAdminError('This payment method cannot be confirmed manually', 409);

            const now = new Date();
            if (order.payment_method === 'COD') {
                const payment = await trx('vsq_payment_attempts').where({ order_id: order.id, method: 'COD' }).orderBy('id', 'desc').first();
                if (!payment) throw new CommerceAdminError('COD payment attempt was not found', 409);
                await trx('vsq_payment_attempts').where({ id: payment.id }).update({ status: 'CAPTURED', updated_at: now });
                await trx('vsq_payment_transactions').insert({
                    public_id: crypto.randomUUID(),
                    payment_attempt_id: payment.id,
                    type: 'CAPTURE',
                    status: 'SUCCEEDED',
                    provider_transaction_id: `COD-${order.order_number}`,
                    amount: order.grand_total,
                    currency: order.currency,
                    processed_at: now,
                    provider_metadata: JSON.stringify({ note: note || 'Cash collected', actor_id: actorId }),
                    created_at: now,
                    updated_at: now
                });
                await trx('vsq_orders').where({ id: order.id }).update({ financial_status: 'PAID', paid_at: now, updated_at: now, version: trx.raw('version + 1') });
                await creditReferralForPaidOrder(trx, Number(order.id));
                await trx('vsq_order_status_history').insert({
                    order_id: order.id,
                    status_type: 'FINANCIAL',
                    from_status: order.financial_status,
                    to_status: 'PAID',
                    reason: note || 'Cash on delivery collected',
                    actor_id: actorId,
                    actor_type: 'ADMIN',
                    created_at: now
                });
                await queueCommerceEmail(trx, {
                    eventKey: `email.payment-confirmed:${order.public_id}`,
                    template: 'PAYMENT_CONFIRMED',
                    recipientEmail: order.email_snapshot,
                    payload: { order_public_id: order.public_id, provider: 'COD' }
                });
                return CommerceCheckoutService.adminOrderById(Number(order.id), trx);
            }

            const reservations = await trx('vsq_inventory_reservations')
                .where({ order_id: order.id, status: 'ACTIVE' })
                .forUpdate();
            if (!reservations.length) throw new CommerceAdminError('Active inventory reservation was not found', 409);
            for (const reservation of reservations) {
                const level = await trx('vsq_inventory_levels')
                    .where({ variant_id: reservation.variant_id, location_id: reservation.location_id })
                    .forUpdate()
                    .first();
                if (!level || Number(level.reserved) < Number(reservation.quantity) || Number(level.on_hand) < Number(reservation.quantity)) {
                    throw new CommerceAdminError('Reserved inventory is no longer available', 409);
                }
                const balanceAfter = Number(level.on_hand) - Number(reservation.quantity);
                await trx('vsq_inventory_levels')
                    .where({ variant_id: reservation.variant_id, location_id: reservation.location_id })
                    .update({
                        on_hand: balanceAfter,
                        reserved: Number(level.reserved) - Number(reservation.quantity),
                        version: trx.raw('version + 1'),
                        updated_at: now
                    });
                await trx('vsq_inventory_movements').insert({
                    variant_id: reservation.variant_id,
                    location_id: reservation.location_id,
                    type: 'SALE',
                    quantity_delta: -Number(reservation.quantity),
                    balance_after: balanceAfter,
                    reference_type: 'ORDER',
                    reference_id: order.public_id,
                    reason: note || 'Manual payment confirmed',
                    actor_id: actorId,
                    actor_type: 'ADMIN',
                    created_at: now
                });
            }
            await trx('vsq_inventory_reservations').whereIn('id', reservations.map((row) => row.id)).update({ status: 'CONSUMED', updated_at: now });
            const payment = await trx('vsq_payment_attempts').where({ order_id: order.id, method: 'MANUAL' }).orderBy('id', 'desc').first();
            if (!payment) throw new CommerceAdminError('Payment attempt was not found', 409);
            await trx('vsq_payment_attempts').where({ id: payment.id }).update({ status: 'CAPTURED', updated_at: now });
            await trx('vsq_payment_transactions').insert({
                public_id: crypto.randomUUID(),
                payment_attempt_id: payment.id,
                type: 'CAPTURE',
                status: 'SUCCEEDED',
                provider_transaction_id: `MANUAL-${order.order_number}`,
                amount: order.grand_total,
                currency: order.currency,
                processed_at: now,
                provider_metadata: JSON.stringify({ note: note || null, actor_id: actorId }),
                created_at: now,
                updated_at: now
            });
            await trx('vsq_orders').where({ id: order.id }).update({
                financial_status: 'PAID',
                order_status: 'CONFIRMED',
                paid_at: now,
                updated_at: now,
                version: trx.raw('version + 1')
            });
            await creditReferralForPaidOrder(trx, Number(order.id));
            await trx('vsq_order_status_history').insert([
                { order_id: order.id, status_type: 'FINANCIAL', from_status: order.financial_status, to_status: 'PAID', reason: note || null, actor_id: actorId, actor_type: 'ADMIN', created_at: now },
                { order_id: order.id, status_type: 'ORDER', from_status: order.order_status, to_status: 'CONFIRMED', reason: note || null, actor_id: actorId, actor_type: 'ADMIN', created_at: now }
            ]);
            await queueCommerceEmail(trx, {
                eventKey: `email.payment-confirmed:${order.public_id}`,
                template: 'PAYMENT_CONFIRMED',
                recipientEmail: order.email_snapshot,
                payload: { order_public_id: order.public_id, provider: 'MANUAL' }
            });
            return CommerceCheckoutService.adminOrderById(Number(order.id), trx);
        });
    }

    static async cancelOrder(publicId: string, actorId: number, reason?: string, actorType: 'ADMIN' | 'CUSTOMER' = 'ADMIN', customerId?: number) {
        return knexInstance.transaction(async (trx) => {
            const order = await trx('vsq_orders').where({ public_id: publicId, ...(customerId ? { customer_id: customerId } : {}) }).forUpdate().first();
            if (!order) throw new CommerceAdminError('Order not found', 404);
            if (order.order_status === 'CANCELLED') return CommerceCheckoutService.adminOrderById(Number(order.id), trx);
            const shipped = await trx('vsq_shipments').where({ order_id: order.id }).whereIn('status', HANDED_OVER_STATUSES).first();
            if (shipped) throw new CommerceAdminError('A handed-over order needs a cancellation request or return', 409);
            // Older databases do not have integration_state yet. Missing or unknown state is unsafe to cancel.
            const booked = (await trx('vsq_shipments').where({ order_id: order.id, provider: 'SHIPROCKET' }))
                .some((shipment) => shipment.integration_state !== 'CANCELLED');
            if (booked) throw new CommerceAdminError('Cancel and verify the Shiprocket booking before releasing stock or queuing a refund', 409);
            if (order.order_status === 'COMPLETED') throw new CommerceAdminError('A delivered order needs a return request', 409);
            const reservations = await trx('vsq_inventory_reservations').where({ order_id: order.id }).forUpdate();
            const now = new Date();
            await voidReferralForOrder(trx, Number(order.id), reason || 'Order cancelled');
            await refundCreditRedemptionForOrder(trx, Number(order.id), reason || 'Order cancelled');
            for (const reservation of reservations) {
                if (reservation.status === 'ACTIVE') {
                    await trx('vsq_inventory_levels').where({ variant_id: reservation.variant_id, location_id: reservation.location_id }).update({
                        reserved: trx.raw('GREATEST(0, reserved - ?)', [Number(reservation.quantity)]),
                        version: trx.raw('version + 1'), updated_at: now
                    });
                } else if (reservation.status === 'CONSUMED') {
                    await trx('vsq_inventory_levels').where({ variant_id: reservation.variant_id, location_id: reservation.location_id }).update({
                        on_hand: trx.raw('on_hand + ?', [Number(reservation.quantity)]),
                        version: trx.raw('version + 1'), updated_at: now
                    });
                    const level = await trx('vsq_inventory_levels').where({ variant_id: reservation.variant_id, location_id: reservation.location_id }).first();
                    await trx('vsq_inventory_movements').insert({
                        variant_id: reservation.variant_id,
                        location_id: reservation.location_id,
                        type: 'CANCELLATION_RESTOCK',
                        quantity_delta: Number(reservation.quantity),
                        balance_after: Number(level?.on_hand || 0),
                        reference_type: 'ORDER',
                        reference_id: order.public_id,
                        reason: reason || 'Order cancelled',
                        actor_id: actorId,
                        actor_type: actorType,
                        created_at: now
                    });
                }
            }
            await trx('vsq_inventory_reservations').where({ order_id: order.id }).whereIn('status', ['ACTIVE', 'CONSUMED']).update({ status: 'RELEASED', updated_at: now });
            const creditOnly = order.payment_method === 'CREDITS' && order.financial_status === 'PAID';
            const financialStatus = creditOnly ? 'REFUNDED' : order.financial_status === 'PAID' ? 'REFUND_PENDING' : 'VOIDED';
            await trx('vsq_payment_attempts').where({ order_id: order.id }).whereIn('status', ['PENDING', 'PENDING_COLLECTION']).update({ status: 'CANCELLED', updated_at: now });
            if (order.financial_status === 'PAID' && order.payment_method === 'RAZORPAY') {
                const payment = await trx('vsq_payment_attempts')
                    .where({ order_id: order.id, provider: 'RAZORPAY', status: 'CAPTURED' })
                    .orderBy('id', 'desc')
                    .first();
                if (!payment?.provider_payment_id) {
                    throw new CommerceAdminError('Captured Razorpay payment was not found', 409);
                }
                const existingRefund = await trx('vsq_refunds')
                    .where({ order_id: order.id, payment_attempt_id: payment.id, provider: 'RAZORPAY' })
                    .whereIn('status', ['PENDING', 'PROCESSING', 'COMPLETED'])
                    .first();
                if (!existingRefund) {
                    await trx('vsq_refunds').insert({
                        public_id: crypto.randomUUID(),
                        order_id: order.id,
                        payment_attempt_id: payment.id,
                        provider: 'RAZORPAY',
                        status: 'PENDING',
                        amount: order.grand_total,
                        currency: order.currency,
                        reason: reason || 'Order cancelled by admin',
                        created_at: now,
                        updated_at: now
                    });
                }
            }
            const prepared = await trx('vsq_shipments').where({ order_id: order.id }).whereIn('status', ['PENDING', 'PREPARING']);
            for (const shipment of prepared) {
                await trx('vsq_shipments').where({ id: shipment.id }).update({ status: 'CANCELLED', updated_at: now });
                const preparedItems = await trx('vsq_shipment_items').where({ shipment_id: shipment.id });
                for (const item of preparedItems) await trx('vsq_order_items').where({ id: item.order_item_id }).update({
                    fulfilled_quantity: trx.raw('GREATEST(0, CAST(fulfilled_quantity AS SIGNED) - ?)', [Number(item.quantity)]), updated_at: now
                });
                await trx('vsq_shipment_events').insert({ shipment_id: shipment.id, status: 'CANCELLED', description: 'Order cancelled before courier handover', occurred_at: now, created_at: now });
            }
            await trx('vsq_orders').where({ id: order.id }).update({
                order_status: 'CANCELLED', financial_status: financialStatus,
                fulfillment_status: 'UNFULFILLED',
                cancellation_reason: reason || 'Cancelled by admin', cancelled_at: now, updated_at: now,
                version: trx.raw('version + 1')
            });
            await trx('vsq_order_status_history').insert({
                order_id: order.id, status_type: 'ORDER', from_status: order.order_status, to_status: 'CANCELLED',
                reason: reason || 'Order cancelled', actor_id: actorId, actor_type: actorType, created_at: now
            });
            if (order.financial_status === 'PAID') {
                await trx('vsq_order_status_history').insert({
                    order_id: order.id, status_type: 'FINANCIAL', from_status: 'PAID', to_status: financialStatus,
                    reason: creditOnly ? 'Credits returned after cancellation' : 'Refund queued after cancellation', actor_id: actorId, actor_type: actorType, created_at: now
                });
            }
            return CommerceCheckoutService.adminOrderById(Number(order.id), trx);
        });
    }

    static async requestCancellation(publicId: string, actorId: number, reason: string, actorType: 'ADMIN' | 'CUSTOMER', customerId?: number) {
        return knexInstance.transaction(async (trx) => {
            const order = await trx('vsq_orders').where({ public_id: publicId, ...(customerId ? { customer_id: customerId } : {}) }).forUpdate().first();
            if (!order) throw new CommerceAdminError('Order not found', 404);
            if (order.order_status === 'CANCELLED') throw new CommerceAdminError('Order is already cancelled', 409);
            if (order.order_status === 'COMPLETED') throw new CommerceAdminError('Use the return request workflow for delivered items', 409);
            const handed = await trx('vsq_shipments').where({ order_id: order.id }).whereIn('status', HANDED_OVER_STATUSES).first();
            const booked = (await trx('vsq_shipments').where({ order_id: order.id, provider: 'SHIPROCKET' }))
                .some((shipment) => shipment.integration_state !== 'CANCELLED');
            if (!handed && !booked) throw new CommerceAdminError('Cancel this order before courier handover instead', 409);
            const existing = await trx('vsq_order_status_history').where({ order_id: order.id, status_type: 'CANCELLATION', to_status: 'REQUESTED' }).first();
            if (!existing) await trx('vsq_order_status_history').insert({
                order_id: order.id, status_type: 'CANCELLATION', from_status: null, to_status: 'REQUESTED',
                reason: reason.trim(), actor_id: actorId, actor_type: actorType, created_at: new Date()
            });
            return CommerceCheckoutService.adminOrderById(Number(order.id), trx);
        });
    }

    static async createShipment(
        publicId: string,
        input: { courier_type: 'SHIPROCKET' | 'OTHER'; courier_name?: string; tracking_number?: string; tracking_url?: string; items?: Array<{ order_item_id: number; quantity: number }> },
        actorId: number
    ) {
        return knexInstance.transaction(async (trx) => {
            const order = await trx('vsq_orders').where({ public_id: publicId }).forUpdate().first();
            if (!order) throw new CommerceAdminError('Order not found', 404);
            if (order.financial_status !== 'PAID' && order.payment_method !== 'COD') {
                throw new CommerceAdminError('Order must be paid or COD before fulfillment', 409);
            }
            if (!['ACCEPTED', 'PROCESSING', 'SHIPPED'].includes(order.order_status)) {
                throw new CommerceAdminError('Accept the order before preparing a shipment', 409);
            }
            if (await trx('vsq_shipments').where({ order_id: order.id }).first()) {
                throw new CommerceAdminError('This order already has a shipment; only one parcel is allowed', 409);
            }
            if (input.courier_type !== 'OTHER') throw new CommerceAdminError('Use Ship with Shiprocket to book a Shiprocket parcel', 422);
            if (input.courier_type === 'OTHER' && (order.payment_method === 'COD' || order.financial_status !== 'PAID')) {
                throw new CommerceAdminError('Other courier is available only for prepaid orders', 409);
            }
            if (input.courier_type === 'OTHER' && !input.courier_name?.trim()) {
                throw new CommerceAdminError('Enter the other courier name', 422);
            }
            if (input.items !== undefined) throw new CommerceAdminError('Partial shipments are not supported; the single parcel contains all order items', 422);
            let trackingUrl: string | null;
            try { trackingUrl = validatedTrackingUrl(input.tracking_url); }
            catch { throw new CommerceAdminError('Tracking URL must be a valid HTTP or HTTPS link', 422); }
            const orderItems = await trx('vsq_order_items').where({ order_id: order.id }).forUpdate();
            if (!orderItems.length || orderItems.some((item) => Number(item.quantity) <= 0 || Number(item.fulfilled_quantity) !== 0)) {
                throw new CommerceAdminError('A single shipment must contain every unshipped order item', 409);
            }
            const requested = orderItems.map((item) => ({ order_item_id: Number(item.id), quantity: Number(item.quantity) }));

            const now = new Date();
            const [shipmentId] = await trx('vsq_shipments').insert({
                public_id: crypto.randomUUID(),
                order_id: order.id,
                provider: 'OTHER_MANUAL',
                courier_name: input.courier_name!.trim(),
                tracking_number: input.tracking_number?.trim() || null,
                tracking_url: trackingUrl,
                status: 'PREPARING',
                shipped_at: null,
                created_at: now,
                updated_at: now
            });
            for (const item of requested) {
                await trx('vsq_shipment_items').insert({ shipment_id: shipmentId, order_item_id: item.order_item_id, quantity: item.quantity });
            }
            await trx('vsq_shipment_events').insert({
                shipment_id: shipmentId,
                status: 'PREPARING',
                description: 'Shipment details prepared; courier handover has not occurred',
                occurred_at: now,
                created_at: now
            });

            await trx('vsq_order_status_history').insert({
                order_id: order.id,
                status_type: 'SHIPMENT',
                from_status: null,
                to_status: 'PREPARING',
                reason: `One-parcel manual shipment prepared with ${input.courier_name!.trim()}`,
                actor_id: actorId,
                actor_type: 'ADMIN',
                created_at: now
            });
            return CommerceCheckoutService.adminOrderById(Number(order.id), trx);
        });
    }

    static async updateShipmentStatus(publicId: string, shipmentPublicId: string, status: string, actorId: number) {
        return knexInstance.transaction(async (trx) => {
            const order = await trx('vsq_orders').where({ public_id: publicId }).forUpdate().first();
            if (!order) throw new CommerceAdminError('Order not found', 404);
            const shipment = await trx('vsq_shipments').where({ public_id: shipmentPublicId, order_id: order.id }).forUpdate().first();
            if (!shipment) throw new CommerceAdminError('Shipment not found', 404);
            if (!['ACCEPTED', 'PROCESSING', 'SHIPPED'].includes(order.order_status) ||
                (order.financial_status !== 'PAID' && order.payment_method !== 'COD')) {
                throw new CommerceAdminError('This order cannot be shipped', 409);
            }
            if (!allowedShipmentStatuses(shipment.status).includes(status)) {
                throw new CommerceAdminError(`Shipment cannot move from ${shipment.status} to ${status}`, 409);
            }
            if (shipment.provider === 'SHIPROCKET') {
                throw new CommerceAdminError('Shiprocket progress must come from a verified provider event or authorized refresh', 409);
            }
            if (status === 'SHIPPED' && !shipment.courier_name?.trim()) {
                throw new CommerceAdminError('Enter the courier name before confirming handover', 409);
            }
            const now = new Date();
            await trx('vsq_shipments').where({ id: shipment.id }).update({
                status,
                shipped_at: status === 'SHIPPED' && !shipment.shipped_at ? now : shipment.shipped_at,
                delivered_at: status === 'DELIVERED' ? now : shipment.delivered_at,
                updated_at: now
            });
            if (status === 'SHIPPED') {
                const parcelItems = await trx('vsq_shipment_items').where({ shipment_id: shipment.id });
                for (const item of parcelItems) await trx('vsq_order_items').where({ id: item.order_item_id }).update({
                    fulfilled_quantity: trx.raw('GREATEST(fulfilled_quantity, ?)', [Number(item.quantity)]), updated_at: now
                });
            }
            await trx('vsq_shipment_events').insert({
                shipment_id: shipment.id,
                status,
                description: status === 'SHIPPED' ? 'Parcel handed to courier by admin' : `Shipment marked ${status.toLowerCase()} by admin`,
                occurred_at: now,
                created_at: now
            });
            const shipmentItems = await trx('vsq_shipment_items as si')
                .join('vsq_shipments as s', 's.id', 'si.shipment_id')
                .where('s.order_id', order.id)
                .select('si.quantity', 's.status');
            const totalQuantity = Number((await trx('vsq_order_items').where({ order_id: order.id }).sum({ total: 'quantity' }).first())?.total || 0);
            const handedQuantity = shipmentItems.filter((item) => HANDED_OVER_STATUSES.includes(item.status)).reduce((sum, item) => sum + Number(item.quantity), 0);
            const deliveredQuantity = shipmentItems.filter((item) => item.status === 'DELIVERED').reduce((sum, item) => sum + Number(item.quantity), 0);
            const issue = shipmentItems.some((item) => item.status === 'DELIVERY_ISSUE');
            const fulfillmentStatus = deliveredQuantity === totalQuantity && totalQuantity > 0 ? 'DELIVERED'
                : issue ? 'DELIVERY_ISSUE'
                    : handedQuantity === 0 ? 'UNFULFILLED'
                        : handedQuantity === totalQuantity ? 'FULFILLED' : 'PARTIALLY_FULFILLED';
            const orderStatus = fulfillmentStatus === 'DELIVERED' ? 'COMPLETED' : handedQuantity > 0 ? 'SHIPPED' : order.order_status;
            await trx('vsq_orders').where({ id: order.id }).update({
                fulfillment_status: fulfillmentStatus, order_status: orderStatus, updated_at: now, version: trx.raw('version + 1')
            });
            if (order.order_status !== orderStatus) await trx('vsq_order_status_history').insert({
                order_id: order.id, status_type: 'ORDER', from_status: order.order_status, to_status: orderStatus,
                reason: orderStatus === 'SHIPPED' ? 'Courier handover recorded' : 'All items delivered',
                actor_id: actorId, actor_type: 'ADMIN', created_at: now
            });
            if (order.fulfillment_status !== fulfillmentStatus) await trx('vsq_order_status_history').insert({
                order_id: order.id, status_type: 'FULFILLMENT', from_status: order.fulfillment_status, to_status: fulfillmentStatus,
                reason: 'Shipment progress changed', actor_id: actorId, actor_type: 'ADMIN', created_at: now
            });
            await trx('vsq_order_status_history').insert({
                order_id: order.id,
                status_type: 'SHIPMENT',
                from_status: shipment.status,
                to_status: status,
                reason: status === 'SHIPPED' ? 'Courier handover confirmed' : 'Manual courier progress update',
                actor_id: actorId,
                actor_type: 'ADMIN',
                created_at: now
            });
            return CommerceCheckoutService.adminOrderById(Number(order.id), trx);
        });
    }

    static async updateShipmentDetails(publicId: string, shipmentPublicId: string, input: { courier_name?: string; tracking_number?: string; tracking_url?: string }, actorId: number) {
        return knexInstance.transaction(async (trx) => {
            const order = await trx('vsq_orders').where({ public_id: publicId }).forUpdate().first();
            if (!order) throw new CommerceAdminError('Order not found', 404);
            if (!['ACCEPTED', 'PROCESSING', 'SHIPPED'].includes(order.order_status)) throw new CommerceAdminError('Order cannot be changed', 409);
            const shipment = await trx('vsq_shipments').where({ public_id: shipmentPublicId, order_id: order.id }).forUpdate().first();
            if (!shipment) throw new CommerceAdminError('Shipment not found', 404);
            if (shipment.provider === 'SHIPROCKET') throw new CommerceAdminError('Shiprocket details are controlled by the provider', 409);
            if (!['PENDING', 'PREPARING'].includes(shipment.status)) throw new CommerceAdminError('Shipment details cannot change after handover', 409);
            if (shipment.provider === 'OTHER_MANUAL' && !input.courier_name?.trim()) throw new CommerceAdminError('Enter the other courier name', 422);
            if (shipment.provider === 'SHIPROCKET_MANUAL' && input.courier_name?.trim() !== 'Shiprocket') throw new CommerceAdminError('Shiprocket courier type cannot be changed', 409);
            let trackingUrl: string | null;
            try { trackingUrl = validatedTrackingUrl(input.tracking_url); }
            catch { throw new CommerceAdminError('Tracking URL must be a valid HTTP or HTTPS link', 422); }
            const now = new Date();
            await trx('vsq_shipments').where({ id: shipment.id }).update({
                courier_name: shipment.provider === 'SHIPROCKET_MANUAL' ? 'Shiprocket' : input.courier_name?.trim() || null,
                tracking_number: input.tracking_number?.trim() || null,
                tracking_url: trackingUrl, updated_at: now
            });
            await trx('vsq_shipment_events').insert({ shipment_id: shipment.id, status: shipment.status, description: 'Manual courier, AWB or tracking link updated before handover', occurred_at: now, created_at: now });
            await trx('vsq_order_status_history').insert({ order_id: order.id, status_type: 'SHIPMENT', from_status: shipment.status, to_status: shipment.status,
                reason: 'Manual shipment details updated before handover', actor_id: actorId, actor_type: 'ADMIN', created_at: now });
            return CommerceCheckoutService.adminOrderById(Number(order.id), trx);
        });
    }
}
