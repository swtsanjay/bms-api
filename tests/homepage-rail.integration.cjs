// Run after npm run build. Uses a random local MySQL schema and stubs the S3 transport.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const bcrypt = require('bcrypt');
const express = require('express');
const knex = require('knex');
const mysql = require('mysql2/promise');
const sharp = require('sharp');
require('dotenv').config({ quiet: true });

test('homepage rail validates, publishes atomically, and uses current public catalog data', async () => {
    const host = process.env.DB_HOSTNAME;
    assert.ok(['localhost', '127.0.0.1', '::1'].includes(host), 'Only local MySQL is permitted');
    const database = `homepage_rail_test_${randomUUID().slice(0, 8)}`;
    const connection = { host, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
    const mysqlAdmin = await mysql.createConnection(connection);
    let db;
    let server;

    try {
        await mysqlAdmin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
        db = knex({
            client: 'mysql2',
            connection: { ...connection, database },
            migrations: { directory: path.resolve(__dirname, '../dist/db-migrations') },
        });
        global.knexInstance = db;
        await db.migrate.latest();
        const config = require('../dist/config').default;
        config.aws.s3BucketName = 'homepage-rail-test';
        config.aws.accessKeyId = 'test-only';
        config.aws.secretAccessKey = 'test-only';
        const storage = require('../dist/lib/S3Service').default;
        const storedImages = [];
        storage.uploadBuffer = async (buffer, filename, mime) => {
            storedImages.push({ mime, buffer });
            return { key: `test-prefix/${filename}`, url: `https://assets.example.test/${filename}` };
        };
        storage.deleteUploadedObject = async () => {};
        const staffPassword = 'homepage-local-test';
        for (const role of ['ADMIN', 'EMPLOYEE', 'CHECKER', 'SALES_MAN']) {
            await db('users').insert({ name: role, email: `${role.toLowerCase()}@example.test`, password: await bcrypt.hash(staffPassword, 4), user_type: role });
        }

        const admin = require('../dist/modules/commerce/admin/service').default;
        const mediaId = randomUUID();
        await db('vsq_media_assets').insert({ public_id: mediaId, public_url: 'https://assets.example.test/factory-photo.webp' });
        const first = await admin.saveProduct({ title: 'Factory Jacket', status: 'ACTIVE', media: [{ public_id: mediaId, role: 'FEATURED' }],
            variants: [{ sku: 'JACKET-UNIQUE-SKU', title: 'Standard', price: 999, inventory_quantity: 4 }] }, 1);
        const second = await admin.saveProduct({ title: 'Rail Shirt', status: 'OUT_OF_STOCK',
            variants: [{ title: 'Standard', price: 299 }] }, 1);
        await admin.saveProduct({ title: 'Factory Jacket Draft', status: 'DRAFT' }, 1);

        const app = express();
        require('../dist/loaders/express').default({ app });
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        const root = `http://127.0.0.1:${server.address().port}`;
        const adminPath = '/admin/v1/commerce/homepage-rail';
        const publicPath = '/front/v1/commerce/homepage-rail';

        async function request(route, { token, method = 'GET', body } = {}) {
            const headers = {};
            if (token) headers.Authorization = `Bearer ${token}`;
            if (body && !(body instanceof FormData)) {
                body = JSON.stringify(body);
                headers['Content-Type'] = 'application/json';
            }
            const response = await fetch(root + route, { method, headers, body });
            return { status: response.status, cache: response.headers.get('cache-control'), ...(await response.json()) };
        }

        async function signIn(role) {
            const login = await request('/admin/auth/login', {
                method: 'POST',
                body: { email: `${role.toLowerCase()}@example.test`, password: staffPassword },
            });
            assert.equal(login.status, 200);
            return login.data.token;
        }

        assert.deepEqual((await request(publicPath)).data, { items: [] });
        assert.equal((await request(adminPath)).status, 401);
        const token = await signIn('ADMIN');
        for (const role of ['EMPLOYEE', 'CHECKER', 'SALES_MAN']) {
            const restrictedToken = await signIn(role);
            for (const [route, method] of [['', 'GET'], ['/products', 'GET'], ['', 'PUT'], ['/cutouts', 'POST']]) {
                assert.equal((await request(adminPath + route, { token: restrictedToken, method })).status, 403);
            }
        }

        const initial = await request(adminPath, { token });
        assert.deepEqual(initial.data, { revision: null, enabled: false, items: [] });
        const bySku = await request(adminPath + '/products?search=JACKET-UNIQUE-SKU', { token });
        assert.deepEqual(bySku.data.products.map((product) => product.title), ['Factory Jacket']);
        const byName = await request(adminPath + '/products?search=Factory%20Jacket', { token });
        assert.deepEqual(byName.data.products.map((product) => product.title), ['Factory Jacket']);

        const background = { r: 0, g: 0, b: 0, alpha: 0 };
        const opaque = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#6e583d' } }).png().toBuffer();
        const clear = await sharp({ create: { width: 32, height: 32, channels: 4, background } }).png().toBuffer();
        const garment = await sharp({ create: { width: 16, height: 16, channels: 4, background: '#6e583d' } }).png().toBuffer();
        const cutout = await sharp(clear).composite([{ input: garment }]).png().toBuffer();

        async function upload(buffer) {
            const form = new FormData();
            form.append('file', new Blob([buffer], { type: 'image/png' }), 'shirt.png');
            return request(adminPath + '/cutouts', { token, method: 'POST', body: form });
        }

        assert.equal((await upload(opaque)).status, 422);
        assert.equal((await upload(clear)).status, 422);
        assert.equal(storedImages.length, 0);
        const uploaded = await upload(cutout);
        assert.equal(uploaded.status, 201);
        assert.equal(storedImages.length > 0, true);
        const cutoutId = uploaded.data.media.public_id;
        const firstPick = { product_id: first.public_id, cutout_media_id: null };
        const secondPick = { product_id: second.public_id, cutout_media_id: cutoutId };

        function publish(items, revision = null, enabled = true) {
            return request(adminPath, { token, method: 'PUT', body: { enabled, revision, items } });
        }

        const validationStatus = (result) => assert.ok(result.status === 400 || result.status === 422, result.message);
        validationStatus(await publish([null]));
        validationStatus(await publish(Array(9).fill(firstPick)));
        assert.equal((await publish([firstPick, firstPick])).status, 422);
        assert.equal((await publish([{ ...secondPick, cutout_media_id: mediaId }])).status, 422);
        assert.equal((await publish([{ ...secondPick, cutout_media_id: null }])).status, 422);
        const updates = await Promise.all([publish([firstPick, secondPick]), publish([secondPick, firstPick])]);
        assert.deepEqual(updates.map(({ status }) => status).sort(), [200, 409]);
        const published = updates.find(({ status }) => status === 200).data;
        const live = await request(publicPath);
        assert.equal(live.cache, 'no-store');
        assert.deepEqual(live.data.items.map((item) => item.public_id), published.items.map((item) => item.product_id));
        assert.equal(live.data.items.find((item) => item.public_id === second.public_id).available_for_sale, false);
        assert.equal(live.data.items.find((item) => item.public_id === second.public_id).cutout_url, uploaded.data.media.url);

        const edits = await Promise.all([
            publish([secondPick, firstPick], published.revision),
            publish([firstPick, secondPick], published.revision),
        ]);
        assert.deepEqual(edits.map(({ status }) => status).sort(), [200, 409]);
        const saved = edits.find(({ status }) => status === 200).data;
        assert.equal((await request(adminPath, { token })).data.revision, saved.revision);

        await db('vsq_products').where({ public_id: first.public_id }).update({ title: 'Renamed Jacket', slug: 'renamed-jacket' });
        await db('vsq_products').where({ public_id: second.public_id }).update({ status: 'ARCHIVED' });
        const updated = await request(publicPath);
        assert.deepEqual(updated.data.items.map(({ title, slug }) => [title, slug]), [['Renamed Jacket', 'renamed-jacket']]);
        await db('vsq_media_assets').where({ public_id: mediaId }).update({ status: 'ARCHIVED' });
        assert.deepEqual((await request(publicPath)).data.items, []);
        assert.equal((await publish([firstPick, secondPick], saved.revision, false)).status, 200);
        assert.deepEqual((await request(publicPath)).data.items, []);
        assert.equal((await request(adminPath, { token })).data.items.length, 2);
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
        if (db) await db.destroy();
        await mysqlAdmin.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await mysqlAdmin.end();
    }
});
