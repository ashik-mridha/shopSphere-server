# ShopSphere API

ShopSphere is a multi-role marketplace that serves customers, independent sellers, and administrators through a separately deployed API. It addresses the need for secure product, order, payment, and dashboard workflows without trusting browser-submitted prices or ownership claims.

This repository contains the Express API; the Next.js storefront is a separate application in [`../shopSphere`](../shopSphere/README.md).

## Features and technology

- Node.js, Express 5, MongoDB, Better Auth, Zod validation, and Stripe Checkout in test mode.
- Customer, seller, and admin authorization; server-side ownership checks; blocked-account enforcement.
- MongoDB-backed product catalog, seller inventory, multi-seller orders, customer histories, and dashboard aggregates.
- Server-priced carts, atomic inventory reservations, signed/idempotent Stripe webhook processing, and audited refunds.
- Rate limits, Helmet, strict CORS, bounded JSON/webhook bodies, centralized errors, and a database health endpoint.

## Prerequisites

- Node.js 20.19 or newer (MongoDB Node driver 7 requirement).
- MongoDB.
- Stripe test credentials for checkout; optional Google OAuth credentials for Google sign-in.

## Quick start

```bash
npm install
Copy-Item .env.example .env  # PowerShell; fill in the required variables
# If trusted catalog files are available, set unique SEED_ADMIN_PASSWORD and
# SEED_DEMO_PASSWORD values, then run npm run seed for local demo data.
npm run dev                 # http://localhost:5000
```

`GET /api/health` should answer `MongoDB connected`.

`npm run seed` is blocked when `NODE_ENV=production`. It requires unique `SEED_ADMIN_PASSWORD` and `SEED_DEMO_PASSWORD` values of at least 12 characters; there are no built-in demo passwords. The script is idempotent, but the seeded accounts/data are for local assessment only.

Catalog import/seed also requires `products.json` and `categories.json` in `../seed-data` (or the directory selected by `CATALOG_DIR`). Those source files are not included in the current workspace, so local catalog seeding cannot be verified until the authoritative files are supplied. The running API reads products from MongoDB.

### Safe demo account placeholders

| Role | Email | Password |
|---|---|---|
| Admin | `admin@shopsphere.demo` | `<the private SEED_ADMIN_PASSWORD you set locally>` |
| Customer | `user@shopsphere.demo` | `<the private SEED_DEMO_PASSWORD you set locally>` |

Never publish seed passwords or use these demo accounts in a public deployment. Create a production administrator with `npm run make-admin -- your-account@example.com` after registering the account.

Coupons seeded: `WELCOME10` (10% off over $30), `SAVE15` ($15 off over $100).

Records from the old single-product version (products without a `slug`, orders without an `orderNumber`) are **not deleted**; the seed marks them `legacy` so they are hidden from the storefront and the admin order list.

## Stripe (test mode only)

1. Create a Stripe account and copy the **test** secret key (`sk_test_...`) into `STRIPE_SECRET_KEY`. Live keys (`sk_live_...`) are refused at startup.
2. Install the [Stripe CLI](https://stripe.com/docs/stripe-cli) and forward webhooks to your local API:

   ```bash
   stripe login
   stripe listen --forward-to localhost:5000/api/payments/webhook
   ```

   The CLI prints a signing secret (`whsec_...`): put it in `STRIPE_WEBHOOK_SECRET` and restart the server. Use your `PORT` if it is not 5000.
3. Pay with the test card **4242 4242 4242 4242**, any future expiry, any CVC, any postal code. Other useful cards: `4000 0000 0000 0002` (declined), `4000 0025 0000 3155` (3-D Secure).

### How a payment flows

1. `POST /api/payments/create-checkout-session` (login required). The client sends only product ids, quantities, variant, coupon code and the shipping address. **Prices, stock and the coupon are looked up in MongoDB**; the client price is never used.
2. A `pending_payment` order (`paymentStatus: pending`) is created, then a Stripe Checkout Session (line items, shipping option, tax line, discount, `metadata.orderId`) is returned as a redirect URL. The shipping address collected by our form is attached to the PaymentIntent.
3. Stripe calls `POST /api/payments/webhook`. The raw body is mounted **before** `express.json()` (see `app.js`) so the signature can be verified. Handled events: `checkout.session.completed`, `checkout.session.async_payment_succeeded/failed`, `checkout.session.expired`, `payment_intent.payment_failed`, `charge.refunded`.
4. Before the hosted session is returned, stock is atomically reserved (available stock is decremented and tracked separately). On verified payment the reservation becomes a sale without subtracting stock again, and the coupon use is counted. Expired or cancelled sessions release reservations; a full refund restocks a completed sale. These changes are **idempotent**: event IDs are stored once (`processed_events`) and order transitions are conditional.
5. `GET /api/payments/session/:id` (owner only) re-checks the session with Stripe, so the success page is correct even if the webhook is late (or you forgot `stripe listen`).
6. `POST /api/payments/:orderId/refund` (admin) refunds through Stripe, marks the order refunded/cancelled and restocks.

Without Stripe keys the payment endpoints answer a clear `503`; the rest of the API works.

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | nodemon |
| `npm start` | production start |
| `npm run seed` | local-only idempotent seed; requires unique `SEED_ADMIN_PASSWORD` and `SEED_DEMO_PASSWORD` (12+ characters) |
| `npm run catalog:import` | upsert `../seed-data` products/categories by slug (`-- --dry-run`, `-- --prune`) |
| `npm run catalog:reset` | same as `catalog:import -- --prune` |
| `npm run make-admin -- <email>` | promote an existing account using trusted database access |
| `npm run test:auth` | auth, role, seller ownership, and admin-management integration tests |
| `npm run test:workflow` | cart, checkout, order, Stripe-webhook, stock, and refund integration tests |

## API overview

Lists return `{ success, data: [...], pagination: { total, page, limit, pages } }`, single resources `{ success, data }`, errors `{ success: false, message }`.

| Area | Endpoints |
|---|---|
| Catalogue (public) | `GET /api/products` (q, category, brand, minPrice, maxPrice, rating, sort, onSale, isNew, featured, inStock, page, limit) · `/products/meta/filters` · `/products/:idOrSlug` · `/products/:idOrSlug/related` · `GET/POST /products/:idOrSlug/reviews` · `/categories` · `/faqs` · `/coupons/public` · `/reviews/featured` · `/stats/public` |
| Cart | `POST /api/cart/quote` (server-side pricing, coupon, shipping, tax) |
| Customer (login) | `/account/stats` (own order/payment history, spend, wishlist/address/review counts) · `/my/reviews` CRUD (purchase-verified and owner-scoped) · `/wishlist` (GET, POST/DELETE `/:productId`) · `/addresses` CRUD · `/orders`, `/orders/:id`, `POST /orders/:id/cancel` |
| Seller (seller role) | `/seller/stats` (inventory, product performance, paid/refunded order count, recent orders, 30-day revenue) · `/seller/products` CRUD (seller-owned only; server-side search/filter/sort/pagination) · `/seller/orders` (paid/refunded orders with seller-owned lines only) · `PATCH /seller/orders/:orderId/items/:productId/status` (seller line fulfillment: approved → shipped → completed) |
| Forms (rate limited) | `POST /api/contact` · `POST /api/newsletter` |
| Payments | `POST /api/payments/create-checkout-session` · `GET /api/payments/session/:id` · `POST /api/payments/webhook` · `POST /api/payments/:orderId/refund` (admin) |
| Admin (`/api/admin`) | `stats` (platform counts, recent users/orders, revenue analytics) · `products` CRUD · `categories` · `orders` (+ `/:id/status`, approved/shipped/delivered/completed transitions) · `users` (search, role, block) · `coupons` · `messages` · `reviews` · `faqs` CRUD · `newsletter` subscribers |
| Auth | Better Auth under `/api/auth/*` (email + password, Google, admin + JWT plugins); `GET /api/auth/token` issues API access JWTs |

Order lifecycle: `status` = `pending_payment → processing → approved → shipped → delivered/completed` (or `cancelled`); `paymentStatus` = `pending | paid | failed | expired | refunded`. Seller fulfillment state is tracked per product line so a seller cannot change another seller's fulfillment.

## Security notes

- Helmet, CORS limited to `CLIENT_URL`, in-process rate limits on authentication, payments, webhooks, and public forms, Zod validation on write routes, bounded JSON/webhook bodies, and a centralized error handler.
- Private API routes require a verified 15-minute Better Auth bearer JWT with a mandatory session ID, bound to an active Better Auth session. The middleware loads the current user record on each request, so role changes, sign-outs, and blocks take effect immediately; session cookies alone do not authorize private API requests.
- Customer routes scope orders, addresses and wishlists to their account. Seller product writes ignore client-supplied ownership and use the authenticated seller ID; seller order responses and sales statistics include only their own order lines. Checkout snapshots the seller ID on each order line so seller history remains available if a product is later deleted.
- Admin routes use `requireAdmin`; admins can assign customer (`user`) and seller roles, or block/unblock non-admin accounts. The `admin` role cannot be granted or edited through either the ShopSphere admin API or Better Auth's built-in admin endpoints; bootstrap/recovery is limited to the trusted `npm run make-admin` script.
- Customer dashboard and review APIs scope results to the authenticated customer. Seller statistics and order details aggregate only the seller's own product lines.
- Blocking a user deletes their sessions and rejects any still-unexpired JWT.
- Customer order responses omit Stripe identifiers, internal reservation/reconciliation fields, and seller ownership IDs. Admin APIs retain the authorized operational detail.
- Application rate limits use process memory; for horizontally scaled/high-volume deployments, also enforce shared limits at the edge/WAF or a shared rate-limit store.
- No transactional email is sent by this project.

## Authentication

- Email + password and optional Google OAuth via Better Auth (`/api/auth/*`). Roles: `user` (customer, default), `seller` and `admin`.
- **Roles cannot be self-assigned**: public signup cannot grant a requested role, and only an authenticated admin can change roles (`PATCH /api/admin/users/:id`).
- Better Auth issues 15-minute, session-bound JWTs from `GET /api/auth/token`; the frontend holds them in memory, refreshes them with its HttpOnly session cookie, and sends them as `Authorization: Bearer ...` on private API calls. Production cookies are explicitly Secure. The API validates signatures with the Better Auth JWT plugin and checks the live session, role, and block status against MongoDB.
- Create the first admin: register normally, then on a machine with database access run

  ```bash
  npm run make-admin -- you@example.com           # promote
  npm run make-admin -- you@example.com --revoke  # demote
  ```

  The user must sign out and in again.
- Blocked users are rejected at sign-in and their sessions are deleted.

### Production setup (recommended: one site, no third-party cookies)

Let the frontend host proxy `/api/*` to this server, so the browser only ever talks to the frontend origin and the session cookie is first-party.

| Where | Setting |
|---|---|
| Frontend (Vercel) environment | `API_PROXY_TARGET=https://<your-api-host>`; Next.js `rewrites` forwards `/api/*` to the configured origin |
| Frontend env | `NEXT_PUBLIC_API_URL` **empty / unset** |
| API env | `NODE_ENV=production`, `CLIENT_URL=https://<frontend-host>`, `BETTER_AUTH_URL=https://<frontend-host>` (same as CLIENT_URL), `BETTER_AUTH_SECRET`, `MONGODB_URI`, `DB_NAME` |
| API env | `STRIPE_SECRET_KEY=sk_test_...`, `STRIPE_WEBHOOK_SECRET=whsec_...`; Google OAuth ID/secret only if enabling Google login |
| Stripe Dashboard | webhook URL `https://<your-api-host>/api/payments/webhook`; subscribe to the event types listed under [How a payment flows](#how-a-payment-flows) |
| Google Cloud Console, Authorized JavaScript origin | `https://<frontend-host>` |
| Google Cloud Console, Authorized redirect URI | `https://<frontend-host>/api/auth/callback/google` (exactly) |

Origins must match exactly: `https`, no trailing slash, same `www` / non-`www`.

Local development: run Next.js at `http://localhost:3000`, with its `/api/*` rewrite targeting the Express server. Set `BETTER_AUTH_URL=http://localhost:3000`, `CLIENT_URL=http://localhost:3000`, and register Google redirect URI `http://localhost:3000/api/auth/callback/google`.

If you must keep the API on a different site, configure `BETTER_AUTH_URL` and `NEXT_PUBLIC_API_URL` to the API URL; cookies become `SameSite=None; Secure`, but browsers that block third-party cookies may lose the session. Same-origin proxying is preferred.

### Deployment status

- Backend URL: [`https://shop-sphere-server-three.vercel.app`](https://shop-sphere-server-three.vercel.app), verified during this assessment with HTTP 200 from [`/api/health`](https://shop-sphere-server-three.vercel.app/api/health) and MongoDB connected.
- Frontend URL: not provided or verified. This work does not claim that the frontend has been deployed.
- Keep all database, Better Auth, Google, and Stripe secrets in the hosting provider's environment settings; never commit `.env` files.

### MongoDB collections and design decision

Better Auth uses `user`, `session`, `account`, and `verification`. ShopSphere stores `products`, `categories`, `orders`, `reviews`, `wishlists`, `addresses`, `coupons`, `processed_events`, `newsletter`, `messages`, and `faqs` collections. Indexes are created by `ensureIndexes` at startup, including unique order numbers/event IDs, seller/catalog indexes, and 30-day processed-event retention.

**Important design decision:** a multi-seller checkout remains one customer order, with a seller ID snapshot on each item line. Seller queries and fulfillment responses filter item lines by that ownership snapshot, while admins can inspect the complete order. This avoids fragmenting the customer's payment/order history while keeping seller access scoped.

### Auth and role smoke test

With MongoDB configured, `npm run test:auth` starts a temporary local API listener, creates short-lived test accounts and data, tests registration/login, JWT issuance and rejection, public self-admin prevention, ShopSphere and Better Auth admin-role boundaries, customer/seller/admin authorization, seller CRUD and ownership, stock/status changes, server-side search/pagination, FAQ and newsletter management, and block/unblock behavior, then removes the test records. Set `API_BASE_URL` to use an already-running API instead. It also verifies the unconfigured-Stripe path returns `503` without creating an order or reserving stock, regardless of local Stripe configuration. It does not contact Google or Stripe.

`npm run test:workflow` runs the checkout/order integration flow against MongoDB with Stripe API methods stubbed in-process and locally generated signed webhook events. It covers server-side pricing, multi-product checkout, stock reservation/rollback, payment verification, webhook signature and replay handling, customer dashboard isolation and statistics, customer review CRUD and ownership, seller product performance, platform statistics, fulfillment transitions, expiry/cancellation, payment review, and refunds. This does not replace a real Stripe sandbox checkout; configure test credentials and the webhook secret to verify that separately.

## Catalog (products and categories)

Products and categories live in `../seed-data/products.json` and `categories.json` (extended JSON). Photos are absolute `https` URLs (Unsplash, Flickr, StockSnap); nothing is stored locally.

```bash
npm run catalog:import -- --dry-run   # prints the database name and what would be inserted/updated, writes nothing
npm run catalog:import                # upsert by slug
npm run catalog:import -- --prune     # additionally ARCHIVE products that are not in the catalog
```

- **Upsert by slug**, idempotent: a second run reports `unchanged` for everything and touches no document.
- Live shop data is never overwritten: `_id`, `stock`, `sold`, `rating`, `reviewCount` and `createdAt` are only written when a product is first inserted.
- Everything else in the JSON (title, price, images, `imageAlts`, `imageCredits`, specs, highlights, tags...) is applied, and the file is validated first (https images, known category, unique slug); a bad catalog aborts before any write.
- After the import it lists products that are not part of the catalog (old dummy records, drafts, legacy single-product data) and whether orders/reviews reference them. `--prune` only sets `status: "archived"` (reversible, nothing is deleted, orders keep working). The storefront and API only ever return `status: "active"` products.
- `npm run seed` runs the same import first, then adds demo users/orders/reviews on top.
