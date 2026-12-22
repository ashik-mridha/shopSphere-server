import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { HttpError } from "./http.js";

export const ORDER_STATUSES = ["pending_payment", "processing", "approved", "shipped", "delivered", "completed", "cancelled"];
export const PAYMENT_STATUSES = ["pending", "paid", "failed", "expired", "refunded"];
export const ORDER_TRANSITIONS = {
    processing: ["approved", "shipped"],
    approved: ["shipped"],
    shipped: ["delivered", "completed"],
    delivered: ["completed"],
};

export function orderItemSubtotalExpression() {
    return {
        $sum: {
            $map: {
                input: "$items",
                as: "line",
                in: { $ifNull: ["$$line.lineTotal", { $multiply: ["$$line.unitPrice", "$$line.quantity"] }] },
            },
        },
    };
}

export function netOrderLineRevenueExpression(itemPath = "$items") {
    const lineTotal = { $ifNull: [`${itemPath}.lineTotal`, { $multiply: [`${itemPath}.unitPrice`, `${itemPath}.quantity`] }] };
    const allocatedDeduction = {
        $multiply: [
            { $add: [{ $ifNull: ["$discount", 0] }, { $divide: [{ $ifNull: ["$amountRefunded", 0] }, 100] }] },
            { $cond: [{ $gt: ["$orderLineSubtotal", 0] }, { $divide: [lineTotal, "$orderLineSubtotal"] }, 0] },
        ],
    };
    return { $max: [0, { $subtract: [lineTotal, allocatedDeduction] }] };
}

export function calculateNetOrderLineRevenue(order, items) {
    const lineTotal = (item) => Number(item.lineTotal ?? item.unitPrice * item.quantity) || 0;
    const orderLineTotal = order.items.reduce((total, item) => total + lineTotal(item), 0);
    const selectedLineTotal = items.reduce((total, item) => total + lineTotal(item), 0);
    if (!orderLineTotal || !selectedLineTotal) return 0;

    const deduction = (Number(order.discount) || 0) + (Number(order.amountRefunded) || 0) / 100;
    return Math.max(0, selectedLineTotal - deduction * (selectedLineTotal / orderLineTotal));
}

export function generateOrderNumber() {
    return `SS-${randomBytes(4).toString("hex").toUpperCase()}`;
}

function addBusinessDays(date, days) {
    const d = new Date(date);
    let added = 0;
    while (added < days) {
        d.setDate(d.getDate() + 1);
        if (d.getDay() !== 0 && d.getDay() !== 6) added += 1;
    }
    return d;
}

export function estimateDelivery(from = new Date()) {
    return { from: addBusinessDays(from, 3), to: addBusinessDays(from, 7) };
}

const timelineEntry = (status, note) => ({ status, note, at: new Date() });

export async function reserveInventory(db, items) {
    const products = db.collection("products");
    const reserved = [];
    try {
        for (const item of items) {
            const _id = typeof item.productId === "string" ? new ObjectId(item.productId) : item.productId;
            const result = await products.updateOne(
                { _id, status: "active", stock: { $gte: item.quantity } },
                { $inc: { stock: -item.quantity, reservedStock: item.quantity }, $set: { updatedAt: new Date() } }
            );
            if (!result.modifiedCount) {
                throw new HttpError(409, `Stock changed while checking out "${item.title}". Please review your cart.`);
            }
            reserved.push({ _id, quantity: item.quantity });
        }
    } catch (error) {
        const rollbackErrors = [];
        for (const item of reserved) {
            try {
                await products.updateOne(
                    { _id: item._id },
                    [
                        {
                            $set: {
                                stock: { $add: [{ $ifNull: ["$stock", 0] }, item.quantity] },
                                reservedStock: { $max: [0, { $subtract: [{ $ifNull: ["$reservedStock", 0] }, item.quantity] }] },
                                updatedAt: new Date(),
                            },
                        },
                    ]
                );
            } catch (rollbackError) {
                rollbackErrors.push(rollbackError);
            }
        }
        if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "Inventory reservation failed and rollback was incomplete.");
        throw error;
    }
}

export async function releaseInventory(db, items) {
    const products = db.collection("products");
    for (const item of items) {
        const _id = typeof item.productId === "string" ? new ObjectId(item.productId) : item.productId;
        await products.updateOne(
            { _id },
            [
                {
                    $set: {
                        stock: { $add: [{ $ifNull: ["$stock", 0] }, item.quantity] },
                        reservedStock: { $max: [0, { $subtract: [{ $ifNull: ["$reservedStock", 0] }, item.quantity] }] },
                        updatedAt: new Date(),
                    },
                },
            ]
        );
    }
}

/**
 * Marks an order paid exactly once. Safe to call from the webhook AND from the
 * session-verify endpoint, and safe to call repeatedly for the same Stripe event.
 */
export async function fulfillOrder(
    db,
    orderId,
    { paymentIntentId, amountTotal, currency, stripeSessionId, userId, clientReferenceId, mode } = {}
) {
    const orders = db.collection("orders");
    const _id = typeof orderId === "string" ? new ObjectId(orderId) : orderId;

    const order = await orders.findOne({ _id });
    if (!order) return { order: null, changed: false };

    const verificationIssues = [];
    if (!stripeSessionId || order.stripeSessionId !== stripeSessionId) verificationIssues.push("Stripe session does not match the order.");
    if (!userId || order.userId !== userId) verificationIssues.push("Stripe customer does not match the order.");
    if (clientReferenceId !== String(_id)) verificationIssues.push("Stripe order reference does not match.");
    if (mode !== "payment") verificationIssues.push("Stripe session is not a payment session.");
    if (!Number.isInteger(amountTotal) || amountTotal !== Math.round(order.total * 100)) {
        verificationIssues.push("Stripe amount does not match the order total.");
    }
    if (typeof currency !== "string" || currency.toLowerCase() !== String(order.currency).toLowerCase()) {
        verificationIssues.push("Stripe currency does not match the order.");
    }

    if (verificationIssues.length) {
        await orders.updateOne(
            { _id, paymentStatus: { $in: ["pending", "failed"] } },
            {
                $set: {
                    needsReview: true,
                    paymentVerificationIssue: verificationIssues,
                    observedAmountTotal: amountTotal,
                    observedCurrency: currency,
                    ...(paymentIntentId && { paymentIntentId }),
                    updatedAt: new Date(),
                },
                $push: { timeline: timelineEntry("pending_payment", "Stripe payment requires manual verification") },
            }
        );
        return { order: await orders.findOne({ _id }), changed: false, needsReview: true };
    }

    const inventoryReserved = order.inventoryReserved === true;

    const updated = await orders.findOneAndUpdate(
        { _id, paymentStatus: { $in: ["pending", "failed"] } },
        {
            $set: {
                paymentStatus: "paid",
                status: "processing",
                inventoryReserved: false,
                paidAt: new Date(),
                updatedAt: new Date(),
                estimatedDelivery: estimateDelivery(),
                ...(paymentIntentId && { paymentIntentId }),
                "items.$[].fulfillmentStatus": "processing",
            },
            $unset: { needsReview: "", paymentVerificationIssue: "" },
            $push: { timeline: timelineEntry("processing", "Payment received") },
        },
        { returnDocument: "after" }
    );

    // Another call already completed this order (duplicate event / verify + webhook race).
    if (!updated) return { order: await orders.findOne({ _id }), changed: false };

    const products = db.collection("products");
    let stockIssue = false;
    for (const item of updated.items) {
        if (inventoryReserved) {
            const result = await products.updateOne(
                { _id: item.productId },
                [
                    {
                        $set: {
                            reservedStock: { $max: [0, { $subtract: [{ $ifNull: ["$reservedStock", 0] }, item.quantity] }] },
                            sold: { $add: [{ $ifNull: ["$sold", 0] }, item.quantity] },
                            updatedAt: new Date(),
                        },
                    },
                ]
            );
            if (!result.matchedCount) stockIssue = true;
        } else {
            const before = await products.findOneAndUpdate(
                { _id: item.productId },
                [
                    {
                        $set: {
                            stock: { $max: [0, { $subtract: [{ $ifNull: ["$stock", 0] }, item.quantity] }] },
                            sold: { $add: [{ $ifNull: ["$sold", 0] }, item.quantity] },
                        },
                    },
                ],
                { returnDocument: "before", projection: { stock: 1 } }
            );
            if (!before || (before.stock ?? 0) < item.quantity) stockIssue = true;
        }
    }

    if (stockIssue) await orders.updateOne({ _id }, { $set: { stockIssue: true } });

    if (updated.couponCode) {
        await db.collection("coupons").updateOne({ code: updated.couponCode }, { $inc: { usedCount: 1 } });
    }

    return { order: { ...updated, ...(stockIssue && { stockIssue }) }, changed: true };
}

export async function markExpired(db, orderId) {
    const _id = new ObjectId(orderId);
    const order = await db.collection("orders").findOneAndUpdate(
        { _id, paymentStatus: { $in: ["pending", "failed"] } },
        {
            $set: { paymentStatus: "expired", status: "cancelled", inventoryReserved: false, updatedAt: new Date() },
            $push: { timeline: timelineEntry("cancelled", "Checkout session expired") },
        },
        { returnDocument: "before" }
    );
    if (order?.inventoryReserved) await releaseInventory(db, order.items);
    return order;
}

export async function markPaymentFailed(db, filter, note = "Payment failed") {
    return db.collection("orders").updateOne(
        { ...filter, paymentStatus: "pending" },
        {
            $set: { paymentStatus: "failed", updatedAt: new Date() },
            $push: { timeline: timelineEntry("pending_payment", note) },
        }
    );
}

/** Idempotent: only the call that flips payment status to refunded restores stock. */
export async function markRefunded(db, filter, { refundId, note = "Payment refunded", allowNeedsReview = false } = {}) {
    const orders = db.collection("orders");
    const eligibleStatus = allowNeedsReview
        ? { $or: [{ paymentStatus: "paid" }, { paymentStatus: "pending", needsReview: true }] }
        : { paymentStatus: "paid" };
    const prior = await orders.findOne({ ...filter, ...eligibleStatus });
    const updated = await orders.findOneAndUpdate(
        { ...filter, ...eligibleStatus },
        {
            $set: {
                paymentStatus: "refunded",
                status: "cancelled",
                inventoryReserved: false,
                refundedAt: new Date(),
                updatedAt: new Date(),
                ...(refundId && { refundId }),
            },
            $push: { timeline: timelineEntry("cancelled", note) },
        },
        { returnDocument: "after" }
    );

    if (updated) {
        if (prior?.inventoryReserved) {
            await releaseInventory(db, updated.items);
        } else {
            const products = db.collection("products");
            for (const item of updated.items) {
                await products.updateOne({ _id: item.productId }, { $inc: { stock: item.quantity, sold: -item.quantity } });
            }
        }
    }
    return updated;
}
