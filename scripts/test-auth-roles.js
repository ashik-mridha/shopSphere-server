import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { ObjectId } from "mongodb";
import app, { initializeRoutes } from "../app.js";
import { auth } from "../config/auth.js";
import { env } from "../config/env.js";
import { connectDB, closeDB } from "../config/database.js";

let apiBase = (process.env.API_BASE_URL || `http://127.0.0.1:${env.port}`).replace(/\/+$/, "");
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const password = `Phase1-${randomUUID()}!`;
const emails = ["admin", "seller", "other", "selfadmin", "protectedadmin"].map((name) => `phase1-${name}-${suffix}@shopsphere.test`);
const orderPrefix = `PHASE1-${suffix}-`;
let db;
let server;
let categoryId;
let missingRoleEmail;
let faqQuestion;
let newsletterEmail;
let couponCode;
let messageId;

function cookieHeader(response) {
    return response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
}

async function request(path, { method = "GET", body, token, cookie } = {}) {
    const response = await fetch(`${apiBase}/api${path}`, {
        method,
        headers: {
            Accept: "application/json",
            Origin: env.clientUrl,
            ...(body !== undefined && { "Content-Type": "application/json" }),
            ...(token && { Authorization: `Bearer ${token}` }),
            ...(cookie && { Cookie: cookie }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let data;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        data = text;
    }
    return { status: response.status, data, cookie: cookieHeader(response) };
}

async function register(email, accountType = "customer") {
    const response = await request("/auth/sign-up/email", {
        method: "POST",
        body: { name: `Phase 1 ${email.split("-")[1]}`, email, password, accountType },
    });
    assert.ok(response.status < 300, `Registration failed (${response.status}): ${response.data?.message || "unknown error"}`);
    const user = response.data?.user || response.data?.data?.user;
    assert.ok(user?.id, "Registration response did not include the account ID.");
    assert.equal(user.role, accountType, "Registration response did not include the selected role.");
    assert.ok(response.cookie, "Registration did not issue an authentication cookie.");
    return { id: user.id, cookie: response.cookie };
}

async function login(email) {
    const response = await request("/auth/sign-in/email", {
        method: "POST",
        body: { email, password },
    });
    assert.ok(response.status < 300, `Login failed (${response.status}): ${response.data?.message || "unknown error"}`);
    const cookie = response.cookie;
    assert.ok(cookie, "Login did not issue an authentication cookie.");
    const tokenResponse = await request("/auth/token", { cookie });
    assert.equal(tokenResponse.status, 200, "Authenticated token endpoint should return success.");
    assert.ok(tokenResponse.data?.token, "JWT issuance returned no token.");
    return tokenResponse.data.token;
}

async function expectStatus(path, status, options) {
    const response = await request(path, options);
    assert.equal(response.status, status, `${options?.method || "GET"} ${path}: expected ${status}, received ${response.status}`);
    return response;
}

async function main() {
    db = await connectDB();
    if (!process.env.API_BASE_URL) {
        initializeRoutes(db);
        server = app.listen(0);
        await once(server, "listening");
        apiBase = `http://127.0.0.1:${server.address().port}`;
    }
    missingRoleEmail = `phase1-missing-role-${suffix}@shopsphere.test`;
    await expectStatus("/auth/sign-up/email", 400, {
        method: "POST",
        body: { name: "Missing account type", email: missingRoleEmail, password },
    });
    assert.equal(await db.collection("user").findOne({ email: missingRoleEmail }), null, "Signup without an account type must not create a user.");
    await expectStatus("/auth/sign-in/social", 400, {
        method: "POST",
        body: { provider: "google", additionalData: { registrationRole: "admin" } },
    });
    const [adminAccount, sellerAccount, otherAccount] = await Promise.all([
        register(emails[0]),
        register(emails[1]),
        register(emails[2], "seller"),
    ]);
    assert.equal((await db.collection("user").findOne({ email: emails[0] }))?.role, "customer", "Customer registration must persist the customer role.");
    assert.equal((await db.collection("user").findOne({ email: emails[2] }))?.role, "seller", "Seller registration must persist the seller role.");
    const selfAdminAttempt = await request("/auth/sign-up/email", {
        method: "POST",
        body: { name: "Phase 1 Self Admin", email: emails[3], password, accountType: "customer", role: "admin" },
    });
    assert.equal(selfAdminAttempt.status, 400, "Public signup must reject a directly submitted role.");
    await register(emails[3]);
    const selfAdminRecord = await db.collection("user").findOne({ email: emails[3] });
    assert.notEqual(selfAdminRecord?.role, "admin", "Public signup must not allow a user to assign the admin role.");
    const protectedAdminAccount = await register(emails[4]);

    await db.collection("user").updateOne({ email: emails[0] }, { $set: { role: "admin" } });
    await db.collection("user").updateOne({ email: emails[4] }, { $set: { role: "admin" } });
    const adminToken = await login(emails[0]);
    const adminAuthSession = await request("/auth/sign-in/email", {
        method: "POST",
        body: { email: emails[0], password },
    });
    assert.ok(adminAuthSession.cookie);
    await expectStatus("/auth/admin/set-role", 403, {
        method: "POST",
        cookie: adminAuthSession.cookie,
        body: { userId: selfAdminRecord._id.toString(), role: "admin" },
    });
    await expectStatus("/auth/admin/update-user", 403, {
        method: "POST",
        cookie: adminAuthSession.cookie,
        body: { userId: selfAdminRecord._id.toString(), data: { role: "admin" } },
    });
    let sellerToken = await login(emails[1]);
    const selectedSellerToken = await login(emails[2]);
    const customerToken = await login(emails[3]);
    assert.equal(JSON.parse(Buffer.from(customerToken.split(".")[1], "base64url").toString("utf8")).role, "customer");
    assert.equal(JSON.parse(Buffer.from(selectedSellerToken.split(".")[1], "base64url").toString("utf8")).role, "seller");
    assert.equal(JSON.parse(Buffer.from(adminToken.split(".")[1], "base64url").toString("utf8")).role, "admin");

    await expectStatus("/orders", 401);
    await expectStatus("/orders", 401, { token: "not.a.jwt" });
    await expectStatus("/admin/stats", 200, { token: adminToken });
    await expectStatus("/admin/users?role=invalid", 400, { token: adminToken });
    const sellerRoleFilter = await request("/admin/users?role=seller&limit=50", { token: adminToken });
    assert.equal(sellerRoleFilter.status, 200, "Admin user role filtering should succeed.");
    assert.ok(sellerRoleFilter.data.data.every((user) => user.role === "seller"), "Admin user role filtering should be applied on the server.");
    await expectStatus("/admin/stats", 403, { token: sellerToken });
    await expectStatus("/seller/stats", 200, { token: selectedSellerToken });
    await expectStatus("/admin/users", 403, { token: customerToken });
    await expectStatus("/seller/stats", 403, { token: sellerToken });
    await expectStatus("/seller/stats", 403, { token: customerToken });
    await expectStatus("/admin/stats", 403, { token: customerToken });
    await expectStatus("/orders", 200, { token: sellerToken });

    const jwtPayload = JSON.parse(Buffer.from(customerToken.split(".")[1], "base64url").toString("utf8"));
    assert.ok(jwtPayload.exp > Math.floor(Date.now() / 1000), "Access JWTs must expire in the future.");
    assert.ok(jwtPayload.exp - jwtPayload.iat <= 15 * 60, "Access JWTs must remain short-lived.");
    const customerSessionRecord = await db.collection("session").findOne({
        userId: { $in: [selfAdminRecord._id, selfAdminRecord._id.toString()] },
    });
    assert.ok(customerSessionRecord, "The customer session should exist for JWT verification.");
    const expiredTokenResponse = await auth.api.signJWT({
        body: {
            payload: {
                sub: selfAdminRecord._id.toString(),
                sid: String(customerSessionRecord._id),
                exp: Math.floor(Date.now() / 1000) - 60,
            },
        },
    });
    await expectStatus("/orders", 401, { token: expiredTokenResponse.token });
    const unboundTokenResponse = await auth.api.signJWT({
        body: { payload: { sub: selfAdminRecord._id.toString(), exp: Math.floor(Date.now() / 1000) + 60 } },
    });
    await expectStatus("/orders", 401, { token: unboundTokenResponse.token });

    const logoutLogin = await request("/auth/sign-in/email", {
        method: "POST",
        body: { email: emails[3], password },
    });
    const logoutToken = await request("/auth/token", { cookie: logoutLogin.cookie });
    assert.equal(logoutToken.status, 200);
    const signedOut = await request("/auth/sign-out", { method: "POST", cookie: logoutLogin.cookie });
    assert.ok(signedOut.status < 300, "Better Auth should sign the user out.");
    await expectStatus("/orders", 401, { token: logoutToken.data.token });

    const promoteSeller = await request(`/admin/users/${sellerAccount.id}`, {
        method: "PATCH",
        token: adminToken,
        body: { role: "seller" },
    });
    assert.equal(promoteSeller.status, 200, "Admin should be able to assign the seller role.");
    await expectStatus("/seller/stats", 200, { token: sellerToken });
    await expectStatus("/admin/stats", 403, { token: sellerToken });
    const promotedSellerFilter = await request("/admin/users?role=seller&limit=50", { token: adminToken });
    assert.ok(promotedSellerFilter.data.data.some((user) => user._id === sellerAccount.id), "Promoted sellers should appear in the server-side seller filter.");

    const selfAdminRoleChange = await request(`/admin/users/${otherAccount.id}`, {
        method: "PATCH",
        token: sellerToken,
        body: { role: "admin" },
    });
    assert.equal(selfAdminRoleChange.status, 403, "Sellers must not be able to change user roles.");
    await expectStatus(`/admin/users/${otherAccount.id}`, 403, {
        method: "PATCH",
        token: adminToken,
        body: { role: "admin" },
    });
    await expectStatus(`/admin/users/${protectedAdminAccount.id}`, 403, {
        method: "PATCH",
        token: adminToken,
        body: { role: "seller" },
    });
    assert.notEqual((await db.collection("user").findOne({ email: emails[2] }))?.role, "admin");

    await expectStatus("/admin/categories", 403, {
        method: "POST",
        token: sellerToken,
        body: { name: `phase1-${suffix}` },
    });
    const createdCategory = await request("/admin/categories", {
        method: "POST",
        token: adminToken,
        body: { name: `phase1-${suffix}`, description: "Temporary category CRUD test." },
    });
    assert.equal(createdCategory.status, 201);
    categoryId = createdCategory.data.data._id;
    assert.ok((await request("/categories")).data.data.some((category) => category._id === categoryId));
    const updatedCategory = await request(`/admin/categories/${categoryId}`, {
        method: "PATCH",
        token: adminToken,
        body: { description: "Updated temporary category." },
    });
    assert.equal(updatedCategory.status, 200);

    const sellerProduct = await request("/seller/products", {
        method: "POST",
        token: sellerToken,
        body: {
            title: `Phase 1 Product ${suffix}`,
            description: "Temporary seller-scoped authorization test product.",
            price: 12.5,
            category: `phase1-${suffix}`,
            image: "https://example.com/phase1-test.jpg",
            stock: 6,
            sellerId: otherAccount.id,
        },
    });
    assert.equal(sellerProduct.status, 201, "Seller should be able to create a product.");
    const sellerProductId = sellerProduct.data?.data?._id;
    assert.ok(sellerProductId, "Seller product creation returned no product.");
    assert.equal(sellerProduct.data.data.sellerId, sellerAccount.id, "Created product should be linked to its seller.");
    const publicProducts = await request(
        `/products?q=${encodeURIComponent(`Phase 1 Product ${suffix}`)}&category=${encodeURIComponent(`phase1-${suffix}`)}&sort=price-asc&page=1&limit=10`
    );
    assert.equal(publicProducts.status, 200);
    assert.equal(publicProducts.data.pagination.total, 1);
    assert.equal("sellerId" in publicProducts.data.data[0], false);
    assert.equal("reservedStock" in publicProducts.data.data[0], false);
    const publicProduct = await request(`/products/${sellerProduct.data.data.slug}`);
    assert.equal(publicProduct.status, 200);
    assert.equal("sellerId" in publicProduct.data.data, false);
    assert.equal((await request("/products/meta/filters")).status, 200);
    {
        const stripeSecretKey = env.stripeSecretKey;
        env.stripeSecretKey = "";
        try {
            const orderCountBefore = await db.collection("orders").countDocuments({ userId: sellerAccount.id });
            const stockBefore = await db.collection("products").findOne({ _id: new ObjectId(sellerProductId) });
            await expectStatus("/payments/create-checkout-session", 503, {
                method: "POST",
                token: sellerToken,
                body: {
                    items: [{ productId: sellerProductId, quantity: 1 }],
                    shippingAddress: {
                        fullName: "Test Customer",
                        phone: "+12025550123",
                        line1: "123 Test Street",
                        city: "Test City",
                        state: "CA",
                        postalCode: "90210",
                        country: "US",
                    },
                },
            });
            assert.equal(
                await db.collection("orders").countDocuments({ userId: sellerAccount.id }),
                orderCountBefore,
                "Checkout without Stripe credentials must not create an order."
            );
            assert.equal(
                (await db.collection("products").findOne({ _id: new ObjectId(sellerProductId) })).stock,
                stockBefore.stock,
                "Checkout without Stripe credentials must not reserve inventory."
            );
            console.log("PASS: checkout without Stripe credentials returns 503 without creating an order or reserving stock");
        } finally {
            env.stripeSecretKey = stripeSecretKey;
        }
    }
    const publicQuote = await request("/cart/quote", {
        method: "POST",
        body: { items: [{ productId: sellerProductId, quantity: 1 }] },
    });
    assert.equal(publicQuote.status, 200, "Public cart quote should still work for seller products.");
    assert.equal("sellerId" in publicQuote.data.data.lines[0], false, "Public quote must not expose internal seller ownership.");

    const createSellerProduct = async (title, options = {}) => request("/seller/products", {
        method: "POST",
        token: sellerToken,
        body: {
            title,
            description: "Temporary seller product management test product.",
            price: 8,
            category: `phase1-${suffix}`,
            image: "https://example.com/phase1-test-extra.jpg",
            stock: 4,
            ...options,
        },
    });
    const draftProduct = await createSellerProduct(`Phase 1 Product ${suffix} Draft`, { status: "draft" });
    const activeProduct = await createSellerProduct(`Phase 1 Product ${suffix} Active`);
    assert.equal(draftProduct.status, 201);
    assert.equal(activeProduct.status, 201);

    const paginatedSearch = await request(
        `/seller/products?q=${encodeURIComponent(`Phase 1 Product ${suffix}`)}&status=all&page=1&limit=1&sort=title`,
        { token: sellerToken }
    );
    assert.equal(paginatedSearch.status, 200, "Seller product search should succeed.");
    assert.equal(paginatedSearch.data.pagination.total, 3, "Seller product search should be filtered on the server.");
    assert.equal(paginatedSearch.data.pagination.pages, 3, "Seller product pagination should use the server page size.");
    assert.equal(paginatedSearch.data.data.length, 1, "Seller product listing should return one requested page.");
    const draftFilter = await request(`/seller/products?q=${encodeURIComponent(`Phase 1 Product ${suffix}`)}&status=draft`, {
        token: sellerToken,
    });
    assert.equal(draftFilter.data.pagination.total, 1, "Seller product status filtering should be applied on the server.");
    await expectStatus("/seller/products?limit=101", 400, { token: sellerToken });

    await request(`/admin/users/${otherAccount.id}`, {
        method: "PATCH",
        token: adminToken,
        body: { role: "seller" },
    }).then((response) => assert.equal(response.status, 200, "Admin should assign a second seller."));
    const otherToken = await login(emails[2]);
    const otherProduct = await request("/seller/products", {
        method: "POST",
        token: otherToken,
        body: {
            title: `Phase 1 Other Product ${suffix}`,
            description: "Temporary second-seller authorization test product.",
            price: 7,
            category: `phase1-${suffix}`,
            image: "https://example.com/phase1-other.jpg",
            stock: 2,
        },
    });
    assert.equal(otherProduct.status, 201, "Second seller should be able to create a product.");
    await expectStatus(`/seller/products/${sellerProductId}`, 404, {
        method: "PATCH",
        token: otherToken,
        body: { stock: 3 },
    });
    await expectStatus(`/seller/products/${sellerProductId}`, 404, {
        method: "DELETE",
        token: otherToken,
    });

    const updateOwnProduct = await request(`/seller/products/${sellerProductId}`, {
        method: "PATCH",
        token: sellerToken,
        body: { stock: 0, status: "draft", sellerId: otherAccount.id },
    });
    assert.equal(updateOwnProduct.status, 200, "Seller should be able to update their own stock and availability.");
    assert.equal(updateOwnProduct.data.data.stock, 0, "Seller stock changes should persist.");
    assert.equal(updateOwnProduct.data.data.status, "draft", "Seller availability changes should persist.");
    assert.equal(updateOwnProduct.data.data.sellerId, sellerAccount.id, "Seller updates must not change product ownership.");
    const reactivateProduct = await request(`/seller/products/${sellerProductId}`, {
        method: "PATCH",
        token: sellerToken,
        body: { status: "active" },
    });
    assert.equal(reactivateProduct.status, 200, "Seller should be able to reactivate their product.");

    const adminProductUpdate = await request(`/admin/products/${otherProduct.data.data._id}`, {
        method: "PATCH",
        token: adminToken,
        body: { stock: 9, sellerId: sellerAccount.id },
    });
    assert.equal(adminProductUpdate.status, 200, "Admin should be able to manage any seller's product.");
    assert.equal(adminProductUpdate.data.data.stock, 9, "Admin product changes should persist.");
    assert.equal(adminProductUpdate.data.data.sellerId, otherAccount.id, "Product updates must not change seller ownership.");

    const testOrderNumber = `${orderPrefix}0001`;
    const now = new Date();
    await db.collection("orders").insertOne({
        orderNumber: testOrderNumber,
        userId: sellerAccount.id,
        customer: { name: "Test Buyer", email: "buyer@example.test" },
        items: [
            { productId: new ObjectId(sellerProductId), sellerId: sellerAccount.id, title: "Seller test product", unitPrice: 12.5, quantity: 1, lineTotal: 12.5 },
            { productId: new ObjectId(otherProduct.data.data._id), sellerId: otherAccount.id, title: "Second seller product", unitPrice: 7, quantity: 1, lineTotal: 7 },
        ],
        paymentStatus: "paid",
        status: "processing",
        total: 19.5,
        paidAt: now,
        createdAt: now,
        updatedAt: now,
    });
    const sellerOrders = await request("/seller/orders", { token: sellerToken });
    assert.equal(sellerOrders.status, 200, "Seller order listing should succeed.");
    const visibleOrder = sellerOrders.data.data.find((order) => order.orderNumber === testOrderNumber);
    assert.equal(visibleOrder?.items.length, 1, "Seller order response must include only the seller's own items.");
    assert.equal(visibleOrder?.sellerSubtotal, 12.5, "Seller sales total should only include owned items.");
    const sellerStats = await request("/seller/stats", { token: sellerToken });
    assert.equal(sellerStats.status, 200, "Seller dashboard stats should load.");
    assert.equal(sellerStats.data.data.productCount, 3, "Seller product totals should come from owned MongoDB records.");
    assert.equal(sellerStats.data.data.activeProducts, 2, "Seller active product totals should exclude drafts.");
    assert.equal(sellerStats.data.data.outOfStock, 1, "Seller out-of-stock totals should reflect stock updates.");
    assert.equal(sellerStats.data.data.orderCount, 1, "Seller order totals should count orders containing seller products.");
    assert.equal(sellerStats.data.data.revenue, 12.5, "Seller sales should only include the seller's paid product line.");
    assert.equal(sellerStats.data.data.recentOrders[0]?.sellerSubtotal, 12.5, "Recent orders should be seller-scoped.");
    const today = now.toISOString().slice(0, 10);
    assert.equal(sellerStats.data.data.revenueByDay.find((day) => day.date === today)?.revenue, 12.5, "Sales overview should contain MongoDB revenue by day.");
    await expectStatus("/seller/orders?limit=51", 400, { token: sellerToken });
    await expectStatus(`/admin/categories/${categoryId}`, 409, { method: "DELETE", token: adminToken });

    const sellerDelete = await request(`/seller/products/${draftProduct.data.data._id}`, {
        method: "DELETE",
        token: sellerToken,
    });
    assert.equal(sellerDelete.status, 200, "Seller should be able to delete their own product.");
    await expectStatus(`/seller/products/${draftProduct.data.data._id}`, 404, { token: sellerToken });
    const adminDelete = await request(`/admin/products/${activeProduct.data.data._id}`, {
        method: "DELETE",
        token: adminToken,
    });
    assert.equal(adminDelete.status, 200, "Admin should be able to delete any seller product.");
    const deleteOwnSoldProduct = await request(`/seller/products/${sellerProductId}`, {
        method: "DELETE",
        token: sellerToken,
    });
    assert.equal(deleteOwnSoldProduct.status, 200, "Seller should be able to delete their own sold product.");
    const deleteOtherSellerProduct = await request(`/admin/products/${otherProduct.data.data._id}`, {
        method: "DELETE",
        token: adminToken,
    });
    assert.equal(deleteOtherSellerProduct.status, 200, "Admin should be able to delete another seller's product.");
    await expectStatus(`/admin/categories/${categoryId}`, 200, { method: "DELETE", token: adminToken });
    categoryId = null;
    const historicalOrders = await request("/seller/orders", { token: sellerToken });
    assert.equal(historicalOrders.data.data.some((order) => order.orderNumber === testOrderNumber), true, "Seller should retain access to historical orders after product deletion.");
    const statsAfterDelete = await request("/seller/stats", { token: sellerToken });
    assert.equal(statsAfterDelete.data.data.productCount, 0);
    assert.equal(statsAfterDelete.data.data.orderCount, 1, "Historical seller orders should remain in dashboard totals after product deletion.");

    const blocked = await request(`/admin/users/${sellerAccount.id}`, {
        method: "PATCH",
        token: adminToken,
        body: { banned: true },
    });
    assert.equal(blocked.status, 200, "Admin should be able to block an account.");
    await expectStatus("/seller/stats", 403, { token: sellerToken });
    const blockedLogin = await request("/auth/sign-in/email", {
        method: "POST",
        body: { email: emails[1], password },
    });
    assert.ok(blockedLogin.status >= 400, "Blocked users must not be able to sign in.");

    const unblocked = await request(`/admin/users/${sellerAccount.id}`, {
        method: "PATCH",
        token: adminToken,
        body: { banned: false },
    });
    assert.equal(unblocked.status, 200, "Admin should be able to unblock an account.");
    await expectStatus("/seller/stats", 401, { token: sellerToken });
    sellerToken = await login(emails[1]);
    await expectStatus("/seller/stats", 200, { token: sellerToken });

    faqQuestion = `Workflow FAQ ${suffix}?`;
    await expectStatus("/admin/faqs", 403, { token: sellerToken });
    const createFaq = await request("/admin/faqs", {
        method: "POST",
        token: adminToken,
        body: { group: "Testing", question: faqQuestion, answer: "A test FAQ answer for the integration suite.", order: 9999 },
    });
    assert.equal(createFaq.status, 201, "Admin should be able to create a validated FAQ.");
    const faqId = createFaq.data.data._id;
    assert.ok((await request("/faqs")).data.data.some((faq) => faq.question === faqQuestion), "Published FAQs should be visible publicly.");
    const hideFaq = await request(`/admin/faqs/${faqId}`, {
        method: "PATCH",
        token: adminToken,
        body: { active: false },
    });
    assert.equal(hideFaq.status, 200);
    assert.equal((await request("/faqs")).data.data.some((faq) => faq.question === faqQuestion), false, "Hidden FAQs must not appear publicly.");
    await expectStatus(`/admin/faqs/${faqId}`, 200, { method: "DELETE", token: adminToken });
    await expectStatus("/admin/faqs?status=invalid", 400, { token: adminToken });

    newsletterEmail = `newsletter-${suffix}@shopsphere.test`;
    const subscribe = await request("/newsletter", { method: "POST", body: { email: newsletterEmail } });
    assert.equal(subscribe.status, 201, "Valid newsletter subscriptions should be persisted.");
    const duplicateSubscribe = await request("/newsletter", { method: "POST", body: { email: newsletterEmail } });
    assert.equal(duplicateSubscribe.status, 200, "Newsletter subscriptions should be idempotent.");
    const subscribers = await request(`/admin/newsletter?q=${encodeURIComponent(newsletterEmail)}`, { token: adminToken });
    assert.equal(subscribers.status, 200);
    assert.equal(subscribers.data.pagination.total, 1, "Admin should be able to search subscriptions.");
    await expectStatus("/admin/newsletter", 403, { token: customerToken });
    await expectStatus(`/admin/newsletter/${subscribers.data.data[0]._id}`, 200, { method: "DELETE", token: adminToken });

    couponCode = `FEATURE-${suffix}`.toUpperCase();
    await expectStatus("/admin/coupons", 403, { method: "POST", token: sellerToken, body: { code: couponCode, type: "fixed", value: 5 } });
    const createCoupon = await request("/admin/coupons", {
        method: "POST",
        token: adminToken,
        body: { code: couponCode, type: "percent", value: 10, active: true, public: true },
    });
    assert.equal(createCoupon.status, 201);
    assert.equal(createCoupon.data.data.code, couponCode);
    await expectStatus("/admin/coupons?limit=51", 400, { token: adminToken });
    const updateCoupon = await request(`/admin/coupons/${createCoupon.data.data._id}`, {
        method: "PATCH",
        token: adminToken,
        body: { value: 15 },
    });
    assert.equal(updateCoupon.status, 200);
    assert.equal(updateCoupon.data.data.value, 15);
    await expectStatus(`/admin/coupons/${createCoupon.data.data._id}`, 200, { method: "DELETE", token: adminToken });
    couponCode = null;

    const contactMessage = await request("/contact", {
        method: "POST",
        body: {
            name: "Workflow Contact",
            email: `contact-${suffix}@shopsphere.test`,
            subject: "Product question",
            message: "This message verifies customer contact form management.",
        },
    });
    assert.equal(contactMessage.status, 201);
    const adminMessages = await request(`/admin/messages?q=${encodeURIComponent(`contact-${suffix}@shopsphere.test`)}`, {
        token: adminToken,
    });
    assert.equal(adminMessages.data.pagination.total, 1);
    messageId = adminMessages.data.data[0]._id;
    await expectStatus(`/admin/messages/${messageId}`, 403, { method: "PATCH", token: customerToken, body: { status: "read" } });
    const updateMessage = await request(`/admin/messages/${messageId}`, {
        method: "PATCH",
        token: adminToken,
        body: { status: "read" },
    });
    assert.equal(updateMessage.status, 200);
    assert.equal(updateMessage.data.data.status, "read");
    await expectStatus(`/admin/messages/${messageId}`, 200, { method: "DELETE", token: adminToken });
    messageId = null;

    const demote = await request(`/admin/users/${sellerAccount.id}`, {
        method: "PATCH",
        token: adminToken,
        body: { role: "user" },
    });
    assert.equal(demote.status, 200, "Admin should be able to change a seller back to customer.");
    await expectStatus("/seller/stats", 403, { token: sellerToken });
    await expectStatus("/orders", 200, { token: sellerToken });

    console.log("PASS: registration, login, JWT issuance, missing/invalid JWT rejection");
    console.log("PASS: token expiration, session binding, logout revocation, and public catalogue/search");
    console.log("PASS: public signup cannot self-assign admin; customer/seller/admin authorization");
    console.log("PASS: admin role changes cannot grant or modify administrator accounts; Better Auth admin endpoints are locked down");
    console.log("PASS: user query validation");
    console.log("PASS: seller product CRUD, stock/status updates, ownership protection, and admin management");
    console.log("PASS: server-side product filtering/search/pagination and seller-scoped orders");
    console.log("PASS: MongoDB seller inventory, order, sales-series, and recent-order statistics");
    console.log("PASS: blocked account rejection and immediate unblocking");
    console.log("PASS: admin FAQ CRUD/public visibility and newsletter subscribe/search/removal");
    console.log("PASS: category/coupon CRUD and contact-form administration");
}

try {
    await main();
} finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (db) {
        const cleanupEmails = [...emails, ...(missingRoleEmail ? [missingRoleEmail] : [])];
        const userIds = cleanupEmails.concat(
            await db.collection("user").find({ email: { $in: cleanupEmails } }, { projection: { _id: 1 } }).map((user) => String(user._id)).toArray()
        );
        const objectIds = userIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
        await Promise.all([
            db.collection("orders").deleteMany({ orderNumber: { $regex: `^${orderPrefix}` } }),
            db.collection("products").deleteMany({ sellerId: { $in: userIds } }),
            db.collection("session").deleteMany({ userId: { $in: [...userIds, ...objectIds] } }),
            db.collection("account").deleteMany({ userId: { $in: [...userIds, ...objectIds] } }),
            db.collection("user").deleteMany({ email: { $in: cleanupEmails } }),
            ...(faqQuestion ? [db.collection("faqs").deleteOne({ question: faqQuestion })] : []),
            ...(newsletterEmail ? [db.collection("newsletter").deleteOne({ email: newsletterEmail })] : []),
            ...(categoryId ? [db.collection("categories").deleteOne({ _id: categoryId })] : []),
            ...(couponCode ? [db.collection("coupons").deleteOne({ code: couponCode })] : []),
            ...(messageId ? [db.collection("messages").deleteOne({ _id: new ObjectId(messageId) })] : []),
        ]);
        await closeDB();
    }
}
