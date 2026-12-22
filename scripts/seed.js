// npm run seed  – idempotent: safe to run many times (everything is upserted by a natural key).
import { auth } from "../config/auth.js";
import { connectDB, closeDB } from "../config/database.js";
import { importCatalog, loadCatalog } from "../lib/catalog.js";

const DEMO_PASSWORD = process.env.SEED_DEMO_PASSWORD;
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD;

const coupons = [
    { code: "WELCOME10", type: "percent", value: 10, minSubtotal: 30, maxUses: 0, active: true, public: true, description: "10% off your first order over $30" },
    { code: "SAVE15", type: "fixed", value: 15, minSubtotal: 100, maxUses: 0, active: true, public: true, description: "$15 off orders over $100" },
    { code: "SUMMER25", type: "percent", value: 25, minSubtotal: 0, maxUses: 50, active: false, public: false, description: "Seasonal sale (currently paused)" },
];

const faqs = [
    ["Orders & payment", "How do I pay?", "We accept all major credit and debit cards through Stripe's secure hosted checkout. Your card details go directly to Stripe and never touch our servers."],
    ["Orders & payment", "Is my payment secure?", "Yes. Payments are processed by Stripe, which is certified to PCI Service Provider Level 1, the highest level in the payments industry."],
    ["Orders & payment", "Can I change or cancel my order?", "You can cancel an unpaid order from My Orders at any time. Once an order is paid and being prepared, please contact us as soon as possible and we will do our best to stop it."],
    ["Orders & payment", "How do coupon codes work?", "Enter your code in the cart. The discount is calculated on the server and shown before you pay. Only one coupon can be used per order."],
    ["Shipping", "How much is shipping and how long does it take?", "Standard shipping is $5.99 and free on orders of $75 or more. Orders usually arrive within 3-7 business days after payment is confirmed."],
    ["Shipping", "How can I track my order?", "Sign in and open My Orders, or visit Track Order and enter your order number. Each order shows its current status and a full timeline."],
    ["Returns", "What is your return policy?", "You can return unused items in their original packaging within 30 days of delivery for a full refund to your original payment method."],
    ["Returns", "When will I get my refund?", "Once we receive and inspect your return, refunds are issued straight away. Your bank typically shows the credit within 5-10 business days."],
    ["Account", "Do I need an account to order?", "Yes. An account lets you track orders, save addresses, keep a wishlist and leave verified reviews. You can sign up with email or Google."],
    ["Account", "Who can write a review?", "Only customers who have bought a product can review it. This keeps every review honest and marks it as a verified purchase."],
];

const customers = [
    ["Amelia Carter", "amelia.carter@shopsphere.demo"],
    ["Daniel Okafor", "daniel.okafor@shopsphere.demo"],
    ["Priya Nair", "priya.nair@shopsphere.demo"],
    ["Lucas Meyer", "lucas.meyer@shopsphere.demo"],
    ["Sofia Alvarez", "sofia.alvarez@shopsphere.demo"],
];

const reviewPool = [
    [5, "Exactly what I hoped for", "Build quality is better than I expected for the price. Arrived quickly and works perfectly out of the box."],
    [5, "Would buy again", "I have used it every day for a month and it still feels brand new. Setup took two minutes."],
    [4, "Great value", "Really solid product. Knocked one star off only because the packaging was a bit oversized."],
    [4, "Very happy", "Does what it says. Looks great, feels premium and the instructions were clear."],
    [5, "Better than the more expensive one", "I compared this with a pricier brand and honestly prefer this one. Highly recommended."],
    [3, "Good, not perfect", "Works well overall but I would have liked a little more polish on the finish. Still a fair price."],
];

const addresses = [
    ["Amelia Carter", "+1 415 555 0134", "221 Market Street", "Apt 4B", "San Francisco", "CA", "94105", "US"],
    ["Daniel Okafor", "+1 312 555 0178", "88 W Randolph Street", "", "Chicago", "IL", "60601", "US"],
    ["Priya Nair", "+1 512 555 0199", "1200 Congress Avenue", "Suite 300", "Austin", "TX", "78701", "US"],
    ["Lucas Meyer", "+1 206 555 0112", "410 Pine Street", "", "Seattle", "WA", "98101", "US"],
    ["Sofia Alvarez", "+1 305 555 0166", "75 Brickell Avenue", "Unit 12", "Miami", "FL", "33131", "US"],
    ["Demo Customer", "+1 415 555 0134", "221 Market Street", "Apt 4B", "San Francisco", "CA", "94105", "US"], // demo user (keep last)
];

async function ensureUser(db, { name, email, password, role }) {
    const users = db.collection("user");
    let user = await users.findOne({ email });
    if (!user) {
        await auth.api.signUpEmail({ body: { name, email, password } });
        user = await users.findOne({ email });
    }
    await users.updateOne({ _id: user._id }, { $set: { role, emailVerified: true, banned: false } });
    return { ...user, role };
}

async function main() {
    if (process.env.NODE_ENV === "production") {
        throw new Error("Demo seeding is disabled in production. Use catalog:import and create an admin with make-admin.");
    }
    for (const [name, password] of [["SEED_ADMIN_PASSWORD", ADMIN_PASSWORD], ["SEED_DEMO_PASSWORD", DEMO_PASSWORD]]) {
        if (!password || password.length < 12) {
            throw new Error(`${name} must be set to a unique password with at least 12 characters before running seed.`);
        }
    }
    // Load seed files only after the production guard and local password checks.
    const { products, categories } = loadCatalog();

    const db = await connectDB();
    const now = new Date();

    // ---- catalog (categories + products, idempotent, keeps stock/sold/rating) ----
    const imported = await importCatalog(db);
    console.log(`Catalog: ${imported.products.inserted.length} products inserted, ${imported.products.updated.length} updated, ${imported.products.unchanged.length} unchanged.`);

    // ---- pre-existing records from the old single-product version of the app ----
    // Not deleted (they hold real-looking customer details); just hidden from the storefront and admin order list.
    const hiddenProducts = await db.collection("products").updateMany({ slug: { $exists: false } }, { $set: { status: "draft", legacy: true } });
    const hiddenOrders = await db.collection("orders").updateMany({ orderNumber: { $exists: false } }, { $set: { legacy: true } });
    if (hiddenProducts.modifiedCount || hiddenOrders.modifiedCount) {
        console.log(`Hid ${hiddenProducts.modifiedCount} legacy products and ${hiddenOrders.modifiedCount} legacy orders (kept in the database).`);
    }

    // ---- coupons / faqs ----
    for (const c of coupons) {
        await db.collection("coupons").updateOne({ code: c.code }, { $set: c, $setOnInsert: { usedCount: 0, expiresAt: null, createdAt: now } }, { upsert: true });
    }
    for (const [i, [group, question, answer]] of faqs.entries()) {
        await db.collection("faqs").updateOne({ question }, { $set: { group, question, answer, order: i } }, { upsert: true });
    }

    // ---- demo users ----
    await ensureUser(db, { name: "ShopSphere Admin", email: "admin@shopsphere.demo", password: ADMIN_PASSWORD, role: "admin" });
    const demoUser = await ensureUser(db, { name: "Demo Customer", email: "user@shopsphere.demo", password: DEMO_PASSWORD, role: "user" });
    const buyers = [];
    for (const [name, email] of customers) buyers.push(await ensureUser(db, { name, email, password: DEMO_PASSWORD, role: "user" }));

    // ---- demo orders (so charts, verified reviews and the dashboard have real data) ----
    const dbProducts = await db.collection("products").find({ slug: { $exists: true } }).toArray();
    const bySlug = new Map(dbProducts.map((p) => [p.slug, p]));

    // demo orders keep a snapshot of the product photo: point it at the current catalog photo
    const photoById = new Map(dbProducts.map((p) => [String(p._id), p.image]));
    for (const o of await db.collection("orders").find({ seeded: true }).project({ items: 1 }).toArray()) {
        const items = o.items.map((i) => ({ ...i, image: photoById.get(String(i.productId)) || i.image }));
        await db.collection("orders").updateOne({ _id: o._id }, { $set: { items } });
    }
    const people = [...buyers, demoUser];
    const statuses = ["delivered", "delivered", "delivered", "shipped", "processing", "delivered", "processing", "delivered"];
    const orderPlan = [];
    for (let n = 0; n < 36; n += 1) {
        const person = people[n % people.length];
        const picks = [products[(n * 5) % products.length], products[(n * 7 + 3) % products.length]];
        orderPlan.push({ n, person, picks: n % 3 === 0 ? picks : [picks[0]], daysAgo: Math.floor((n * 29) / 35), status: statuses[n % statuses.length] });
    }

    for (const plan of orderPlan) {
        const orderNumber = `SEED-${String(plan.n + 1).padStart(4, "0")}`;
        const items = plan.picks.map((pick, k) => {
            const product = bySlug.get(pick.slug);
            const quantity = ((plan.n + k) % 2) + 1;
            return { productId: product._id, title: product.title, image: product.image, variant: null, unitPrice: product.price, quantity, lineTotal: Math.round(product.price * quantity * 100) / 100 };
        });
        const subtotal = Math.round(items.reduce((s, i) => s + i.lineTotal, 0) * 100) / 100;
        const shipping = subtotal >= 75 ? 0 : 5.99;
        const tax = Math.round(subtotal * 0.08 * 100) / 100;
        const paidAt = new Date(now.getTime() - plan.daysAgo * 864e5 - plan.n * 3e5);
        const addr = addresses[people.indexOf(plan.person)];
        const timeline = [
            { status: "pending_payment", note: "Order created, waiting for payment", at: new Date(paidAt.getTime() - 6e4) },
            { status: "processing", note: "Payment received", at: paidAt },
            ...(["shipped", "delivered"].includes(plan.status) ? [{ status: "shipped", note: "Order marked as shipped", at: new Date(paidAt.getTime() + 864e5) }] : []),
            ...(plan.status === "delivered" ? [{ status: "delivered", note: "Order marked as delivered", at: new Date(paidAt.getTime() + 4 * 864e5) }] : []),
        ];
        await db.collection("orders").updateOne(
            { orderNumber },
            {
                $setOnInsert: {
                    orderNumber, userId: String(plan.person._id),
                    customer: { name: plan.person.name, email: plan.person.email, phone: addr[1] },
                    items, subtotal, discount: 0, couponCode: null, shipping, tax,
                    total: Math.round((subtotal + shipping + tax) * 100) / 100, currency: "usd",
                    shippingAddress: { fullName: addr[0], phone: addr[1], line1: addr[2], line2: addr[3], city: addr[4], state: addr[5], postalCode: addr[6], country: addr[7] },
                    paymentMethod: "stripe", paymentStatus: "paid", status: plan.status,
                    seeded: true, paymentIntentId: `pi_seed_${orderNumber}`,
                    estimatedDelivery: { from: new Date(paidAt.getTime() + 3 * 864e5), to: new Date(paidAt.getTime() + 7 * 864e5) },
                    timeline, paidAt, createdAt: new Date(paidAt.getTime() - 6e4), updatedAt: paidAt,
                },
            },
            { upsert: true }
        );
    }

    // ---- addresses for the demo customer ----
    await db.collection("addresses").updateOne(
        { userId: String(demoUser._id), line1: "221 Market Street" },
        { $setOnInsert: { userId: String(demoUser._id), label: "Home", fullName: "Demo Customer", phone: "+1 415 555 0134", line1: "221 Market Street", line2: "Apt 4B", city: "San Francisco", state: "CA", postalCode: "94105", country: "US", isDefault: true, createdAt: now } },
        { upsert: true }
    );

    // ---- reviews: only from customers who really have a (seed) paid order for that product ----
    const paidOrders = await db.collection("orders").find({ seeded: true }).toArray();
    let r = 0;
    for (const order of paidOrders) {
        for (const item of order.items) {
            const person = people.find((p) => String(p._id) === order.userId);
            const [rating, title, comment] = reviewPool[r % reviewPool.length];
            r += 1;
            if (r % 3 === 0) continue; // not every purchase gets a review
            await db.collection("reviews").updateOne(
                { productId: item.productId, userId: order.userId },
                { $setOnInsert: { productId: item.productId, productTitle: item.title, userId: order.userId, userName: person.name, userImage: null, rating, title, comment, verifiedPurchase: true, status: "hidden", hiddenReason: "demo/seeded review", createdAt: new Date(order.paidAt.getTime() + 6 * 864e5) } },
                { upsert: true }
            );
        }
    }

    // ---- derived counters ----
    for (const p of dbProducts) {
        const [agg] = await db.collection("reviews").aggregate([{ $match: { productId: p._id, status: "approved" } }, { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } }]).toArray();
        const sold = await db.collection("orders").aggregate([{ $match: { seeded: true } }, { $unwind: "$items" }, { $match: { "items.productId": p._id } }, { $group: { _id: null, qty: { $sum: "$items.quantity" } } }]).toArray();
        await db.collection("products").updateOne(
            { _id: p._id },
            { $set: { rating: agg ? Math.round(agg.avg * 10) / 10 : 0, reviewCount: agg?.count || 0, sold: Math.max(p.sold || 0, sold[0]?.qty || 0) } }
        );
    }

    console.log(`Seed complete: ${categories.length} categories, ${products.length} products, ${coupons.length} coupons, ${faqs.length} FAQs, ${orderPlan.length} demo orders.`);
    console.log("Demo admin : admin@shopsphere.demo  (password from SEED_ADMIN_PASSWORD)");
    console.log("Demo user  : user@shopsphere.demo   (password from SEED_DEMO_PASSWORD)");
    await closeDB();
}

main().catch(async (err) => {
    console.error("Seed failed:", err);
    await closeDB().catch(() => {});
    process.exit(1);
});
