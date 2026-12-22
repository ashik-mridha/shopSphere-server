const TEXT_INDEX = { title: "text", brand: "text", tags: "text", description: "text" };

// A collection can only have one text index; older versions indexed fewer fields, so replace it when it differs.
async function ensureProductTextIndex(db) {
    const products = db.collection("products");
    try {
        await products.createIndex(TEXT_INDEX, { name: "products_text" });
    } catch (error) {
        if (![85, 86].includes(error.code)) throw error;
        const existing = (await products.indexes()).find((i) => i.key?._fts === "text");
        if (existing) await products.dropIndex(existing.name);
        await products.createIndex(TEXT_INDEX, { name: "products_text" });
    }
}

export async function ensureIndexes(db) {
    await Promise.all([
        db.collection("products").createIndex({ slug: 1 }, { unique: true, sparse: true }),
        db.collection("products").createIndex({ category: 1, price: 1 }),
        db.collection("products").createIndex({ status: 1, createdAt: -1 }),
        db.collection("products").createIndex({ sellerId: 1, status: 1, createdAt: -1 }),
        db.collection("products").createIndex({ price: 1 }),
        ensureProductTextIndex(db),
        db.collection("categories").createIndex({ slug: 1 }, { unique: true }),
        db.collection("orders").createIndex({ userId: 1, createdAt: -1 }),
        db.collection("orders").createIndex({ stripeSessionId: 1 }, { sparse: true }),
        db.collection("orders").createIndex({ orderNumber: 1 }, { unique: true, sparse: true }),
        db.collection("processed_events").createIndex({ eventId: 1 }, { unique: true }),
        db.collection("processed_events").createIndex({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 }),
        db.collection("coupons").createIndex({ code: 1 }, { unique: true }),
        db.collection("reviews").createIndex({ productId: 1, userId: 1 }, { unique: true }),
        db.collection("wishlists").createIndex({ userId: 1 }, { unique: true }),
        db.collection("addresses").createIndex({ userId: 1 }),
        db.collection("newsletter").createIndex({ email: 1 }, { unique: true }),
    ]);
}
