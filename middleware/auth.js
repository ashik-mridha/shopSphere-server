import { ObjectId } from "mongodb";
import { auth } from "../config/auth.js";
import { HttpError } from "../lib/http.js";

function bearerToken(req) {
    const header = req.get("authorization");
    const match = typeof header === "string" && /^Bearer\s+(\S+)$/i.exec(header);
    return match?.[1] || null;
}

async function loadBearerUser(req) {
    const token = bearerToken(req);
    if (!token) return null;

    const { payload } = await auth.api.verifyJWT({ body: { token } });
    if (!payload?.sub || !payload.sid) return null;

    const id = payload.sub;
    const db = req.app.locals.db;
    const user = await db.collection("user").findOne({
        _id: ObjectId.isValid(id) ? new ObjectId(id) : id,
    });
    if (!user || user.banned) return user ? { ...user, id: String(user._id) } : null;

    const sessionId = payload.sid;
    const session = await db.collection("session").findOne({
        _id: ObjectId.isValid(sessionId) ? new ObjectId(sessionId) : sessionId,
    });
    if (!session || session.expiresAt <= new Date() || String(session.userId) !== id) return null;
    return user ? { ...user, id: String(user._id) } : null;
}

export async function optionalAuth(req, _res, next) {
    const user = await loadBearerUser(req);
    if (user && !user.banned) req.user = user;
    next();
}

export async function requireAuth(req, _res, next) {
    try {
        const user = await loadBearerUser(req);
        if (!user) return next(new HttpError(401, "Please log in with a valid access token."));
        if (user.banned) return next(new HttpError(403, "This account has been blocked."));
        req.user = {
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role || "user",
            image: user.image || null,
        };
        next();
    } catch (error) {
        next(error);
    }
}

export function requireRole(...roles) {
    return (req, res, next) => {
        requireAuth(req, res, (err) => {
            if (err) return next(err);
            if (!roles.includes(req.user.role)) {
                return next(new HttpError(403, `${roles.map((role) => role[0].toUpperCase() + role.slice(1)).join(" or ")} access required.`));
            }
            next();
        });
    };
}

export const requireAdmin = requireRole("admin");
export const requireSeller = requireRole("seller");
