import { randomUUID } from 'node:crypto';
import CommerceAdminService, { CommerceAdminError } from '../admin/service';
import { HOMEPAGE_CUTOUT_DIR } from '../admin/product-media-upload-service';
import CommerceCatalogService from '../catalog/service';

export const HOMEPAGE_RAIL_LIMIT = 8;
const settingKey = { namespace: 'storefront', setting_key: 'homepage_rail' };
type RailPick = { product_id: string; cutout_media_id: string | null };
type RailSetting = { revision: string | null; enabled: boolean; items: RailPick[] };
type CatalogProduct = Awaited<ReturnType<typeof CommerceCatalogService.productsByPublicIds>>[number];

function summarizeProduct(product: CatalogProduct) {
    const photo = product.media.find((item) => item.role === 'FEATURED' && item.url)
        || product.media.find((item) => item.url);

    return {
        public_id: String(product.public_id),
        slug: String(product.slug),
        title: String(product.title),
        price: product.price,
        max_price: product.max_price,
        currency: product.currency,
        available_for_sale: product.available_for_sale,
        image_url: (photo?.url as string | undefined) || null
    };
}

async function readSetting() {
    const row = await knexInstance('vsq_store_settings').where(settingKey).first('id', 'value_json');
    if (!row) return { row: undefined, setting: { revision: null, enabled: false, items: [] } as RailSetting };
    const setting: RailSetting = typeof row.value_json === 'string' ? JSON.parse(row.value_json) : row.value_json;
    return { row, setting };
}

async function resolvePicks(picks: RailPick[]) {
    const cutoutIds = picks.flatMap(({ cutout_media_id }) => cutout_media_id ? [cutout_media_id] : []);
    const [products, cutouts] = await Promise.all([
        CommerceCatalogService.productsByPublicIds(picks.map(({ product_id }) => product_id)),
        cutoutIds.length ? knexInstance('vsq_media_assets')
            .whereIn('public_id', cutoutIds).where({ kind: 'IMAGE', status: 'READY' })
            .whereNull('deleted_at').whereNotNull('public_url')
            .where('object_key', 'like', `%${HOMEPAGE_CUTOUT_DIR}/%`)
            .select<{ public_id: string; public_url: string }[]>('public_id', 'public_url') : []
    ]);
    const productsById = new Map(products.map((product) => [product.public_id, summarizeProduct(product)]));
    const cutoutsById = new Map(cutouts.map((media) => [media.public_id, media.public_url]));

    return picks.map((pick) => ({
        ...pick,
        product: productsById.get(pick.product_id) || null,
        cutout_url: pick.cutout_media_id ? cutoutsById.get(pick.cutout_media_id) || null : null
    }));
}

function staleEdit() {
    return new CommerceAdminError('The homepage was changed by another editor. Reload the published settings before publishing.', 409);
}

export async function homepageRailForAdmin() {
    const { setting } = await readSetting();
    return { ...setting, items: await resolvePicks(setting.items) };
}

export async function homepageRailForStorefront() {
    const { setting } = await readSetting();
    if (!setting.enabled) return { items: [] };

    const items = await resolvePicks(setting.items);
    return {
        items: items.flatMap(({ product, cutout_url }) =>
            product && (cutout_url || product.image_url) ? [{ ...product, cutout_url }] : [])
    };
}

export async function searchHomepageProducts(search: string, page: number) {
    const result = await CommerceAdminService.searchPublishedProducts(search, page);
    const products = await CommerceCatalogService.productsByPublicIds(result.products.map(({ public_id }) => public_id));
    const byId = new Map(products.map((product) => [product.public_id, summarizeProduct(product)]));
    return {
        products: result.products.flatMap(({ public_id }) => {
            const product = byId.get(public_id);
            return product ? [product] : [];
        }),
        pagination: result.pagination
    };
}

export async function publishHomepageRail(input: RailSetting, userId: number) {
    const { row, setting } = await readSetting();
    if (input.revision !== setting.revision) throw staleEdit();
    const items = input.items.map(({ product_id, cutout_media_id }) => ({
        product_id: product_id.toLowerCase(),
        cutout_media_id: cutout_media_id?.toLowerCase() || null
    }));
    if (new Set(items.map(({ product_id }) => product_id)).size !== items.length) {
        throw new CommerceAdminError('Each product can appear on the rail once', 422);
    }
    if (input.enabled && !items.length) {
        throw new CommerceAdminError('Choose at least one product to show the rail', 422);
    }

    const resolved = await resolvePicks(items);
    if (input.enabled) {
        for (const item of resolved) {
            if (!item.product) throw new CommerceAdminError('Remove unpublished products before publishing', 422);
            if (item.cutout_media_id && !item.cutout_url) {
                throw new CommerceAdminError(`Upload a new cutout or switch to the catalog photo for ${item.product.title}`, 422);
            }
            if (!item.product.image_url && !item.cutout_url) {
                throw new CommerceAdminError(`Add a photo for ${item.product.title} before publishing`, 422);
            }
        }
    }

    const next = { revision: randomUUID(), enabled: input.enabled, items };
    const values = { value_json: JSON.stringify(next), updated_by: userId, updated_at: new Date() };

    if (row) {
        const changed = await knexInstance('vsq_store_settings').where({ id: row.id })
            .whereRaw('JSON_UNQUOTE(JSON_EXTRACT(??, ?)) = ?', ['value_json', '$.revision', input.revision])
            .update(values);
        if (!changed) throw staleEdit();
    } else {
        try {
            await knexInstance('vsq_store_settings').insert({ ...settingKey, ...values });
        } catch (error) {
            if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw staleEdit();
            throw error;
        }
    }

    return { ...next, items: resolved };
}
