import { z } from "zod";
import { HttpError, col, escapeRegex, pageMeta, parsePagination, toObjectId } from "../lib/http.js";
import { calculateNetOrderLineRevenue, netOrderLineRevenueExpression, orderItemSubtotalExpression } from "../lib/orders.js";

const ORDER_SORTS = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    "total-desc": { total: -1 },
    "total-asc": { total: 1 },
};

export const sellerOrderQuerySchema = z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    q: z.string().trim().max(100).optional(),
    status: z.enum(["all", "pending_payment", "processing", "approved", "shipped", "delivered", "completed", "cancelled"]).optional(),
    paymentStatus: z.enum(["all", "paid", "refunded"]).optional(),
    sort: z.enum(["newest", "oldest", "total-desc", "total-asc"]).optional().default("newest"),
});

export const sellerOrderStatusSchema = z.object({
    status: z.enum(["approved", "shipped", "completed"]),
    note: z.string().trim().max(200).optional(),
});

const SELLER_FULFILLMENT_TRANSITIONS = {
    processing: ["approved"],
    approved: ["shipped"],
    shipped: ["completed"],
};

async function sellerProductIds(req) {
    const products = await col(req, "products")
        .find({ sellerId: req.user.id }, { projection: { _id: 1 } })
        .toArray();
    return products.map((product) => product._id);
}

function sellerLineFilter(userId, productIds) {
    return {
        $or: [
            { "items.sellerId": userId },
            { "items.productId": { $in: productIds } },
        ],
    };
}

function ownsSellerLine(item, userId, productIds) {
    return item.sellerId === userId || productIds.some((id) => String(id) === String(item.productId));
}

function sellerOrderView(order, userId, productIds) {
    const items = order.items.filter((item) => ownsSellerLine(item, userId, productIds));
    return {
        _id: order._id,
        orderNumber: order.orderNumber,
        customer: order.customer,
        items,
        sellerSubtotal: Math.round(calculateNetOrderLineRevenue(order, items) * 100) / 100,
        status: order.status,
        paymentStatus: order.paymentStatus,
        createdAt: order.createdAt,
    };
}

export async function getSellerOrders(req, res) {
    const query = req.valid.query;
    const { page, limit, skip } = parsePagination(query, { defaultLimit: 10, maxLimit: 50 });
    const productIds = await sellerProductIds(req);

    const filter = { legacy: { $ne: true } };
    const conditions = [
        sellerLineFilter(req.user.id, productIds),
        { paymentStatus: { $in: ["paid", "refunded"] } },
    ];
    if (query.status && query.status !== "all") filter.status = query.status;
    if (query.paymentStatus && query.paymentStatus !== "all") filter.paymentStatus = query.paymentStatus;
    if (query.q) {
        const rx = new RegExp(escapeRegex(query.q), "i");
        conditions.push({ $or: [{ orderNumber: rx }, { "customer.name": rx }, { "customer.email": rx }, { "items.title": rx }] });
    }
    filter.$and = conditions;

    const orders = col(req, "orders");
    const [items, total] = await Promise.all([
        orders
            .find(filter)
            .sort(ORDER_SORTS[query.sort])
            .skip(skip)
            .limit(limit)
            .toArray(),
        orders.countDocuments(filter),
    ]);
    const data = items.map((order) => sellerOrderView(order, req.user.id, productIds));

    res.json({ success: true, data, pagination: pageMeta(total, page, limit) });
}

export async function updateSellerOrderItemStatus(req, res) {
    const _id = toObjectId(req.params.orderId, "order ID");
    const productId = toObjectId(req.params.productId, "product ID");
    const productIds = await sellerProductIds(req);
    const ownsItem = { $or: [{ sellerId: req.user.id }, { productId: { $in: productIds } }] };
    const orders = col(req, "orders");
    const orderFilter = {
        _id,
        legacy: { $ne: true },
        paymentStatus: "paid",
        status: { $nin: ["cancelled", "delivered", "completed"] },
        items: { $elemMatch: { productId, ...ownsItem } },
    };
    const order = await orders.findOne(orderFilter);
    if (!order) throw new HttpError(404, "Order item not found");

    const matchingItems = order.items.filter(
        (item) => String(item.productId) === String(productId) && ownsSellerLine(item, req.user.id, productIds)
    );
    const currentStates = new Set(matchingItems.map((item) => item.fulfillmentStatus || "processing"));
    if (currentStates.size !== 1) throw new HttpError(409, "This product has fulfillment lines in different states.");
    const currentStatus = [...currentStates][0];
    const { status, note } = req.valid.body;
    if (!SELLER_FULFILLMENT_TRANSITIONS[currentStatus]?.includes(status)) {
        throw new HttpError(409, `Cannot move seller items from ${currentStatus} to ${status}.`);
    }

    const updated = await orders.findOneAndUpdate(
        {
            ...orderFilter,
            items: {
                $elemMatch: {
                    productId,
                    fulfillmentStatus: { $in: [currentStatus, null] },
                    ...ownsItem,
                },
            },
        },
        {
            $set: { "items.$[line].fulfillmentStatus": status, updatedAt: new Date() },
            $push: {
                timeline: {
                    status,
                    note: note || `Seller updated fulfillment for ${matchingItems[0].title} to ${status}`,
                    at: new Date(),
                },
            },
        },
        {
            arrayFilters: [
                {
                    "line.productId": productId,
                    "line.fulfillmentStatus": { $in: [currentStatus, null] },
                    $or: [{ "line.sellerId": req.user.id }, { "line.productId": { $in: productIds } }],
                },
            ],
            returnDocument: "after",
        }
    );
    if (!updated) throw new HttpError(409, "Order item status changed. Refresh and try again.");

    res.json({ success: true, message: "Seller item status updated", data: sellerOrderView(updated, req.user.id, productIds) });
}

export async function getSellerStats(req, res) {
    const productIds = await sellerProductIds(req);
    const orders = col(req, "orders");
    const sellerItems = sellerLineFilter(req.user.id, productIds);
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    since.setUTCDate(since.getUTCDate() - 29);
    const [inventory, sales, productPerformance, orderCount, paidOrders, recentOrders, byDay] = await Promise.all([
        col(req, "products").aggregate([
            { $match: { sellerId: req.user.id } },
            {
                $group: {
                    _id: null,
                    productCount: { $sum: 1 },
                    activeProducts: { $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] } },
                    lowStock: { $sum: { $cond: [{ $and: [{ $gt: ["$stock", 0] }, { $lte: ["$stock", 5] }] }, 1, 0] } },
                    outOfStock: { $sum: { $cond: [{ $eq: ["$stock", 0] }, 1, 0] } },
                },
            },
        ]).toArray(),
        orders.aggregate([
            { $match: { ...sellerItems, paymentStatus: "paid", legacy: { $ne: true } } },
            { $addFields: { orderLineSubtotal: orderItemSubtotalExpression() } },
            { $unwind: "$items" },
            { $match: sellerLineFilter(req.user.id, productIds) },
            { $addFields: { sellerLineRevenue: netOrderLineRevenueExpression() } },
            {
                $group: {
                    _id: null,
                    unitsSold: { $sum: "$items.quantity" },
                    revenue: { $sum: "$sellerLineRevenue" },
                },
            },
        ]).toArray(),
        orders.aggregate([
            { $match: { ...sellerItems, paymentStatus: "paid", legacy: { $ne: true } } },
            { $addFields: { orderLineSubtotal: orderItemSubtotalExpression() } },
            { $unwind: "$items" },
            { $match: sellerLineFilter(req.user.id, productIds) },
            { $addFields: { sellerLineRevenue: netOrderLineRevenueExpression() } },
            {
                $group: {
                    _id: "$items.productId",
                    title: { $first: "$items.title" },
                    image: { $first: "$items.image" },
                    unitsSold: { $sum: "$items.quantity" },
                    revenue: { $sum: "$sellerLineRevenue" },
                },
            },
            { $sort: { revenue: -1, unitsSold: -1 } },
            { $limit: 8 },
        ]).toArray(),
        orders.countDocuments({ ...sellerItems, paymentStatus: { $in: ["paid", "refunded"] }, legacy: { $ne: true } }),
        orders.countDocuments({ ...sellerItems, paymentStatus: "paid", legacy: { $ne: true } }),
        orders.find({ ...sellerItems, paymentStatus: { $in: ["paid", "refunded"] }, legacy: { $ne: true } })
            .sort({ createdAt: -1 })
            .limit(5)
            .project({ orderNumber: 1, customer: 1, items: 1, status: 1, paymentStatus: 1, createdAt: 1 })
            .toArray(),
        orders.aggregate([
            { $match: { ...sellerItems, paymentStatus: "paid", legacy: { $ne: true } } },
            { $addFields: { orderLineSubtotal: orderItemSubtotalExpression() } },
            { $unwind: "$items" },
            { $match: sellerLineFilter(req.user.id, productIds) },
            { $addFields: { sellerLineRevenue: netOrderLineRevenueExpression() } },
            {
                $addFields: {
                    sellerPaidAt: { $ifNull: ["$paidAt", "$createdAt"] },
                },
            },
            { $match: { sellerPaidAt: { $gte: since } } },
            {
                $group: {
                    _id: { $dateToString: { format: "%Y-%m-%d", date: "$sellerPaidAt", timezone: "UTC" } },
                    revenue: { $sum: "$sellerLineRevenue" },
                },
            },
        ]).toArray(),
    ]);

    const dayMap = new Map(byDay.map((day) => [day._id, day.revenue]));
    const revenueByDay = Array.from({ length: 30 }, (_, index) => {
        const date = new Date(since);
        date.setUTCDate(since.getUTCDate() + index);
        const key = date.toISOString().slice(0, 10);
        return { date: key, revenue: Math.round((dayMap.get(key) || 0) * 100) / 100 };
    });
    const recent = recentOrders.map((order) => {
        const items = order.items.filter((item) => ownsSellerLine(item, req.user.id, productIds));
        const sellerSubtotal = calculateNetOrderLineRevenue(order, items);
        return {
            _id: order._id,
            orderNumber: order.orderNumber,
            customer: order.customer,
            items,
            sellerSubtotal: Math.round(sellerSubtotal * 100) / 100,
            status: order.status,
            paymentStatus: order.paymentStatus,
            createdAt: order.createdAt,
        };
    });

    res.json({
        success: true,
        data: {
            productCount: inventory[0]?.productCount || 0,
            activeProducts: inventory[0]?.activeProducts || 0,
            lowStock: inventory[0]?.lowStock || 0,
            outOfStock: inventory[0]?.outOfStock || 0,
            orderCount,
            paidOrders,
            unitsSold: sales[0]?.unitsSold || 0,
            revenue: Math.round((sales[0]?.revenue || 0) * 100) / 100,
            revenueByDay,
            productPerformance: productPerformance.map((product) => ({
                ...product,
                revenue: Math.round(product.revenue * 100) / 100,
            })),
            recentOrders: recent,
        },
    });
}
