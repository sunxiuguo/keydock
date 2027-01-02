-- KeyDock Cloudflare D1 Schema (SQLite)
-- Initialize locally: npx wrangler d1 execute keydock --config worker/wrangler.toml --local --file=worker/schema.sql
-- Initialize remote:  npx wrangler d1 execute keydock --config worker/wrangler.toml --remote --file=worker/schema.sql

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS licenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL COLLATE NOCASE UNIQUE,
  status TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('inactive', 'active', 'expired', 'disabled')),
  activation_limit INTEGER NOT NULL DEFAULT 3,
  activation_usage INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  store_id INTEGER NOT NULL DEFAULT 1001,
  order_id INTEGER NOT NULL DEFAULT 0,
  order_item_id INTEGER NOT NULL DEFAULT 0,
  product_id INTEGER NOT NULL DEFAULT 501,
  product_name TEXT NOT NULL DEFAULT '',
  variant_id INTEGER DEFAULT NULL,
  variant_name TEXT NOT NULL DEFAULT '',
  customer_id INTEGER NOT NULL DEFAULT 0,
  customer_name TEXT NOT NULL DEFAULT '',
  customer_email TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'manual',
  external_order_id TEXT,
  external_subscription_id TEXT,
  payment_method TEXT NOT NULL DEFAULT 'card',
  billing_type TEXT NOT NULL DEFAULT 'one_time',
  disabled_reason TEXT,
  order_status TEXT NOT NULL DEFAULT 'paid' CHECK (order_status IN ('paid', 'refunded', 'canceled')),
  revoked_by_refund_at TEXT,
  snapshot_protection INTEGER NOT NULL DEFAULT 2 CHECK (snapshot_protection IN (0, 1, 2))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_licenses_key ON licenses(key COLLATE NOCASE);
CREATE UNIQUE INDEX IF NOT EXISTS idx_licenses_external_order_unique
  ON licenses(external_order_id) WHERE external_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_licenses_status ON licenses(status);
CREATE INDEX IF NOT EXISTS idx_licenses_customer_email ON licenses(customer_email);
CREATE INDEX IF NOT EXISTS idx_licenses_provider_order ON licenses(provider, external_order_id);
CREATE INDEX IF NOT EXISTS idx_licenses_provider_sub ON licenses(provider, external_subscription_id);

CREATE TABLE IF NOT EXISTS license_instances (
  id TEXT PRIMARY KEY,
  license_key_id INTEGER NOT NULL,
  license_key TEXT NOT NULL COLLATE NOCASE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (license_key_id) REFERENCES licenses(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_instances_license_key_id ON license_instances(license_key_id);
CREATE INDEX IF NOT EXISTS idx_instances_license_key ON license_instances(license_key COLLATE NOCASE);

-- Enforce seat limits atomically at the SQLite/D1 storage layer so concurrent inserts
-- can never oversubscribe activation_limit or drift from license_instances row count.
CREATE TRIGGER IF NOT EXISTS trg_instances_before_insert
BEFORE INSERT ON license_instances
WHEN NOT EXISTS (SELECT 1 FROM license_instances WHERE id = NEW.id)
BEGIN
  SELECT CASE
    WHEN (SELECT id FROM licenses WHERE id = NEW.license_key_id) IS NULL
      THEN RAISE(ABORT, 'license_not_found')
    WHEN (SELECT activation_limit FROM licenses WHERE id = NEW.license_key_id) > 0
      AND (
        (SELECT activation_usage FROM licenses WHERE id = NEW.license_key_id)
          >= (SELECT activation_limit FROM licenses WHERE id = NEW.license_key_id)
        OR (SELECT COUNT(*) FROM license_instances WHERE license_key_id = NEW.license_key_id)
          >= (SELECT activation_limit FROM licenses WHERE id = NEW.license_key_id)
      )
      THEN RAISE(ABORT, 'activation_limit_reached')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_instances_after_insert
AFTER INSERT ON license_instances
BEGIN
  UPDATE licenses
  SET activation_usage = activation_usage + 1,
      status = CASE WHEN status = 'inactive' THEN 'active' ELSE status END
  WHERE id = NEW.license_key_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_instances_after_delete
AFTER DELETE ON license_instances
BEGIN
  UPDATE licenses
  SET activation_usage = MAX(0, activation_usage - 1),
      status = CASE
        WHEN MAX(0, activation_usage - 1) = 0 AND status = 'active' THEN 'inactive'
        ELSE status
      END
  WHERE id = OLD.license_key_id;
END;

CREATE TABLE IF NOT EXISTS webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  raw_event_type TEXT NOT NULL,
  normalized_type TEXT NOT NULL,
  action_taken TEXT NOT NULL,
  license_key TEXT,
  processed_at TEXT NOT NULL,
  PRIMARY KEY (provider, event_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_snapshot_protection ON webhook_events(license_key COLLATE NOCASE, normalized_type, action_taken);

-- Persists terminal refund and subscription-cancellation tombstones so out-of-order
-- late order_paid webhooks cannot resurrect or issue an active license.
CREATE TABLE IF NOT EXISTS revoked_external_refs (
  provider TEXT NOT NULL,
  ref_kind TEXT NOT NULL CHECK (ref_kind IN ('order', 'subscription', 'subscription_canceled')),
  external_id TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  PRIMARY KEY (provider, ref_kind, external_id)
);

CREATE TABLE IF NOT EXISTS signing_keys (
  kid TEXT PRIMARY KEY,
  algorithm TEXT NOT NULL DEFAULT 'Ed25519',
  public_key_hex TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
