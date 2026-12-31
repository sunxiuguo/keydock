# KeyDock

**MoR-agnostic software licensing, Ed25519 offline token signing, and a 100% drop-in replacement for the Lemon Squeezy License API before the March 31, 2027 shutdown.**

[![License: MIT](https://img.shields.io/badge/License-MIT-0F4C81.svg)](LICENSE)
[![Deploy: Cloudflare Workers + D1](https://img.shields.io/badge/Edge-Cloudflare%20Workers%20%2B%20D1-137347.svg)](#self-host-on-cloudflare-workers--d1)
[![Live Workbench](https://img.shields.io/badge/Live%20Demo-Migration%20Workbench-0F4C81.svg)](https://sunxiuguo.github.io/keydock/)

**[Open the Live Browser Workbench → https://sunxiuguo.github.io/keydock/](https://sunxiuguo.github.io/keydock/)** *(100% client-side — your exported keys never leave your browser)* · [**48h Migration Sprint ($299–$450)**](#need-a-48h-fixed-price-setup--zero-downtime-migration-sprint-299450)

![KeyDock Migration Audit Workbench](docs/assets/keydock-migration-audit.png)

---

## Why KeyDock Exists (Hard Deadline: March 31, 2027)

Lemon Squeezy closed new store signups on **November 16, 2026**, and will permanently shut down payment processing and its License API on **March 31, 2027** with no extensions. Stripe Managed Payments does not include License Key activation, machine-seat enforcement, or digital license delivery.

If you ship a macOS app, VS Code extension, Electron tool, or CLI whose shipped binaries call `https://api.lemonsqueezy.com/v1/licenses/*`, you have two options:

1. Pay **$99/month + $995/year for a custom domain ($2,183/year)** on legacy enterprise licensing SaaS like Keygen, or
2. Deploy **KeyDock** on Cloudflare Workers + D1 (**Workers Free Tier: 100,000 requests/day; D1 Free Tier: 5M row reads/day + 100,000 row writes/day** — since each `/activate` writes multiple table and index rows, the free tier comfortably covers indie & small-team apps handling tens of thousands of daily read-only `/validate` calls plus thousands to tens of thousands of `/activate` calls), import your Lemon Squeezy CSV/JSON export, and change **one line** in your client (`LICENSE_API_BASE`).

---

## 1-Minute Drop-In Migration (Zero Client Rewrite)

KeyDock implements the exact Lemon Squeezy License API contract for:

- `POST /v1/licenses/activate`
- `POST /v1/licenses/validate`
- `POST /v1/licenses/deactivate`

Both official `application/x-www-form-urlencoded` and `application/json` request bodies are accepted, responses preserve `{ activated, valid, deactivated, error, license_key, instance, meta }` verbatim, and HTTP status codes match Lemon Squeezy strictly (`200` valid/activated/deactivated, `400` disabled/expired/limit-reached/invalid-instance, `404` unknown key or unknown deactivation instance, `422` missing required fields).

```diff
- const LICENSE_API_BASE = "https://api.lemonsqueezy.com";
+ const LICENSE_API_BASE = "https://licenses.yourdomain.com";

  const res = await fetch(`${LICENSE_API_BASE}/v1/licenses/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      license_key: userKey,
      instance_name: hostname,
    }),
  });
```

![KeyDock Drop-in API Sandbox](docs/assets/keydock-api-sandbox.png)

---

## Core Capabilities

- **Lemon Squeezy Export Auditor & One-Click D1 Migration (`src/core/ls-migration.ts`)**
  Parses real Lemon Squeezy CSV exports, REST API `/v1/license-keys?include=license-key-instances` JSON:API dumps, and KeyDock Seeds directly in the browser. Preserves authentic Lemon Squeezy `License Key Instance` `identifier` UUIDs, honors `disabled` boolean flags, keeps missing `variant_id` nullable (no fabricated defaults), and automatically flags:
  - **Seamless Drop-in Keys** (authentic instance UUIDs preserved — ready for Base URL cutover only)
  - **Manual Review / Grace Seat (`instances_missing_uuid`)** (active seats reported without real Lemon Squeezy instance UUIDs — never fabricated, flagged to export `/v1/license-key-instances` or grant `+1` grace seat)
  - **Activation-Limit-Reached Keys** (e.g., `3/3` active machines needing instance preservation or `+1` cutover grace seat)
  - **PayPal Rebind Risk** (recurring PayPal subscriptions that cannot auto-transfer out of Lemon Squeezy before March 31, 2027)
  - **Expired & Disabled Keys** (imported as archived so revoked clients stay blocked)
  Generates safe `ON CONFLICT(key) DO UPDATE` Cloudflare D1 migration scripts (`keydock-d1-migration.sql`), canonical JSON seeds, and escaped `curl`, TypeScript, Swift, and Python drop-in snippets.
- **Atomic SQLite/D1 Seat-Limit Licensing Engine (`src/core/license-engine.ts` + `worker/src/d1-store.ts`)**
  Uses SQLite `INTEGER PRIMARY KEY AUTOINCREMENT`, case-insensitive unique `key` indexing (`COLLATE NOCASE`), and transactional `BEFORE INSERT` / `AFTER INSERT` / `AFTER DELETE` triggers (`RAISE(ABORT, 'activation_limit_reached')`) so `activation_usage` and `license_instances` never drift and concurrent activations never oversubscribe. Bulk admin imports pack `<= 50` records per `DB.batch()` (max `250`/request) to stay within Cloudflare Free subrequest limits.
- **Ed25519 Offline License Signer & Verifier (`src/core/ed25519.ts`)**
  Powered by audited pure-TypeScript `@noble/ed25519`. Signs compact `KD1.<payload>.<signature>` tokens with tier, seat limits, feature flags, optional expiry, and fail-closed machine fingerprint binding (`mid` requires a matching `machineId` on verification)—verifiable 100% offline inside macOS, Electron, or CLI binaries.
- **Native Multi-MoR Webhook Adapters (`src/core/mor-webhooks.ts`)**
  Decouple licensing from any single Merchant of Record. Includes constant-time cryptographic verification, replay timestamp windows, atomic `(provider, event_id)` idempotency locks, provider-namespaced order/subscription isolation (never revoking by email fallback), out-of-order terminal refund tombstones, and server-side `planCatalog` entitlement lookup for:
  - **Creem.io** (`creem-signature` HMAC-SHA256; handles `checkout.completed` + top-level `subscription.paid` / `subscription.active` / `subscription.canceled`)
  - **Stripe** (`stripe-signature` `t=...,v1=...` HMAC-SHA256; checks `payment_status === 'paid'`, async payment events, Basil+ `parent.subscription_details.subscription`, and full-refund-only revocation)
  - **Paddle Billing** (`paddle-signature` `ts=...;h1=...` HMAC-SHA256; ignores untrusted `custom_data` entitlements, backfills `subscription_id` on `transaction.completed`, and revokes only approved refunds)
  - **Afdian / 爱发电** (Signed Gateway `x-afdian-signature` HMAC-SHA256 over full body OR official `query-order` callback verification, fail-closed otherwise; isolates subscriptions per `${user_id}:${plan_id}` and responds with official `{"ec":200,"em":""}`)

---

## KeyDock vs Keygen vs Lemon Squeezy

| Capability | KeyDock Self-Host (MIT) | KeyDock Cloud (Indie / Studio) | Keygen (Starter) | Lemon Squeezy |
| :--- | :--- | :--- | :--- | :--- |
| **Base Price** | **$0 / forever** (Workers Free: 100k req/day; D1 Free: 5M reads + 100k row writes/day) | **$19/mo** (Indie) · **$49/mo** (Studio) | $99/mo ($1,188/yr) | Shutting down **2027-03-31** |
| **Custom Domain SSL** | Included ($0) | Included ($0) | +$995/yr ($2,183/yr total) | N/A |
| **Lemon Squeezy Drop-In API** | 100% exact contract (`200/400/404/422`) | 100% exact contract | Requires full client rewrite | Native (sunset 2027-03-31) |
| **Offline Ed25519 Tokens** | Built-in (`KD1.*`, fail-closed `mid`) | Built-in (`KD1.*`) | Built-in | Not supported |
| **MoR Support** | Creem, Stripe, Paddle, Afdian | Creem, Stripe, Paddle, Afdian | Manual integration | Locked to Lemon Squeezy |
| **Migration Audit & PayPal Risk** | Browser workbench + D1 SQL | Managed + white-glove option | Manual | Manual CSV export |

---

## Self-Host on Cloudflare Workers + D1

> **Free Tier Capacity Note:** Cloudflare Workers Free includes **100,000 requests/day**, and Cloudflare D1 Free includes **5,000,000 row reads/day + 100,000 row writes/day**. Because each `/v1/licenses/activate` writes multiple table and index rows, the free tier is ideal for indie and small-team apps handling tens of thousands of daily read-only `/validate` requests plus thousands to tens of thousands of `/activate` calls—upgrade to Cloudflare Workers Paid ($5/mo) only when write volume grows beyond that.

```bash
# 1. Clone and verify locally
git clone https://github.com/sunxiuguo/keydock.git
cd keydock
npm ci
npm test

# 2. Provision Cloudflare D1 database
npx wrangler d1 create keydock --config worker/wrangler.toml
# Paste the returned database_id into worker/wrangler.toml

# 3. Initialize schema
npx wrangler d1 execute keydock --config worker/wrangler.toml --remote --file=worker/schema.sql

# 4. Import your Lemon Squeezy keys (generated via the KeyDock Migration Audit tab)
npx wrangler d1 execute keydock --config worker/wrangler.toml --remote --file=keydock-d1-migration.sql

# 5. Configure secrets & deploy globally (all commands target worker/wrangler.toml)
npx wrangler secret put KEYDOCK_ADMIN_KEY --config worker/wrangler.toml
npx wrangler secret put CREEM_WEBHOOK_SECRET --config worker/wrangler.toml
npx wrangler secret put STRIPE_WEBHOOK_SECRET --config worker/wrangler.toml
npx wrangler secret put PADDLE_WEBHOOK_SECRET --config worker/wrangler.toml
npx wrangler secret put AFDIAN_WEBHOOK_SECRET --config worker/wrangler.toml
# Optional: for native Afdian callbacks without a signed proxy, set official query-order credentials:
# npx wrangler secret put AFDIAN_USER_ID --config worker/wrangler.toml
# npx wrangler secret put AFDIAN_API_TOKEN --config worker/wrangler.toml
npx wrangler secret put ED25519_PRIVATE_KEY_HEX --config worker/wrangler.toml
npx wrangler deploy --config worker/wrangler.toml
```

### Worker API Routes

| Method & Path | Purpose | Auth |
| :--- | :--- | :--- |
| `GET /health` | Service status & drop-in contract check | Public |
| `POST /v1/licenses/activate` | Claim a machine seat (form-urlencoded or JSON) | Public (key) |
| `POST /v1/licenses/validate` | Validate key & optional `instance_id` | Public (key) |
| `POST /v1/licenses/deactivate` | Release a machine seat | Public (key) |
| `POST /v1/webhooks/:provider` | Ingest verified `creem`, `stripe`, `paddle`, or `afdian` events | Provider HMAC / Afdian `query-order` |
| `POST /v1/admin/import` | Chunked bulk-import (`<= 250` keys/req, `<= 50`/D1 batch) | `Bearer KEYDOCK_ADMIN_KEY` |
| `POST /v1/admin/offline-sign` | Sign an Ed25519 `KD1.*` offline license token | `Bearer KEYDOCK_ADMIN_KEY` |

---

## Mobile-Ready Audit Workbench

<p align="center">
  <img src="docs/screenshots/mobile-audit.png" alt="KeyDock Mobile Audit View" width="360" />
</p>

---

## Local Development

```bash
npm install
npm run dev       # Start interactive browser workbench on http://localhost:5173
npm run typecheck # Strict TypeScript check for both frontend and Cloudflare Worker
npm test          # Run full Vitest suite (API, SQLite D1 triggers, concurrency, Ed25519, 4 MoRs, CSV/JSON, Worker)
npm run build     # Build static bundle into dist/ (GitHub Pages compatible via base: './')
```

---

## Need a 48h Fixed-Price Setup / Zero-Downtime Migration Sprint? ($299–$450)

KeyDock core (Workbench, Cloudflare Workers + D1 API, Ed25519 offline signing, and all 4 MoR webhook adapters) is **MIT licensed and free forever**. If you want a done-with-you cutover off Lemon Squeezy before **March 31, 2027** inside your own Cloudflare account, fixed-scope 48h sprints are available:

| Sprint Package | Fixed Price | Deliverables & Acceptance Scope | SLA |
| :--- | :--- | :--- | :--- |
| **Single-App Zero-Downtime Cutover** | **$299** | Full Lemon Squeezy CSV + `/v1/license-key-instances` audit, Cloudflare Workers + D1 deployment with custom domain SSL, atomic SQL seed import, live `/activate` + `/validate` + `/deactivate` contract verification, and rollback runbook | **48 hours** from export & CF access |
| **Multi-Product + PayPal & Dual-MoR Sprint** | **$450** | Multi-product D1 migration, missing-UUID export or `+1` grace-seat re-activation plan, PayPal subscriber rebind campaign kit, verified webhook wiring for **up to 2 MoRs** (choose from Creem, Stripe, Paddle, or Afdian), and client Base URL cutover checklist | **48 hours** from export & CF access |

> **Zero-Downtime Cutover Scope:** Existing devices validate seamlessly without re-activation when authentic Lemon Squeezy instance UUIDs (`/v1/license-key-instances`) are exported and imported. Keys exported without instance UUIDs require either fetching `/v1/license-key-instances` before cutover or client re-activation (supported via a `+1` grace seat), because `/v1/licenses/validate` strictly returns `400` for unknown `instance_id` values.

- **One-click booking / scope check:** [**Email sunxg5512@gmail.com to book a 48h KeyDock Migration Sprint →**](mailto:sunxg5512@gmail.com?subject=KeyDock%2048h%20Zero-Downtime%20Migration%20Sprint%20(%24299-%24450)&body=Hi%20Lubai%2C%0D%0A%0D%0AWe%20want%20to%20book%20a%2048h%20KeyDock%20Lemon%20Squeezy%20migration%20sprint%20(%24299-%24450).%0D%0A%0D%0A-%20Active%20licenses%20%2F%20products%3A%0D%0A-%20Target%20MoR%20(Stripe%20%2F%20Creem%20%2F%20Paddle%20%2F%20Afdian)%3A%0D%0A-%20Target%20cutover%20date%3A)
- Prefer managed hosting instead of self-hosting? Optional **KeyDock Indie Cloud ($19/mo, 10k active licenses)** and **Studio Cloud ($49/mo, 100k licenses)** include custom domain SSL and daily D1 snapshots.

---

## License

MIT © 2026 KeyDock Contributors
