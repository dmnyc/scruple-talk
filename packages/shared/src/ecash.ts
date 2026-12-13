import { blake3 } from '@noble/hashes/blake3.js';
import type { ScrupleNetwork } from './scruple-address.js';

/** Portable SIP-0002 bearer token prefix (`scashA...`). */
export const SCASH_TOKEN_PREFIX = 'scashA';
export const SCASH_TOKEN_VERSION_V1 = 0x01;
export const SCASH_SUITE_PQ_STARK_BLAKE3 = 0x01;
export const SCASH_TOKEN_CHECKSUM_LEN = 4;
export const SCASH_MAX_URL_LEN = 256;
export const SCASH_MAX_MEMO_LEN = 256;
export const SCASH_MAX_LOCK_DESC_LEN = 512;
export const SCASH_MAX_TOKEN_NOTES = 256;
export const SCASH_MAX_SWAP_INPUTS = 4;
export const SCASH_MAX_TREE_LEAVES = 1 << 28; // 2^28
export const SCASH_MAX_NOTE_AMOUNT = (1n << 62n) - 1n; // 1 <= amount < 2^62
export const SCASH_NOTE_FLAG_HAS_LOCK_DESCRIPTOR = 0x01;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

const DOMAIN_TOKEN = TEXT_ENCODER.encode('scruple-ecash-token-v1');
const DOMAIN_NOTE_ID = TEXT_ENCODER.encode('scruple-ecash-noteid-v1');
const DOMAIN_COMMITMENT = TEXT_ENCODER.encode('scruple-ecash-cm-v1');
const DOMAIN_NULLIFIER = TEXT_ENCODER.encode('scruple-ecash-nf-v1');
const BEARER_LOCK_HASH = new Uint8Array(32);

export interface ScashCompactNote {
  treeId: number;
  leafIndex: number;
  amount: bigint;
  secret: Uint8Array; // 32 bytes
  lockDesc: Uint8Array | null;
}

export interface DecodedScashToken {
  version: number;
  suiteId: number;
  fedId: string; // 64 lowercase hex
  fedIdBytes: Uint8Array; // 32 bytes
  gatewayUrl: string;
  memo: string;
  notes: ScashCompactNote[];
  totalAmountGrains: bigint;
}

export interface ValidatedBearerScashToken extends DecodedScashToken {
  rawToken: string;
  treeId: number;
  nullifiers: string[];
}

export type ParseScashTokenResult =
  | { ok: true; token: DecodedScashToken }
  | { ok: false; code: string; error: string };

export type ValidateBearerScashTokenResult =
  | { ok: true; token: ValidatedBearerScashToken }
  | { ok: false; code: string; error: string };

export interface EcashMintInfoDTO {
  network: ScrupleNetwork;
  url: string;
  federationId: string | null;
}

export interface EcashConfigDTO {
  enabled: boolean;
  acceptedNetworks: ScrupleNetwork[];
  mints: EcashMintInfoDTO[];
}

export interface EcashPaymentDTO {
  id: string;
  network: ScrupleNetwork;
  federationId: string;
  gatewayUrl: string;
  grossGrains: number;
  feeGrains: number;
  netGrains: number;
  receivedNoteId: string | null;
  receivedAt: number;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function u32LeBytes(val: number): Uint8Array {
  const buf = new Uint8Array(4);
  const view = new DataView(buf.buffer);
  view.setUint32(0, val >>> 0, true);
  return buf;
}

function u64LeBytes(val: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, val, true);
  return buf;
}

function base64UrlDecodeNoPad(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  if (input.length % 4 === 1) return null;
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  if (typeof Buffer !== 'undefined') {
    const decoded = Buffer.from(padded, 'base64');
    // Reject non-canonical trailing bits by checking roundtrip
    const canonical = decoded.toString('base64url');
    if (canonical !== input) return null;
    return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  }
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function base64UrlEncodeNoPad(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Compute the 4-byte SIP-0002 BLAKE3 integrity checksum over raw TokenV1 payload bytes:
 * `BLAKE3("scruple-ecash-token-v1" || payload)[0..4]`
 */
export function computeScashTokenChecksum(payload: Uint8Array): Uint8Array {
  return blake3(concatBytes(DOMAIN_TOKEN, payload)).slice(0, SCASH_TOKEN_CHECKSUM_LEN);
}

class BinaryDecoder {
  private offset = 0;
  constructor(private readonly data: Uint8Array) {}

  get remaining(): number {
    return this.data.length - this.offset;
  }

  readU8(): number {
    if (this.offset >= this.data.length) {
      throw new Error('Unexpected EOF while decoding token.');
    }
    const v = this.data[this.offset];
    this.offset += 1;
    return v;
  }

  readExact(len: number): Uint8Array {
    if (len < 0 || this.offset + len > this.data.length) {
      throw new Error('Unexpected EOF while reading token field.');
    }
    const slice = this.data.slice(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }

  /** Strict canonical unsigned LEB128 varint (up to u64). */
  readVarintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i += 1) {
      const byte = this.readU8();
      // Reject overlong / non-canonical encodings (trailing zero continuation byte)
      if (i > 0 && byte === 0) {
        throw new Error('Non-canonical varint in token.');
      }
      // 10th byte for u64 can only carry bit 0 (value 1)
      if (i === 9 && byte > 1) {
        throw new Error('Varint overflow in token.');
      }
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
    }
    throw new Error('Varint overflow in token.');
  }

  readVarintNumber(max: number): number {
    const v = this.readVarintBigInt();
    if (v > BigInt(max)) {
      throw new Error(`Varint value ${v} exceeds maximum ${max}.`);
    }
    return Number(v);
  }

  ensureEof(): void {
    if (this.offset !== this.data.length) {
      throw new Error(`Token contains ${this.data.length - this.offset} unexpected trailing byte(s).`);
    }
  }
}

function writeVarint(out: number[], value: bigint | number): void {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n) throw new Error('Varint cannot be negative.');
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

/**
 * Encode a SIP-0002 `TokenV1` structure into a canonical `scashA...` string.
 * Primarily useful for tests and tooling.
 */
export function encodeScashToken(input: {
  version?: number;
  suiteId?: number;
  fedId: string;
  gatewayUrl: string;
  memo?: string;
  notes: Array<{
    treeId: number;
    leafIndex: number;
    amount: bigint | number;
    secret: Uint8Array;
    lockDesc?: Uint8Array | null;
  }>;
}): string {
  const version = input.version ?? SCASH_TOKEN_VERSION_V1;
  const suiteId = input.suiteId ?? SCASH_SUITE_PQ_STARK_BLAKE3;
  const fedBytes = hexToBytes(input.fedId);
  if (!fedBytes || fedBytes.length !== 32) {
    throw new Error('fedId must be a 64-char hex string.');
  }

  const out: number[] = [];
  out.push(version & 0xff, suiteId & 0xff);
  for (const b of fedBytes) out.push(b);

  const urlBytes = TEXT_ENCODER.encode(input.gatewayUrl);
  writeVarint(out, urlBytes.length);
  for (const b of urlBytes) out.push(b);

  const memoBytes = TEXT_ENCODER.encode(input.memo ?? '');
  writeVarint(out, memoBytes.length);
  for (const b of memoBytes) out.push(b);

  writeVarint(out, input.notes.length);
  for (const note of input.notes) {
    if (note.secret.length !== 32) {
      throw new Error('Note secret must be 32 bytes.');
    }
    writeVarint(out, note.treeId);
    writeVarint(out, note.leafIndex);
    writeVarint(out, typeof note.amount === 'bigint' ? note.amount : BigInt(note.amount));
    const hasLock = note.lockDesc !== undefined && note.lockDesc !== null;
    out.push(hasLock ? SCASH_NOTE_FLAG_HAS_LOCK_DESCRIPTOR : 0);
    for (const b of note.secret) out.push(b);
    if (hasLock && note.lockDesc) {
      writeVarint(out, note.lockDesc.length);
      for (const b of note.lockDesc) out.push(b);
    }
  }

  const payload = new Uint8Array(out);
  const checksum = computeScashTokenChecksum(payload);
  return `${SCASH_TOKEN_PREFIX}${base64UrlEncodeNoPad(concatBytes(payload, checksum))}`;
}

/** Extract a candidate `scashA...` token from free-form text (trimming whitespace/prefixes). */
export function extractScashToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/scashA[A-Za-z0-9_-]+/);
  return match ? match[0] : null;
}

/**
 * Strictly decode a SIP-0002 `scashA...` token string, verifying prefix, Base64url encoding,
 * 4-byte BLAKE3 integrity checksum, canonical varints, field bounds, and zero trailing bytes.
 */
export function parseScashToken(rawToken: unknown): ParseScashTokenResult {
  if (typeof rawToken !== 'string') {
    return { ok: false, code: 'invalid_ecash_token', error: 'eCash token must be a string.' };
  }
  const trimmed = rawToken.trim();
  if (!trimmed) {
    return { ok: false, code: 'invalid_ecash_token', error: 'eCash token cannot be empty.' };
  }
  if (!trimmed.startsWith(SCASH_TOKEN_PREFIX)) {
    return {
      ok: false,
      code: 'invalid_ecash_token',
      error: 'Invalid eCash token prefix (expected scashA...).',
    };
  }

  const b64 = trimmed.slice(SCASH_TOKEN_PREFIX.length);
  const raw = base64UrlDecodeNoPad(b64);
  if (!raw) {
    return {
      ok: false,
      code: 'invalid_ecash_token',
      error: 'Invalid Base64url encoding in eCash token.',
    };
  }
  if (raw.length < SCASH_TOKEN_CHECKSUM_LEN + 2) {
    return {
      ok: false,
      code: 'invalid_ecash_token',
      error: 'eCash token is truncated.',
    };
  }

  const payload = raw.slice(0, raw.length - SCASH_TOKEN_CHECKSUM_LEN);
  const checksum = raw.slice(raw.length - SCASH_TOKEN_CHECKSUM_LEN);
  const expected = computeScashTokenChecksum(payload);
  for (let i = 0; i < SCASH_TOKEN_CHECKSUM_LEN; i += 1) {
    if (checksum[i] !== expected[i]) {
      return {
        ok: false,
        code: 'invalid_ecash_checksum',
        error: 'eCash token BLAKE3 checksum mismatch (corrupted or truncated token).',
      };
    }
  }

  try {
    const dec = new BinaryDecoder(payload);
    const version = dec.readU8();
    if (version !== SCASH_TOKEN_VERSION_V1) {
      return {
        ok: false,
        code: 'unsupported_token_version',
        error: `Unsupported eCash token version ${version}.`,
      };
    }

    const suiteId = dec.readU8();
    if (suiteId === 0) {
      return { ok: false, code: 'invalid_ecash_token', error: 'Token suite_id cannot be 0.' };
    }

    const fedIdBytes = dec.readExact(32);
    const fedId = bytesToHex(fedIdBytes);

    const urlLen = dec.readVarintNumber(SCASH_MAX_URL_LEN);
    const gatewayUrl = TEXT_DECODER.decode(dec.readExact(urlLen));

    const memoLen = dec.readVarintNumber(SCASH_MAX_MEMO_LEN);
    const memo = TEXT_DECODER.decode(dec.readExact(memoLen));

    const noteCount = dec.readVarintNumber(SCASH_MAX_TOKEN_NOTES);
    if (noteCount === 0) {
      return { ok: false, code: 'invalid_ecash_token', error: 'eCash token contains zero notes.' };
    }

    const notes: ScashCompactNote[] = [];
    let totalAmountGrains = 0n;

    for (let i = 0; i < noteCount; i += 1) {
      const treeId = dec.readVarintNumber(0xffff_ffff);
      const leafIndex = dec.readVarintNumber(SCASH_MAX_TREE_LEAVES - 1);
      const amount = dec.readVarintBigInt();
      if (amount <= 0n || amount > SCASH_MAX_NOTE_AMOUNT) {
        return {
          ok: false,
          code: 'invalid_ecash_token',
          error: `Note amount ${amount} is out of valid SIP-0002 bounds.`,
        };
      }
      const flags = dec.readU8();
      if ((flags & ~SCASH_NOTE_FLAG_HAS_LOCK_DESCRIPTOR) !== 0) {
        return {
          ok: false,
          code: 'invalid_ecash_token',
          error: `Token note has reserved flag bits set (0x${flags.toString(16)}).`,
        };
      }
      const secret = dec.readExact(32);
      let lockDesc: Uint8Array | null = null;
      if ((flags & SCASH_NOTE_FLAG_HAS_LOCK_DESCRIPTOR) !== 0) {
        const lockLen = dec.readVarintNumber(SCASH_MAX_LOCK_DESC_LEN);
        if (lockLen === 0) {
          return {
            ok: false,
            code: 'invalid_ecash_token',
            error: 'Token note lock flag set with zero-length lock descriptor.',
          };
        }
        lockDesc = dec.readExact(lockLen);
      }
      totalAmountGrains += amount;
      notes.push({ treeId, leafIndex, amount, secret, lockDesc });
    }

    dec.ensureEof();

    return {
      ok: true,
      token: {
        version,
        suiteId,
        fedId,
        fedIdBytes,
        gatewayUrl,
        memo,
        notes,
        totalAmountGrains,
      },
    };
  } catch (err) {
    return {
      ok: false,
      code: 'invalid_ecash_token',
      error: err instanceof Error ? err.message : 'Malformed eCash token payload.',
    };
  }
}

/**
 * Strictly decode and pre-validate an unconditional SIP-0002 bearer token suitable for
 * relay admission redemption:
 * - `suiteId === 1` (`SUITE_PQ_STARK_BLAKE3`)
 * - `1 <= notes.length <= 4` (`MAX_SWAP_INPUTS`)
 * - all notes belong to a single `treeId`
 * - unconditional bearer only (`lockDesc === null`)
 * - no duplicate `(treeId, leafIndex)` or duplicate nullifiers
 */
export function validateBearerScashToken(rawToken: unknown): ValidateBearerScashTokenResult {
  const parsed = parseScashToken(rawToken);
  if (!parsed.ok) return parsed;

  const token = parsed.token;
  const trimmed = (rawToken as string).trim();

  if (token.suiteId !== SCASH_SUITE_PQ_STARK_BLAKE3) {
    return {
      ok: false,
      code: 'invalid_ecash_token',
      error: `Unsupported eCash cipher suite 0x${token.suiteId.toString(16)}.`,
    };
  }

  if (token.notes.length === 0 || token.notes.length > SCASH_MAX_SWAP_INPUTS) {
    return {
      ok: false,
      code: 'invalid_ecash_token',
      error: `eCash token must contain between 1 and ${SCASH_MAX_SWAP_INPUTS} notes (got ${token.notes.length}).`,
    };
  }

  const firstTreeId = token.notes[0].treeId;
  const seenLeaves = new Set<string>();
  const seenNullifiers = new Set<string>();
  const nullifiers: string[] = [];

  for (const note of token.notes) {
    if (note.treeId !== firstTreeId) {
      return {
        ok: false,
        code: 'invalid_ecash_token',
        error: 'All notes in an eCash token must belong to the same commitment tree.',
      };
    }
    if (note.lockDesc !== null) {
      return {
        ok: false,
        code: 'ecash_locked_token_unsupported',
        error: 'Locked eCash tokens (P2PK/HTLC) are not accepted; submit an unconditional bearer token.',
      };
    }
    const leafKey = `${note.treeId}:${note.leafIndex}`;
    if (seenLeaves.has(leafKey)) {
      return {
        ok: false,
        code: 'invalid_ecash_token',
        error: 'eCash token contains duplicate note leaf indices.',
      };
    }
    seenLeaves.add(leafKey);

    const noteId = blake3(concatBytes(DOMAIN_NOTE_ID, note.secret));
    const cm = blake3(
      concatBytes(
        DOMAIN_COMMITMENT,
        token.fedIdBytes,
        u32LeBytes(note.treeId),
        u64LeBytes(note.amount),
        BEARER_LOCK_HASH,
        noteId,
      ),
    );
    const nf = bytesToHex(
      blake3(
        concatBytes(
          DOMAIN_NULLIFIER,
          token.fedIdBytes,
          u32LeBytes(note.treeId),
          cm,
          note.secret,
        ),
      ),
    );
    if (seenNullifiers.has(nf)) {
      return {
        ok: false,
        code: 'invalid_ecash_token',
        error: 'eCash token contains duplicate note nullifiers.',
      };
    }
    seenNullifiers.add(nf);
    nullifiers.push(nf);
  }

  if (token.totalAmountGrains > BigInt(Number.MAX_SAFE_INTEGER)) {
    return {
      ok: false,
      code: 'invalid_ecash_token',
      error: 'eCash token total exceeds safe integer range.',
    };
  }

  return {
    ok: true,
    token: {
      ...token,
      rawToken: trimmed,
      treeId: firstTreeId,
      nullifiers,
    },
  };
}
