import { describe, expect, it } from 'vitest';
import {
  generateEd25519KeyPair,
  signOfflineLicense,
  tamperOfflineTokenPayload,
  verifyOfflineLicense,
} from '../src/core/index.ts';

describe('Ed25519 Offline License Signer & Verifier', () => {
  it('generates keypairs, signs claims, and verifies offline with zero network', async () => {
    const kp = await generateEd25519KeyPair('kd_test_2027');
    expect(kp.privateKeyHex).toHaveLength(64);
    expect(kp.publicKeyHex).toHaveLength(64);

    const nowSec = Math.floor(Date.parse('2026-12-31T12:00:00Z') / 1000);
    const signed = await signOfflineLicense(
      {
        kid: kp.keyId,
        lic: 'KD-PRO-8F4A-91C2',
        sub: 'founder@flowstage.dev',
        prd: 'flowstage-pro',
        tier: 'studio',
        seats: 5,
        feat: ['offline', 'cli', 'ci-gate'],
        iat: nowSec,
        exp: nowSec + 86400 * 365,
        mid: 'mac-m4-fp-992a',
      },
      kp.privateKeyHex,
    );

    expect(signed.token.startsWith('KD1.')).toBe(true);

    const okViaExpected = await verifyOfflineLicense(signed.token, kp.publicKeyHex, {
      nowUnix: nowSec + 100,
      expectedMachineId: 'mac-m4-fp-992a',
    });
    expect(okViaExpected.valid).toBe(true);
    expect(okViaExpected.reason).toBe('ok');
    expect(okViaExpected.payload?.tier).toBe('studio');
    expect(okViaExpected.payload?.feat).toEqual(['offline', 'cli', 'ci-gate']);

    const okViaMachineId = await verifyOfflineLicense(signed.token, kp.publicKeyHex, {
      nowUnix: nowSec + 100,
      machineId: 'mac-m4-fp-992a',
    });
    expect(okViaMachineId.valid).toBe(true);
    expect(okViaMachineId.reason).toBe('ok');
  });

  it('rejects payload tampering, wrong public keys, expiry, and fail-closed machine binding (P1 #15)', async () => {
    const kp = await generateEd25519KeyPair('kd_test_sec');
    const otherKp = await generateEd25519KeyPair('kd_other');
    const nowSec = 1798718400; // 2026-12-31

    const signed = await signOfflineLicense(
      {
        kid: kp.keyId,
        lic: 'KD-INDIE-1122',
        sub: 'dev@example.com',
        prd: 'deskflow-pro',
        tier: 'indie',
        seats: 2,
        feat: ['offline'],
        iat: nowSec,
        exp: nowSec + 3600,
        mid: 'machine-A',
      },
      kp.privateKeyHex,
    );

    // 1. Tamper tier/seats inside payload
    const tampered = tamperOfflineTokenPayload(signed.token, {
      tier: 'enterprise-unlimited',
      seats: 9999,
      exp: null,
    });
    const resTampered = await verifyOfflineLicense(tampered, kp.publicKeyHex, {
      nowUnix: nowSec + 60,
      machineId: 'machine-A',
    });
    expect(resTampered.valid).toBe(false);
    expect(resTampered.reason).toBe('invalid_signature');

    // 2. Wrong public key
    const resWrongKey = await verifyOfflineLicense(signed.token, otherKp.publicKeyHex, {
      nowUnix: nowSec + 60,
      machineId: 'machine-A',
    });
    expect(resWrongKey.valid).toBe(false);
    expect(resWrongKey.reason).toBe('invalid_signature');

    // 3. Expired token
    const resExpired = await verifyOfflineLicense(signed.token, kp.publicKeyHex, {
      nowUnix: nowSec + 7200,
      machineId: 'machine-A',
    });
    expect(resExpired.valid).toBe(false);
    expect(resExpired.reason).toBe('expired');

    // 4. Machine fingerprint mismatch
    const resWrongMachine = await verifyOfflineLicense(signed.token, kp.publicKeyHex, {
      nowUnix: nowSec + 60,
      expectedMachineId: 'machine-B',
    });
    expect(resWrongMachine.valid).toBe(false);
    expect(resWrongMachine.reason).toBe('machine_mismatch');

    // 5. P1 #15: Bound token MUST reject when caller omits machineId or passes empty string
    const resMissingMachine = await verifyOfflineLicense(signed.token, kp.publicKeyHex, {
      nowUnix: nowSec + 60,
    });
    expect(resMissingMachine.valid).toBe(false);
    expect(resMissingMachine.reason).toBe('machine_mismatch');

    const resBlankMachine = await verifyOfflineLicense(signed.token, kp.publicKeyHex, {
      nowUnix: nowSec + 60,
      machineId: '   ',
    });
    expect(resBlankMachine.valid).toBe(false);
    expect(resBlankMachine.reason).toBe('machine_mismatch');

    // 6. Floating token (mid: null) passes without machineId
    const floating = await signOfflineLicense(
      {
        kid: kp.keyId,
        lic: 'KD-FLOAT-3344',
        sub: 'float@example.com',
        prd: 'deskflow-pro',
        tier: 'pro',
        seats: 3,
        feat: ['offline'],
        iat: nowSec,
        exp: null,
        mid: null,
      },
      kp.privateKeyHex,
    );
    const resFloating = await verifyOfflineLicense(floating.token, kp.publicKeyHex, {
      nowUnix: nowSec + 60,
    });
    expect(resFloating.valid).toBe(true);
    expect(resFloating.reason).toBe('ok');
  });
});
