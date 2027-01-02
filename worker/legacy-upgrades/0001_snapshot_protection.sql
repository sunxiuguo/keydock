-- For an existing pre-snapshot_protection KeyDock database only, once.
-- Reviewed operator-run upgrade; do not run on a fresh worker/schema.sql.
-- Pause old writers and back up/validate in staging first; see README.
-- A conservative default also covers out-of-band writers unaware of the field.
-- 0 = known ordinary snapshot; 1 = verified payment; 2 = ambiguous legacy provenance.
ALTER TABLE licenses ADD COLUMN snapshot_protection INTEGER NOT NULL DEFAULT 2
  CHECK (snapshot_protection IN (0, 1, 2));

CREATE INDEX IF NOT EXISTS idx_webhook_events_snapshot_protection
  ON webhook_events(license_key COLLATE NOCASE, normalized_type, action_taken);

UPDATE licenses
SET snapshot_protection = CASE
  WHEN EXISTS (
    SELECT 1 FROM webhook_events
    WHERE license_key = licenses.key COLLATE NOCASE
      AND normalized_type = 'order_paid'
      AND action_taken IN ('issued', 'reactivated', 'subscription_linked')
  ) THEN 1
  -- This version's verified webhook providers are never Lemon Squeezy.
  -- Only legacy LS rows with compatible reference namespaces have positive
  -- source provenance for ordinary snapshot updates. Missing logs or mismatched
  -- refs on other rows require review, not a fabricated payment history.
  WHEN provider = 'lemon_squeezy'
    AND (external_order_id IS NULL OR external_order_id GLOB 'lemon_squeezy:*')
    AND (external_subscription_id IS NULL OR external_subscription_id GLOB 'lemon_squeezy:*')
  THEN 0
  ELSE 2
END;
