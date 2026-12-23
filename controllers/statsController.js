import { col } from "../lib/http.js";
import { netOrderLineRevenueExpression, orderItemSubtotalExpression } from "../lib/orders.js";

const LIVE = { legacy: { $ne: true } }; // ignore records from the old single-product app
const PAID = { paymentStatus: "paid", ...LIVE };
const NET_TOTAL = {
    $max: [
        0,
        {
            $subtract: [
                { $ifNull: ["$total", 0] },
                { $divide: [{ $ifNull: ["$amountRefunded", 0] }, 100] },
            ],
        },
    ],
};

export async function getPublicStats(req, res) {
    const db = req.app.locals.db;
    const [products, categories, customers, reviews, ratingAgg, delivered] = await Promise.all([
        db.collection("products").countDocuments({ status: "active" }),
        db.collection("categories").countDocuments({}),
        db.collection("user").countDocuments({ role: { $in: ["customer", "user", null] } }),
        db.collection("reviews").countDocuments({ status: "approved" }),
        db.collection("reviews").aggregate([{ $match: { status: "approved" } }, { $group: { _id: null, avg: { $avg: "$rating" } } }]).toArray(),
        db.collection("orders").countDocuments({ status: "delivered", ...LIVE }),
    ]);
    res.json({
        success: true,
        data: {
            products,
            categories,
            customers,
            reviews,
            deliveredOrders: delivered,
            averageRating: ratingAgg[0] ? Math.round(ratingAgg[0].avg * 10) / 10 : 0,
        },
    });
}

export async function getCustomerStats(req, res) {
    const db = req.app.locals.db;
    const orders = db.collection("orders");
    const orderFilter = { userId: req.user.id, ...LIVE };
    const [rollup, recentOrders, paymentHistory, wishlist, addressCount, reviewCount] = await Promise.all([
        orders.aggregate([
            { $match: orderFilter },
            {
                $group: {
                    _id: null,
                    totalOrders: { $sum: 1 },
                    paidOrders: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, 1, 0] } },
                    pendingOrders: { $sum: { $cond: [{ $eq: ["$paymentStatus", "pending"] }, 1, 0] } },
                    totalSpent: {
                        $sum: {
                            $cond: [{ $eq: ["$paymentStatus", "paid"] }, NET_TOTAL, 0],
                        },
                    },
                },
            },
        ]).toArray(),
        orders.find(orderFilter)
            .sort({ createdAt: -1 })
            .limit(5)
            .project({
                orderNumber: 1,
                items: 1,
                total: 1,
                status: 1,
                paymentStatus: 1,
                createdAt: 1,
                paidAt: 1,
                refundedAt: 1,
            })
            .toArray(),
        orders.find(orderFilter)
            .sort({ createdAt: -1 })
            .limit(6)
            .project({ orderNumber: 1, total: 1, currency: 1, paymentMethod: 1, paymentStatus: 1, createdAt: 1, paidAt: 1, refundedAt: 1, amountRefunded: 1 })
            .toArray(),
        db.collection("wishlists").findOne({ userId: req.user.id }, { projection: { productIds: 1 } }),
        db.collection("addresses").countDocuments({ userId: req.user.id }),
        db.collection("reviews").countDocuments({ userId: req.user.id }),
    ]);

    const productIds = wishlist?.productIds || [];
    const wishlistCount = productIds.length
        ? await db.collection("products").countDocuments({ _id: { $in: productIds }, status: "active" })
        : 0;
    const stats = rollup[0] || { totalOrders: 0, paidOrders: 0, pendingOrders: 0, totalSpent: 0 };

    res.json({
        success: true,
        data: {
            ...stats,
            totalSpent: Math.round(stats.totalSpent * 100) / 100,
            wishlistCount,
            addressCount,
            reviewCount,
            recentOrders: recentOrders.map((order) => ({
                ...order,
                items: order.items.map(({ sellerId: _sellerId, ...item }) => item),
            })),
            paymentHistory: paymentHistory.map((payment) => ({
                ...payment,
                amountRefunded: Math.round(((payment.amountRefunded || 0) / 100) * 100) / 100,
            })),
        },
    });
}

export async function getAdminStats(req, res) {
    const orders = col(req, "orders");
    const days = 30;
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    since.setUTCDate(since.getUTCDate() - (days - 1));

    const [totals, byDay, byStatus, byCategory, topProducts, recentOrders, recentUsers, counts] = await Promise.all([
        orders.aggregate([{ $match: PAID }, { $group: { _id: null, revenue: { $sum: NET_TOTAL }, orders: { $sum: 1 } } }]).toArray(),
        orders
            .aggregate([
                { $match: { ...PAID, paidAt: { $gte: since } } },
                {
                    $group: {
                        _id: { $dateToString: { format: "%Y-%m-%d", date: "$paidAt", timezone: "UTC" } },
                        revenue: { $sum: NET_TOTAL },
                        orders: { $sum: 1 },
                    },
                },
            ])
            .toArray(),
        orders.aggregate([{ $match: LIVE }, { $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
        orders
            .aggregate([
                { $match: PAID },
                { $addFields: { orderLineSubtotal: orderItemSubtotalExpression() } },
                { $unwind: "$items" },
                { $addFields: { netLineRevenue: netOrderLineRevenueExpression() } },
                { $lookup: { from: "products", localField: "items.productId", foreignField: "_id", as: "p" } },
                { $unwind: { path: "$p", preserveNullAndEmptyArrays: true } },
                {
                    $group: {
                        _id: { $ifNull: ["$p.category", { $ifNull: ["$items.category", "other"] }] },
                        revenue: { $sum: "$netLineRevenue" },
                        units: { $sum: "$items.quantity" },
                    },
                },
                { $sort: { revenue: -1 } },
            ])
            .toArray(),
        orders
            .aggregate([
                { $match: PAID },
                { $addFields: { orderLineSubtotal: orderItemSubtotalExpression() } },
                { $unwind: "$items" },
                { $addFields: { netLineRevenue: netOrderLineRevenueExpression() } },
                {
                    $group: {
                        _id: "$items.productId",
                        title: { $first: "$items.title" },
                        image: { $first: "$items.image" },
                        units: { $sum: "$items.quantity" },
                        revenue: { $sum: "$netLineRevenue" },
                    },
                },
                { $sort: { units: -1 } },
                { $limit: 5 },
            ])
            .toArray(),
        orders.find(LIVE).sort({ createdAt: -1 }).limit(6).project({ orderNumber: 1, customer: 1, total: 1, status: 1, paymentStatus: 1, createdAt: 1 }).toArray(),
        col(req, "user")
            .find({})
            .sort({ createdAt: -1 })
            .limit(6)
            .project({ name: 1, email: 1, role: 1, image: 1, banned: 1, createdAt: 1 })
            .toArray(),
        Promise.all([
            col(req, "user").countDocuments({}),
            col(req, "user").countDocuments({ role: { $in: ["customer", "user", null] } }),
            col(req, "user").countDocuments({ role: "seller" }),
            col(req, "products").countDocuments(LIVE),
            col(req, "products").countDocuments({ stock: { $lte: 5 }, ...LIVE }),
            col(req, "messages").countDocuments({ status: "new" }),
            orders.countDocuments({ status: { $in: ["processing", "approved"] }, paymentStatus: "paid", ...LIVE }),
            col(req, "reviews").countDocuments({}),
            orders.countDocuments(LIVE),
            orders.countDocuments({ paymentStatus: { $in: ["paid", "refunded"] }, ...LIVE }),
            orders.countDocuments({ status: "pending_payment", paymentStatus: "pending", ...LIVE }),
        ]),
    ]);

    // fill missing days so the chart has a continuous x-axis
    const dayMap = new Map(byDay.map((d) => [d._id, d]));
    const series = [];
    for (let i = 0; i < days; i += 1) {
        const d = new Date(since);
        d.setUTCDate(since.getUTCDate() + i);
        const key = d.toISOString().slice(0, 10);
        const hit = dayMap.get(key);
        series.push({ date: key, revenue: hit ? Math.round(hit.revenue * 100) / 100 : 0, orders: hit?.orders || 0 });
    }

    const [users, customers, sellers, productCount, lowStock, newMessages, toFulfil, reviewCount, totalOrders, successfulPayments, pendingOrders] = counts;

    res.json({
        success: true,
        data: {
            cards: {
                revenue: Math.round((totals[0]?.revenue || 0) * 100) / 100,
                paidOrders: totals[0]?.orders || 0,
                users,
                customers,
                sellers,
                products: productCount,
                totalOrders,
                successfulPayments,
                pendingOrders,
                lowStock,
                newMessages,
                toFulfil,
                reviews: reviewCount,
            },
            revenueByDay: series,
            ordersByStatus: byStatus.map((s) => ({ status: s._id, count: s.count })),
            salesByCategory: byCategory.map((c) => ({ category: c._id, revenue: Math.round(c.revenue * 100) / 100, units: c.units })),
            topProducts,
            recentOrders,
            recentUsers: recentUsers.map((user) => ({ ...user, role: user.role || "user", banned: Boolean(user.banned) })),
        },
    });
}
