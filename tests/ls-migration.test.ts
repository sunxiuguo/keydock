import { describe, expect, it } from 'vitest';
import {
  generateD1MigrationSql,
  generateDropInSnippets,
  generateJsonSeed,
  isValidInstanceUuid,
  parseAndAuditLemonSqueezyExport,
  parseCsvRows,
} from '../src/core/index.ts';
import { SAMPLE_DATASETS } from '../src/samples/datasets.ts';

describe('Lemon Squeezy Export Parser & Migration Auditor', () => {
  it('parses RFC 4180 CSV, preserves real instance UUIDs, and flags missing UUIDs instead of fabricating IDs (P1 #4 & P1 #6)', () => {
    const realUuid1 = 'f90ec370-fd83-46a5-8bbd-44a241e78665';
    const realUuid2 = 'a41bc821-77e1-4920-90a2-19c8e12f4412';
    const csv = `key,status,disabled,activation_limit,instances_count,customer_name,customer_email,payment_method,billing_type,instance_ids,instance_names
"KEY-001",active,false,3,3,"O'Connor, ""Mac"" Dev",mac@studio.dev,paypal,subscription,"${realUuid1}|${realUuid2}|38b1460a-5104-4067-a91d-77b872934d51","Mac1|Mac2|Mac3"
"KEY-002",active,false,5,1,"Simple User",simple@studio.dev,card,one_time,"${realUuid1}","Work-MacBook"
"KEY-MISSING-UUID",active,false,3,2,"Legacy CSV User",legacy@studio.dev,card,one_time,"","OldMac1|OldMac2"
"KEY-DISABLED-BOOL",active,true,3,0,"Disabled Flag User",disabled@studio.dev,card,one_time,"",""
"KEY-003",expired,false,3,1,"Old Sub",old@studio.dev,card,subscription,"",""`;

    const rows = parseCsvRows(csv);
    expect(rows).toHaveLength(6);
    expect(rows[1][5]).toBe('O\'Connor, "Mac" Dev');

    const report = parseAndAuditLemonSqueezyExport(csv, '2026-12-31T12:00:00Z');
    expect(report.summary.totalKeys).toBe(5);
    expect(report.summary.activeMigratableCount).toBe(3);
    expect(report.summary.seamlessCount).toBe(1); // ONLY KEY-002 (has real UUID!)
    expect(report.summary.missingInstanceUuidCount).toBe(1); // KEY-MISSING-UUID
    expect(report.summary.activationLimitReachedCount).toBe(1); // KEY-001
    expect(report.summary.paypalRebindRiskCount).toBe(1); // KEY-001
    expect(report.summary.expiredOrDisabledCount).toBe(2); // KEY-DISABLED-BOOL + KEY-003
    expect(report.summary.keygenAnnualSavingsUsd).toBe(1188);

    // P1 #4: Missing-UUID active key MUST NOT fabricate fake `ls-inst-*` IDs or mark Seamless
    const missingUuidItem = report.items.find((i) => i.record.key === 'KEY-MISSING-UUID')!;
    expect(missingUuidItem.bucket).toBe('instances_missing_uuid');
    expect(missingUuidItem.risks).toContain('instances_missing_uuid');
    expect(missingUuidItem.record.instances).toHaveLength(0);
    expect(missingUuidItem.record.activation_usage).toBe(2);
    expect(missingUuidItem.recommendedAction).toContain('Manual Review / Grace Seat');

    // P1 #6: `disabled: true` overrides `status: active` -> `disabled`
    const disabledBoolItem = report.items.find((i) => i.record.key === 'KEY-DISABLED-BOOL')!;
    expect(disabledBoolItem.record.status).toBe('disabled');
    expect(disabledBoolItem.bucket).toBe('expired_or_disabled');

    // P1 #6: Missing variant_id stays null (never hardcoded 801)
    expect(missingUuidItem.record.meta.variant_id).toBeNull();

    // P0 #1 & P1 #17: Generated D1 SQL escapes O'Connor, uses ON CONFLICT (never INSERT OR REPLACE), and includes --config worker/wrangler.toml
    const sql = generateD1MigrationSql(report.items.map((i) => i.record));
    expect(sql).toContain("O''Connor");
    expect(sql).not.toContain('INSERT OR REPLACE');
    expect(sql).toContain('ON CONFLICT(key) DO UPDATE');
    expect(sql).toContain('INSERT OR IGNORE INTO license_instances');
    expect(sql).toContain('--config worker/wrangler.toml');

    const seed = generateJsonSeed(report);
    expect(seed.schema).toBe('keydock.seed.v1');
    expect(seed.summary.missing_instance_uuid).toBe(1);
    expect(seed.licenses).toHaveLength(5);
  });

  it('imports authentic Lemon Squeezy JSON:API included license-key-instances identifier UUIDs and disabled boolean (P1 #4 & P1 #6)', () => {
    const authenticUuid = 'c7f22e90-1a6d-4b22-a4c9-5d22e9b8f101';
    const jsonApi = JSON.stringify({
      data: [
        {
          id: '5501',
          type: 'license-keys',
          attributes: {
            key: 'LS-JSONAPI-001',
            status: 'active',
            disabled: false,
            activation_limit: 3,
            instances_count: 1,
            created_at: '2026-06-01T00:00:00Z',
            expires_at: null,
            customer_email: 'api@dev.io',
          },
        },
        {
          id: '5502',
          type: 'license-keys',
          attributes: {
            key: 'LS-JSONAPI-DISABLED',
            status: 'active',
            disabled: true,
            activation_limit: 3,
            instances_count: 0,
            created_at: '2026-06-01T00:00:00Z',
            customer_email: 'blocked@dev.io',
          },
        },
      ],
      included: [
        {
          type: 'license-key-instances',
          id: '998877',
          attributes: {
            license_key_id: 5501,
            identifier: authenticUuid,
            name: 'MacBook-Pro-Real',
            created_at: '2026-06-02T10:00:00Z',
          },
        },
      ],
    });

    const report = parseAndAuditLemonSqueezyExport(jsonApi, '2026-12-31T12:00:00Z');
    const liveItem = report.items.find((i) => i.record.key === 'LS-JSONAPI-001')!;
    expect(liveItem.bucket).toBe('billing_metadata_unknown');
    expect(liveItem.record.instances).toHaveLength(1);
    expect(liveItem.record.instances[0].id).toBe(authenticUuid);
    expect(liveItem.record.meta.variant_id).toBeNull();

    const disabledItem = report.items.find((i) => i.record.key === 'LS-JSONAPI-DISABLED')!;
    expect(disabledItem.record.status).toBe('disabled');
    expect(disabledItem.bucket).toBe('expired_or_disabled');
  });

  it('audits all 3 built-in industry sample datasets with authentic instance UUIDs', () => {
    const macSample = SAMPLE_DATASETS.find((s) => s.id === 'macos-app')!;
    const macReport = parseAndAuditLemonSqueezyExport(macSample.buildRawExport());
    expect(macReport.summary.activeMigratableCount).toBe(840);
    expect(macReport.summary.paypalRebindRiskCount).toBe(64);
    expect(macReport.summary.activationLimitReachedCount).toBe(60); // 48 card + 12 paypal also at limit
    expect(macReport.summary.expiredOrDisabledCount).toBe(108);
    expect(macReport.summary.missingInstanceUuidCount).toBe(0);
    const macSampleActive = macReport.items.find((i) => i.record.instances.length > 0)!;
    expect(isValidInstanceUuid(macSampleActive.record.instances[0].id)).toBe(true);

    const vscodeSample = SAMPLE_DATASETS.find((s) => s.id === 'vscode-ext')!;
    const vscodeReport = parseAndAuditLemonSqueezyExport(vscodeSample.buildRawExport());
    expect(vscodeReport.summary.sourceFormat).toBe('json_ls_api');
    expect(vscodeReport.summary.activeMigratableCount).toBe(312);
    expect(vscodeReport.summary.paypalRebindRiskCount).toBe(58);
    expect(vscodeReport.summary.missingInstanceUuidCount).toBe(0);

    const cliSample = SAMPLE_DATASETS.find((s) => s.id === 'cli-lifetime')!;
    const cliReport = parseAndAuditLemonSqueezyExport(cliSample.buildRawExport());
    expect(cliReport.summary.activeMigratableCount).toBe(486);
    expect(cliReport.summary.paypalRebindRiskCount).toBe(0);
    expect(cliReport.summary.activationLimitReachedCount).toBe(62);
    expect(cliReport.summary.missingInstanceUuidCount).toBe(0);
  });

  it('generates curl, TypeScript, Swift, and Python drop-in snippets with strict injection escaping', () => {
    const snippets = generateDropInSnippets({
      baseUrl: 'https://licenses.deskflow.app',
      licenseKey: '38B1460A-5104-4067-A91D-77B872934D51',
      instanceName: "Alex's Mac $(whoami) `id`",
      instanceId: 'inst-123',
    });

    expect(snippets.curl).toContain("'https://licenses.deskflow.app/v1/licenses/activate'");
    expect(snippets.curl).toContain("--data-urlencode 'instance_name=Alex'\\''s Mac $(whoami) `id`'");
    expect(snippets.typescript).toContain('LICENSE_API_BASE = "https://licenses.deskflow.app"');
    expect(snippets.swift).toContain('URL(string: "https://licenses.deskflow.app")');
    expect(snippets.python).toContain('LICENSE_API_BASE = "https://licenses.deskflow.app"');
  });

  it('R2 P1-09 & P1-10: strictly classifies partial missing UUIDs (2/2 seats with 1 UUID) into instances_missing_uuid and protects refunded state in D1 SQL', () => {
    const realUuid1 = 'f90ec370-fd83-46a5-8bbd-44a241e78665';
    const csv = `key,status,disabled,activation_limit,instances_count,customer_name,customer_email,payment_method,billing_type,instance_ids,instance_names
"KEY-PARTIAL-CARD",active,false,2,2,"Partial Card",pcard@dev.io,card,one_time,"${realUuid1}","Mac1"
"KEY-PARTIAL-PAYPAL",active,false,2,2,"Partial PayPal",ppaypal@dev.io,paypal,subscription,"${realUuid1}","Mac1"`;

    const report = parseAndAuditLemonSqueezyExport(csv, '2026-12-31T12:00:00Z');
    expect(report.summary.seamlessCount).toBe(0);
    expect(report.summary.missingInstanceUuidCount).toBe(2);

    const cardItem = report.items.find((i) => i.record.key === 'KEY-PARTIAL-CARD')!;
    expect(cardItem.bucket).toBe('instances_missing_uuid');
    expect(cardItem.risks).toContain('instances_missing_uuid');
    expect(cardItem.risks).toContain('activation_limit_reached');
    expect(cardItem.record.activation_usage).toBe(2);
    expect(cardItem.record.instances).toHaveLength(1);

    const paypalItem = report.items.find((i) => i.record.key === 'KEY-PARTIAL-PAYPAL')!;
    expect(paypalItem.bucket).toBe('instances_missing_uuid');
    expect(paypalItem.risks).toContain('instances_missing_uuid');
    expect(paypalItem.risks).toContain('paypal_rebind_risk');

    const sql = generateD1MigrationSql(report.items.map((i) => i.record));
    expect(sql).toContain("licenses.status = 'disabled' OR licenses.order_status = 'canceled'");
    expect(sql).toContain("licenses.order_status = 'refunded' OR licenses.revoked_by_refund_at IS NOT NULL");
    expect(sql).toContain("THEN 'refunded' WHEN");
    expect(sql).toContain('SET activation_usage = activation_usage - 1');
  });
});

describe('Lemon Squeezy source billing evidence (public key object schema)', () => {
  it('keeps manually disabled licenses blocked without inventing a refund or refund timestamp', () => {
    const payload = { data: [
      { id: '71', type: 'license-keys', attributes: {
        store_id: 1, order_id: 11, order_item_id: 21, product_id: 31, user_name: 'Synthetic',
        user_email: 'fixture@example.test', key: 'MANUAL-HOLD', key_short: 'HOLD', activation_limit: 3,
        instances_count: 0, disabled: true, status: 'disabled', status_formatted: 'Disabled',
        created_at: '2026-01-01T00:00:00Z', updated_at: '2026-02-01T00:00:00Z', expires_at: null,
      } },
    ] };
    const row = parseAndAuditLemonSqueezyExport(JSON.stringify(payload)).items[0];
    expect(row.record.status).toBe('disabled');
    expect(row.record.order_status).toBe('paid');
    expect(row.record.revoked_by_refund_at).toBeNull();
    expect(row.record.payment_method).toBe('unknown');
    expect(row.record.billing_type).toBe('unknown');
    expect(row.record.external_subscription_id).toBeNull();
    expect(row.bucket).toBe('expired_or_disabled');
  });

  it('does not infer billing from finite or absent expiration and never claims a seamless cutover from missing evidence', () => {
    const report = parseAndAuditLemonSqueezyExport(JSON.stringify({ data: [null, '2027-04-01T00:00:00Z'].map((expires_at, i) => ({
      id: String(81 + i), type: 'license-keys', attributes: {
        key: 'UNKNOWN-' + i, order_id: 41 + i, status: 'active', activation_limit: 3, instances_count: 0,
        disabled: false, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-02-01T00:00:00Z', expires_at,
      },
    })) }));
    expect(report.summary.seamlessCount).toBe(0);
    expect(report.items.every(x => x.record.payment_method === 'unknown' && x.record.billing_type === 'unknown' && x.record.external_subscription_id === null)).toBe(true);
    expect(report.items.every(x => x.risks.includes('billing_metadata_unknown') && x.bucket === ('billing_metadata_unknown'))).toBe(true);
    expect(report.items.every(x => x.recommendedAction.toLowerCase().includes('verify'))).toBe(true);
    const seed = generateJsonSeed(report);
    const replay = parseAndAuditLemonSqueezyExport(JSON.stringify(seed));
    expect(replay.items.map(x => [x.record.payment_method, x.record.billing_type, x.record.external_subscription_id])).toEqual(report.items.map(x => [x.record.payment_method, x.record.billing_type, x.record.external_subscription_id]));
  });

  it('accepts explicit billing evidence without synthetic subscription IDs and distinguishes actual refund/cancellation', () => {
    const csv = 'key,status,disabled,order_status,payment_method,billing_type,subscription_id,revoked_by_refund_at,updated_at,activation_limit\n' +
      'REFUND,active,false,refunded,card,one_time,,2026-03-01T00:00:00Z,2026-04-01T00:00:00Z,3\n' +
      'CANCEL,active,false,canceled,paypal,subscription,68,,2026-04-01T00:00:00Z,3\n' +
      'SUB-MISSING,active,false,,card,subscription,,,,3\n' +
      'SUB-KNOWN,active,false,,card,subscription,69,,,3\n' +
      'ONE-TIME,active,false,,card,one_time,,,,3\n' +
      'REVOKED,revoked,false,,card,one_time,,,,3';
    const rows = parseAndAuditLemonSqueezyExport(csv).items;
    expect(rows.map(x => [x.record.status, x.record.order_status, x.record.external_subscription_id])).toEqual([
      ['disabled','refunded',null], ['disabled','canceled','lemon_squeezy:68'], ['active','paid',null],
      ['active','paid','lemon_squeezy:69'], ['active','paid',null], ['disabled','paid',null],
    ]);
    expect(rows[0].record.revoked_by_refund_at).toBe('2026-03-01T00:00:00.000Z');
    expect(rows[1].record.revoked_by_refund_at).toBeNull();
    expect(rows[2].bucket).toBe('billing_metadata_unknown');
    expect(rows[3].bucket).toBe('active_seamless');
    expect(rows[4].bucket).toBe('active_seamless');
  });
});

describe('Unknown gateway and old synthetic identifiers', () => {
  it('does not treat a gateway or prior generated placeholder as a real payment/subscription reference', () => {
    const row = parseAndAuditLemonSqueezyExport(JSON.stringify([{
      id: 95, key: 'OLD-PLACEHOLDER', status: 'active', payment_gateway: 'stripe', billing_type: 'subscription',
      external_subscription_id: 'lemon_squeezy:ls_sub_1095', external_order_id: 'lemon_squeezy:ls_ord_1095',
      activation_limit: 3
    }])).items[0];
    expect([row.record.payment_method, row.record.external_subscription_id, row.record.external_order_id]).toEqual(['unknown', null, null]);
    expect(row.bucket).toBe('billing_metadata_unknown');
  });
});
