import { mongoClient } from "./auth.js";
import { env } from "./env.js";
import { ensureIndexes } from "../lib/indexes.js";

export async function connectDB({ indexes = true } = {}) {
    await mongoClient.connect();

    const db = mongoClient.db(env.dbName);
    await db.command({ ping: 1 });
    if (indexes) await ensureIndexes(db);

    return db;
}

export async function closeDB() {
    await mongoClient.close();
}
