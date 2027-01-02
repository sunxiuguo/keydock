# KeyDock

**MoR-agnostic software licensing, Ed25519 offline token signing, and a compatibility layer for the Lemon Squeezy License API before the March 31, 2027 shutdown.**

[![License: MIT](https://img.shields.io/badge/License-MIT-0F4C81.svg)](LICENSE)
[![Deploy: Cloudflare Workers + D1](https://img.shields.io/badge/Edge-Cloudflare%20Workers%20%2B%20D1-137347.svg)](#self-host-on-cloudflare-workers--d1)
[![Live Workbench](https://img.shields.io/badge/Live%20Demo-Migration%20Workbench-0F4C81.svg)](https://sunxiuguo.github.io/keydock/)

**[Open the Live Browser Workbench → https://sunxiuguo.github.io/keydock/](https://sunxiuguo.github.io/keydock/)** *(100% client-side — your exported keys never leave your browser)* · [**Staged migration assessment and cutover support ($299–$450)**](#staged-migration-assessment-and-cutover-support-299450)

![KeyDock Migration Audit Workbench](docs/assets/keydock-migration-audit.png)

---

## Why KeyDock Exists (Hard Deadline: March 31, 2027)

Lemon Squeezy closed new store signups on **November 16, 2026**, and will permanently shut down payment processing and its License API on **March 31, 2027** with no extensions. Stripe Managed Payments does not include License Key activation, machine-seat enforcement, or digital license delivery.

If you ship a macOS app, VS Code extension, Electron tool, or CLI whose shipped binaries call `https://api.lemonsqueezy.com/v1/licenses/*`, compare several migration options:

1. Evaluate licensing platforms such as [Keygen](https://keygen.sh/pricing/) (including its free self-hosted Community Edition) or [Keypost](https://github.com/GanymedeNil/Keypost), a self-hosted Stripe digital-fulfillment and license migration service. Validate fit and total operating cost for your workflow.
2. Deploy **KeyDock** on Cloudflare Workers + D1 (**Workers Free Tier: 100,000 requests/day; D1 Free Tier: 5M row reads/day + 100,000 row writes/day** — since each `/activate` writes multiple table and index rows, the free tier comfortably covers indie & small-team apps handling tens of thousands of daily read-only `/validate` calls plus thousands to tens of thousands of `/activate` calls), import your Lemon Squeezy CSV/JSON export, and change **one line** in your client (`LICENSE_API_BASE`).

---

## License API Base-URL Migration

KeyDock implements a Lemon Squeezy License API compatibility layer for:

- `POST /v1/licenses/activate`
- `POST /v1/licenses/validate`
- `POST /v1/licenses/deactivate`

The API accepts the documented `application/x-www-form-urlencoded` request body as well as JSON. It returns LS-style response fields (`activated`, `valid`, `deactivated`, `error`, `license_key`, `instance`, `meta`), including `404` for an unknown instance on validate or deactivate, `400` for disabled/expired/activation-limit errors, and `422` for missing required fields. These paths are exercised by local contract tests; full live-service equivalence is not established. Verify your client’s exact response handling before changing its base URL.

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
  - **Base-URL Migration Candidates** (export checks pass; validate client behavior, entitlement state and rollback in staging)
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

| Capability | KeyDock Self-Host (MIT) | KeyDock Cloud (planned Indie / Studio; availability unverified) | Keygen (Starter) | Lemon Squeezy |
| :--- | :--- | :--- | :--- | :--- |
| **Base Price** | MIT software; Cloudflare usage limits apply | Proposed **$19/mo** (Indie) · **$49/mo** (Studio) | [Cloud pricing; free self-hosted CE available](https://keygen.sh/pricing/) | Shutting down **2027-03-31** |
| **Custom Domain SSL** | Depends on hosting setup | Planned; availability unverified | Depends on plan or self-hosted setup | N/A |
| **Lemon Squeezy License API** | Compatibility layer (`200/400/404/422` tested locally) | Planned compatibility layer | Different API; adaptation may be required | Native (sunset 2027-03-31) |
| **Offline Ed25519 Tokens** | Built-in (`KD1.*`, fail-closed `mid`) | Planned | Built-in | Not supported |
| **MoR Support** | Creem, Stripe, Paddle, Afdian | Planned | Manual integration | Locked to Lemon Squeezy |
| **Migration Audit & PayPal Risk** | Browser workbench + D1 SQL | Planned; availability unverified | Manual | Manual CSV export |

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

## Staged migration assessment and cutover support ($299–$450)

KeyDock core (Workbench, Cloudflare Workers + D1 API, Ed25519 offline signing, and all 4 MoR webhook adapters) is **MIT licensed and free forever**. If you are planning a cutover off Lemon Squeezy before **March 31, 2027**, request an assessment of the licensing workflow and proposed support inside your own Cloudflare account. A 48-hour initial assessment is a proposed target after scope, required access and availability are confirmed, not a delivery SLA or production-cutover promise. The following are proposed packages, subject to qualification:

| Proposed package | Price | Proposed deliverables & acceptance scope | Timing |
| :--- | :--- | :--- | :--- |
| **Single-App Staged Cutover Support** | **$299** | Full Lemon Squeezy CSV + `/v1/license-key-instances` audit, proposed Cloudflare Workers + D1 setup with custom domain SSL and staging SQL seed import, subject to confirmed scope, `/activate` + `/validate` + `/deactivate` contract checks, and rollback runbook | 48h initial assessment target; cutover timing to be agreed |
| **Multi-Product + PayPal & Dual-MoR Cutover Support** | **$450** | Multi-product D1 migration, missing-UUID export or `+1` grace-seat re-activation plan, PayPal subscriber rebind campaign kit, staged verification of webhook wiring for **up to 2 MoRs** (choose from Creem, Stripe, Paddle, or Afdian), and client Base URL cutover checklist | 48h initial assessment target; cutover timing to be agreed |

> **Staging and cutover scope:** Preserving authentic Lemon Squeezy instance UUIDs (`/v1/license-key-instances`) is necessary for existing clients that validate by instance ID. Keys exported without instance UUIDs require either fetching `/v1/license-key-instances` before cutover or a planned client re-activation (a `+1` grace seat is available for review), because `/v1/licenses/validate` returns `404` for an unknown `instance_id`. Verify client endpoint configuration, entitlement states, actual imported IDs, and rollback in a staging environment before cutover; ship a compatible client endpoint change early and check the [official fulfillment migration guide](https://docs.lemonsqueezy.com/migration/digital-fulfillment). Keep existing access workflows active while migration is incomplete; separately verify required fulfillment features, consumer rollout and entitlement continuity. Uninterrupted production operation is not guaranteed.

- **Non-binding scope inquiry:** [**Email sunxg5512@gmail.com to discuss staged migration assessment and cutover support →**](mailto:sunxg5512@gmail.com?subject=KeyDock%20staged%20migration%20scope%20inquiry%20%28%24299%E2%80%93%24450%29&body=Hi%20Lubai%2C%0D%0A%0D%0AWe%20would%20like%20to%20discuss%20the%20scope%2C%20availability%20and%20timing%20of%20a%20KeyDock%20Lemon%20Squeezy%20staged%20migration%20assessment.%20This%20is%20a%20scope%20inquiry%2C%20not%20a%20booking.%0D%0A%0D%0A-%20Active%20licenses%20%2F%20products%3A%0D%0A-%20Target%20MoR%20%28Stripe%20%2F%20Creem%20%2F%20Paddle%20%2F%20Afdian%29%3A%0D%0A-%20Target%20cutover%20date%3A)
- Planned managed-hosting options: **KeyDock Indie Cloud ($19/mo, target 10k active licenses)** and **Studio Cloud ($49/mo, target 100k licenses)**, with proposed custom domain SSL and daily D1 snapshots. Availability, capacity, operations and billing are not currently verified; these are not currently bookable service guarantees.

---

## License

MIT © 2026 KeyDock Contributors
