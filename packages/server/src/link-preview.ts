import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { ApiError, HttpHandler, LinkPreviewResponse } from '@scruple-talk/shared';

const MAX_URL_LENGTH = 2048;
const MAX_REDIRECTS = 4;
const MAX_HTML_BYTES = 262_144; // 256 KiB
const DEFAULT_TIMEOUT_MS = 6_000;
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_NEGATIVE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const DEFAULT_CACHE_MAX_ENTRIES = 500;
const DEFAULT_RATE_LIMIT_MAX = 60;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

const USER_AGENT = 'ScrupleTalkLinkPreview/1.0 (+https://talk.scruple.money)';

export type DnsResolverFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface LinkPreviewServiceOptions {
  fetchImpl?: typeof fetch;
  dnsResolver?: DnsResolverFn;
  timeoutMs?: number;
  cacheTtlMs?: number;
  negativeTtlMs?: number;
  maxCacheEntries?: number;
  nowMs?: () => number;
}

export interface LinkPreviewHttpHandlerOptions {
  service: LinkPreviewService;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  nowMs?: () => number;
}

interface CacheEntry {
  value: LinkPreviewResponse;
  expiresAt: number;
}

/**
 * Returns `true` if `ip` is a strictly public, globally routable IPv4 or IPv6 address.
 * Blocks loopback, RFC1918 private, link-local (including cloud metadata 169.254.169.254),
 * CGNAT, multicast, reserved, documentation, ULA, and IPv4-mapped private IPv6 ranges.
 */
export function isPublicIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  const family = isIP(ip);
  if (family === 4) {
    return isPublicIpv4(ip);
  }
  if (family === 6) {
    return isPublicIpv6(ip);
  }
  return false;
}

function parseIpv4Parts(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isPublicIpv4(ip: string): boolean {
  const parts = parseIpv4Parts(ip);
  if (!parts) return false;
  const [a, b, c] = parts;

  if (a === 0) return false; // 0.0.0.0/8 ("this network")
  if (a === 10) return false; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return false; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 (benchmark)
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return false; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved & broadcast

  return true;
}

function expandIpv6Groups(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  const cleaned = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = cleaned.lastIndexOf(':');
  let headStr = cleaned;
  let ipv4Tail: [number, number] | null = null;
  if (lastColon >= 0 && cleaned.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Parts(cleaned.slice(lastColon + 1));
    if (!v4) return null;
    ipv4Tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    headStr = cleaned.slice(0, lastColon);
    if (headStr.endsWith(':')) {
      headStr = `${headStr}:`;
    }
  }

  const targetGroups = ipv4Tail ? 6 : 8;
  const halves = headStr.split('::');
  if (halves.length > 2) return null;

  const parseHalf = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };

  const left = parseHalf(halves[0] ?? '');
  const right = halves.length === 2 ? parseHalf(halves[1] ?? '') : [];
  if (!left || !right) return null;

  let groups: number[];
  if (halves.length === 2) {
    const missing = targetGroups - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== targetGroups) return null;
    groups = left;
  }

  if (ipv4Tail) {
    groups.push(ipv4Tail[0], ipv4Tail[1]);
  }
  return groups.length === 8 ? groups : null;
}

function isPublicIpv6(ip: string): boolean {
  const g = expandIpv6Groups(ip);
  if (!g) return false;

  // :: (unspecified) and ::1 (loopback)
  const firstSixZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  if (firstSixZero && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return false;

  // IPv4-mapped ::ffff:a.b.c.d
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const embedded = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isPublicIpv4(embedded);
  }

  // NAT64 well-known prefix 64:ff9b::/96 -> validate embedded IPv4
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const embedded = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isPublicIpv4(embedded);
  }

  // 2001:db8::/32 documentation
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;

  // fc00::/7 unique local addresses (fc00..fdff)
  if ((g[0] & 0xfe00) === 0xfc00) return false;

  // fe80::/10 link-local (fe80..febf)
  if ((g[0] & 0xffc0) === 0xfe80) return false;

  // fec0::/10 deprecated site-local
  if ((g[0] & 0xffc0) === 0xfec0) return false;

  // ff00::/8 multicast
  if ((g[0] & 0xff00) === 0xff00) return false;

  // Only allow global unicast 2000::/3
  return (g[0] & 0xe000) === 0x2000;
}

const DISALLOWED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.lan',
];

function stripBrackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

export function validatePublicPreviewUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, reason: 'URL is empty or exceeds maximum length.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Malformed URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Only http:// and https:// URLs are supported.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URLs with embedded credentials are not allowed.' };
  }

  const host = stripBrackets(parsed.hostname.toLowerCase());
  if (!host) {
    return { ok: false, reason: 'Missing hostname.' };
  }

  if (host === 'localhost' || DISALLOWED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: 'Local or internal hostnames are not allowed.' };
  }

  const ipFamily = isIP(host);
  if (ipFamily !== 0) {
    if (!isPublicIpAddress(host)) {
      return { ok: false, reason: 'Private or non-public IP addresses are not allowed.' };
    }
    return { ok: true, url: parsed };
  }

  if (!host.includes('.') || host.endsWith('.')) {
    return { ok: false, reason: 'Hostname must be a valid public domain.' };
  }

  return { ok: true, url: parsed };
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp|mdash|ndash|hellip|rsquo|lsquo|rdquo|ldquo);/gi, (match, name: string) => {
      switch (name.toLowerCase()) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'nbsp':
          return ' ';
        case 'mdash':
          return '—';
        case 'ndash':
          return '–';
        case 'hellip':
          return '…';
        case 'rsquo':
          return '’';
        case 'lsquo':
          return '‘';
        case 'rdquo':
          return '”';
        case 'ldquo':
          return '“';
        default:
          return match;
      }
    });
}

function cleanText(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const decoded = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
  if (!decoded) return null;
  if (decoded.length <= maxLen) return decoded;
  return `${decoded.slice(0, maxLen - 1).trimEnd()}…`;
}

function parseHtmlAttributes(tagContent: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(tagContent)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = val;
  }
  return attrs;
}

function resolvePublicAssetUrl(raw: string | null | undefined, baseUrl: string): string | null {
  if (!raw) return null;
  const trimmed = decodeHtmlEntities(raw).trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    const check = validatePublicPreviewUrl(resolved.href);
    return check.ok ? check.url.href : null;
  } catch {
    return null;
  }
}

export function extractHtmlLinkMetadata(html: string, finalUrl: string): {
  title: string | null;
  description: string | null;
  siteName: string | null;
  image: string | null;
  favicon: string | null;
} {
  const metaMap = new Map<string, string>();
  const metaTagRe = /<meta\b([^>]*?)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaTagRe.exec(html)) !== null) {
    const attrs = parseHtmlAttributes(m[1]);
    const key = (attrs.property || attrs.name || '').trim().toLowerCase();
    const content = attrs.content?.trim();
    if (key && content && !metaMap.has(key)) {
      metaMap.set(key, content);
    }
  }

  let htmlTitle: string | null = null;
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]) {
    htmlTitle = titleMatch[1];
  }

  let iconHref: string | null = null;
  const linkTagRe = /<link\b([^>]*?)\/?>/gi;
  while ((m = linkTagRe.exec(html)) !== null) {
    const attrs = parseHtmlAttributes(m[1]);
    const rel = (attrs.rel ?? '').toLowerCase();
    if (
      attrs.href &&
      (rel === 'icon' ||
        rel === 'shortcut icon' ||
        rel === 'apple-touch-icon' ||
        rel.split(/\s+/).includes('icon'))
    ) {
      iconHref = attrs.href;
      if (rel === 'icon' || rel === 'shortcut icon') break;
    }
  }

  const title = cleanText(
    metaMap.get('og:title') ?? metaMap.get('twitter:title') ?? htmlTitle,
    180,
  );
  const description = cleanText(
    metaMap.get('og:description') ??
      metaMap.get('twitter:description') ??
      metaMap.get('description'),
    280,
  );
  const siteName = cleanText(
    metaMap.get('og:site_name') ?? metaMap.get('application-name'),
    60,
  );

  const image = resolvePublicAssetUrl(
    metaMap.get('og:image:secure_url') ??
      metaMap.get('og:image') ??
      metaMap.get('twitter:image') ??
      metaMap.get('twitter:image:src'),
    finalUrl,
  );

  const favicon =
    resolvePublicAssetUrl(iconHref, finalUrl) ??
    resolvePublicAssetUrl('/favicon.ico', finalUrl);

  return { title, description, siteName, image, favicon };
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore stream cancel errors
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

export class LinkPreviewError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'LinkPreviewError';
    this.status = status;
    this.code = code;
  }
}

export class LinkPreviewService {
  private readonly fetchImpl: typeof fetch;
  private readonly dnsResolver: DnsResolverFn;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly nowMs: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<LinkPreviewResponse>>();

  constructor(options: LinkPreviewServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.dnsResolver =
      options.dnsResolver ??
      (async (hostname: string) => await dnsLookup(hostname, { all: true }));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.negativeTtlMs = options.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;
    this.maxCacheEntries = options.maxCacheEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private getCached(key: string): LinkPreviewResponse | null {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= this.nowMs()) {
      this.cache.delete(key);
      return null;
    }
    // Refresh LRU order
    this.cache.delete(key);
    this.cache.set(key, hit);
    return hit.value;
  }

  private setCached(key: string, value: LinkPreviewResponse, ttlMs: number): void {
    if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, { value, expiresAt: this.nowMs() + ttlMs });
  }

  private async assertPublicHost(url: URL): Promise<void> {
    const host = stripBrackets(url.hostname.toLowerCase());
    if (isIP(host) !== 0) {
      if (!isPublicIpAddress(host)) {
        throw new LinkPreviewError(400, 'blocked_url', 'Private or non-public IP addresses are not allowed.');
      }
      return;
    }

    let records: Array<{ address: string; family: number }>;
    try {
      records = await this.dnsResolver(host);
    } catch {
      throw new LinkPreviewError(502, 'dns_lookup_failed', 'Unable to resolve hostname.');
    }

    if (!records || records.length === 0) {
      throw new LinkPreviewError(502, 'dns_lookup_failed', 'Hostname did not resolve to any address.');
    }

    for (const rec of records) {
      if (!isPublicIpAddress(rec.address)) {
        throw new LinkPreviewError(400, 'blocked_url', 'Resolved IP address is not publicly routable.');
      }
    }
  }

  async getPreview(rawUrl: string): Promise<LinkPreviewResponse> {
    const validation = validatePublicPreviewUrl(rawUrl);
    if (!validation.ok) {
      throw new LinkPreviewError(400, 'invalid_url', validation.reason);
    }

    const normalizedUrl = validation.url.href;
    const cached = this.getCached(normalizedUrl);
    if (cached) return cached;

    const pending = this.inFlight.get(normalizedUrl);
    if (pending) return pending;

    const promise = this.fetchPreviewUncached(validation.url, normalizedUrl).finally(() => {
      this.inFlight.delete(normalizedUrl);
    });
    this.inFlight.set(normalizedUrl, promise);
    return promise;
  }

  private async fetchPreviewUncached(initialUrl: URL, cacheKey: string): Promise<LinkPreviewResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      let currentUrl = initialUrl;
      let response: Response | null = null;

      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        await this.assertPublicHost(currentUrl);

        try {
          response = await this.fetchImpl(currentUrl.href, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
              'Accept-Language': 'en-US,en;q=0.8',
              'User-Agent': USER_AGENT,
            },
          });
        } catch (err) {
          if (err instanceof LinkPreviewError) throw err;
          return this.cacheEmptyPreview(initialUrl.href, currentUrl, cacheKey);
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location || hop === MAX_REDIRECTS) {
            return this.cacheEmptyPreview(initialUrl.href, currentUrl, cacheKey);
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            return this.cacheEmptyPreview(initialUrl.href, currentUrl, cacheKey);
          }
          const check = validatePublicPreviewUrl(nextUrl.href);
          if (!check.ok) {
            throw new LinkPreviewError(400, 'blocked_redirect', check.reason);
          }
          currentUrl = check.url;
          continue;
        }

        break;
      }

      if (!response || !response.ok) {
        return this.cacheEmptyPreview(initialUrl.href, currentUrl, cacheKey);
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
        return this.cacheEmptyPreview(initialUrl.href, currentUrl, cacheKey);
      }

      const html = await readLimitedText(response, MAX_HTML_BYTES);
      const meta = extractHtmlLinkMetadata(html, currentUrl.href);
      const hostname = currentUrl.hostname.replace(/^www\./i, '');

      const result: LinkPreviewResponse = {
        url: initialUrl.href,
        finalUrl: currentUrl.href,
        hostname,
        title: meta.title,
        description: meta.description,
        siteName: meta.siteName,
        image: meta.image,
        favicon: meta.favicon,
        fetchedAt: Math.floor(this.nowMs() / 1000),
      };

      const hasMetadata = Boolean(result.title || result.description || result.image);
      this.setCached(cacheKey, result, hasMetadata ? this.cacheTtlMs : this.negativeTtlMs);
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  private cacheEmptyPreview(
    requestedUrl: string,
    currentUrl: URL,
    cacheKey: string,
  ): LinkPreviewResponse {
    const empty: LinkPreviewResponse = {
      url: requestedUrl,
      finalUrl: currentUrl.href,
      hostname: currentUrl.hostname.replace(/^www\./i, ''),
      title: null,
      description: null,
      siteName: null,
      image: null,
      favicon: null,
      fetchedAt: Math.floor(this.nowMs() / 1000),
    };
    this.setCached(cacheKey, empty, this.negativeTtlMs);
    return empty;
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  cacheControl = 'private, no-store',
): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
  res.setHeader('Cache-Control', cacheControl);
  res.end(payload);
}

function sendError(res: ServerResponse, statusCode: number, error: string, message: string): void {
  const dto: ApiError = { error, message };
  sendJson(res, statusCode, dto);
}

function getClientIpKey(req: IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
  return first || req.socket.remoteAddress || 'unknown';
}

export function createLinkPreviewHttpHandler(options: LinkPreviewHttpHandlerOptions): HttpHandler {
  const {
    service,
    rateLimitMax = DEFAULT_RATE_LIMIT_MAX,
    rateLimitWindowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
    nowMs = () => Date.now(),
  } = options;

  const hitsByIp = new Map<string, number[]>();

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    if (parsedUrl.pathname !== '/api/link-preview') {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      sendError(res, 405, 'method_not_allowed', 'Only GET is supported for /api/link-preview.');
      return true;
    }

    if (rateLimitMax > 0) {
      const now = nowMs();
      const ip = getClientIpKey(req);
      const windowStart = now - rateLimitWindowMs;
      const recent = (hitsByIp.get(ip) ?? []).filter((ts) => ts > windowStart);
      if (recent.length >= rateLimitMax) {
        sendError(res, 429, 'rate_limited', 'Too many link preview requests. Please slow down.');
        return true;
      }
      recent.push(now);
      hitsByIp.set(ip, recent);
      if (hitsByIp.size > 2000) {
        const firstKey = hitsByIp.keys().next().value;
        if (firstKey !== undefined) hitsByIp.delete(firstKey);
      }
    }

    const targetUrl = parsedUrl.searchParams.get('url') ?? '';
    if (!targetUrl.trim()) {
      sendError(res, 400, 'missing_url', 'Query parameter `url` is required.');
      return true;
    }

    try {
      const preview = await service.getPreview(targetUrl);
      const hasData = Boolean(preview.title || preview.description || preview.image);
      sendJson(
        res,
        200,
        preview,
        hasData ? 'public, max-age=300' : 'public, max-age=60',
      );
    } catch (err) {
      if (err instanceof LinkPreviewError) {
        sendError(res, err.status, err.code, err.message);
      } else {
        sendError(res, 502, 'preview_failed', 'Failed to fetch link preview metadata.');
      }
    }

    return true;
  };
}
