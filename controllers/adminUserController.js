import { z } from "zod";
import { HttpError, col, escapeRegex, pageMeta, parsePagination, toObjectId } from "../lib/http.js";

export const userUpdateSchema = z
    .object({
        role: z.enum(["user", "customer", "seller", "admin"]).optional(),
        banned: z.boolean().optional(),
        banReason: z.string().trim().max(200).optional(),
    })
    .refine((v) => v.role !== undefined || v.banned !== undefined, { message: "Nothing to update" });

export const userQuerySchema = z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    q: z.string().trim().max(100).optional(),
    role: z.enum(["all", "user", "customer", "seller", "admin"]).optional().default("all"),
    status: z.enum(["all", "active", "blocked"]).optional().default("all"),
    sort: z.enum(["newest", "oldest", "name"]).optional().default("newest"),
});

const SORTS = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    name: { name: 1 },
};

export async function getUsers(req, res) {
    const query = req.valid.query;
    const { page, limit, skip } = parsePagination(query, { defaultLimit: 10, maxLimit: 50 });
    const filter = {};

    if (["admin", "seller"].includes(query.role)) filter.role = query.role;
    if (query.role === "customer" || query.role === "user") filter.role = { $in: ["customer", "user", null] };
    if (query.status === "blocked") filter.banned = true;
    if (query.status === "active") filter.banned = { $ne: true };

    if (query.q) {
        const rx = new RegExp(escapeRegex(query.q), "i");
        filter.$or = [{ name: rx }, { email: rx }];
    }

    const users = col(req, "user");
    const [items, total] = await Promise.all([
        users
            .find(filter)
            .project({ name: 1, email: 1, role: 1, image: 1, banned: 1, banReason: 1, emailVerified: 1, createdAt: 1 })
            .sort(SORTS[query.sort])
            .skip(skip)
            .limit(limit)
            .toArray(),
        users.countDocuments(filter),
    ]);

    const ids = items.map((u) => String(u._id));
    const orderStats = await col(req, "orders")
        .aggregate([
            { $match: { userId: { $in: ids }, paymentStatus: "paid" } },
            {
                $group: {
                    _id: "$userId",
                    orders: { $sum: 1 },
                    spent: {
                        $sum: {
                            $max: [
                                0,
                                {
                                    $subtract: [
                                        "$total",
                                        { $divide: [{ $ifNull: ["$amountRefunded", 0] }, 100] },
                                    ],
                                },
                            ],
                        },
                    },
                },
            },
        ])
        .toArray();
    const statsById = new Map(orderStats.map((s) => [s._id, s]));

    res.json({
        success: true,
        data: items.map((u) => ({
            ...u,
            _id: String(u._id),
            role: u.role || "user",
            banned: Boolean(u.banned),
            orders: statsById.get(String(u._id))?.orders || 0,
            spent: Math.round((statsById.get(String(u._id))?.spent || 0) * 100) / 100,
        })),
        pagination: pageMeta(total, page, limit),
    });
}

export async function updateUser(req, res) {
    const id = toObjectId(req.params.id, "user ID");
    if (String(id) === req.user.id) {
        throw new HttpError(400, "You cannot change your own role or block yourself.");
    }

    const { role, banned, banReason } = req.valid.body;
    if (role === "admin") {
        throw new HttpError(403, "Admin roles can only be assigned through the trusted administrative setup process.");
    }

    const users = col(req, "user");
    const existing = await users.findOne({ _id: id }, { projection: { role: 1 } });
    if (!existing) throw new HttpError(404, "User not found");
    if (existing.role === "admin") {
        throw new HttpError(403, "Admin accounts cannot be modified through user management.");
    }

    const set = { updatedAt: new Date() };
    if (role) set.role = role;
    if (banned !== undefined) {
        set.banned = banned;
        set.banReason = banned ? banReason || "Blocked by an administrator" : null;
    }

    const updated = await users.findOneAndUpdate({ _id: id, role: { $ne: "admin" } }, { $set: set }, { returnDocument: "after" });
    if (!updated) throw new HttpError(409, "User account changed while you were editing it. Refresh and try again.");

    // a blocked user is signed out everywhere immediately
    if (banned) {
        await col(req, "session").deleteMany({ userId: { $in: [id, String(id)] } });
    }

    res.json({
        success: true,
        message: "User updated",
        data: { _id: String(updated._id), name: updated.name, email: updated.email, role: updated.role || "user", banned: Boolean(updated.banned) },
    });
}

