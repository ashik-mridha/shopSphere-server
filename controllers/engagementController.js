import { z } from "zod";
import { patchSchema } from "../lib/zodUtils.js";
import { HttpError, col, escapeRegex, pageMeta, parsePagination, toObjectId } from "../lib/http.js";

// ---------- contact messages ----------
export const contactSchema = z.object({
    name: z.string().trim().min(2).max(100),
    email: z.string().trim().toLowerCase().email().max(200),
    subject: z.string().trim().min(3).max(150),
    message: z.string().trim().min(10).max(3000),
});

export const messageStatusSchema = z.object({ status: z.enum(["new", "read", "replied", "archived"]) });
export const messageQuerySchema = z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    q: z.string().trim().max(100).optional(),
    status: z.enum(["all", "new", "read", "replied", "archived"]).optional().default("all"),
    sort: z.enum(["newest", "oldest"]).optional().default("newest"),
});

export async function createMessage(req, res) {
    const doc = { ...req.valid.body, status: "new", createdAt: new Date() };
    await col(req, "messages").insertOne(doc);
    res.status(201).json({ success: true, message: "Thanks! Your message has been received. We usually reply within one business day." });
}

export async function getMessages(req, res) {
    const query = req.valid.query;
    const { page, limit, skip } = parsePagination(query, { defaultLimit: 10, maxLimit: 50 });
    const filter = {};
    if (query.status !== "all") filter.status = query.status;
    if (query.q) {
        const rx = new RegExp(escapeRegex(query.q), "i");
        filter.$or = [{ name: rx }, { email: rx }, { subject: rx }, { message: rx }];
    }
    const messages = col(req, "messages");
    const [items, total] = await Promise.all([
        messages.find(filter).sort({ createdAt: query.sort === "oldest" ? 1 : -1 }).skip(skip).limit(limit).toArray(),
        messages.countDocuments(filter),
    ]);
    res.json({ success: true, data: items, pagination: pageMeta(total, page, limit) });
}

export async function updateMessage(req, res) {
    const updated = await col(req, "messages").findOneAndUpdate(
        { _id: toObjectId(req.params.id, "message ID") },
        { $set: { status: req.valid.body.status, updatedAt: new Date() } },
        { returnDocument: "after" }
    );
    if (!updated) throw new HttpError(404, "Message not found");
    res.json({ success: true, message: "Message updated", data: updated });
}

export async function deleteMessage(req, res) {
    const result = await col(req, "messages").deleteOne({ _id: toObjectId(req.params.id, "message ID") });
    if (!result.deletedCount) throw new HttpError(404, "Message not found");
    res.json({ success: true, message: "Message deleted" });
}

// ---------- newsletter ----------
export const newsletterSchema = z.object({ email: z.string().trim().toLowerCase().email().max(200) });
export const newsletterQuerySchema = z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    q: z.string().trim().max(100).optional(),
    sort: z.enum(["newest", "oldest"]).optional().default("newest"),
});

export async function subscribeNewsletter(req, res) {
    const { email } = req.valid.body;
    try {
        const result = await col(req, "newsletter").updateOne(
            { email },
            { $setOnInsert: { email, createdAt: new Date() } },
            { upsert: true }
        );
        return res.status(result.upsertedCount ? 201 : 200).json({
            success: true,
            message: result.upsertedCount ? "You're subscribed. Welcome to ShopSphere!" : "This email is already subscribed.",
        });
    } catch (error) {
        if (error.code !== 11000) throw error;
        return res.status(200).json({ success: true, message: "This email is already subscribed." });
    }
}

export async function getNewsletterSubscriptions(req, res) {
    const query = req.valid.query;
    const { page, limit, skip } = parsePagination(query, { defaultLimit: 10, maxLimit: 50 });
    const filter = query.q ? { email: new RegExp(escapeRegex(query.q), "i") } : {};
    const subscriptions = col(req, "newsletter");
    const [items, total] = await Promise.all([
        subscriptions.find(filter).sort({ createdAt: query.sort === "oldest" ? 1 : -1 }).skip(skip).limit(limit).project({ email: 1, createdAt: 1 }).toArray(),
        subscriptions.countDocuments(filter),
    ]);
    res.json({ success: true, data: items, pagination: pageMeta(total, page, limit) });
}

export async function deleteNewsletterSubscription(req, res) {
    const removed = await col(req, "newsletter").deleteOne({ _id: toObjectId(req.params.id, "subscription ID") });
    if (!removed.deletedCount) throw new HttpError(404, "Newsletter subscription not found");
    res.json({ success: true, message: "Subscription removed" });
}

// ---------- faqs ----------
export async function getFaqs(req, res) {
    const items = await col(req, "faqs").find({ active: { $ne: false } }).sort({ order: 1 }).toArray();
    res.json({ success: true, data: items });
}

export const faqSchema = z.object({
    group: z.string().trim().min(2).max(60),
    question: z.string().trim().min(5).max(180),
    answer: z.string().trim().min(10).max(3000),
    order: z.number().int().min(0).default(0),
    active: z.boolean().default(true),
});

export const faqUpdateSchema = patchSchema(faqSchema).refine((faq) => Object.keys(faq).length > 0, {
    message: "Nothing to update",
});

export const faqQuerySchema = z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    q: z.string().trim().max(100).optional(),
    status: z.enum(["all", "active", "inactive"]).optional().default("all"),
    sort: z.enum(["order", "newest"]).optional().default("order"),
});

export async function getAdminFaqs(req, res) {
    const query = req.valid.query;
    const { page, limit, skip } = parsePagination(query, { defaultLimit: 10, maxLimit: 50 });
    const filter = {};
    if (query.status === "active") filter.active = { $ne: false };
    if (query.status === "inactive") filter.active = false;
    if (query.q) {
        const rx = new RegExp(escapeRegex(query.q), "i");
        filter.$or = [{ group: rx }, { question: rx }, { answer: rx }];
    }
    const faqs = col(req, "faqs");
    const [items, total] = await Promise.all([
        faqs.find(filter).sort(query.sort === "newest" ? { createdAt: -1 } : { order: 1, createdAt: 1 }).skip(skip).limit(limit).toArray(),
        faqs.countDocuments(filter),
    ]);
    res.json({ success: true, data: items, pagination: pageMeta(total, page, limit) });
}

export async function createFaq(req, res) {
    const doc = { ...req.valid.body, createdAt: new Date(), updatedAt: new Date() };
    const result = await col(req, "faqs").insertOne(doc);
    res.status(201).json({ success: true, message: "FAQ created", data: { ...doc, _id: result.insertedId } });
}

export async function updateFaq(req, res) {
    const updated = await col(req, "faqs").findOneAndUpdate(
        { _id: toObjectId(req.params.id, "FAQ ID") },
        { $set: { ...req.valid.body, updatedAt: new Date() } },
        { returnDocument: "after" }
    );
    if (!updated) throw new HttpError(404, "FAQ not found");
    res.json({ success: true, message: "FAQ updated", data: updated });
}

export async function deleteFaq(req, res) {
    const result = await col(req, "faqs").deleteOne({ _id: toObjectId(req.params.id, "FAQ ID") });
    if (!result.deletedCount) throw new HttpError(404, "FAQ not found");
    res.json({ success: true, message: "FAQ deleted" });
}
