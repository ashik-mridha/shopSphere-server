import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { ObjectId } from "mongodb";
import app, { initializeRoutes } from "../app.js";
import { env } from "../config/env.js";
import { closeDB, connectDB } from "../config/database.js";
import { reserveInventory, releaseInventory } from "../lib/orders.js";
import { getStripe } from "../lib/stripe.js";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const password = `Workflow-${randomUUID()}!`;
const runPrefix = `WFLOW-${suffix}`;
const emails = ["customer", "other", "seller-a", "seller-b", "admin"].map(
    (name) => `workflow-${name}-${suffix}@shopsphere.test`
);
const address = {
    fullName: "Workflow Customer",
    phone: "+12025550123",
    line1: "123 Test Street",
    line2: "",
    city: "Test City",
    state: "CA",
    postalCode: "90210",
    country: "US",
};

let db;
let server;
let apiBase;
let stripe;
let orderSequence = 0;
const accounts = new Map();
const sessions = new Map();
const createdProducts = [];
const originalEnv = {
    stripeSecretKey: env.stripeSecretKey,
    stripeWebhookSecret: env.stripeWebhookSecret,
};

env.stripeSecretKey = "sk_test_shopsphere_workflow";
env.stripeWebhookSecret = `whsec_workflow_${suffix}`;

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

async function register(email) {
    const response = await request("/auth/sign-up/email", {
        method: "POST",
        body: { name: email.split("-")[1], email, password },
    });
    assert.ok(response.status < 300, `Registration failed (${response.status}): ${response.data?.message || "unknown error"}`);
    const user = response.data?.user || response.data?.data?.user;
    assert.ok(user?.id, "Registration response did not include the account ID.");
    assert.ok(response.cookie, "Registration did not issue an authentication cookie.");
    return { id: user.id, cookie: response.cookie };
}

async function login(email, cookie) {
    const response = await request("/auth/token", { cookie });
    assert.equal(response.status, 200, `JWT issuance failed for ${email}.`);
    assert.ok(response.data?.token, `JWT issuance returned no token for ${email}.`);
    return response.data.token;
}

async function expectStatus(path, status, options) {
    const response = await request(path, options);
    assert.equal(
        response.status,
        status,
        `${options?.method || "GET"} ${path}: expected ${status}, received ${response.status}: ${response.data?.message || ""}`
    );
    return response;
}

async function registerAccounts() {
    const registered = await Promise.all(emails.map(register));
    for (let index = 0; index < emails.length; index += 1) {
        accounts.set(emails[index], { ...registered[index], token: null });
    }
    await db.collection("user").updateOne({ email: emails[2] }, { $set: { role: "seller" } });
    await db.collection("user").updateOne({ email: emails[3] }, { $set: { role: "seller" } });
    await db.collection("user").updateOne({ email: emails[4] }, { $set: { role: "admin" } });
    for (const email of emails) {
        accounts.get(email).token = await login(email, accounts.get(email).cookie);
    }
}

async function insertProduct(title, sellerEmail, price, stock) {
    const result = await db.collection("products").insertOne({
        title: `${title} ${suffix}`,
        slug: `${title.toLowerCase().replaceAll(" ", "-")}-${suffix}`,
        description: "Temporary order workflow integration test product.",
        category: "workflow-test",
        image: "https://example.com/workflow-test.jpg",
        price,
        stock,
        sold: 0,
        status: "active",
        sellerId: accounts.get(emails[sellerEmail]).id,
        testRun: runPrefix,
        createdAt: new Date(),
        updatedAt: new Date(),
    });
    createdProducts.push(result.insertedId);
    return result.insertedId;
}

async function createCheckout(token, items, couponCode) {
    return request("/payments/create-checkout-session", {
        method: "POST",
        token,
        body: {
            items,
            ...(couponCode && { couponCode }),
            shippingAddress: address,
        },
    });
}

async function postWebhook(type, object, eventId = `${runPrefix}-${randomUUID()}`) {
    const event = {
        id: eventId,
        object: "event",
        api_version: "2025-09-30.clover",
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        pending_webhooks: 1,
        request: null,
        type,
        data: { object },
    };
    const payload = JSON.stringify(event);
    const signature = stripe.webhooks.generateTestHeaderString({
        payload,
        secret: env.stripeWebhookSecret,
    });
    const response = await fetch(`${apiBase}/api/payments/webhook`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "stripe-signature": signature,
            Origin: env.clientUrl,
        },
        body: payload,
    });
    return { status: response.status, data: await response.json() };
}

async function createOrderSession(token, items) {
    const response = await createCheckout(token, items);
    assert.equal(response.status, 201, `Checkout creation failed: ${response.data?.message || "unknown error"}`);
    const order = await db.collection("orders").findOne({ _id: new ObjectId(response.data.orderId) });
    assert.ok(order, "Checkout must persist an order.");
    assert.equal(order.inventoryReserved, true, "Checkout must reserve inventory before returning the Stripe URL.");
    return { response, order, session: sessions.get(response.data.sessionId) };
}

function checkoutSessionEvent(order, overrides = {}) {
    const session = sessions.get(order.stripeSessionId);
    return {
        id: session.id,
        mode: "payment",
        payment_status: "paid",
        amount_total: Math.round(order.total * 100),
        currency: order.currency,
        client_reference_id: String(order._id),
        metadata: { orderId: String(order._id), userId: order.userId },
        payment_intent: `pi_test_${String(order._id)}`,
        ...overrides,
    };
}

async function setupStripeMocks() {
    stripe = getStripe();
    stripe.coupons.create = async (params) => ({ id: `coupon_mock_${suffix}`, params });
    stripe.checkout.sessions.create = async (params, options) => {
        assert.equal(params.mode, "payment");
        assert.match(options.idempotencyKey, /^shopsphere_checkout_/);
        const order = await db.collection("orders").findOne({ _id: new ObjectId(params.metadata.orderId) });
        const id = `cs_test_${randomUUID().replaceAll("-", "")}`;
        const session = {
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
            status: "open",
            payment_status: "unpaid",
            mode: params.mode,
            amount_total: Math.round(order.total * 100),
            currency: order.currency,
            client_reference_id: params.client_reference_id,
            metadata: params.metadata,
            payment_intent: `pi_test_${String(order._id)}`,
            expires_at: params.expires_at,
        };
        sessions.set(id, session);
        return { id, url: session.url, expires_at: session.expires_at };
    };
    stripe.checkout.sessions.retrieve = async (id) => {
        const session = sessions.get(id);
        if (!session) throw new Error(`Unknown mocked Stripe session ${id}`);
        return session;
    };
    stripe.checkout.sessions.expire = async (id) => {
        const session = sessions.get(id);
        if (!session) throw new Error(`Unknown mocked Stripe session ${id}`);
        session.status = "expired";
        return session;
    };
    stripe.paymentIntents.retrieve = async (id) => {
        const orderId = String(id).replace(/^pi_test_/, "");
        const order = ObjectId.isValid(orderId)
            ? await db.collection("orders").findOne({ _id: new ObjectId(orderId) })
            : null;
        return {
            id,
            status: "succeeded",
            amount_received: order?.observedAmountTotal || Math.round((order?.total || 0) * 100),
        };
    };
    stripe.refunds.create = async (params) => {
        stripe.lastRefundAmount = params.amount;
        return { id: `re_mock_${suffix}`, ...params };
    };
}

async function testQuoteAndCheckout(products) {
    const customer = accounts.get(emails[0]);
    const quote = await request("/cart/quote", {
        method: "POST",
        body: {
            items: [
                { productId: String(products.a), quantity: 2, price: 0 },
                { productId: String(products.b), quantity: 1, price: 0 },
            ],
            couponCode: `WF${suffix}`.toUpperCase(),
        },
    });
    assert.equal(quote.status, 200, "Public server-side cart quote should succeed.");
    assert.equal(quote.data.data.lines[0].unitPrice, 25, "Cart quote must use the MongoDB product price instead of a forged client price.");
    assert.equal(quote.data.data.lines.length, 2, "Cart quote should preserve multiple product lines.");

    const unavailable = await request("/cart/quote", {
        method: "POST",
        body: { items: [{ productId: String(products.a), quantity: 6 }] },
    });
    assert.equal(unavailable.status, 200);
    assert.equal(unavailable.data.data.lines[0].available, false, "Cart quote should report quantities exceeding available stock.");
    await expectStatus("/cart/quote", 400, {
        method: "POST",
        body: {
            items: [
                { productId: String(products.a), quantity: 99 },
                { productId: String(products.a), quantity: 1 },
            ],
        },
    });

    const checkout = await createCheckout(customer.token, [
        { productId: String(products.a), quantity: 2, price: 0 },
        { productId: String(products.b), quantity: 1, price: 0 },
    ], `WF${suffix}`.toUpperCase());
    assert.equal(checkout.status, 201, `Multi-product checkout failed: ${checkout.data?.message || "unknown error"}`);
    assert.match(checkout.data.url, /^https:\/\/checkout\.stripe\.com\//);
    const order = await db.collection("orders").findOne({ _id: new ObjectId(checkout.data.orderId) });
    assert.equal(order.total, quote.data.data.total, "Checkout should persist the exact server quote.");
    assert.equal(order.items.length, 2);
    assert.equal(order.items.find((line) => String(line.productId) === String(products.a)).sellerId, accounts.get(emails[2]).id);
    assert.equal(order.items.find((line) => String(line.productId) === String(products.b)).sellerId, accounts.get(emails[3]).id);
    assert.equal((await db.collection("products").findOne({ _id: products.a })).stock, 3);
    assert.equal((await db.collection("products").findOne({ _id: products.b })).stock, 3);
    assert.equal((await db.collection("products").findOne({ _id: products.a })).reservedStock, 2);
    return { order, session: sessions.get(checkout.data.sessionId) };
}

async function testDashboardData(order, products) {
    const customer = accounts.get(emails[0]);
    const other = accounts.get(emails[1]);
    const sellerA = accounts.get(emails[2]);
    const admin = accounts.get(emails[4]);

    await expectStatus(`/wishlist/${products.a}`, 201, { method: "POST", token: customer.token });
    const addressResponse = await request("/addresses", {
        method: "POST",
        token: customer.token,
        body: {
            label: "Test",
            fullName: address.fullName,
            phone: address.phone,
            line1: address.line1,
            city: address.city,
            state: address.state,
            postalCode: address.postalCode,
            country: address.country,
        },
    });
    assert.equal(addressResponse.status, 201);
    const addressId = addressResponse.data.data._id;
    const product = await db.collection("products").findOne({ _id: products.a });
    const review = await request(`/products/${product.slug}/reviews`, {
        method: "POST",
        token: customer.token,
        body: { rating: 5, title: "Real review", comment: "This integration review checks the verified customer flow." },
    });
    assert.equal(review.status, 201, "A customer who paid for the product should be able to review it.");
    const reviewId = review.data.data._id;

    const [customerDashboard, otherDashboard, customerWishlist, customerAddresses] = await Promise.all([
        request("/account/stats", { token: customer.token }),
        request("/account/stats", { token: other.token }),
        request("/wishlist", { token: customer.token }),
        request("/addresses", { token: customer.token }),
    ]);
    assert.equal(customerDashboard.status, 200);
    assert.equal(customerDashboard.data.data.totalOrders, 1);
    assert.equal(customerDashboard.data.data.paidOrders, 1);
    assert.equal(customerDashboard.data.data.totalSpent, order.total);
    assert.equal(customerDashboard.data.data.wishlistCount, 1);
    assert.equal(customerDashboard.data.data.addressCount, 1);
    assert.equal(customerDashboard.data.data.reviewCount, 1);
    assert.equal(customerDashboard.data.data.recentOrders[0]._id, String(order._id));
    assert.equal(customerDashboard.data.data.paymentHistory[0]._id, String(order._id));
    assert.equal("sellerId" in customerDashboard.data.data.recentOrders[0].items[0], false);
    assert.equal(customerWishlist.data.data.length, 1);
    assert.equal("sellerId" in customerWishlist.data.data[0], false);
    assert.equal("reservedStock" in customerWishlist.data.data[0], false);
    assert.equal(customerAddresses.data.data.length, 1);
    assert.equal((await request("/wishlist", { token: other.token })).data.data.length, 0);
    assert.equal(otherDashboard.data.data.totalOrders, 0, "Customer statistics must be scoped to the authenticated user.");
    assert.equal(otherDashboard.data.data.paymentHistory.length, 0, "Payment history must not leak between customers.");
    const ownOrderDetail = await request(`/orders/${order._id}`, { token: customer.token });
    assert.equal(ownOrderDetail.status, 200);
    assert.equal("stripeSessionId" in ownOrderDetail.data.data, false);
    assert.equal("paymentIntentId" in ownOrderDetail.data.data, false);
    assert.equal("sellerId" in ownOrderDetail.data.data.items[0], false);
    const ownOrderList = await request("/orders", { token: customer.token });
    assert.equal("paymentIntentId" in ownOrderList.data.data[0], false);
    assert.equal("sellerId" in ownOrderList.data.data[0].items[0], false);
    const adminOrderDetail = await request(`/orders/${order._id}`, { token: accounts.get(emails[4]).token });
    assert.equal("paymentIntentId" in adminOrderDetail.data.data, true);
    await expectStatus(`/addresses/${addressId}`, 404, {
        method: "PATCH",
        token: other.token,
        body: { city: "Different City" },
    });
    await expectStatus(`/addresses/${addressId}`, 404, { method: "DELETE", token: other.token });
    const updatedAddress = await request(`/addresses/${addressId}`, {
        method: "PATCH",
        token: customer.token,
        body: { city: "Updated Test City" },
    });
    assert.equal(updatedAddress.status, 200);
    assert.equal(updatedAddress.data.data.city, "Updated Test City");
    await expectStatus(`/wishlist/${products.a}`, 200, { method: "DELETE", token: other.token });
    assert.equal((await request("/wishlist", { token: customer.token })).data.data.length, 1, "A customer cannot remove another account's wishlist item.");

    const ownReviews = await request("/my/reviews", { token: customer.token });
    assert.equal(ownReviews.status, 200);
    assert.equal(ownReviews.data.pagination.total, 1);
    await expectStatus("/my/reviews?limit=31", 400, { token: customer.token });
    await expectStatus(`/my/reviews/${reviewId}`, 404, {
        method: "PATCH",
        token: other.token,
        body: { rating: 1 },
    });
    await expectStatus(`/my/reviews/${reviewId}`, 404, { method: "DELETE", token: other.token });
    const updateReview = await request(`/my/reviews/${reviewId}`, {
        method: "PATCH",
        token: customer.token,
        body: { rating: 4, title: "Updated review" },
    });
    assert.equal(updateReview.status, 200);
    assert.equal((await db.collection("products").findOne({ _id: products.a })).rating, 4, "Review edits should recompute product ratings.");
    await expectStatus(`/my/reviews/${reviewId}`, 200, { method: "DELETE", token: customer.token });
    assert.equal((await db.collection("products").findOne({ _id: products.a })).reviewCount, 0, "Review deletion should update product review counts.");
    await expectStatus(`/wishlist/${products.a}`, 200, { method: "DELETE", token: customer.token });
    await expectStatus(`/addresses/${addressId}`, 200, { method: "DELETE", token: customer.token });

    const sellerDashboard = await request("/seller/stats", { token: sellerA.token });
    const productPerformance = sellerDashboard.data.data.productPerformance.find(
        (item) => String(item._id) === String(products.a)
    );
    assert.equal(productPerformance?.unitsSold, 2, "Seller performance must aggregate only the seller's product lines.");
    assert.equal(productPerformance?.revenue, 45, "Seller revenue should reflect its prorated share of order discounts.");
    assert.equal(sellerDashboard.data.data.revenue, 45);
    assert.equal(sellerDashboard.data.data.orderCount, 1);

    const adminDashboard = await request("/admin/stats", { token: admin.token });
    assert.equal(adminDashboard.status, 200);
    await expectStatus("/orders?status=invalid", 400, { token: customer.token });
    await expectStatus("/admin/orders?limit=51", 400, { token: admin.token });
    const cards = adminDashboard.data.data.cards;
    const expectedCounts = await Promise.all([
        db.collection("user").countDocuments({}),
        db.collection("user").countDocuments({ role: { $in: ["user", null] } }),
        db.collection("user").countDocuments({ role: "seller" }),
        db.collection("products").countDocuments({ legacy: { $ne: true } }),
        db.collection("orders").countDocuments({ legacy: { $ne: true } }),
        db.collection("orders").countDocuments({ paymentStatus: { $in: ["paid", "refunded"] }, legacy: { $ne: true } }),
        db.collection("orders").countDocuments({ status: "pending_payment", paymentStatus: "pending", legacy: { $ne: true } }),
    ]);
    assert.equal(cards.users, expectedCounts[0]);
    assert.equal(cards.customers, expectedCounts[1]);
    assert.equal(cards.sellers, expectedCounts[2]);
    assert.equal(cards.products, expectedCounts[3]);
    assert.equal(cards.totalOrders, expectedCounts[4]);
    assert.equal(cards.successfulPayments, expectedCounts[5]);
    assert.equal(cards.pendingOrders, expectedCounts[6]);
    const paidOrders = await db.collection("orders")
        .find({ paymentStatus: "paid", legacy: { $ne: true } })
        .project({ total: 1, amountRefunded: 1 })
        .toArray();
    const expectedRevenue = Math.round(
        paidOrders.reduce((sum, paidOrder) => sum + paidOrder.total - (paidOrder.amountRefunded || 0) / 100, 0) * 100
    ) / 100;
    assert.equal(cards.revenue, expectedRevenue);
    assert.equal(adminDashboard.data.data.revenueByDay.length, 30);
    assert.ok(adminDashboard.data.data.recentUsers.some((user) => user._id === customer.id));
    assert.ok(adminDashboard.data.data.recentOrders.some((item) => String(item._id) === String(order._id)));
}

async function testPaymentVerificationAndOrders(order, session, products) {
    const customer = accounts.get(emails[0]);
    const other = accounts.get(emails[1]);
    const admin = accounts.get(emails[4]);
    const sellerA = accounts.get(emails[2]);
    const sellerB = accounts.get(emails[3]);

    await expectStatus(`/orders/${order._id}`, 404, { token: other.token });
    await expectStatus(`/payments/session/${session.id}`, 404, { token: other.token });
    await expectStatus(`/orders/${order._id}`, 200, { token: customer.token });

    session.payment_status = "paid";
    const verified = await expectStatus(`/payments/session/${session.id}`, 200, { token: customer.token });
    assert.equal(verified.data.data.paymentStatus, "paid", "Only a Stripe-verified session should mark the order paid.");
    assert.equal("inventoryReserved" in verified.data.data, false);
    assert.equal("stripeSessionId" in verified.data.data, false);
    assert.equal((await db.collection("products").findOne({ _id: products.a })).stock, 3, "Payment must not decrement already-reserved stock a second time.");
    assert.equal((await db.collection("products").findOne({ _id: products.a })).reservedStock, 0);
    assert.equal((await db.collection("products").findOne({ _id: products.a })).sold, 2);
    assert.equal((await db.collection("coupons").findOne({ code: `WF${suffix}`.toUpperCase() })).usedCount, 1);
    await testDashboardData(order, products);

    const duplicateEvent = await postWebhook("checkout.session.completed", checkoutSessionEvent(order));
    assert.equal(duplicateEvent.status, 200);
    assert.equal((await db.collection("products").findOne({ _id: products.a })).sold, 2, "Session verification and webhook delivery must not double-count sold stock.");
    const eventId = `${runPrefix}-duplicate-event`;
    await postWebhook("checkout.session.completed", checkoutSessionEvent(order), eventId);
    const duplicate = await postWebhook("checkout.session.completed", checkoutSessionEvent(order), eventId);
    assert.equal(duplicate.data.duplicate, true, "Stripe event IDs must be idempotent.");

    const invalidPayload = JSON.stringify({
        id: `${runPrefix}-invalid-signature`,
        object: "event",
        type: "checkout.session.completed",
        data: { object: checkoutSessionEvent(order) },
    });
    const invalidSignature = await fetch(`${apiBase}/api/payments/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": "t=1,v1=invalid", Origin: env.clientUrl },
        body: invalidPayload,
    });
    assert.equal(invalidSignature.status, 400, "Webhook signatures must be verified.");

    const mixedSellerOrders = await request("/seller/orders", { token: sellerA.token });
    const sellerAOrder = mixedSellerOrders.data.data.find((item) => String(item._id) === String(order._id));
    assert.equal(sellerAOrder?.items.length, 1, "Seller responses must contain only their own order lines.");
    assert.equal(String(sellerAOrder.items[0].productId), String(products.a));
    const sellerBOrders = await request("/seller/orders", { token: sellerB.token });
    const sellerBOrder = sellerBOrders.data.data.find((item) => String(item._id) === String(order._id));
    assert.equal(sellerBOrder?.items.length, 1);
    assert.equal(String(sellerBOrder.items[0].productId), String(products.b));

    await expectStatus(`/seller/orders/${order._id}/items/${products.b}/status`, 404, {
        method: "PATCH",
        token: sellerA.token,
        body: { status: "approved" },
    });
    await expectStatus(`/seller/orders/${order._id}/items/${products.a}/status`, 404, {
        method: "PATCH",
        token: sellerB.token,
        body: { status: "approved" },
    });
    await expectStatus(`/seller/orders/${order._id}/items/${products.a}/status`, 200, {
        method: "PATCH",
        token: sellerA.token,
        body: { status: "approved" },
    });
    await expectStatus(`/seller/orders/${order._id}/items/${products.b}/status`, 200, {
        method: "PATCH",
        token: sellerB.token,
        body: { status: "approved" },
    });
    await expectStatus(`/seller/orders/${order._id}/items/${products.a}/status`, 200, {
        method: "PATCH",
        token: sellerA.token,
        body: { status: "shipped" },
    });

    await expectStatus(`/admin/orders/${order._id}/status`, 403, {
        method: "PATCH",
        token: sellerA.token,
        body: { status: "approved" },
    });
    const adminOrder = await expectStatus(`/orders/${order._id}`, 200, { token: admin.token });
    assert.equal(adminOrder.data.data.items.length, 2, "Admin should retain access to the complete mixed-seller order.");
    await expectStatus(`/admin/orders/${order._id}/status`, 200, {
        method: "PATCH",
        token: admin.token,
        body: { status: "approved" },
    });
    await expectStatus(`/admin/orders/${order._id}/status`, 409, {
        method: "PATCH",
        token: admin.token,
        body: { status: "completed" },
    });
    await expectStatus(`/admin/orders/${order._id}/status`, 200, {
        method: "PATCH",
        token: admin.token,
        body: { status: "shipped" },
    });
    await expectStatus(`/admin/orders/${order._id}/status`, 200, {
        method: "PATCH",
        token: admin.token,
        body: { status: "completed" },
    });

    const standaloneSellerB = await createOrderSession(customer.token, [{ productId: String(products.b), quantity: 1 }]);
    standaloneSellerB.session.payment_status = "paid";
    await expectStatus(`/payments/session/${standaloneSellerB.session.id}`, 200, { token: customer.token });
    const sellerSearch = await request(`/seller/orders?q=${encodeURIComponent(`Seller B ${suffix}`)}`, {
        token: sellerA.token,
    });
    assert.equal(
        sellerSearch.data.data.some((item) => String(item._id) === String(standaloneSellerB.order._id)),
        false,
        "Seller search must not return an order that contains only another seller's products."
    );
    const adminOrders = await request("/admin/orders", { token: admin.token });
    assert.equal(adminOrders.status, 200, "Admin should be able to list platform orders.");

    const paidOrder = await db.collection("orders").findOne({ _id: order._id });
    const paymentIntentId = paidOrder.paymentIntentId;
    const paidCents = Math.round(paidOrder.total * 100);
    await postWebhook("charge.refunded", {
        payment_intent: paymentIntentId,
        refunded: false,
        amount: paidCents,
        amount_refunded: 2,
    });
    const afterPartialRefund = await db.collection("orders").findOne({ _id: order._id });
    assert.equal(afterPartialRefund.paymentStatus, "paid", "A partial refund must not cancel the order.");
    assert.equal(afterPartialRefund.partialRefunded, true);
    assert.equal(afterPartialRefund.amountRefunded, 2);
    await postWebhook("charge.refunded", {
        payment_intent: paymentIntentId,
        refunded: false,
        amount: paidCents,
        amount_refunded: 1,
    });
    assert.equal((await db.collection("orders").findOne({ _id: order._id })).amountRefunded, 2, "An older partial-refund event must not reduce the recorded refund amount.");
    assert.equal((await db.collection("products").findOne({ _id: products.a })).stock, 3);
    const customerAfterPartialRefund = await request("/account/stats", { token: customer.token });
    const customerPaidOrders = await db.collection("orders")
        .find({ userId: customer.id, paymentStatus: "paid", legacy: { $ne: true } })
        .project({ total: 1, amountRefunded: 1 })
        .toArray();
    const expectedCustomerSpend = Math.round(
        customerPaidOrders.reduce((sum, item) => sum + item.total - (item.amountRefunded || 0) / 100, 0) * 100
    ) / 100;
    assert.equal(customerAfterPartialRefund.data.data.totalSpent, expectedCustomerSpend);
    const sellerAfterPartialRefund = await request("/seller/stats", { token: sellerA.token });
    assert.equal(sellerAfterPartialRefund.data.data.revenue, 44.98, "Seller sales should account for prorated coupons and partial refunds.");
    const adminAfterPartialRefund = await request("/admin/stats", { token: admin.token });
    const allPaidOrders = await db.collection("orders")
        .find({ paymentStatus: "paid", legacy: { $ne: true } })
        .project({ total: 1, amountRefunded: 1 })
        .toArray();
    const expectedNetRevenue = Math.round(
        allPaidOrders.reduce((sum, item) => sum + item.total - (item.amountRefunded || 0) / 100, 0) * 100
    ) / 100;
    assert.equal(adminAfterPartialRefund.data.data.cards.revenue, expectedNetRevenue);
    const refundRemainder = await expectStatus(`/payments/${order._id}/refund`, 200, {
        method: "POST",
        token: admin.token,
        body: { reason: "Refund remaining balance" },
    });
    assert.equal(refundRemainder.data.data.paymentStatus, "refunded");
    assert.equal(stripe.lastRefundAmount, paidCents - 2, "Admin refunds should request only the remaining refundable balance.");
    assert.equal((await db.collection("products").findOne({ _id: products.a })).stock, 5);
    await postWebhook("charge.refunded", {
        payment_intent: paymentIntentId,
        refunded: true,
        amount: paidCents,
        amount_refunded: paidCents,
    });
    const afterFullRefund = await db.collection("orders").findOne({ _id: order._id });
    assert.equal(afterFullRefund.paymentStatus, "refunded");
    assert.equal((await db.collection("products").findOne({ _id: products.a })).stock, 5);
    await postWebhook("charge.refunded", {
        payment_intent: paymentIntentId,
        refunded: true,
        amount: paidCents,
        amount_refunded: paidCents,
    });
    assert.equal((await db.collection("products").findOne({ _id: products.a })).stock, 5, "Duplicate full refunds must not restock twice.");
    return standaloneSellerB;
}

async function testFailureAndCancellation(products) {
    const customer = accounts.get(emails[0]);
    const other = accounts.get(emails[1]);
    const stockBefore = await db.collection("products").findOne({ _id: products.b });
    stripe.checkout.sessions.create = async () => {
        const error = new Error("synthetic Stripe outage");
        error.type = "StripeAPIError";
        throw error;
    };
    const failedCheckout = await createCheckout(customer.token, [{ productId: String(products.b), quantity: 1 }]);
    assert.equal(failedCheckout.status, 502, "Stripe setup errors should be returned explicitly.");
    const failedOrder = await db.collection("orders").findOne(
        { userId: customer.id, paymentStatus: "failed", stripeSessionId: { $exists: false } },
        { sort: { createdAt: -1 } }
    );
    assert.ok(failedOrder, "A failed Stripe setup must leave an auditable failed order.");
    assert.equal(failedOrder.inventoryReserved, false);
    assert.equal((await db.collection("products").findOne({ _id: products.b })).stock, stockBefore.stock);

    stripe.checkout.sessions.create = async (params) => {
        const order = await db.collection("orders").findOne({ _id: new ObjectId(params.metadata.orderId) });
        const id = `cs_test_${randomUUID().replaceAll("-", "")}`;
        const session = {
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
            status: "open",
            payment_status: "unpaid",
            mode: "payment",
            amount_total: Math.round(order.total * 100),
            currency: order.currency,
            client_reference_id: params.client_reference_id,
            metadata: params.metadata,
            payment_intent: `pi_test_${String(order._id)}`,
            expires_at: params.expires_at,
        };
        sessions.set(id, session);
        return { id, url: session.url, expires_at: session.expires_at };
    };

    const cancellable = await createOrderSession(customer.token, [{ productId: String(products.b), quantity: 1 }]);
    await expectStatus(`/orders/${cancellable.order._id}/cancel`, 404, { method: "POST", token: other.token });
    const cancelled = await expectStatus(`/orders/${cancellable.order._id}/cancel`, 200, {
        method: "POST",
        token: customer.token,
    });
    assert.equal(cancelled.data.data.paymentStatus, "expired");
    assert.equal("stripeSessionId" in cancelled.data.data, false);
    assert.equal("sellerId" in cancelled.data.data.items[0], false);
    assert.equal((await db.collection("products").findOne({ _id: products.b })).stock, stockBefore.stock);

    const failedSession = await createOrderSession(customer.token, [{ productId: String(products.b), quantity: 1 }]);
    const failure = await postWebhook("checkout.session.async_payment_failed", {
        ...checkoutSessionEvent(failedSession.order),
        payment_status: "unpaid",
    });
    assert.equal(failure.status, 200);
    const failed = await db.collection("orders").findOne({ _id: failedSession.order._id });
    assert.equal(failed.paymentStatus, "failed");
    assert.equal(failed.inventoryReserved, true, "Failed payments retain reserved stock until the session expires.");
    const expired = await postWebhook("checkout.session.expired", {
        ...checkoutSessionEvent(failedSession.order),
        payment_status: "unpaid",
    });
    assert.equal(expired.status, 200);
    const afterExpiry = await db.collection("orders").findOne({ _id: failedSession.order._id });
    assert.equal(afterExpiry.paymentStatus, "expired");
    assert.equal(afterExpiry.inventoryReserved, false);
    assert.equal((await db.collection("products").findOne({ _id: products.b })).stock, stockBefore.stock);

    const intentFailure = await createOrderSession(customer.token, [{ productId: String(products.b), quantity: 1 }]);
    const paymentIntentFailure = await postWebhook("payment_intent.payment_failed", {
        id: intentFailure.order.paymentIntentId || `pi_test_${String(intentFailure.order._id)}`,
        metadata: { orderId: String(intentFailure.order._id), userId: intentFailure.order.userId },
        last_payment_error: { message: "Card declined" },
    });
    assert.equal(paymentIntentFailure.status, 200);
    assert.equal((await db.collection("orders").findOne({ _id: intentFailure.order._id })).paymentStatus, "failed");
    await postWebhook("checkout.session.expired", {
        ...checkoutSessionEvent(intentFailure.order),
        payment_status: "unpaid",
    });

    const productAStockBeforeRace = await db.collection("products").findOne({ _id: products.a });
    stripe.checkout.sessions.create = async (params) => {
        const order = await db.collection("orders").findOne({ _id: new ObjectId(params.metadata.orderId) });
        const id = `cs_test_${randomUUID().replaceAll("-", "")}`;
        await db.collection("products").updateOne({ _id: products.b }, { $set: { stock: 0 } });
        const session = {
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
            status: "open",
            payment_status: "unpaid",
            mode: "payment",
            amount_total: Math.round(order.total * 100),
            currency: order.currency,
            client_reference_id: params.client_reference_id,
            metadata: params.metadata,
            payment_intent: `pi_test_${String(order._id)}`,
            expires_at: params.expires_at,
        };
        sessions.set(id, session);
        return { id, url: session.url, expires_at: session.expires_at };
    };
    const race = await createCheckout(customer.token, [
        { productId: String(products.a), quantity: 1 },
        { productId: String(products.b), quantity: 1 },
    ]);
    assert.equal(race.status, 409, "Checkout must compensate when stock changes after quote but before reservation.");
    const compensatedProductA = await db.collection("products").findOne({ _id: products.a });
    assert.equal(compensatedProductA.stock, productAStockBeforeRace.stock, "Partial inventory reservation must roll back.");
    assert.equal(compensatedProductA.reservedStock, productAStockBeforeRace.reservedStock);
    await db.collection("products").updateOne({ _id: products.b }, { $set: { stock: stockBefore.stock } });

    await expectStatus("/admin/stats", 403, { token: customer.token });
    await expectStatus("/seller/stats", 403, { token: customer.token });
    await expectStatus("/admin/stats", 403, { token: accounts.get(emails[2]).token });
}

async function testReviewRefund(products) {
    const customer = accounts.get(emails[0]);
    const admin = accounts.get(emails[4]);
    const before = await db.collection("products").findOne({ _id: products.a });
    const { order } = await createOrderSession(customer.token, [{ productId: String(products.a), quantity: 1 }]);
    const mismatch = await postWebhook("checkout.session.completed", checkoutSessionEvent(order, {
        amount_total: Math.round(order.total * 100) + 100,
    }));
    assert.equal(mismatch.status, 200);
    const reviewOrder = await db.collection("orders").findOne({ _id: order._id });
    assert.equal(reviewOrder.paymentStatus, "pending", "Mismatched Stripe amounts must not mark an order paid.");
    assert.equal(reviewOrder.needsReview, true);
    assert.equal(reviewOrder.inventoryReserved, true);

    const refundResponse = await expectStatus(`/payments/${order._id}/refund`, 200, {
        method: "POST",
        token: admin.token,
        body: { reason: "Resolve payment amount mismatch" },
    });
    assert.equal(refundResponse.data.data.paymentStatus, "refunded");
    assert.equal(refundResponse.data.data.refundId, `re_mock_${suffix}`);
    assert.equal(stripe.lastRefundAmount, Math.round(order.total * 100) + 100, "Review refunds should return the amount Stripe actually collected.");
    const afterRefund = await db.collection("products").findOne({ _id: products.a });
    assert.equal(afterRefund.stock, before.stock, "Refunding a review order should release its reservation.");
    assert.equal(afterRefund.reservedStock, before.reservedStock);
    await expectStatus(`/payments/${order._id}/refund`, 403, {
        method: "POST",
        token: customer.token,
        body: {},
    });
}

async function testInventoryConcurrency(products) {
    const raceProduct = products.race;
    const item = { productId: raceProduct, quantity: 2, title: "Concurrent stock" };
    const reservations = await Promise.allSettled([
        reserveInventory(db, [item]),
        reserveInventory(db, [item]),
    ]);
    assert.equal(reservations.filter((result) => result.status === "fulfilled").length, 1, "Only one concurrent reservation should succeed.");
    assert.equal(reservations.filter((result) => result.status === "rejected").length, 1);
    const reserved = await db.collection("products").findOne({ _id: raceProduct });
    assert.equal(reserved.stock, 1);
    assert.equal(reserved.reservedStock, 2);
    await releaseInventory(db, [item]);
    const released = await db.collection("products").findOne({ _id: raceProduct });
    assert.equal(released.stock, 3);
    assert.equal(released.reservedStock, 0);
}

async function main() {
    db = await connectDB();
    initializeRoutes(db);
    server = app.listen(0);
    await once(server, "listening");
    apiBase = `http://127.0.0.1:${server.address().port}`;

    await registerAccounts();
    await setupStripeMocks();
    const products = {
        a: await insertProduct("Seller A Product", 2, 25, 5),
        b: await insertProduct("Seller B Product", 3, 10, 4),
        race: await insertProduct("Concurrent Product", 2, 3, 3),
    };
    const couponCode = `WF${suffix}`.toUpperCase();
    await db.collection("coupons").insertOne({
        code: couponCode,
        type: "percent",
        value: 10,
        active: true,
        minSubtotal: 0,
        maxUses: 5,
        usedCount: 0,
    });

    await testInventoryConcurrency(products);
    const { order, session } = await testQuoteAndCheckout(products);
    const standaloneSellerB = await testPaymentVerificationAndOrders(order, session, products);
    await testFailureAndCancellation(products);
    await testReviewRefund(products);
    const paidStandaloneOrder = await db.collection("orders").findOne({ _id: standaloneSellerB.order._id });
    const standaloneSession = sessions.get(paidStandaloneOrder.stripeSessionId);
    const standaloneTotal = Math.round(paidStandaloneOrder.total * 100);
    const standaloneRefund = await postWebhook("charge.refunded", {
        payment_intent: paidStandaloneOrder.paymentIntentId,
        refunded: true,
        amount: standaloneTotal,
        amount_refunded: standaloneTotal,
    });
    assert.equal(standaloneRefund.status, 200);
    assert.equal((await db.collection("orders").findOne({ _id: standaloneSellerB.order._id })).paymentStatus, "refunded");

    console.log("PASS: MongoDB-priced quote, forged-price rejection, coupon and multi-product checkout");
    console.log("PASS: atomic stock reservation, concurrent checkout protection and compensating rollback");
    console.log("PASS: Stripe session verification, signed webhooks, signature rejection and duplicate-event idempotency");
    console.log("PASS: payment failures, expiration, customer cancellation and customer order ownership");
    console.log("PASS: customer dashboard isolation, review CRUD/ownership, seller performance and platform statistics");
    console.log("PASS: mixed-seller order privacy, seller fulfillment ownership and admin order transitions");
    console.log("PASS: payment mismatch review and admin refund against the verified Stripe amount");
    assert.ok(standaloneSession?.id, "Seller order test session should be recorded for cleanup.");
}

try {
    await main();
} finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (db) {
        const userIds = [...accounts.values()].map((account) => account.id);
        await Promise.all([
            db.collection("orders").deleteMany({ userId: { $in: userIds } }),
            db.collection("products").deleteMany({ _id: { $in: createdProducts } }),
            db.collection("addresses").deleteMany({ userId: { $in: userIds } }),
            db.collection("wishlists").deleteMany({ userId: { $in: userIds } }),
            db.collection("reviews").deleteMany({ userId: { $in: userIds } }),
            db.collection("coupons").deleteMany({ code: `WF${suffix}`.toUpperCase() }),
            db.collection("processed_events").deleteMany({ eventId: { $regex: `^${runPrefix}` } }),
            db.collection("session").deleteMany({ userId: { $in: userIds } }),
            db.collection("account").deleteMany({ userId: { $in: userIds } }),
            db.collection("user").deleteMany({ email: { $in: emails } }),
        ]);
        await closeDB();
    }
    env.stripeSecretKey = originalEnv.stripeSecretKey;
    env.stripeWebhookSecret = originalEnv.stripeWebhookSecret;
}
