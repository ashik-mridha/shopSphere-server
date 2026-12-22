import { z } from "zod";
import { HttpError, col, escapeRegex, isObjectId, pageMeta, parsePagination, toObjectId } from "../lib/http.js";
import { ORDER_STATUSES, ORDER_TRANSITIONS, PAYMENT_STATUSES, releaseInventory } from "../lib/orders.js";
import { getStripe, isStripeConfigured } from "../lib/stripe.js";

export const orderStatusSchema = z.object({
    status: z.enum(["approved", "shipped", "delivered", "completed"]),
    note: z.string().trim().max(200).optional(),
});

export const orderListQuerySchema = z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    q: z.string().trim().max(100).optional(),
    status: z.enum([...ORDER_STATUSES, "all"]).optional().default("all"),
    paymentStatus: z.enum([...PAYMENT_STATUSES, "all"]).optional().default("all"),
    sort: z.enum(["newest", "oldest", "total-desc", "total-asc"]).optional().default("newest"),
});

function orderLookup(idOrNumber) {
    return isObjectId(idOrNumber) ? { _id: toObjectId(idOrNumber) } : { orderNumber: String(idOrNumber).toUpperCase() };
}

function listFilter(query, base = {}) {
    const filter = { legacy: { $ne: true }, ...base };
    if (query.status !== "all") filter.status = query.status;
    if (query.paymentStatus !== "all") filter.paymentStatus = query.paymentStatus;
    if (query.q) {
        const rx = new RegExp(escapeRegex(query.q), "i");
        filter.$or = [{ orderNumber: rx }, { "customer.name": rx }, { "customer.email": rx }, { "items.title": rx }];
    }
    return filter;
}

const ORDER_SORTS = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    "total-desc": { total: -1 },
    "total-asc": { total: 1 },
};

async function paged(req, res, filter, query) {
    const { page, limit, skip } = parsePagination(query, { defaultLimit: 10, maxLimit: 50 });
    const orders = col(req, "orders");
    const [items, total] = await Promise.all([
        orders.find(filter).sort(ORDER_SORTS[query.sort]).skip(skip).limit(limit).toArray(),
        orders.countDocuments(filter),
    ]);
    const data = filter.userId ? items.map(publicCustomerOrder) : items;
    res.json({ success: true, data, pagination: pageMeta(total, page, limit) });
}

export const getMyOrders = (req, res) =>
    paged(req, res, listFilter(req.valid.query, { userId: req.user.id }), req.valid.query);
export const getAdminOrders = (req, res) =>
    paged(req, res, listFilter(req.valid.query), req.valid.query);

export function publicCustomerOrder(order) {
    const {
        stripeSessionId: _stripeSessionId,
        paymentIntentId: _paymentIntentId,
        refundId: _refundId,
        inventoryReserved: _inventoryReserved,
        reservationExpiresAt: _reservationExpiresAt,
        needsReview: _needsReview,
        paymentVerificationIssue: _paymentVerificationIssue,
        observedAmountTotal: _observedAmountTotal,
        observedCurrency: _observedCurrency,
        ...visible
    } = order;
    return {
        ...visible,
        items: (order.items || []).map(({ sellerId: _sellerId, ...item }) => item),
    };
}

export async function getOrder(req, res) {
    const order = await col(req, "orders").findOne(orderLookup(req.params.id));
    // 404 (not 403) for other people's orders so ids cannot be probed
    if (!order || (order.userId !== req.user.id && req.user.role !== "admin")) {
        throw new HttpError(404, "Order not found");
    }
    res.json({ success: true, data: req.user.role === "admin" ? order : publicCustomerOrder(order) });
}

export async function cancelMyOrder(req, res) {
    const orders = col(req, "orders");
    const existing = await orders.findOne({ ...orderLookup(req.params.id), userId: req.user.id });
    if (!existing) throw new HttpError(404, "Order not found");
    if (existing.status !== "pending_payment" || !["pending", "failed"].includes(existing.paymentStatus)) {
        throw new HttpError(409, "Only unpaid orders can be cancelled here. Contact support for paid orders.");
    }

    if (existing.stripeSessionId) {
        if (!isStripeConfigured()) throw new HttpError(503, "Payment cancellation is temporarily unavailable.");
        try {
            await getStripe().checkout.sessions.expire(existing.stripeSessionId);
        } catch (expireError) {
            let session;
            try {
                session = await getStripe().checkout.sessions.retrieve(existing.stripeSessionId);
            } catch {
                throw new HttpError(502, "We couldn’t verify whether checkout is still active. Please try again.");
            }
            if (session.status === "complete" || session.payment_status === "paid") {
                throw new HttpError(409, "This order has completed payment and can no longer be cancelled.");
            }
            if (session.status !== "expired") {
                console.error("Stripe checkout expiration failed:", expireError.message);
                throw new HttpError(502, "We couldn’t close the checkout session. Please try again.");
            }
        }
    }

    const cancelled = await orders.findOneAndUpdate(
        { _id: existing._id, status: "pending_payment", paymentStatus: { $in: ["pending", "failed"] } },
        {
            $set: { status: "cancelled", paymentStatus: "expired", inventoryReserved: false, updatedAt: new Date() },
            $push: { timeline: { status: "cancelled", note: "Cancelled by customer", at: new Date() } },
        },
        { returnDocument: "before" }
    );
    if (!cancelled) throw new HttpError(409, "This order was just paid or cancelled and can no longer be cancelled.");
    if (cancelled.inventoryReserved) await releaseInventory(req.app.locals.db, cancelled.items);
    const updated = await orders.findOne({ _id: existing._id });
    res.json({ success: true, message: "Order cancelled", data: publicCustomerOrder(updated) });
}

export async function updateOrderStatus(req, res) {
    const orders = col(req, "orders");
    const { status, note } = req.valid.body;
    const order = await orders.findOne(orderLookup(req.params.id));
    if (!order) throw new HttpError(404, "Order not found");

    if (order.paymentStatus !== "paid") {
        throw new HttpError(409, "Only paid orders can be moved forward. Wait for the payment to complete.");
    }
    if (!ORDER_TRANSITIONS[order.status]?.includes(status)) {
        throw new HttpError(409, `Cannot move an order from ${order.status} to ${status}.`);
    }

    const updated = await orders.findOneAndUpdate(
        { _id: order._id, status: order.status, paymentStatus: "paid" },
        {
            $set: {
                status,
                updatedAt: new Date(),
                ...(status === "delivered" && { deliveredAt: new Date() }),
                ...(status === "completed" && { completedAt: new Date() }),
            },
            $push: { timeline: { status, note: note || `Order marked as ${status}`, at: new Date() } },
        },
        { returnDocument: "after" }
    );
    if (!updated) throw new HttpError(409, "Order status changed. Refresh and try again.");
    res.json({ success: true, message: "Order status updated", data: updated });
}
