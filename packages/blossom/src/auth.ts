import { verifyEvent } from 'nostr-tools';
import type { NostrEvent } from '@scruple-talk/shared';

export type BlossomVerb = 'get' | 'upload' | 'list' | 'delete' | 'media';

export interface BlossomAuthSuccess {
  ok: true;
  event: NostrEvent;
}

export interface BlossomAuthFailure {
  ok: false;
  status: 401 | 403;
  reason: string;
}

export type BlossomAuthResult = BlossomAuthSuccess | BlossomAuthFailure;

export interface ValidateBlossomAuthOptions {
  /** Verb the target endpoint requires (BUD-11 `t` tag). */
  verb: BlossomVerb;
  /** Hostname (no scheme, no port) of this Blossom server. */
  serverHostname: string;
  /** Lowercase hex blob hash implied by the endpoint, when applicable. */
  expectedSha256?: string | null;
  /** Whether at least one matching `x` tag is mandatory (upload/delete). */
  requireX?: boolean;
  /** Maximum allowed future clock skew for `created_at` in seconds. */
  futureSkewSeconds?: number;
  nowSec?: number;
}

const HEX_64_RE = /^[0-9a-f]{64}$/;
const HEX_128_RE = /^[0-9a-f]{128}$/;

function firstHeaderValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function isNostrEventShape(value: unknown): value is NostrEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<NostrEvent>;
  return (
    typeof event.id === 'string' &&
    HEX_64_RE.test(event.id) &&
    typeof event.pubkey === 'string' &&
    HEX_64_RE.test(event.pubkey) &&
    typeof event.sig === 'string' &&
    HEX_128_RE.test(event.sig) &&
    typeof event.created_at === 'number' &&
    Number.isSafeInteger(event.created_at) &&
    typeof event.kind === 'number' &&
    Number.isSafeInteger(event.kind) &&
    typeof event.content === 'string' &&
    Array.isArray(event.tags) &&
    event.tags.every(
      (tag) =>
        Array.isArray(tag) &&
        tag.length >= 1 &&
        tag.every((part) => typeof part === 'string'),
    )
  );
}

/**
 * Parse and cryptographically verify a BUD-11 `Authorization: Nostr <base64url>`
 * token. Returns `null` when the header is missing or malformed.
 */
export function parseBlossomAuthorization(
  rawHeader: string | string[] | undefined,
): NostrEvent | null {
  const header = firstHeaderValue(rawHeader).trim();
  if (!header) return null;
  const match = /^Nostr\s+([A-Za-z0-9_-]+={0,2})$/i.exec(header);
  if (!match) return null;

  let parsed: unknown;
  try {
    const json = Buffer.from(match[1], 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    return null;
  }

  if (!isNostrEventShape(parsed)) return null;
  if (parsed.kind !== 24242) return null;
  try {
    if (!verifyEvent(parsed)) return null;
  } catch {
    return null;
  }
  return parsed;
}

function normalizeServerTagValue(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
    return new URL(withScheme).hostname.toLowerCase();
  } catch {
    return trimmed.replace(/:\d+$/, '');
  }
}

function tagValues(event: NostrEvent, name: string): string[] {
  return event.tags
    .filter((tag) => tag[0] === name && typeof tag[1] === 'string')
    .map((tag) => tag[1]);
}

/**
 * Validate a parsed BUD-11 authorization token against the endpoint
 * requirements. This does NOT check the whitelist; callers should do that
 * separately using the returned `event.pubkey`.
 */
export function validateBlossomAuthorization(
  event: NostrEvent,
  options: ValidateBlossomAuthOptions,
): BlossomAuthResult {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const futureSkew = options.futureSkewSeconds ?? 60;

  if (event.kind !== 24242) {
    return { ok: false, status: 401, reason: 'Authorization token must be kind 24242.' };
  }

  if (event.created_at > nowSec + futureSkew) {
    return {
      ok: false,
      status: 401,
      reason: 'Authorization token created_at is in the future.',
    };
  }

  const expirations = tagValues(event, 'expiration');
  if (expirations.length === 0) {
    return {
      ok: false,
      status: 401,
      reason: 'Authorization token is missing a NIP-40 expiration tag.',
    };
  }
  const expiration = Number.parseInt(expirations[0], 10);
  if (!Number.isSafeInteger(expiration) || expiration <= nowSec) {
    return { ok: false, status: 401, reason: 'Authorization token has expired.' };
  }

  const verbs = tagValues(event, 't').map((v) => v.toLowerCase());
  if (!verbs.includes(options.verb)) {
    return {
      ok: false,
      status: 401,
      reason: `Authorization token must include the "${options.verb}" action.`,
    };
  }

  const serverTags = tagValues(event, 'server');
  if (serverTags.length > 0) {
    const expected = options.serverHostname.trim().toLowerCase();
    const allowed = serverTags.some((tag) => normalizeServerTagValue(tag) === expected);
    if (!allowed) {
      return {
        ok: false,
        status: 401,
        reason: `Authorization token is scoped to a different server (expected ${expected}).`,
      };
    }
  }

  const xTags = tagValues(event, 'x').map((v) => v.toLowerCase());
  if (options.requireX && xTags.length === 0) {
    return {
      ok: false,
      status: 401,
      reason: 'Authorization token is missing an x (blob hash) tag.',
    };
  }
  if (options.expectedSha256) {
    const expected = options.expectedSha256.toLowerCase();
    if (!HEX_64_RE.test(expected)) {
      return { ok: false, status: 401, reason: 'Invalid expected blob hash.' };
    }
    // For GET/HEAD the x tag is optional, but when present it scopes the token
    // to the listed hashes. Upload/delete already require at least one x tag.
    if (xTags.length > 0 && !xTags.includes(expected)) {
      return {
        ok: false,
        status: 401,
        reason: 'Authorization token x tag does not match this blob hash.',
      };
    }
  }

  return { ok: true, event };
}
