import { useEffect, useState } from 'react';
import type { LinkPreviewResponse } from '@scruple-talk/shared';
import { fetchLinkPreview } from './api-client';
import { parseForumPostLink, type ForumLinkParseOptions } from './routes';

const DISALLOWED_LOCAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.lan',
];

const PRIVATE_IPV4_RE =
  /^(?:0|10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}$|^169\.254\.\d{1,3}\.\d{1,3}$|^192\.168\.\d{1,3}\.\d{1,3}$|^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$|^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/;

const IMAGE_OR_VIDEO_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i;

/**
 * Returns `true` when `rawUrl` is a public HTTP(S) web URL eligible for server-side
 * link preview unfurling (excluding localhost/private IPs, direct media files, and
 * Scruple Talk forum post deeplinks handled natively by ForumPostPreviewCard).
 */
export function isPreviewablePublicUrl(
  rawUrl: string,
  forumLinkOptions?: ForumLinkParseOptions,
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (parseForumPostLink(trimmed, forumLinkOptions)) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host === '::') return false;
  if (DISALLOWED_LOCAL_SUFFIXES.some((s) => host.endsWith(s))) return false;
  if (PRIVATE_IPV4_RE.test(host)) return false;
  if (!host.includes('.') || host.endsWith('.')) return false;
  if (IMAGE_OR_VIDEO_EXT_RE.test(parsed.pathname)) return false;

  return true;
}

export function hasPreviewMetadata(data: LinkPreviewResponse | null | undefined): boolean {
  if (!data) return false;
  return Boolean(data.title || data.description || data.image);
}

export function formatDisplayUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./i, '');
    const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    const combined = `${host}${path}`;
    return combined.length > 64 ? `${combined.slice(0, 63)}…` : combined;
  } catch {
    return rawUrl;
  }
}

export type LinkPreviewState =
  | { status: 'loading'; data: null }
  | { status: 'ready'; data: LinkPreviewResponse }
  | { status: 'unavailable'; data: null };

interface ClientCacheEntry {
  status: 'ready' | 'unavailable';
  data: LinkPreviewResponse | null;
  expiresAt: number;
}

const CLIENT_CACHE_TTL_MS = 10 * 60 * 1000;
const CLIENT_NEG_TTL_MS = 2 * 60 * 1000;
const CLIENT_CACHE_MAX = 300;

const previewCache = new Map<string, ClientCacheEntry>();
const inFlightRequests = new Map<string, Promise<ClientCacheEntry>>();

function readCache(url: string): ClientCacheEntry | null {
  const hit = previewCache.get(url);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    previewCache.delete(url);
    return null;
  }
  return hit;
}

function writeCache(url: string, entry: ClientCacheEntry): void {
  if (previewCache.size >= CLIENT_CACHE_MAX) {
    const oldest = previewCache.keys().next().value;
    if (oldest !== undefined) previewCache.delete(oldest);
  }
  previewCache.set(url, entry);
}

export function clearLinkPreviewCache(): void {
  previewCache.clear();
  inFlightRequests.clear();
}

export function loadLinkPreview(url: string): Promise<ClientCacheEntry> {
  const cached = readCache(url);
  if (cached) return Promise.resolve(cached);

  const pending = inFlightRequests.get(url);
  if (pending) return pending;

  const promise = fetchLinkPreview(url)
    .then((data): ClientCacheEntry => {
      const ok = hasPreviewMetadata(data);
      const entry: ClientCacheEntry = ok
        ? { status: 'ready', data, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS }
        : { status: 'unavailable', data: null, expiresAt: Date.now() + CLIENT_NEG_TTL_MS };
      writeCache(url, entry);
      return entry;
    })
    .catch((): ClientCacheEntry => {
      const entry: ClientCacheEntry = {
        status: 'unavailable',
        data: null,
        expiresAt: Date.now() + CLIENT_NEG_TTL_MS,
      };
      writeCache(url, entry);
      return entry;
    })
    .finally(() => {
      inFlightRequests.delete(url);
    });

  inFlightRequests.set(url, promise);
  return promise;
}

export function useLinkPreview(url: string): LinkPreviewState {
  const [state, setState] = useState<LinkPreviewState>(() => {
    const hit = readCache(url);
    if (!hit) return { status: 'loading', data: null };
    return hit.status === 'ready' && hit.data
      ? { status: 'ready', data: hit.data }
      : { status: 'unavailable', data: null };
  });

  useEffect(() => {
    const hit = readCache(url);
    if (hit) {
      setState(
        hit.status === 'ready' && hit.data
          ? { status: 'ready', data: hit.data }
          : { status: 'unavailable', data: null },
      );
      return;
    }

    let cancelled = false;
    setState({ status: 'loading', data: null });

    void loadLinkPreview(url).then((entry) => {
      if (cancelled) return;
      setState(
        entry.status === 'ready' && entry.data
          ? { status: 'ready', data: entry.data }
          : { status: 'unavailable', data: null },
      );
    });

    return () => {
      cancelled = true;
    };
  }, [url]);

  return state;
}
