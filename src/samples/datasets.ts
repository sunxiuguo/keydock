export interface SampleDatasetDescriptor {
  id: 'macos-app' | 'vscode-ext' | 'cli-lifetime';
  shortLabel: string;
  title: string;
  subtitle: string;
  format: 'csv' | 'json';
  filename: string;
  buildRawExport: () => string;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST_NAMES = [
  'Alex', 'Maya', 'Lukas', 'Hana', 'Devon', 'Sofia', 'Kenji', 'Nadia', 'Liam', 'Chloe',
  'Soren', 'Priya', 'Mateo', 'Clara', 'Noah', 'Yuki', 'Daniel', 'Elena', 'Tomas', 'Amina',
  'Julian', 'Freya', 'Rohan', 'Tessa', 'Ethan', 'Mina', 'Felix', 'Nora', 'Gabriel', 'Lin',
];

const LAST_NAMES = [
  'Rivera', 'Chen', 'Lindqvist', 'Sato', 'Patel', 'Kowalski', 'Morales', 'Vance', 'Kim', 'Bauer',
  'Okafor', 'Dubois', 'Rossi', 'Nakamura', 'Haddad', 'Jensen', 'Silva', 'Park', 'Weber', 'Alvarez',
  'Mercer', 'Cho', 'Fischer', 'Navarro', 'Tanaka', 'Brooks', 'Nieminen', 'Gomez', 'Zhou', 'Klein',
];

const DOMAINS = [
  'studio.dev', 'craftworks.io', 'pixelbay.co', 'northstar.app', 'foundry.sh',
  'maclabs.net', 'kestrel.design', 'veridian.tech', 'alpinecode.org', 'fieldnotes.dev',
  'byteforge.io', 'clearwater.co', 'amberlight.app', 'stackline.dev', 'gridwork.sh',
];

function deterministicUuid(rand: () => number, lower = false): string {
  const hex = lower ? '0123456789abcdef' : '0123456789ABCDEF';
  const seg = (len: number) => {
    let s = '';
    for (let i = 0; i < len; i += 1) {
      s += hex[Math.floor(rand() * 16)];
    }
    return s;
  };
  return `${seg(8)}-${seg(4)}-4${seg(3)}-${lower ? 'a' : 'A'}${seg(3)}-${seg(12)}`;
}

function csvEscape(v: string | number | null): string {
  if (v === null) return '';
  const s = String(v);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function makeDateIso(year: number, month: number, day: number): string {
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}T10:15:00Z`;
}

function buildMacOsAppCsv(): string {
  const rand = mulberry32(20270331);
  const header = [
    'id',
    'key',
    'status',
    'disabled',
    'activation_limit',
    'instances_count',
    'created_at',
    'expires_at',
    'store_id',
    'order_id',
    'product_id',
    'product_name',
    'variant_id',
    'variant_name',
    'customer_name',
    'customer_email',
    'payment_method',
    'billing_type',
    'instance_ids',
    'instance_names',
  ].join(',');

  const macNames = [
    'MacBook-Pro-M4.local',
    'Mac-Studio-Office',
    'MacBook-Air-Travel',
    'iMac-24-Home',
    'Mac-mini-BuildBox',
  ];

  // Exactly 840 active/migratable licenses + 108 expired/disabled = 948 rows
  // All active instances include authentic Lemon Squeezy instance UUIDs to demonstrate full seamless cutover.
  const totalActive = 840;
  const totalInactiveOrExpired = 108;
  const rows: string[] = [header];

  let id = 10001;
  for (let i = 0; i < totalActive + totalInactiveOrExpired; i += 1) {
    const fn = FIRST_NAMES[Math.floor(rand() * FIRST_NAMES.length)];
    const ln = LAST_NAMES[Math.floor(rand() * LAST_NAMES.length)];
    const dom = DOMAINS[Math.floor(rand() * DOMAINS.length)];
    const name = `${fn} ${ln}`;
    const email = `${fn.toLowerCase()}.${ln.toLowerCase()}${i > 40 ? i % 97 : ''}@${dom}`;
    const key = deterministicUuid(rand);
    const createdMonth = 1 + Math.floor(rand() * 11);
    const createdDay = 1 + Math.floor(rand() * 27);
    const createdAt = makeDateIso(2025 + (i % 2), createdMonth, createdDay);

    let status: string;
    let disabled = false;
    let limit: number;
    let usage: number;
    let expiresAt: string | null;
    let paymentMethod: string;
    let billingType: string;
    let variantId: number;
    let variantName: string;

    if (i < totalActive) {
      if (i < 64) {
        // PayPal recurring subscription rebind risk (64 keys)
        billingType = 'subscription';
        paymentMethod = 'paypal';
        variantId = 802;
        variantName = 'Pro Annual · 3 Macs';
        limit = 3;
        usage = i < 12 ? 3 : 1 + (i % 2);
        status = 'active';
        expiresAt = makeDateIso(2027, 4 + (i % 8), 10 + (i % 15));
      } else if (i < 112) {
        // Activation limit reached (48 keys, card/apple_pay)
        billingType = i % 3 === 0 ? 'subscription' : 'one_time';
        paymentMethod = i % 4 === 0 ? 'apple_pay' : 'card';
        variantId = i % 5 === 0 ? 803 : 801;
        variantName = i % 5 === 0 ? 'Personal · 2 Macs' : 'Pro · 3 Macs';
        limit = i % 5 === 0 ? 2 : 3;
        usage = limit;
        status = 'active';
        expiresAt = billingType === 'subscription' ? makeDateIso(2027, 6 + (i % 6), 18) : null;
      } else {
        // Seamless active/inactive with headroom + authentic instance UUIDs (728 keys)
        billingType = i % 2 === 0 ? 'one_time' : 'subscription';
        paymentMethod = i % 7 === 0 ? 'apple_pay' : 'card';
        const tierRoll = i % 10;
        if (tierRoll === 0) {
          variantId = 804;
          variantName = 'Team · 10 Macs';
          limit = 10;
          usage = 2 + (i % 6);
        } else if (tierRoll < 4) {
          variantId = 801;
          variantName = 'Personal · 2 Macs';
          limit = 2;
          usage = i % 6 === 0 ? 0 : 1;
        } else {
          variantId = 802;
          variantName = 'Pro · 3 Macs';
          limit = 3;
          usage = i % 9 === 0 ? 0 : 1 + (i % 2);
        }
        status = usage === 0 ? 'inactive' : 'active';
        expiresAt = billingType === 'subscription' ? makeDateIso(2027, 5 + (i % 7), 12) : null;
      }
    } else {
      // 108 expired or disabled historical licenses
      const isDisabled = (i - totalActive) % 3 === 0;
      disabled = isDisabled;
      billingType = isDisabled ? 'one_time' : 'subscription';
      paymentMethod = i % 5 === 0 ? 'paypal' : 'card';
      variantId = 802;
      variantName = 'Pro · 3 Macs';
      limit = 3;
      usage = isDisabled ? 0 : 1;
      status = isDisabled ? 'disabled' : 'expired';
      expiresAt = isDisabled ? null : makeDateIso(2026, 2 + (i % 9), 15);
    }

    const deviceIds: string[] = [];
    const devices: string[] = [];
    for (let d = 0; d < usage; d += 1) {
      deviceIds.push(deterministicUuid(rand, true));
      devices.push(macNames[(i + d) % macNames.length]);
    }

    rows.push(
      [
        id,
        key,
        status,
        disabled ? 'true' : 'false',
        limit,
        usage,
        createdAt,
        expiresAt ?? '',
        1042,
        50000 + id,
        510,
        'DeskFlow Pro (macOS)',
        variantId,
        variantName,
        name,
        email,
        paymentMethod,
        billingType,
        deviceIds.join('|'),
        devices.join('|'),
      ]
        .map(csvEscape)
        .join(','),
    );
    id += 1;
  }

  const dataRows = rows.slice(1);
  const paypalRows = dataRows.slice(0, 64);
  const limitRows = dataRows.slice(64, 112);
  const seamlessRows = dataRows.slice(112, 840);
  const archivedRows = dataRows.slice(840);

  const interleaved: string[] = [];
  const featured = [
    seamlessRows.shift(),
    paypalRows.shift(),
    limitRows.shift(),
    seamlessRows.shift(),
    paypalRows.shift(),
    archivedRows.shift(),
    seamlessRows.shift(),
    limitRows.shift(),
  ].filter((x): x is string => Boolean(x));

  interleaved.push(header, ...featured, ...paypalRows, ...limitRows, ...seamlessRows, ...archivedRows);
  return interleaved.join('\n');
}

function buildVsCodeJsonApi(): string {
  const rand = mulberry32(8841209);
  const data: Record<string, unknown>[] = [];
  const included: Record<string, unknown>[] = [];
  const totalActive = 312;
  const totalArchived = 78;
  let instRowId = 900001;

  for (let i = 0; i < totalActive + totalArchived; i += 1) {
    const fn = FIRST_NAMES[Math.floor(rand() * FIRST_NAMES.length)];
    const ln = LAST_NAMES[Math.floor(rand() * LAST_NAMES.length)];
    const dom = DOMAINS[Math.floor(rand() * DOMAINS.length)];
    const key = deterministicUuid(rand);
    const id = 20001 + i;

    const isLive = i < totalActive;
    const isPaypal = isLive && i < 58;
    const isAtLimit = isLive && !isPaypal && i < 82;
    const limit = i % 6 === 0 ? 5 : 2;
    const usage = !isLive ? 1 : isAtLimit ? limit : i % 10 === 0 ? 0 : 1;
    const isDisabled = !isLive && i % 4 === 0;
    const status = !isLive
      ? isDisabled
        ? 'disabled'
        : 'expired'
      : usage === 0
        ? 'inactive'
        : 'active';
    const createdAt = makeDateIso(2026, 1 + (i % 11), 3 + (i % 24));

    // Official Lemon Squeezy JSON:API `included` license-key-instances with real `identifier` UUIDs
    for (let idx = 0; idx < usage; idx += 1) {
      included.push({
        type: 'license-key-instances',
        id: String(instRowId++),
        attributes: {
          license_key_id: id,
          identifier: deterministicUuid(rand, true),
          name: idx % 2 === 0 ? 'vscode-darwin-arm64' : 'vscode-linux-x64',
          created_at: createdAt,
        },
      });
    }

    data.push({
      id: String(id),
      type: 'license-keys',
      attributes: {
        store_id: 2099,
        order_id: 70000 + i,
        product_id: 620,
        product_name: 'SQLPulse Studio (VS Code)',
        variant_id: limit === 5 ? 921 : 920,
        variant_name: limit === 5 ? 'Team Monthly · 5 Seats' : 'Indie Monthly · 2 Seats',
        key,
        status,
        disabled: isDisabled,
        activation_limit: limit,
        instances_count: usage,
        created_at: createdAt,
        expires_at: isLive
          ? makeDateIso(2027, 4 + (i % 8), 20)
          : makeDateIso(2026, 3 + (i % 8), 11),
        customer_name: `${fn} ${ln}`,
        customer_email: `${fn.toLowerCase()}.${ln.toLowerCase()}@${dom}`,
        payment_method: isPaypal ? 'paypal' : 'card',
        billing_type: 'subscription',
      },
    });
  }

  return JSON.stringify({ data, included }, null, 2);
}

function buildCliLifetimeCsv(): string {
  const rand = mulberry32(4190233);
  const header = [
    'id',
    'key',
    'status',
    'disabled',
    'activation_limit',
    'instances_count',
    'created_at',
    'expires_at',
    'product_name',
    'variant_name',
    'customer_name',
    'customer_email',
    'payment_method',
    'billing_type',
    'instance_ids',
    'instance_names',
  ].join(',');

  const rows: string[] = [header];
  const hosts = ['gh-actions-ubuntu', 'macbook-dev', 'prod-bastion-01', 'wsl2-workstation', 'ci-arm64'];
  const totalActive = 486;
  const totalRefunded = 24;

  for (let i = 0; i < totalActive + totalRefunded; i += 1) {
    const fn = FIRST_NAMES[Math.floor(rand() * FIRST_NAMES.length)];
    const ln = LAST_NAMES[Math.floor(rand() * LAST_NAMES.length)];
    const dom = DOMAINS[Math.floor(rand() * DOMAINS.length)];
    const key = deterministicUuid(rand);
    const isLive = i < totalActive;
    const isUnlimited = isLive && i >= 410;
    const isLimitReached = isLive && i < 62;
    const limit = isUnlimited ? 0 : 5;
    const usage = !isLive ? 0 : isLimitReached ? 5 : isUnlimited ? 3 + (i % 6) : 1 + (i % 4);
    const status = !isLive ? 'disabled' : usage === 0 ? 'inactive' : 'active';

    const instanceIds: string[] = [];
    const instanceNames: string[] = [];
    for (let d = 0; d < usage; d += 1) {
      instanceIds.push(deterministicUuid(rand, true));
      instanceNames.push(hosts[(i + d) % hosts.length]);
    }

    rows.push(
      [
        30001 + i,
        key,
        status,
        !isLive ? 'true' : 'false',
        limit,
        usage,
        makeDateIso(2025 + (i % 2), 1 + (i % 12), 1 + (i % 26)),
        '',
        'ShipKit CLI',
        isUnlimited ? 'Org Lifetime · Unlimited CI' : 'Solo Lifetime · 5 Machines',
        `${fn} ${ln}`,
        `${fn.toLowerCase()}.${ln.toLowerCase()}@${dom}`,
        i % 9 === 0 ? 'paypal' : 'card',
        'one_time',
        instanceIds.join('|'),
        instanceNames.join('|'),
      ]
        .map(csvEscape)
        .join(','),
    );
  }

  return rows.join('\n');
}

export const SAMPLE_DATASETS: SampleDatasetDescriptor[] = [
  {
    id: 'macos-app',
    shortLabel: 'macOS App · 840 active',
    title: 'DeskFlow Pro — macOS Indie App',
    subtitle: '840 active licenses w/ real LS instance UUIDs · mixed lifetime + annual PayPal subs (CSV)',
    format: 'csv',
    filename: 'deskflow-pro-ls-licenses.csv',
    buildRawExport: buildMacOsAppCsv,
  },
  {
    id: 'vscode-ext',
    shortLabel: 'VS Code Ext · 312 subs',
    title: 'SQLPulse Studio — VS Code Extension',
    subtitle: '312 active subs w/ included LS license-key-instances UUIDs (JSON:API export)',
    format: 'json',
    filename: 'sqlpulse-ls-api-export.json',
    buildRawExport: buildVsCodeJsonApi,
  },
  {
    id: 'cli-lifetime',
    shortLabel: 'CLI Lifetime · 486 keys',
    title: 'ShipKit CLI — Cross-Platform Buyout',
    subtitle: '486 perpetual buyout keys w/ real instance UUIDs · CI/CD seat saturation focus (CSV)',
    format: 'csv',
    filename: 'shipkit-cli-ls-licenses.csv',
    buildRawExport: buildCliLifetimeCsv,
  },
];
