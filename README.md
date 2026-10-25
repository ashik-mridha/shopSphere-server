# ShopSphere API

Express 5 + MongoDB + Better Auth + Stripe Checkout (test mode).

## Quick start

```bash
npm install
cp .env.example .env      # fill in MONGODB_URI, BETTER_AUTH_SECRET, Stripe test keys
npm run catalog:import    # products + categories from ../seed-data (see Catalog below)
npm run seed              # idempotent: catalog + coupons, FAQs, demo users, demo orders & reviews
npm run dev               # http://localhost:5000
```

`GET /api/health` should answer `MongoDB connected`.

### Demo accounts (created by `npm run seed`)

| Role | Email | Password |
|---|---|---|
| Admin | `admin@shopsphere.demo` | `Admin@12345` (override with `SEED_ADMIN_PASSWORD`) |
| Customer | `user@shopsphere.demo` | `Demo@12345` (override with `SEED_DEMO_PASSWORD`) |

Change or delete these accounts before exposing the app publicly.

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
4. On success the order becomes `paymentStatus: paid`, `status: processing`, stock is decremented and the coupon use is counted. This is **idempotent**: each Stripe event id is stored once (`processed_events`) and the order update is conditional, so a replayed event never double-decrements stock.
5. `GET /api/payments/session/:id` (owner only) re-checks the session with Stripe, so the success page is correct even if the webhook is late (or you forgot `stripe listen`).
6. `POST /api/payments/:orderId/refund` (admin) refunds through Stripe, marks the order refunded/cancelled and restocks.

Without Stripe keys the payment endpoints answer a clear `503`; the rest of the API works.

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | nodemon |
| `npm start` | production start |
| `npm run seed` | idempotent seed: imports the catalog, then adds coupons, FAQs, demo users, orders and reviews |
| `npm run catalog:import` | upsert `../seed-data` products/categories by slug (`-- --dry-run`, `-- --prune`) |
| `npm run catalog:reset` | same as `catalog:import -- --prune` |

## API overview

Lists return `{ success, data: [...], pagination: { total, page, limit, pages } }`, single resources `{ success, data }`, errors `{ success: false, message }`.

| Area | Endpoints |
|---|---|
| Catalogue (public) | `GET /api/products` (q, category, brand, minPrice, maxPrice, rating, sort, onSale, isNew, featured, inStock, page, limit) · `/products/meta/filters` · `/products/:idOrSlug` · `/products/:idOrSlug/related` · `GET/POST /products/:idOrSlug/reviews` · `/categories` · `/faqs` · `/coupons/public` · `/reviews/featured` · `/stats/public` |
| Cart | `POST /api/cart/quote` (server-side pricing, coupon, shipping, tax) |
| Customer (login) | `/wishlist` (GET, POST/DELETE `/:productId`) · `/addresses` CRUD · `/orders`, `/orders/:id`, `POST /orders/:id/cancel` |
| Forms (rate limited) | `POST /api/contact` · `POST /api/newsletter` |
| Payments | `POST /api/payments/create-checkout-session` · `GET /api/payments/session/:id` · `POST /api/payments/webhook` · `POST /api/payments/:orderId/refund` (admin) |
| Admin (`/api/admin`) | `stats` · `products` CRUD · `categories` · `orders` (+ `/:id/status`) · `users` (role, block) · `coupons` · `messages` · `reviews` |
| Auth | Better Auth under `/api/auth/*` (email + password, Google, admin plugin) |

Order lifecycle: `status` = `pending_payment → processing → shipped → delivered` (or `cancelled`); `paymentStatus` = `pending | paid | failed | expired | refunded`.

## Security notes

- helmet, CORS limited to `CLIENT_URL`, rate limits on `/api/auth`, payments and public forms, zod validation on every write route, centralized error handler.
- Admin routes use `requireAdmin`; customers only ever see their own orders/addresses/wishlist.
- Blocking a user deletes their sessions immediately.
- No transactional email is sent by this project.

## Authentication

- Email + password and Google via Better Auth (`/api/auth/*`). Roles: `user` (default) and `admin`.
- **Roles can never be set from the browser**: sign-up with a `role` field is rejected (`FIELD_NOT_ALLOWED`) and only an admin can change roles (`PATCH /api/admin/users/:id`).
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
| Frontend (Vercel) `vercel.json` | rewrite `/api/:path*` -> `https://<your-api-host>/api/:path*` (already in the repo; edit the host) |
| Frontend env | `VITE_API_URL` **empty / unset** |
| API env | `NODE_ENV=production`, `CLIENT_URL=https://<frontend-host>`, `BETTER_AUTH_URL=https://<frontend-host>` (same as CLIENT_URL), `BETTER_AUTH_SECRET`, `MONGODB_URI`, `DB_NAME` |
| Google Cloud Console, Authorized JavaScript origin | `https://<frontend-host>` |
| Google Cloud Console, Authorized redirect URI | `https://<frontend-host>/api/auth/callback/google` (exactly) |

Origins must match exactly: `https`, no trailing slash, same `www` / non-`www`.

Local development: `BETTER_AUTH_URL=http://localhost:5000`, `CLIENT_URL=http://localhost:5173`, Google redirect URI `http://localhost:5000/api/auth/callback/google`.

If you must keep the API on a different site, set `BETTER_AUTH_URL` to the API URL and set `VITE_API_URL` to it; cookies become `SameSite=None; Secure`, but browsers that block third-party cookies (Safari, private windows) will lose the session.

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
