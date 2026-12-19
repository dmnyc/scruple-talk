import { createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isValidNostrEventShape,
  timingSafeStringEqual,
  verifyEventSignature,
} from '@scruple-talk/relay';
import {
  normalizePubkey,
  type ApiError,
  type AuthChallengeResponse,
  type AuthSessionResponse,
  type NostrEvent,
  type WhitelistStore,
} from '@scruple-talk/shared';
import type { DatabaseSync } from '@scruple-talk/shared/db';

export const SESSION_COOKIE_NAME = 'scruple_session';
export const SESSION_HMAC_KV_KEY = 'session_hmac_secret';
export const NIP98_HTTP_AUTH_KIND = 27235;
export const DEFAULT_CHALLENGE_TTL_SECONDS = 300; // 5 minutes
export const DEFAULT_SESSION_TTL_SECONDS = 604_800; // 7 days
export const DEFAULT_AUTH_SKEW_SECONDS = 120; // ±120 seconds
export const DEFAULT_MAX_ACTIVE_CHALLENGES = 10_000;
const MAX_AUTH_BODY_BYTES = 16_384;
const LOWER_HEX_64_RE = /^[0-9a-f]{64}$/;

export interface AuthSessionServiceOptions {
  db: DatabaseSync;
  whitelistStore: WhitelistStore;
  sessionSecret?: string;
  publicUrl?: string | null;
  challengeTtlSeconds?: number;
  sessionTtlSeconds?: number;
  authSkewSeconds?: number;
  maxActiveChallenges?: number;
  nowSeconds?: () => number;
}

export type WhitelistedRequestAuthResult =
  | { ok: true; pubkey: string; method: 'cookie' | 'nip98' }
  | { ok: false; status: 401 | 403; error: string; message: string };

interface SessionCookiePayload {
  pubkey: string;
  exp: number;
}

function firstHeaderValue(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return '';
  return raw.split(',')[0]?.trim() ?? '';
}

export function isHttpsRequest(req: IncomingMessage): boolean {
  const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto']).toLowerCase();
  if (forwardedProto === 'https') return true;
  if (forwardedProto === 'http') return false;
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

export function parseCookieHeader(
  rawCookie: string | string[] | undefined,
  cookieName: string,
): string | null {
  const header = Array.isArray(rawCookie) ? rawCookie.join('; ') : (rawCookie ?? '');
  if (!header) return null;
  const parts = header.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (name === cookieName) {
      return trimmed.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

function getTagValues(event: NostrEvent, name: string): string[] {
  return event.tags
    .filter((t) => t.length >= 2 && t[0] === name && typeof t[1] === 'string')
    .map((t) => t[1]);
}

function normalizeHttpUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function buildExpectedRequestUrls(
  req: IncomingMessage,
  publicUrl: string | null,
): Set<string> {
  const urls = new Set<string>();
  let pathname = '/';
  let search = '';
  try {
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    pathname = parsed.pathname;
    search = parsed.search;
  } catch {
    return urls;
  }

  const proto = isHttpsRequest(req) ? 'https' : 'http';
  const forwardedHost = firstHeaderValue(req.headers['x-forwarded-host']);
  const directHost = firstHeaderValue(req.headers.host);

  const addCandidate = (candidate: string): void => {
    const normalized = normalizeHttpUrl(candidate);
    if (normalized) urls.add(normalized);
  };

  if (forwardedHost) {
    addCandidate(`${proto}://${forwardedHost}${pathname}${search}`);
  }
  if (directHost) {
    addCandidate(`${proto}://${directHost}${pathname}${search}`);
    if (proto === 'https') {
      addCandidate(`http://${directHost}${pathname}${search}`);
    }
  }
  if (publicUrl) {
    const trimmedBase = publicUrl.replace(/\/+$/, '');
    addCandidate(`${trimmedBase}${pathname}${search}`);
  }

  return urls;
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number; error: string; message: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        resolve({
          ok: false,
          status: 413,
          error: 'payload_too_large',
          message: `Request body exceeds maximum size of ${maxBytes} bytes.`,
        });
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({ ok: true, body: {} });
        return;
      }
      try {
        resolve({ ok: true, body: JSON.parse(raw) });
      } catch {
        resolve({
          ok: false,
          status: 400,
          error: 'invalid_json',
          message: 'Request body must be valid JSON.',
        });
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        status: 400,
        error: 'body_read_error',
        message: 'Failed to read request body.',
      });
    });
  });
}

function loadOrCreateHmacSecret(db: DatabaseSync, configuredSecret?: string): Buffer {
  const trimmed = configuredSecret?.trim();
  if (trimmed && trimmed.length > 0) {
    return Buffer.from(trimmed, 'utf8');
  }

  const selectStmt = db.prepare('SELECT value FROM server_kv WHERE key = ? LIMIT 1');
  const existing = selectStmt.get(SESSION_HMAC_KV_KEY) as { value: string } | undefined;
  if (existing && typeof existing.value === 'string' && existing.value.length > 0) {
    return Buffer.from(existing.value, 'hex');
  }

  const generatedHex = randomBytes(32).toString('hex');
  db.prepare('INSERT OR IGNORE INTO server_kv (key, value) VALUES (?, ?)').run(
    SESSION_HMAC_KV_KEY,
    generatedHex,
  );
  const reloaded = selectStmt.get(SESSION_HMAC_KV_KEY) as { value: string } | undefined;
  return Buffer.from(reloaded?.value || generatedHex, 'hex');
}

function sendJsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
  res.setHeader('Cache-Control', 'private, no-store');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.end(payload);
}

function sendErrorResponse(
  res: ServerResponse,
  statusCode: number,
  error: string,
  message: string,
): void {
  const dto: ApiError = { error, message };
  sendJsonResponse(res, statusCode, dto);
}

export class AuthSessionService {
  private readonly whitelistStore: WhitelistStore;
  private readonly hmacSecret: Buffer;
  private readonly publicUrl: string | null;
  private readonly challengeTtlSeconds: number;
  private readonly sessionTtlSeconds: number;
  private readonly authSkewSeconds: number;
  private readonly maxActiveChallenges: number;
  private readonly nowSeconds: () => number;
  // Bounded FIFO map of active single-use challenges: nonce -> expiresAtSec
  private readonly challenges = new Map<string, number>();

  constructor(options: AuthSessionServiceOptions) {
    this.whitelistStore = options.whitelistStore;
    this.hmacSecret = loadOrCreateHmacSecret(
      options.db,
      options.sessionSecret ?? process.env.SESSION_SECRET,
    );
    this.publicUrl = options.publicUrl ?? null;
    this.challengeTtlSeconds = options.challengeTtlSeconds ?? DEFAULT_CHALLENGE_TTL_SECONDS;
    this.sessionTtlSeconds = options.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
    this.authSkewSeconds = options.authSkewSeconds ?? DEFAULT_AUTH_SKEW_SECONDS;
    this.maxActiveChallenges = options.maxActiveChallenges ?? DEFAULT_MAX_ACTIVE_CHALLENGES;
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private pruneExpiredChallenges(nowSec: number): void {
    for (const [nonce, exp] of this.challenges.entries()) {
      if (exp <= nowSec) {
        this.challenges.delete(nonce);
      }
    }
  }

  issueChallenge(): AuthChallengeResponse {
    const nowSec = this.nowSeconds();
    this.pruneExpiredChallenges(nowSec);

    while (this.challenges.size >= this.maxActiveChallenges) {
      const oldestKey = this.challenges.keys().next().value;
      if (oldestKey === undefined) break;
      this.challenges.delete(oldestKey);
    }

    const challenge = randomBytes(32).toString('hex');
    const expiresAt = nowSec + this.challengeTtlSeconds;
    this.challenges.set(challenge, expiresAt);
    return { challenge, expiresAt };
  }

  signSessionToken(pubkey: string, expiresAt: number): string {
    const payload: SessionCookiePayload = { pubkey, exp: expiresAt };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigB64 = createHmac('sha256', this.hmacSecret)
      .update(payloadB64)
      .digest('base64url');
    return `${payloadB64}.${sigB64}`;
  }

  verifySessionToken(token: string): SessionCookiePayload | null {
    const dotIdx = token.indexOf('.');
    if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) {
      return null;
    }
    const payloadB64 = token.slice(0, dotIdx);
    const sigB64 = token.slice(dotIdx + 1);
    if (!payloadB64 || !sigB64) return null;

    const expectedSigB64 = createHmac('sha256', this.hmacSecret)
      .update(payloadB64)
      .digest('base64url');
    if (!timingSafeStringEqual(sigB64, expectedSigB64)) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return null;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Partial<SessionCookiePayload>;
    if (typeof rec.pubkey !== 'string' || !LOWER_HEX_64_RE.test(rec.pubkey)) {
      return null;
    }
    if (typeof rec.exp !== 'number' || !Number.isSafeInteger(rec.exp)) {
      return null;
    }
    if (rec.exp <= this.nowSeconds()) {
      return null;
    }

    return { pubkey: rec.pubkey, exp: rec.exp };
  }

  buildSetSessionCookieHeader(token: string, secure: boolean): string {
    const base = `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/api; Max-Age=${this.sessionTtlSeconds}`;
    return secure ? `${base}; Secure` : base;
  }

  buildClearSessionCookieHeader(secure: boolean): string {
    const base = `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/api; Max-Age=0`;
    return secure ? `${base}; Secure` : base;
  }

  private verifyNip98Header(req: IncomingMessage): { ok: true; pubkey: string } | { ok: false; message: string } {
    const rawHeader = firstHeaderValue(req.headers.authorization);
    const match = /^Nostr\s+([A-Za-z0-9+/=_-]+)$/i.exec(rawHeader);
    if (!match) {
      return { ok: false, message: 'Malformed Nostr Authorization header.' };
    }

    let parsed: unknown;
    try {
      const normalizedB64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
      const json = Buffer.from(normalizedB64, 'base64').toString('utf8');
      parsed = JSON.parse(json);
    } catch {
      return { ok: false, message: 'Invalid base64 JSON in Nostr Authorization header.' };
    }

    if (!isValidNostrEventShape(parsed) || parsed.kind !== NIP98_HTTP_AUTH_KIND) {
      return { ok: false, message: 'NIP-98 authorization event must be a valid kind 27235 event.' };
    }

    const nowSec = this.nowSeconds();
    if (Math.abs(nowSec - parsed.created_at) > this.authSkewSeconds) {
      return { ok: false, message: 'NIP-98 authorization event timestamp is outside allowed window.' };
    }

    const expectedMethod = (req.method ?? 'GET').toUpperCase();
    const methods = getTagValues(parsed, 'method').map((m) => m.trim().toUpperCase());
    if (!methods.includes(expectedMethod)) {
      return { ok: false, message: 'NIP-98 method tag does not match request method.' };
    }

    const expectedUrls = buildExpectedRequestUrls(req, this.publicUrl);
    const uTags = getTagValues(parsed, 'u')
      .map((u) => normalizeHttpUrl(u))
      .filter((u): u is string => u !== null);
    if (uTags.length === 0 || !uTags.some((u) => expectedUrls.has(u))) {
      return { ok: false, message: 'NIP-98 u tag does not match request URL.' };
    }

    if (!verifyEventSignature(parsed)) {
      return { ok: false, message: 'Invalid NIP-98 event id or signature.' };
    }

    return { ok: true, pubkey: parsed.pubkey };
  }

  /**
   * Authenticate an HTTP request via either `Authorization: Nostr <base64>` (NIP-98)
   * or the HMAC-signed `scruple_session` cookie, then re-verify live whitelist membership.
   */
  authenticateWhitelistedRequest(req: IncomingMessage): WhitelistedRequestAuthResult {
    const rawExpectedPubkey = firstHeaderValue(req.headers['x-scruple-pubkey']);
    const hasExpectedPubkeyHeader = rawExpectedPubkey.length > 0;
    const expectedPubkey = hasExpectedPubkeyHeader ? normalizePubkey(rawExpectedPubkey) : null;

    const rawAuth = firstHeaderValue(req.headers.authorization);
    let authedPubkey: string | null = null;
    let authMethod: 'cookie' | 'nip98' = 'cookie';

    if (/^Nostr\s+/i.test(rawAuth)) {
      const nip98 = this.verifyNip98Header(req);
      if (!nip98.ok) {
        return { ok: false, status: 401, error: 'unauthorized', message: nip98.message };
      }
      authedPubkey = nip98.pubkey;
      authMethod = 'nip98';
    } else {
      const cookieVal = parseCookieHeader(req.headers.cookie, SESSION_COOKIE_NAME);
      if (!cookieVal) {
        return {
          ok: false,
          status: 401,
          error: 'unauthorized',
          message: 'Authentication required.',
        };
      }
      const verified = this.verifySessionToken(cookieVal);
      if (!verified) {
        return {
          ok: false,
          status: 401,
          error: 'unauthorized',
          message: 'Invalid or expired session cookie.',
        };
      }
      authedPubkey = verified.pubkey;
      authMethod = 'cookie';
    }

    if (hasExpectedPubkeyHeader && (!expectedPubkey || expectedPubkey !== authedPubkey)) {
      return {
        ok: false,
        status: 401,
        error: 'session_pubkey_mismatch',
        message: 'Authenticated session pubkey does not match X-Scruple-Pubkey header.',
      };
    }

    // Re-check whitelist LIVE on every request
    if (!this.whitelistStore.isWhitelisted(authedPubkey)) {
      return {
        ok: false,
        status: 403,
        error: 'not_whitelisted',
        message: 'Active whitelist membership required.',
      };
    }

    return { ok: true, pubkey: authedPubkey, method: authMethod };
  }

  /**
   * Handle `/api/auth/challenge`, `/api/auth/session`, and `/api/auth/logout`.
   * Returns `true` if the route was handled, `false` otherwise.
   */
  async handleAuthRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      return false;
    }

    if (
      pathname !== '/api/auth/challenge' &&
      pathname !== '/api/auth/session' &&
      pathname !== '/api/auth/logout'
    ) {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Scruple-Pubkey');
      res.end();
      return true;
    }

    if (pathname === '/api/auth/challenge') {
      if (method !== 'GET') {
        sendErrorResponse(res, 405, 'method_not_allowed', 'Expected GET /api/auth/challenge.');
        return true;
      }
      const challenge = this.issueChallenge();
      sendJsonResponse(res, 200, challenge);
      return true;
    }

    if (pathname === '/api/auth/logout') {
      if (method !== 'POST') {
        sendErrorResponse(res, 405, 'method_not_allowed', 'Expected POST /api/auth/logout.');
        return true;
      }
      const clearHeader = this.buildClearSessionCookieHeader(isHttpsRequest(req));
      sendJsonResponse(res, 200, { ok: true }, { 'Set-Cookie': clearHeader });
      return true;
    }

    // POST /api/auth/session
    if (method !== 'POST') {
      sendErrorResponse(res, 405, 'method_not_allowed', 'Expected POST /api/auth/session.');
      return true;
    }

    const bodyResult = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    if (!bodyResult.ok) {
      sendErrorResponse(res, bodyResult.status, bodyResult.error, bodyResult.message);
      return true;
    }

    const rawBody = bodyResult.body;
    const rawEvent =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as { event?: unknown }).event
        : undefined;

    if (!isValidNostrEventShape(rawEvent)) {
      sendErrorResponse(res, 400, 'invalid_event', 'Request body must include a valid Nostr event.');
      return true;
    }

    if (rawEvent.kind !== NIP98_HTTP_AUTH_KIND) {
      sendErrorResponse(
        res,
        401,
        'invalid_event_kind',
        `Session auth event must be kind ${NIP98_HTTP_AUTH_KIND}.`,
      );
      return true;
    }

    const nowSec = this.nowSeconds();
    if (Math.abs(nowSec - rawEvent.created_at) > this.authSkewSeconds) {
      sendErrorResponse(
        res,
        401,
        'expired_event',
        `Session auth event created_at must be within ±${this.authSkewSeconds}s of server time.`,
      );
      return true;
    }

    this.pruneExpiredChallenges(nowSec);
    const challengeTags = getTagValues(rawEvent, 'challenge');
    let matchedNonce: string | null = null;
    for (const nonce of challengeTags) {
      const exp = this.challenges.get(nonce);
      if (exp !== undefined && exp > nowSec) {
        matchedNonce = nonce;
        break;
      }
    }

    if (!matchedNonce) {
      sendErrorResponse(
        res,
        401,
        'invalid_challenge',
        'Missing, expired, or already-used authentication challenge.',
      );
      return true;
    }

    if (!verifyEventSignature(rawEvent)) {
      sendErrorResponse(res, 401, 'invalid_signature', 'Event id or Schnorr signature is invalid.');
      return true;
    }

    // Strictly single-use challenge consumption after cryptographic verification
    this.challenges.delete(matchedNonce);

    if (!this.whitelistStore.isWhitelisted(rawEvent.pubkey)) {
      sendErrorResponse(
        res,
        403,
        'not_whitelisted',
        'Pubkey is not on the Scruple Talk whitelist.',
      );
      return true;
    }

    const expiresAt = nowSec + this.sessionTtlSeconds;
    const token = this.signSessionToken(rawEvent.pubkey, expiresAt);
    const cookieHeader = this.buildSetSessionCookieHeader(token, isHttpsRequest(req));
    const responseBody: AuthSessionResponse = {
      pubkey: rawEvent.pubkey,
      expiresAt,
    };

    sendJsonResponse(res, 200, responseBody, { 'Set-Cookie': cookieHeader });
    return true;
  }
}
