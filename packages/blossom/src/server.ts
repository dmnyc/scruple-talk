import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  normalizePubkey,
  type HttpHandler,
  type NostrEvent,
  type WhitelistStore,
} from '@scruple-talk/shared';
import {
  parseBlossomAuthorization,
  validateBlossomAuthorization,
  type BlossomVerb,
} from './auth.js';
import {
  BlossomStore,
  toBlobDescriptor,
  type BlossomBlobRecord,
} from './store.js';

export interface BlossomServerOptions {
  store: BlossomStore;
  whitelistStore: WhitelistStore;
  /** URL path prefix where the Blossom server is mounted. Default `/media`. */
  mountPath?: string;
  /**
   * Public base URL for generated blob descriptors. May be absolute
   * (`https://talk.scruple.money/media`) or relative (`/media`). When omitted,
   * the request origin + mount path is used.
   */
  publicBaseUrl?: string | null;
  /** Require the uploader's pubkey to be on the Scruple Talk whitelist. */
  requireWhitelist?: boolean;
  /** Maximum blob size in bytes. Default 100 MiB. */
  maxUploadBytes?: number;
  /** Accepted MIME type prefixes or exact types. Default image/ + video/. */
  allowedMimeTypes?: readonly string[];
  /** Pubkeys allowed to delete any blob (64-char hex). */
  adminPubkeys?: readonly string[];
  nowSec?: () => number;
}

export interface BlossomServer {
  handler: HttpHandler;
  mountPath: string;
  maxUploadBytes: number;
  allowedMimeTypes: readonly string[];
}

const DEFAULT_MOUNT_PATH = '/media';
const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const DEFAULT_ALLOWED_MIME_TYPES: readonly string[] = ['image/', 'video/'];

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const BLOB_PATH_RE = /^\/([0-9a-f]{64})(?:\.[a-zA-Z0-9]+)?$/i;

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/x-png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/ogg': 'ogv',
  'video/x-matroska': 'mkv',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
};

class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Upload exceeds the maximum size of ${maxBytes} bytes.`);
    this.name = 'BodyTooLargeError';
  }
}

function normalizeMountPath(raw?: string): string {
  const value = (raw ?? DEFAULT_MOUNT_PATH).trim();
  const withSlash = value.startsWith('/') ? value : `/${value}`;
  const trimmed = withSlash.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

function firstHeaderValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function normalizeMimeType(raw: string): string {
  return raw.split(';')[0]?.trim().toLowerCase() ?? '';
}

function isAllowedMimeType(mime: string, allowed: readonly string[]): boolean {
  if (!mime) return false;
  return allowed.some((rule) => {
    const normalized = rule.trim().toLowerCase();
    if (!normalized) return false;
    if (normalized === '*/*') return true;
    return normalized.endsWith('/') ? mime.startsWith(normalized) : mime === normalized;
  });
}

function mimeToExtension(mime: string): string {
  return MIME_EXTENSIONS[mime] ?? 'bin';
}

function getSubpath(pathname: string, mountPath: string): string {
  if (mountPath === '/') return pathname;
  if (pathname === mountPath) return '/';
  return pathname.slice(mountPath.length);
}

function requestOrigin(req: IncomingMessage): string {
  const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto']).toLowerCase();
  const scheme = forwardedProto === 'https' ? 'https' : 'http';
  const host =
    firstHeaderValue(req.headers['x-forwarded-host']) ||
    firstHeaderValue(req.headers.host) ||
    'localhost';
  try {
    return new URL(`${scheme}://${host}`).origin;
  } catch {
    return 'http://localhost';
  }
}

function requestHostname(req: IncomingMessage): string {
  try {
    return new URL(requestOrigin(req)).hostname.toLowerCase();
  } catch {
    return 'localhost';
  }
}

function resolvePublicBaseUrl(
  req: IncomingMessage,
  configured: string | null | undefined,
  mountPath: string,
): string {
  const origin = requestOrigin(req);
  const raw = configured?.trim();
  if (raw) {
    const withoutTrailing = raw.replace(/\/+$/, '');
    if (/^https?:\/\//i.test(withoutTrailing)) return withoutTrailing;
    return `${origin}${withoutTrailing.startsWith('/') ? withoutTrailing : `/${withoutTrailing}`}`;
  }
  return mountPath === '/' ? origin : `${origin}${mountPath}`;
}

function resolveServerHostname(
  req: IncomingMessage,
  configured: string | null | undefined,
): string {
  const raw = configured?.trim();
  if (raw && /^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).hostname.toLowerCase();
    } catch {
      // Fall through to request host.
    }
  }
  return requestHostname(req);
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, X-SHA-256, X-Content-Type, X-Content-Length, Range, If-None-Match, *',
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Allow, X-Reason, Content-Length, Content-Range, Accept-Ranges, ETag',
  );
  res.setHeader('Vary', 'Origin');
}

function sendError(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  reason: string,
): true {
  setCorsHeaders(res);
  const payload = Buffer.from(reason, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(payload.byteLength),
    'X-Reason': reason,
    'Cache-Control': 'no-store',
  });
  if ((req.method ?? 'GET').toUpperCase() === 'HEAD') {
    res.end();
  } else {
    res.end(payload);
  }
  if (!req.readableEnded && !req.destroyed) {
    req.resume();
  }
  return true;
}

function sendJson(res: ServerResponse, status: number, body: unknown): true {
  const payload = JSON.stringify(body);
  setCorsHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
  return true;
}

function allowMethodsFor(subpath: string): string[] | null {
  if (subpath === '/') return ['GET', 'HEAD', 'OPTIONS'];
  if (subpath === '/upload') return ['PUT', 'HEAD', 'OPTIONS'];
  if (subpath.startsWith('/list/')) return ['GET', 'OPTIONS'];
  if (BLOB_PATH_RE.test(subpath)) return ['GET', 'HEAD', 'DELETE', 'OPTIONS'];
  return null;
}

function sendOptions(res: ServerResponse, methods: string[]): true {
  setCorsHeaders(res);
  const allow = methods.join(', ');
  res.writeHead(204, {
    Allow: allow,
    'Access-Control-Allow-Methods': allow,
    'Access-Control-Max-Age': '86400',
  });
  res.end();
  return true;
}

function sendMethodNotAllowed(
  req: IncomingMessage,
  res: ServerResponse,
  methods: string[],
): true {
  setCorsHeaders(res);
  const allow = methods.join(', ');
  res.setHeader('Allow', allow);
  return sendError(req, res, 405, `Method not allowed. Allowed: ${allow}.`);
}

interface ParsedRange {
  start: number;
  end: number;
}

function parseRangeHeader(raw: string, size: number): ParsedRange | 'invalid' | null {
  const value = raw.trim();
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match) return 'invalid';
  const startRaw = match[1];
  const endRaw = match[2];
  if (!startRaw && !endRaw) return 'invalid';

  if (!startRaw) {
    const suffix = Number.parseInt(endRaw, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number.parseInt(startRaw, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'invalid';
  const end = endRaw ? Number.parseInt(endRaw, 10) : size - 1;
  if (!Number.isSafeInteger(end) || end < start) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

async function hashBodyToFile(
  req: IncomingMessage,
  tempPath: string,
  maxBytes: number,
): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  const hasher = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) {
        callback(new BodyTooLargeError(maxBytes));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  await pipeline(req, hasher, createWriteStream(tempPath));
  return { sha256: hash.digest('hex'), size };
}

export function createBlossomServer(options: BlossomServerOptions): BlossomServer {
  const mountPath = normalizeMountPath(options.mountPath);
  const publicBaseUrl = options.publicBaseUrl ?? null;
  const requireWhitelist = options.requireWhitelist ?? true;
  const maxUploadBytes = Math.max(
    1,
    Math.trunc(options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES),
  );
  const allowedMimeTypes = [...(options.allowedMimeTypes ?? DEFAULT_ALLOWED_MIME_TYPES)];
  const adminPubkeys = new Set(
    (options.adminPubkeys ?? [])
      .map((pk) => normalizePubkey(pk))
      .filter((pk): pk is string => Boolean(pk)),
  );
  const nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const store = options.store;
  const whitelistStore = options.whitelistStore;

  const authenticate = (
    req: IncomingMessage,
    verb: BlossomVerb,
    expectedSha256?: string | null,
    requireX = false,
  ):
    | { ok: true; event: NostrEvent }
    | { ok: false; status: 401 | 403; reason: string } => {
    const event = parseBlossomAuthorization(req.headers.authorization);
    if (!event) {
      return { ok: false, status: 401, reason: 'Missing or invalid Nostr authorization token.' };
    }
    return validateBlossomAuthorization(event, {
      verb,
      serverHostname: resolveServerHostname(req, publicBaseUrl),
      expectedSha256: expectedSha256 ?? null,
      requireX,
      nowSec: nowSec(),
    });
  };

  const checkWhitelist = (
    event: NostrEvent,
  ): { ok: true } | { ok: false; status: 403; reason: string } => {
    if (!requireWhitelist) return { ok: true };
    if (whitelistStore.isWhitelisted(event.pubkey)) return { ok: true };
    return {
      ok: false,
      status: 403,
      reason:
        'restricted: pubkey is not whitelisted; send >= 5,000 grains of Scruple to upload media.',
    };
  };

  const handleRoot = async (
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
  ): Promise<boolean> => {
    if (method === 'GET') {
      return sendJson(res, 200, {
        name: 'Scruple Talk Blossom',
        mount_path: mountPath,
        max_upload_bytes: maxUploadBytes,
        allowed_mime_types: allowedMimeTypes,
        whitelist_required: requireWhitelist,
      });
    }
    if (method === 'HEAD') {
      setCorsHeaders(res);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end();
      return true;
    }
    return sendMethodNotAllowed(req, res, ['GET', 'HEAD', 'OPTIONS']);
  };

  const handleUploadPreflight = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    const shaHeader = firstHeaderValue(req.headers['x-sha-256']).trim().toLowerCase();
    if (!shaHeader) {
      return sendError(req, res, 400, 'Missing X-SHA-256 header.');
    }
    if (!HEX_64_RE.test(shaHeader)) {
      return sendError(req, res, 400, 'Invalid X-SHA-256 header. Expected 64 lowercase hex characters.');
    }

    const auth = authenticate(req, 'upload', shaHeader, true);
    if (!auth.ok) return sendError(req, res, auth.status, auth.reason);
    const whitelist = checkWhitelist(auth.event);
    if (!whitelist.ok) return sendError(req, res, whitelist.status, whitelist.reason);

    const lengthRaw = firstHeaderValue(req.headers['x-content-length']).trim();
    if (!lengthRaw) return sendError(req, res, 411, 'Missing X-Content-Length header.');
    const length = Number.parseInt(lengthRaw, 10);
    if (!Number.isSafeInteger(length) || length < 0) {
      return sendError(req, res, 400, 'Invalid X-Content-Length header.');
    }
    if (length > maxUploadBytes) {
      return sendError(
        req,
        res,
        413,
        `Upload exceeds the maximum size of ${maxUploadBytes} bytes.`,
      );
    }

    const mime = normalizeMimeType(firstHeaderValue(req.headers['x-content-type']));
    if (!isAllowedMimeType(mime, allowedMimeTypes)) {
      return sendError(req, res, 415, `Unsupported media type: ${mime || '(missing)'}.`);
    }

    setCorsHeaders(res);
    res.writeHead(200, { 'Cache-Control': 'no-store' });
    res.end();
    return true;
  };

  const handleUpload = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    const shaHeader = firstHeaderValue(req.headers['x-sha-256']).trim().toLowerCase();
    if (shaHeader && !HEX_64_RE.test(shaHeader)) {
      return sendError(req, res, 400, 'Invalid X-SHA-256 header.');
    }

    const auth = authenticate(req, 'upload', shaHeader || null, true);
    if (!auth.ok) return sendError(req, res, auth.status, auth.reason);
    const whitelist = checkWhitelist(auth.event);
    if (!whitelist.ok) return sendError(req, res, whitelist.status, whitelist.reason);

    const lengthRaw = firstHeaderValue(req.headers['content-length']).trim();
    if (!lengthRaw) {
      return sendError(req, res, 411, 'Content-Length header is required for uploads.');
    }
    const contentLength = Number.parseInt(lengthRaw, 10);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      return sendError(req, res, 400, 'Invalid Content-Length header.');
    }
    if (contentLength > maxUploadBytes) {
      return sendError(
        req,
        res,
        413,
        `Upload exceeds the maximum size of ${maxUploadBytes} bytes.`,
      );
    }

    const mime = normalizeMimeType(firstHeaderValue(req.headers['content-type']));
    if (!isAllowedMimeType(mime, allowedMimeTypes)) {
      return sendError(req, res, 415, `Unsupported media type: ${mime || '(missing)'}.`);
    }

    const tempPath = join(store.tempDir, randomUUID());
    let hashed: { sha256: string; size: number };
    try {
      hashed = await hashBodyToFile(req, tempPath, maxUploadBytes);
    } catch (err) {
      store.removeTemp(tempPath);
      if (err instanceof BodyTooLargeError) {
        return sendError(req, res, 413, err.message);
      }
      return sendError(req, res, 400, 'Upload body could not be read.');
    }

    if (hashed.size !== contentLength) {
      store.removeTemp(tempPath);
      return sendError(
        req,
        res,
        400,
        `Content-Length (${contentLength}) does not match received bytes (${hashed.size}).`,
      );
    }

    if (shaHeader && shaHeader !== hashed.sha256) {
      store.removeTemp(tempPath);
      return sendError(
        req,
        res,
        409,
        `X-SHA-256 (${shaHeader}) does not match the uploaded blob hash (${hashed.sha256}).`,
      );
    }

    const authXTags = auth.event.tags
      .filter((tag) => tag[0] === 'x' && typeof tag[1] === 'string')
      .map((tag) => tag[1].toLowerCase());
    if (!authXTags.includes(hashed.sha256)) {
      store.removeTemp(tempPath);
      return sendError(
        req,
        res,
        401,
        'Authorization token x tag does not match the uploaded blob hash.',
      );
    }

    const timestamp = nowSec();
    const extension = mimeToExtension(mime);
    let stored: { created: boolean; record: BlossomBlobRecord };
    try {
      stored = store.storeTempFile(tempPath, {
        sha256: hashed.sha256,
        pubkey: auth.event.pubkey,
        mimeType: mime,
        size: hashed.size,
        extension,
        createdAt: timestamp,
        uploadedAt: timestamp,
      });
    } catch {
      store.removeTemp(tempPath);
      return sendError(req, res, 500, 'Blob could not be persisted.');
    }

    const baseUrl = resolvePublicBaseUrl(req, publicBaseUrl, mountPath);
    return sendJson(
      res,
      stored.created ? 201 : 200,
      toBlobDescriptor(stored.record, baseUrl),
    );
  };

  const handleBlob = async (
    req: IncomingMessage,
    res: ServerResponse,
    subpath: string,
    method: string,
  ): Promise<boolean> => {
    const match = BLOB_PATH_RE.exec(subpath);
    if (!match) return sendError(req, res, 400, 'Malformed blob path.');
    const sha256 = match[1].toLowerCase();

    // Blob retrieval is public so <img>/<video> tags can load media directly.
    // If a token is supplied, it must still be valid (BUD-11 optional GET auth).
    const authorization = req.headers.authorization;
    if (authorization) {
      const event = parseBlossomAuthorization(authorization);
      if (!event) {
        return sendError(req, res, 401, 'Missing or invalid Nostr authorization token.');
      }
      const validation = validateBlossomAuthorization(event, {
        verb: 'get',
        serverHostname: resolveServerHostname(req, publicBaseUrl),
        expectedSha256: sha256,
        requireX: false,
        nowSec: nowSec(),
      });
      if (!validation.ok) return sendError(req, res, validation.status, validation.reason);
    }

    const record = store.get(sha256);
    if (!record || !store.hasFile(sha256)) {
      return sendError(req, res, 404, 'Blob not found.');
    }

    const filePath = store.blobPath(sha256);
    const etag = `"${record.sha256}"`;
    const ifNoneMatch = firstHeaderValue(req.headers['if-none-match']).trim();
    if (ifNoneMatch && ifNoneMatch === etag) {
      setCorsHeaders(res);
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'public, max-age=31536000, immutable' });
      res.end();
      return true;
    }

    const baseHeaders = {
      'Content-Type': record.mimeType || 'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Accept-Ranges': 'bytes',
      ETag: etag,
    };

    if (method === 'HEAD') {
      setCorsHeaders(res);
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Length': String(record.size),
      });
      res.end();
      return true;
    }

    const rangeHeader = firstHeaderValue(req.headers.range);
    const parsedRange = rangeHeader ? parseRangeHeader(rangeHeader, record.size) : null;
    if (parsedRange === 'invalid') {
      setCorsHeaders(res);
      res.writeHead(416, {
        'Content-Range': `bytes */${record.size}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      });
      res.end();
      return true;
    }

    if (record.size === 0) {
      setCorsHeaders(res);
      res.writeHead(200, { ...baseHeaders, 'Content-Length': '0' });
      res.end();
      return true;
    }

    let status = 200;
    let start = 0;
    let end = record.size - 1;
    const headers: Record<string, string | number> = {
      ...baseHeaders,
      'Content-Length': String(record.size),
    };

    if (parsedRange) {
      status = 206;
      start = parsedRange.start;
      end = parsedRange.end;
      headers['Content-Range'] = `bytes ${start}-${end}/${record.size}`;
      headers['Content-Length'] = String(end - start + 1);
    }

    setCorsHeaders(res);
    res.writeHead(status, headers);
    try {
      await pipeline(createReadStream(filePath, { start, end }), res);
    } catch (err) {
      // Client aborts and premature closes are expected for video scrubbing.
      if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    }
    return true;
  };

  const handleDelete = async (
    req: IncomingMessage,
    res: ServerResponse,
    subpath: string,
  ): Promise<boolean> => {
    const match = BLOB_PATH_RE.exec(subpath);
    if (!match) return sendError(req, res, 400, 'Malformed blob path.');
    const sha256 = match[1].toLowerCase();

    const auth = authenticate(req, 'delete', sha256, true);
    if (!auth.ok) return sendError(req, res, auth.status, auth.reason);

    const record = store.get(sha256);
    if (!record) return sendError(req, res, 404, 'Blob not found.');

    const isOwner = record.pubkey === auth.event.pubkey;
    const isAdmin = adminPubkeys.has(auth.event.pubkey);
    if (!isOwner && !isAdmin) {
      return sendError(req, res, 403, 'Only the original uploader may delete this blob.');
    }

    store.delete(sha256);
    setCorsHeaders(res);
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return true;
  };

  const handleList = async (
    req: IncomingMessage,
    res: ServerResponse,
    subpath: string,
  ): Promise<boolean> => {
    const rawPubkey = subpath.slice('/list/'.length);
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPubkey);
    } catch {
      return sendError(req, res, 400, 'Malformed pubkey path parameter.');
    }
    const pubkey = normalizePubkey(decoded);
    if (!pubkey) return sendError(req, res, 400, 'Invalid pubkey.');

    const authorization = req.headers.authorization;
    if (authorization) {
      const event = parseBlossomAuthorization(authorization);
      if (!event) {
        return sendError(req, res, 401, 'Missing or invalid Nostr authorization token.');
      }
      const validation = validateBlossomAuthorization(event, {
        verb: 'list',
        serverHostname: resolveServerHostname(req, publicBaseUrl),
        requireX: false,
        nowSec: nowSec(),
      });
      if (!validation.ok) return sendError(req, res, validation.status, validation.reason);
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return sendError(req, res, 400, 'Malformed request URL.');
    }

    const cursor = url.searchParams.get('cursor')?.trim().toLowerCase() || null;
    if (cursor && !HEX_64_RE.test(cursor)) {
      return sendError(req, res, 400, 'Invalid cursor. Expected a 64-character hex sha256.');
    }
    if (cursor) {
      const cursorRecord = store.get(cursor);
      if (!cursorRecord || cursorRecord.pubkey !== pubkey) {
        return sendError(req, res, 400, 'Cursor does not identify a blob owned by this pubkey.');
      }
    }

    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      return sendError(req, res, 400, 'Invalid limit query parameter.');
    }

    const parseTime = (raw: string | null): number | null | 'invalid' => {
      if (!raw) return null;
      const value = Number.parseInt(raw, 10);
      return Number.isSafeInteger(value) && value >= 0 ? value : 'invalid';
    };
    const since = parseTime(url.searchParams.get('since'));
    const until = parseTime(url.searchParams.get('until'));
    if (since === 'invalid' || until === 'invalid') {
      return sendError(req, res, 400, 'Invalid since/until query parameter.');
    }

    const records = store.listByPubkey(pubkey, { cursor, limit, since, until });
    const baseUrl = resolvePublicBaseUrl(req, publicBaseUrl, mountPath);
    return sendJson(
      res,
      200,
      records.map((record) => toBlobDescriptor(record, baseUrl)),
    );
  };

  const handler: HttpHandler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    const method = (req.method ?? 'GET').toUpperCase();
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      return false;
    }

    const underMount =
      mountPath === '/'
        ? true
        : pathname === mountPath || pathname.startsWith(`${mountPath}/`);
    if (!underMount) {
      return false;
    }

    const subpath = getSubpath(pathname, mountPath);
    // When mounted at the domain root, leave `/` to NIP-11 / the SPA client.
    if (mountPath === '/' && subpath === '/') return false;
    const allowedMethods = allowMethodsFor(subpath);

    if (method === 'OPTIONS') {
      if (!allowedMethods) {
        if (mountPath === '/') return false;
        return sendError(req, res, 404, 'Unknown Blossom endpoint.');
      }
      return sendOptions(res, allowedMethods);
    }

    if (!allowedMethods) {
      if (mountPath === '/') return false;
      return sendError(req, res, 404, 'Unknown Blossom endpoint.');
    }

    if (subpath === '/') return handleRoot(req, res, method);

    if (subpath === '/upload') {
      if (method === 'PUT') return handleUpload(req, res);
      if (method === 'HEAD') return handleUploadPreflight(req, res);
      return sendMethodNotAllowed(req, res, allowedMethods);
    }

    if (subpath.startsWith('/list/')) {
      if (method === 'GET') return handleList(req, res, subpath);
      return sendMethodNotAllowed(req, res, allowedMethods);
    }

    if (BLOB_PATH_RE.test(subpath)) {
      if (method === 'GET' || method === 'HEAD') return handleBlob(req, res, subpath, method);
      if (method === 'DELETE') return handleDelete(req, res, subpath);
      return sendMethodNotAllowed(req, res, allowedMethods);
    }

    if (mountPath === '/') return false;
    return sendError(req, res, 404, 'Unknown Blossom endpoint.');
  };

  return {
    handler,
    mountPath,
    maxUploadBytes,
    allowedMimeTypes,
  };
}
