import fs from 'fs';
import path from 'path';
import { verifyAdminToken } from './admin-auth.js';
import { clearCatalogCache } from './_verify-price.js';
import { seedCatalogIfEmpty } from './_catalog.js';

/**
 * Serverless Products Management Endpoint
 * SECURITY & ARCHITECTURE:
 * 1. GET: Publicly accessible for storefront and mobile visitors. Reads live from Firebase, fallback to products.json.
 * 2. POST / PUT / DELETE: Strictly protected by Admin JWT (verifyAdminToken).
 * 3. Writes directly to Firebase Realtime Database using FIREBASE_AUTH_SECRET from process.env.
 * 4. Automatically clears the price verification in-memory cache upon write, reflecting price changes immediately.
 */

function getFirebaseUrl(subpath = '') {
    const base = (process.env.FIREBASE_DATABASE_URL || '').trim().replace(/\/+$/, '');
    if (!base) {
        throw new Error('متغير البيئة FIREBASE_DATABASE_URL غير مضبوط في الخادم');
    }
    const secret = (
        process.env.FIREBASE_AUTH_SECRET ||
        process.env.FIREBASE_DATABASE_SECRET ||
        process.env.FIREBASE_SECRET ||
        process.env.FIREBASE_ADMIN_SECRET ||
        ''
    ).trim();
    const query = secret ? `?auth=${encodeURIComponent(secret)}` : '';
    return `${base}${subpath}.json${query}`;
}

function getLocalProductsFallback() {
    try {
        const filePath = path.join(process.cwd(), 'products.json');
        if (fs.existsSync(filePath)) {
            const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (Array.isArray(data)) return data;
        }
    } catch (e) {
        console.error('[Products API] Failed to read local products.json:', e);
    }
    return [];
}

const BANNED_IMAGE_HASHES = [
    '1735153530582',
    '1735217352952',
    '1735217678684',
    '1736510479027',
    '1781192843619',
    '1781193841658'
];

function sanitizeProductImage(url, id) {
    if (!url) return `images/bike_${id || 1}.jpg`;
    const s = String(url);
    for (const h of BANNED_IMAGE_HASHES) {
        if (s.includes(h)) {
            return `images/bike_${id || 1}.jpg`;
        }
    }
    return s;
}

function cleanProduct(p, isAdmin = false) {
    if (!p) return p;
    const cleanImg = sanitizeProductImage(p.image, p.id);
    let cleanImages = [cleanImg];
    if (Array.isArray(p.images) && p.images.length > 0) {
        cleanImages = p.images.map(img => sanitizeProductImage(img, p.id));
    }
    const inStock = (p.stock !== undefined && p.stock !== null)
        ? (Number(p.stock) > 0)
        : (p.inStock !== undefined ? Boolean(p.inStock) : true);

    if (isAdmin) {
        return {
            ...p,
            image: cleanImg,
            images: cleanImages,
            inStock
        };
    }

    // Public / Non-Admin Response: Hide exact stock count from public clients
    const { stock, ...rest } = p;
    return {
        ...rest,
        image: cleanImg,
        images: cleanImages,
        inStock
    };
}


// Dedupe catalog by product id (Firebase may hold duplicate rows from past syncs,
// which inflated the storefront count e.g. 139 vs the real 77) and hide inactive
// products from public visitors. Admin still sees everything, deduped.
function dedupeCatalog(arr, isAdmin = false) {
    const seen = new Set();
    const out = [];
    for (const p of (Array.isArray(arr) ? arr : [])) {
        if (!p || p.id === undefined || p.id === null) continue;
        const key = String(p.id);
        if (seen.has(key)) continue;
        seen.add(key);
        if (!isAdmin && p.active === false) continue;
        out.push(p);
    }
    return out;
}

export default async function handler(req, res) {
    // ─────────────────────────────────────────────────────────────
    // 1. GET: Retrieve Public Products Catalog (Exact stock for Admin only)
    // ─────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
        const auth = verifyAdminToken(req);
        const isAdmin = Boolean(auth && auth.valid);

        // BUND 1d: seed Firebase if empty/corrupt, then serve Firebase if valid, else local fallback
        try {
            const seededCatalog = await seedCatalogIfEmpty();
            if (seededCatalog && seededCatalog.length > 0) {
                return res.status(200).json(dedupeCatalog(seededCatalog, isAdmin).map(p => cleanProduct(p, isAdmin)));
            }
        } catch (seedErr) {
            console.warn('[Products API] seedCatalogIfEmpty error:', seedErr.message);
        }

        // Try Firebase directly (may already be seeded)
        try {
            const fbRes = await fetch(getFirebaseUrl('/products'), {
                headers: { 'Accept': 'application/json' },
                signal: AbortSignal.timeout(5000)
            });

            if (fbRes.ok) {
                const data = await fbRes.json();
                let arr = null;
                if (Array.isArray(data) && data.length > 0) arr = data;
                else if (data && typeof data === 'object') {
                    const vals = Object.values(data);
                    if (vals.length > 0) arr = vals;
                }
                if (arr) {
                    return res.status(200).json(dedupeCatalog(arr, isAdmin).map(p => cleanProduct(p, isAdmin)));
                }
            }
        } catch (fbErr) {
            console.warn('[Products API] Firebase read failed, serving local fallback:', fbErr.message);
        }

        // Final fallback: serve local products.json
        const fallback = getLocalProductsFallback();
        if (Array.isArray(fallback) && fallback.length > 0) {
            return res.status(200).json(dedupeCatalog(fallback, isAdmin).map(p => cleanProduct(p, isAdmin)));
        }

        return res.status(200).json([]);
    }

    // ─────────────────────────────────────────────────────────────
    // Security Gate: All mutations require verified Admin JWT token
    // ─────────────────────────────────────────────────────────────
    const auth = verifyAdminToken(req);
    if (!auth.valid) {
        return res.status(401).json({
            error: 'غير مصرح: يرجى تسجيل الدخول كمسؤول للقيام بهذه العملية',
            details: auth.error
        });
    }

    const secret = (
        process.env.FIREBASE_AUTH_SECRET ||
        process.env.FIREBASE_DATABASE_SECRET ||
        process.env.FIREBASE_SECRET ||
        process.env.FIREBASE_ADMIN_SECRET ||
        ''
    ).trim();

    // ─────────────────────────────────────────────────────────────
    // 2. PUT / POST: Update or Sync Products Catalog
    // ─────────────────────────────────────────────────────────────
    if (req.method === 'PUT' || req.method === 'POST') {
        let productsToSave = null;

        if (Array.isArray(req.body)) {
            productsToSave = req.body;
        } else if (req.body && Array.isArray(req.body.products)) {
            productsToSave = req.body.products;
        } else if (req.body && typeof req.body === 'object') {
            // Single product edit / addition
            const single = req.body.product || req.body;
            if (!single.name || !single.price) {
                return res.status(400).json({ error: 'بيانات المنتج غير مكتملة (الاسم والسعر مطلوبان)' });
            }

            // Fetch current list from Firebase
            let current = [];
            try {
                const currRes = await fetch(getFirebaseUrl('/products'));
                if (currRes.ok) {
                    const currData = await currRes.json();
                    if (Array.isArray(currData)) current = currData;
                    else if (currData && typeof currData === 'object') current = Object.values(currData);
                }
            } catch(e) {
                current = getLocalProductsFallback();
            }

            if (req.method === 'POST') {
                const newId = current.length > 0 ? Math.max(...current.map(p => Number(p.id) || 0)) + 1 : 1;
                single.id = newId;
                single.active = single.active !== false;
                current.unshift(single);
            } else {
                // PUT single product
                const idx = current.findIndex(p => String(p.id) === String(single.id));
                if (idx !== -1) {
                    current[idx] = { ...current[idx], ...single };
                } else {
                    current.unshift(single);
                }
            }
            productsToSave = current;
        }

        if (!Array.isArray(productsToSave) || productsToSave.length === 0) {
            return res.status(400).json({ error: 'قائمة المنتجات المرسلة فارغة أو غير صالحة' });
        }

        // Clean & sanitize each product
        const sanitized = productsToSave.map(p => ({
            id: Number(p.id) || p.id,
            name: String(p.name || '').trim(),
            price: Number(p.price) || 0,
            category: String(p.category || 'دراجات هوائية').trim(),
            cat_key: String(p.cat_key || '').trim(),
            sku: String(p.sku || `ABU-${p.id}`).trim(),
            badge: String(p.badge || 'ORIGINAL').trim(),
            specs: String(p.specs || '').trim(),
            stock: p.stock !== undefined ? Math.max(0, parseInt(p.stock, 10) || 0) : 10,
            images: Array.isArray(p.images) ? p.images.map(img => String(img || '').trim()).filter(Boolean) : (p.image ? [String(p.image).trim()] : []),
            reviews: Array.isArray(p.reviews) ? p.reviews : [],
            size: String(p.size || '').trim(),
            gears: String(p.gears || '').trim(),
            frame: String(p.frame || '').trim(),
            metaDescription: String(p.metaDescription || '').trim(),
            image: String(p.image || (Array.isArray(p.images) && p.images[0]) || '').trim(),
            active: p.active !== false
        }));

        try {
            const fbRes = await fetch(getFirebaseUrl('/products'), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(sanitized)
            });

            if (!fbRes.ok) {
                const errText = await fbRes.text();
                console.error('[Products API] Firebase PUT failed:', fbRes.status, errText);
                if (!secret || fbRes.status === 401 || fbRes.status === 403 || errText.includes('Permission denied')) {
                    return res.status(502).json({
                        error: 'تعذر الحفظ في قاعدة بيانات Firebase: مفتاح الأمان السحابي FIREBASE_AUTH_SECRET غير مضبوط في متغيرات بيئة Vercel أو تم رفض الصلاحيات (Permission Denied). يرجى نسخ مفتاح Database Secret من Firebase Console وإضافته في Vercel Dashboard.'
                    });
                }
                return res.status(502).json({
                    error: `فشل الحفظ في قاعدة بيانات Firebase (${fbRes.status}): ${fbRes.statusText}`
                });
            }

            // Immediately clear the server-side price verification cache
            clearCatalogCache();

            return res.status(200).json({
                success: true,
                count: sanitized.length,
                message: 'تم حفظ ومزامنة المنتجات سحابياً وتحديث محرك الأسعار بنجاح'
            });

        } catch (err) {
            console.error('[Products API Error]:', err);
            return res.status(500).json({
                error: 'حدث خطأ في الخادم أثناء حفظ المنتجات',
                details: err.message
            });
        }
    }

    // ─────────────────────────────────────────────────────────────
    // 3. DELETE: Remove a Product from Cloud Catalog
    // ─────────────────────────────────────────────────────────────
    if (req.method === 'DELETE') {
        const idToDelete = req.query?.id || req.body?.id;
        if (!idToDelete) {
            return res.status(400).json({ error: 'معرف المنتج (id) مطلوب للحذف' });
        }

        let current = [];
        try {
            const currRes = await fetch(getFirebaseUrl('/products'));
            if (currRes.ok) {
                const currData = await currRes.json();
                if (Array.isArray(currData)) current = currData;
                else if (currData && typeof currData === 'object') current = Object.values(currData);
            }
        } catch(e) {
            current = getLocalProductsFallback();
        }

        const filtered = current.filter(p => String(p.id) !== String(idToDelete));

        try {
            const fbRes = await fetch(getFirebaseUrl('/products'), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(filtered)
            });

            if (!fbRes.ok) {
                const errText = await fbRes.text();
                console.error('[Products API] Firebase DELETE failed:', fbRes.status, errText);
                if (!secret || fbRes.status === 401 || fbRes.status === 403 || errText.includes('Permission denied')) {
                    return res.status(502).json({
                        error: 'تعذر حذف المنتج من قاعدة بيانات Firebase: مفتاح الأمان السحابي FIREBASE_AUTH_SECRET غير مضبوط في متغيرات بيئة Vercel أو تم رفض الصلاحيات (Permission Denied).'
                    });
                }
                return res.status(502).json({ error: 'فشل حذف المنتج من قاعدة بيانات Firebase' });
            }

            clearCatalogCache();

            return res.status(200).json({
                success: true,
                count: filtered.length,
                message: 'تم حذف العجلة سحابياً بنجاح'
            });

        } catch (err) {
            return res.status(500).json({ error: 'خطأ في الخادم أثناء الحذف', details: err.message });
        }
    }

    return res.status(405).json({ error: 'Method Not Allowed' });
}
