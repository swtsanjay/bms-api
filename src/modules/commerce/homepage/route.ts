import { Router, type Request, type RequestHandler, type Response } from 'express';
import { body, matchedData, query } from 'express-validator';
import multer from 'multer';
import { checkFormValidations } from '../../../api/admin/middlewares/form-validation/express-validator';
import { requireStaffRoles } from '../../../api/admin/middlewares/jwt-auth';
import CommerceProductMediaUploadService from '../admin/product-media-upload-service';
import { CommerceAdminError } from '../admin/service';
import {
    HOMEPAGE_RAIL_LIMIT, homepageRailForAdmin, homepageRailForStorefront, publishHomepageRail, searchHomepageProducts
} from './service';

export const homepageAdminRoutes = Router();
export const homepagePublicRoutes = Router();

const uploadCutout = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 0 }
}).single('file');

function respond(handler: (req: Request) => Promise<unknown>, status = 200): RequestHandler {
    return async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const data = await handler(req);
            return res.status(status).json({ success: true, data });
        } catch (error) {
            if (error instanceof CommerceAdminError) return failure(res, error.statusCode, error.message);
            console.error('Homepage rail request failed', error);
            return failure(res, 500, 'Unable to process the homepage rail request');
        }
    };
}

function failure(res: Response, status: number, message: string) {
    return res.status(status).json({ success: false, message, data: null });
}

homepagePublicRoutes.get('/', respond(homepageRailForStorefront));
homepageAdminRoutes.use(requireStaffRoles('ADMIN'));
homepageAdminRoutes.get('/', respond(homepageRailForAdmin));
homepageAdminRoutes.get('/products', [
    query('search').optional().isString().bail().trim().isLength({ max: 150 }),
    query('page').optional().isInt({ min: 1, max: 10000 }).toInt(),
    checkFormValidations
], respond((req) => {
    const { search = '', page = 1 } = matchedData(req);
    return searchHomepageProducts(search, page);
}));
homepageAdminRoutes.put('/', [
    body('revision').exists({ values: 'undefined' }).custom((value) => value === null ||
        (typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value))),
    body('enabled').custom((value) => typeof value === 'boolean'),
    body('items').isArray({ max: HOMEPAGE_RAIL_LIMIT }),
    body('items.*.product_id').isUUID(),
    body('items.*.cutout_media_id').optional({ values: 'null' }).isUUID(),
    checkFormValidations
], respond((req) => publishHomepageRail(req.body, Number(req.staffUser!.id))));
homepageAdminRoutes.post('/cutouts', (req, res, next) => uploadCutout(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        return failure(res, 413, 'Cutout image must be 25 MB or smaller');
    }
    if (error) return failure(res, 400, 'Select one PNG or WebP cutout to upload');
    return next();
}), respond(async (req) => {
    if (!req.file) throw new CommerceAdminError('Select a cutout to upload', 400);
    return { media: await CommerceProductMediaUploadService.upload(req.file, true) };
}, 201));
