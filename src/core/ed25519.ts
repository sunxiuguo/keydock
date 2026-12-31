import * as ed from '@noble/ed25519';
import type {
  Ed25519KeyPair,
  OfflineLicenseClaims,
  OfflineVerificationResult,
  SignedOfflineToken,
} from './types.ts';

const TOKEN_PREFIX = 'KD1';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(input: string): Uint8Array {
  if (!/^[A-Za-z0-9\-_]+$/.test(input)) {
    throw new Error('Invalid base64url encoding');
  }
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=');
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`);
  return `{${pairs.join(',')}}`;
}

export async function generateEd25519KeyPair(keyId = 'kd_live_2027'): Promise<Ed25519KeyPair> {
  const privBytes = ed.utils.randomPrivateKey();
  const pubBytes = await ed.getPublicKeyAsync(privBytes);
  return {
    keyId,
    algorithm: 'Ed25519',
    privateKeyHex: ed.etc.bytesToHex(privBytes),
    publicKeyHex: ed.etc.bytesToHex(pubBytes),
    createdAt: new Date().toISOString(),
  };
}

export async function derivePublicKeyHex(privateKeyHex: string): Promise<string> {
  const privBytes = ed.etc.hexToBytes(privateKeyHex.trim());
  const pubBytes = await ed.getPublicKeyAsync(privBytes);
  return ed.etc.bytesToHex(pubBytes);
}

/**
 * Signs offline license claims into a compact, tamper-evident token:
 * `KD1.<base64url(canonicalJSON)>.<base64url(ed25519_signature)>`
 */
export async function signOfflineLicense(
  claims: OfflineLicenseClaims,
  privateKeyHex: string,
): Promise<SignedOfflineToken> {
  const privBytes = ed.etc.hexToBytes(privateKeyHex.trim());
  if (privBytes.length !== 32) {
    throw new Error('Ed25519 private key must be 32 bytes (64 hex chars).');
  }

  const normalizedClaims: OfflineLicenseClaims = {
    kid: claims.kid,
    lic: claims.lic,
    sub: claims.sub,
    prd: claims.prd,
    tier: claims.tier,
    seats: claims.seats,
    feat: [...claims.feat],
    iat: claims.iat,
    exp: claims.exp,
    mid: claims.mid?.trim() ? claims.mid.trim() : null,
  };

  const payloadJson = canonicalStringify(normalizedClaims);
  const payloadB64 = bytesToBase64Url(textEncoder.encode(payloadJson));
  const signingInput = `${TOKEN_PREFIX}.${payloadB64}`;
  const sigBytes = await ed.signAsync(textEncoder.encode(signingInput), privBytes);
  const signatureBase64Url = bytesToBase64Url(sigBytes);
  const token = `${signingInput}.${signatureBase64Url}`;

  return {
    token,
    payload: normalizedClaims,
    signatureBase64Url,
    bytesLength: token.length,
  };
}

/**
 * Verifies an offline Ed25519 license token completely offline (no network calls).
 * If the signed payload contains a non-empty `mid` (machine binding), callers MUST
 * supply a matching `machineId` / `expectedMachineId`; omitting it fails closed.
 */
export async function verifyOfflineLicense(
  token: string,
  publicKeyHex: string,
  options?: {
    nowUnix?: number;
    machineId?: string | null;
    expectedMachineId?: string | null;
  },
): Promise<OfflineVerificationResult> {
  const trimmed = token.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return {
      valid: false,
      reason: 'malformed_token',
      error: 'Token must follow the KD1.<payload>.<signature> format.',
      payload: null,
    };
  }

  let pubBytes: Uint8Array;
  let sigBytes: Uint8Array;
  let payloadBytes: Uint8Array;
  try {
    pubBytes = ed.etc.hexToBytes(publicKeyHex.trim());
    if (pubBytes.length !== 32) {
      return {
        valid: false,
        reason: 'invalid_signature',
        error: 'Ed25519 public key must be 32 bytes (64 hex chars).',
        payload: null,
      };
    }
    payloadBytes = base64UrlToBytes(parts[1]);
    sigBytes = base64UrlToBytes(parts[2]);
    if (sigBytes.length !== 64) {
      return {
        valid: false,
        reason: 'invalid_signature',
        error: 'Ed25519 signature must be exactly 64 bytes.',
        payload: null,
      };
    }
  } catch {
    return {
      valid: false,
      reason: 'malformed_token',
      error: 'Failed to decode base64url or hex key material.',
      payload: null,
    };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  let sigOk = false;
  try {
    sigOk = await ed.verifyAsync(sigBytes, textEncoder.encode(signingInput), pubBytes);
  } catch {
    sigOk = false;
  }

  let parsedPayload: OfflineLicenseClaims | null = null;
  try {
    const rawObj = JSON.parse(textDecoder.decode(payloadBytes)) as Partial<OfflineLicenseClaims>;
    if (
      typeof rawObj.lic === 'string' &&
      typeof rawObj.sub === 'string' &&
      typeof rawObj.prd === 'string' &&
      typeof rawObj.tier === 'string' &&
      typeof rawObj.seats === 'number' &&
      Array.isArray(rawObj.feat) &&
      typeof rawObj.iat === 'number'
    ) {
      parsedPayload = {
        kid: typeof rawObj.kid === 'string' ? rawObj.kid : 'unknown',
        lic: rawObj.lic,
        sub: rawObj.sub,
        prd: rawObj.prd,
        tier: rawObj.tier,
        seats: rawObj.seats,
        feat: rawObj.feat.map(String),
        iat: rawObj.iat,
        exp: typeof rawObj.exp === 'number' ? rawObj.exp : null,
        mid: typeof rawObj.mid === 'string' && rawObj.mid.trim() ? rawObj.mid.trim() : null,
      };
    }
  } catch {
    parsedPayload = null;
  }

  if (!sigOk) {
    return {
      valid: false,
      reason: 'invalid_signature',
      error: 'Ed25519 cryptographic signature verification failed (token tampered or wrong public key).',
      payload: parsedPayload,
    };
  }

  if (!parsedPayload) {
    return {
      valid: false,
      reason: 'invalid_payload',
      error: 'Signed payload is missing required license claims.',
      payload: null,
    };
  }

  const nowUnix = options?.nowUnix ?? Math.floor(Date.now() / 1000);
  if (parsedPayload.exp !== null && nowUnix > parsedPayload.exp) {
    return {
      valid: false,
      reason: 'expired',
      error: `Offline license expired at ${new Date(parsedPayload.exp * 1000).toISOString()}.`,
      payload: parsedPayload,
    };
  }

  const boundMid = parsedPayload.mid?.trim() || null;
  const providedMid = (options?.machineId ?? options?.expectedMachineId)?.trim() || null;
  if (boundMid) {
    if (!providedMid) {
      return {
        valid: false,
        reason: 'machine_mismatch',
        error: `Token is bound to machine "${boundMid}", but no machineId was supplied for verification.`,
        payload: parsedPayload,
      };
    }
    if (boundMid !== providedMid) {
      return {
        valid: false,
        reason: 'machine_mismatch',
        error: `Token is bound to machine "${boundMid}", not "${providedMid}".`,
        payload: parsedPayload,
      };
    }
  }

  return {
    valid: true,
    reason: 'ok',
    error: null,
    payload: parsedPayload,
  };
}

/**
 * Helper for interactive security demos and unit tests: mutates the payload
 * segment without re-signing so callers can prove Ed25519 rejects tampering.
 */
export function tamperOfflineTokenPayload(
  token: string,
  patch: Partial<OfflineLicenseClaims>,
): string {
  const parts = token.trim().split('.');
  if (parts.length !== 3) {
    throw new Error('Cannot tamper malformed token');
  }
  const existing = JSON.parse(textDecoder.decode(base64UrlToBytes(parts[1]))) as OfflineLicenseClaims;
  const tampered: OfflineLicenseClaims = { ...existing, ...patch };
  const tamperedB64 = bytesToBase64Url(textEncoder.encode(canonicalStringify(tampered)));
  return `${parts[0]}.${tamperedB64}.${parts[2]}`;
}
