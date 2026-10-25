// Catalog import: seed-data/products.json + categories.json (extended JSON) -> MongoDB.
// Idempotent upsert by slug. Live shop data (stock, sold, rating, reviewCount, createdAt, _id) is never overwritten.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EJSON } from "bson";
import { productSchema } from "../controllers/productController.js";

const here = dirname(fileURLToPath(import.meta.url));
export const CATALOG_DIR = resolve(process.env.CATALOG_DIR || join(here, "..", "..", "seed-data"));

// Only written when the document is first inserted: after that the shop (orders, reviews, admin edits) owns them.
const INSERT_ONLY = ["stock", "sold", "rating", "reviewCount", "createdAt"];

export function loadCatalog(dir = CATALOG_DIR) {
    const read = (file) => EJSON.parse(readFileSync(join(dir, file), "utf8"));
    return { products: read("products.json"), categories: read("categories.json") };
}

export function validateCatalog({ products, categories }) {
    const errors = [];
    const categorySlugs = new Set(categories.map((c) => c.slug));
    const seen = new Set();

    products.forEach((p, i) => {
        const label = p.slug || `#${i}`;
        if (!p.slug) errors.push(`${label}: missing slug`);
        if (seen.has(p.slug)) errors.push(`${label}: duplicate slug`);
        seen.add(p.slug);
        if (!categorySlugs.has(p.category)) errors.push(`${label}: unknown category "${p.category}"`);
        const parsed = productSchema.safeParse(p);
        if (!parsed.success) {
            parsed.error.issues.forEach((issue) => errors.push(`${label}: ${issue.path.join(".")} ${issue.message}`));
        }
    });
    categories.forEach((c) => {
        if (!c.slug || !c.name) errors.push(`category ${c.slug || "?"}: slug and name are required`);
    });
    return errors;
}

const stable = (value) => EJSON.stringify(value, { relaxed: false });

async function upsertAll(collection, docs, { dryRun, now }) {
    const report = { inserted: [], updated: [], unchanged: [] };

    for (const doc of docs) {
        const { _id, ...rest } = doc; // eslint-disable-line no-unused-vars
        const insertOnly = Object.fromEntries(INSERT_ONLY.filter((k) => k in rest).map((k) => [k, rest[k]]));
        const set = Object.fromEntries(Object.entries(rest).filter(([k]) => !INSERT_ONLY.includes(k) && k !== "updatedAt"));
        const existing = await collection.findOne({ slug: doc.slug });

        if (!existing) {
            report.inserted.push(doc.slug);
            if (!dryRun) {
                await collection.updateOne(
                    { slug: doc.slug },
                    { $set: { ...set, updatedAt: now }, $setOnInsert: { createdAt: now, ...insertOnly } },
                    { upsert: true }
                );
            }
            continue;
        }

        const changed = Object.keys(set).filter((k) => stable(existing[k] ?? null) !== stable(set[k] ?? null));
        if (!changed.length) {
            report.unchanged.push(doc.slug);
            continue;
        }
        report.updated.push({ slug: doc.slug, fields: changed });
        if (!dryRun) await collection.updateOne({ slug: doc.slug }, { $set: { ...set, updatedAt: now } });
    }
    return report;
}

/** Products that are not part of this catalog (old dummy data, drafts, legacy single-product records). */
export async function findOutsideCatalog(db, slugs) {
    const products = db.collection("products");
    const outside = await products
        .find({
            status: { $ne: "archived" },
            $or: [{ slug: { $exists: false } }, { slug: { $nin: slugs } }, { status: "draft" }, { legacy: true }],
        })
        .project({ title: 1, slug: 1, status: 1, legacy: 1 })
        .toArray();

    const ids = outside.map((p) => p._id);
    const [orderRefs, reviewRefs] = await Promise.all([
        db.collection("orders").aggregate([{ $unwind: "$items" }, { $match: { "items.productId": { $in: ids } } }, { $group: { _id: "$items.productId" } }]).toArray(),
        db.collection("reviews").aggregate([{ $match: { productId: { $in: ids } } }, { $group: { _id: "$productId" } }]).toArray(),
    ]);
    const ordered = new Set(orderRefs.map((r) => String(r._id)));
    const reviewed = new Set(reviewRefs.map((r) => String(r._id)));

    return outside.map((p) => ({
        _id: p._id,
        title: p.title || "(untitled)",
        slug: p.slug || null,
        status: p.status || "none",
        reason: !p.slug ? "no slug (old dummy/legacy record)" : p.legacy ? "legacy" : p.status === "draft" ? "draft" : "slug not in catalog",
        referenced: ordered.has(String(p._id)) || reviewed.has(String(p._id)),
    }));
}

export async function importCatalog(db, { dryRun = false, prune = false, dir } = {}) {
    const catalog = loadCatalog(dir);
    const errors = validateCatalog(catalog);
    if (errors.length) {
        const err = new Error(`Catalog validation failed:\n  - ${errors.join("\n  - ")}`);
        err.validation = errors;
        throw err;
    }

    const now = new Date();
    const categories = await upsertAll(db.collection("categories"), catalog.categories, { dryRun, now });
    const products = await upsertAll(db.collection("products"), catalog.products, { dryRun, now });

    const outside = await findOutsideCatalog(db, catalog.products.map((p) => p.slug));
    let archived = 0;
    if (prune && !dryRun && outside.length) {
        const result = await db.collection("products").updateMany(
            { _id: { $in: outside.map((p) => p._id) } },
            { $set: { status: "archived", archivedAt: now, archivedReason: "Not part of the imported catalog" } }
        );
        archived = result.modifiedCount;
    }

    return {
        categories,
        products,
        outside,
        archived,
        wouldArchive: prune && dryRun ? outside.length : 0,
        totals: dryRun
            ? null
            : {
                categories: await db.collection("categories").countDocuments({}),
                activeProducts: await db.collection("products").countDocuments({ status: "active" }),
            },
    };
}
