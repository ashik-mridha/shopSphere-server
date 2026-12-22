import { z } from "zod";
import { HttpError, col, escapeRegex, pageMeta, parsePagination, toObjectId, isObjectId } from "../lib/http.js";
import { patchSchema } from "../lib/zodUtils.js";

export const reviewSchema = z.object({
    rating: z.number().int().min(1).max(5),
    title: z.string().trim().max(100).optional().default(""),
    comment: z.string().trim().min(10, "Please write at least 10 characters").max(2000),
});

export const reviewUpdateSchema = patchSchema(reviewSchema).refine((review) => Object.keys(review).length > 0, {
    message: "Nothing to update",
});

export const myReviewQuerySchema = z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(30).optional(),
    sort: z.enum(["newest", "oldest", "highest", "lowest"]).optional().default("newest"),
    status: z.enum(["all", "approved", "hidden"]).optional().default("all"),
});

export const adminReviewQuerySchema = z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    q: z.string().trim().max(100).optional(),
    status: z.enum(["all", "approved", "hidden"]).optional().default("all"),
    rating: z.coerce.number().int().min(1).max(5).optional(),
    sort: z.enum(["newest", "rating"]).optional().default("newest"),
});

export const reviewListQuerySchema = z.object({
    sort: z.enum(["newest", "highest", "lowest", "helpful"]).optional().default("newest"),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(30).optional(),
});

const REVIEW_SORTS = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    highest: { rating: -1, createdAt: -1 },
    lowest: { rating: 1, createdAt: -1 },
    helpful: { helpfulCount: -1, createdAt: -1 },
};

// helpfulBy (voter ids) never leaves the server; clients get a count and their own vote state.
const publicReview = (review, viewerId) => {
    const { helpfulBy = [], ...rest } = review; // eslint-disable-line no-unused-vars
    return { ...rest, helpfulCount: review.helpfulCount || 0, viewerVoted: viewerId ? helpfulBy.includes(viewerId) : false };
};

export const reviewModerationSchema = z.object({ status: z.enum(["approved", "hidden"]) });

async function resolveProduct(req) {
    const { idOrSlug } = req.params;
    const filter = isObjectId(idOrSlug) ? { _id: toObjectId(idOrSlug) } : { slug: idOrSlug };
    const product = await col(req, "products").findOne(filter, { projection: { _id: 1, title: 1 } });
    if (!product) throw new HttpError(404, "Product not found");
    return product;
}

export async function recomputeRating(db, productId) {
    const [agg] = await db
        .collection("reviews")
        .aggregate([
            { $match: { productId, status: "approved" } },
            { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } },
        ])
        .toArray();
    await db.collection("products").updateOne(
        { _id: productId },
        { $set: { rating: agg ? Math.round(agg.avg * 10) / 10 : 0, reviewCount: agg?.count || 0 } }
    );
}

const hasPurchased = (db, userId, productId) =>
    db.collection("orders").findOne({ userId, paymentStatus: "paid", "items.productId": productId }, { projection: { _id: 1 } });

export async function getProductReviews(req, res) {
    const product = await resolveProduct(req);
    const { sort, page: qPage, limit: qLimit } = req.valid.query;
    const { page, limit, skip } = parsePagination({ page: qPage, limit: qLimit }, { defaultLimit: 6, maxLimit: 30 });
    const reviews = col(req, "reviews");
    const filter = { productId: product._id, status: "approved" };

    const [items, total, dist] = await Promise.all([
        reviews.find(filter).sort(REVIEW_SORTS[sort]).skip(skip).limit(limit).toArray(),
        reviews.countDocuments(filter),
        reviews.aggregate([{ $match: filter }, { $group: { _id: "$rating", count: { $sum: 1 } } }]).toArray(),
    ]);

    const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    dist.forEach((d) => {
        distribution[d._id] = d.count;
    });
    const count = Object.values(distribution).reduce((a, b) => a + b, 0);
    const sum = Object.entries(distribution).reduce((a, [star, n]) => a + Number(star) * n, 0);

    res.json({
        success: true,
        data: items.map((r) => publicReview(r, req.user?.id)),
        distribution,
        summary: { average: count ? Math.round((sum / count) * 10) / 10 : 0, count },
        pagination: pageMeta(total, page, limit),
    });
}

// POST /api/reviews/:id/helpful – toggles the signed-in user's helpful vote (one vote per user)
export async function toggleHelpful(req, res) {
    const _id = toObjectId(req.params.id, "review ID");
    const reviews = col(req, "reviews");
    const review = await reviews.findOne({ _id, status: "approved" });
    if (!review) throw new HttpError(404, "Review not found");
    if (review.userId === req.user.id) throw new HttpError(400, "You cannot vote on your own review.");

    const voted = (review.helpfulBy || []).includes(req.user.id);
    // Conditional updates keep the count exact even when the same user double-clicks.
    const updated = await reviews.findOneAndUpdate(
        voted ? { _id, helpfulBy: req.user.id } : { _id, helpfulBy: { $ne: req.user.id } },
        voted ? { $pull: { helpfulBy: req.user.id }, $inc: { helpfulCount: -1 } } : { $addToSet: { helpfulBy: req.user.id }, $inc: { helpfulCount: 1 } },
        { returnDocument: "after" }
    );
    const current = updated || (await reviews.findOne({ _id }));
    res.json({
        success: true,
        data: { helpfulCount: Math.max(0, current.helpfulCount || 0), viewerVoted: (current.helpfulBy || []).includes(req.user.id) },
    });
}

export async function getReviewEligibility(req, res) {
    const product = await resolveProduct(req);
    if (!req.user) return res.json({ success: true, data: { canReview: false, reason: "login" } });

    const db = req.app.locals.db;
    const existing = await db.collection("reviews").findOne({ productId: product._id, userId: req.user.id });
    if (existing) return res.json({ success: true, data: { canReview: false, reason: "already_reviewed" } });

    const purchased = await hasPurchased(db, req.user.id, product._id);
    res.json({ success: true, data: { canReview: Boolean(purchased), reason: purchased ? null : "not_purchased" } });
}

export async function createReview(req, res) {
    const product = await resolveProduct(req);
    const db = req.app.locals.db;

    if (!(await hasPurchased(db, req.user.id, product._id))) {
        throw new HttpError(403, "Only customers who bought this product can review it.");
    }

    const doc = {
        productId: product._id,
        productTitle: product.title,
        userId: req.user.id,
        userName: req.user.name,
        userImage: req.user.image,
        ...req.valid.body,
        verifiedPurchase: true,
        status: "approved",
        createdAt: new Date(),
    };

    try {
        const result = await db.collection("reviews").insertOne(doc);
        await recomputeRating(db, product._id);
        res.status(201).json({ success: true, message: "Thanks for your review!", data: { ...doc, _id: result.insertedId } });
    } catch (err) {
        if (err.code === 11000) throw new HttpError(409, "You have already reviewed this product.");
        throw err;
    }
}

export async function getMyReviews(req, res) {
    const query = req.valid.query;
    const { page, limit, skip } = parsePagination(query, { defaultLimit: 10, maxLimit: 30 });
    const filter = { userId: req.user.id };
    if (query.status !== "all") filter.status = query.status;
    const reviews = col(req, "reviews");
    const [items, total] = await Promise.all([
        reviews.find(filter).sort(REVIEW_SORTS[query.sort]).skip(skip).limit(limit).toArray(),
        reviews.countDocuments(filter),
    ]);
    res.json({
        success: true,
        data: items.map((review) => publicReview(review, req.user.id)),
        pagination: pageMeta(total, page, limit),
    });
}

export async function updateMyReview(req, res) {
    const _id = toObjectId(req.params.id, "review ID");
    const updated = await col(req, "reviews").findOneAndUpdate(
        { _id, userId: req.user.id },
        { $set: { ...req.valid.body, updatedAt: new Date() } },
        { returnDocument: "after" }
    );
    if (!updated) throw new HttpError(404, "Review not found");
    await recomputeRating(req.app.locals.db, updated.productId);
    res.json({ success: true, message: "Review updated", data: publicReview(updated, req.user.id) });
}

export async function deleteMyReview(req, res) {
    const removed = await col(req, "reviews").findOneAndDelete({
        _id: toObjectId(req.params.id, "review ID"),
        userId: req.user.id,
    });
    if (!removed) throw new HttpError(404, "Review not found");
    await recomputeRating(req.app.locals.db, removed.productId);
    res.json({ success: true, message: "Review deleted" });
}

// Homepage testimonials: best recent verified reviews
export async function getFeaturedReviews(req, res) {
    const items = await col(req, "reviews")
        .find({ status: "approved", rating: { $gte: 4 }, "comment": { $exists: true } })
        .sort({ rating: -1, createdAt: -1 })
        .limit(6)
        .toArray();
    res.json({ success: true, data: items.map((r) => publicReview(r)) });
}

// ---- admin moderation ----
export async function getAdminReviews(req, res) {
    const query = req.valid.query;
    const { page, limit, skip } = parsePagination(query, { defaultLimit: 10, maxLimit: 50 });
    const filter = {};
    if (query.status !== "all") filter.status = query.status;
    if (query.rating) filter.rating = query.rating;
    if (query.q) {
        const rx = new RegExp(escapeRegex(query.q), "i");
        filter.$or = [{ comment: rx }, { userName: rx }, { productTitle: rx }];
    }
    const reviews = col(req, "reviews");
    const sort = query.sort === "rating" ? { rating: -1, createdAt: -1 } : { createdAt: -1 };
    const [items, total] = await Promise.all([
        reviews.find(filter).sort(sort).skip(skip).limit(limit).toArray(),
        reviews.countDocuments(filter),
    ]);
    res.json({ success: true, data: items, pagination: pageMeta(total, page, limit) });
}

export async function moderateReview(req, res) {
    const _id = toObjectId(req.params.id, "review ID");
    const review = await col(req, "reviews").findOneAndUpdate(
        { _id },
        { $set: { status: req.valid.body.status } },
        { returnDocument: "after" }
    );
    if (!review) throw new HttpError(404, "Review not found");
    await recomputeRating(req.app.locals.db, review.productId);
    res.json({ success: true, message: "Review updated", data: review });
}

export async function deleteReview(req, res) {
    const _id = toObjectId(req.params.id, "review ID");
    const review = await col(req, "reviews").findOneAndDelete({ _id });
    if (!review) throw new HttpError(404, "Review not found");
    await recomputeRating(req.app.locals.db, review.productId);
    res.json({ success: true, message: "Review deleted" });
}
