import type { NostrEvent, UnsignedEventTemplate } from '@scruple-talk/shared';
import type { NostrSigner } from './signer';

/** BUD-03 Blossom server list kind. */
export const BLOSSOM_SERVER_LIST_KIND = 10063;

export interface BlossomBlobDescriptor {
  url: string;
  sha256: string;
  size: number;
  type: string;
  uploaded: number;
}

export type BlossomVerb = 'get' | 'upload' | 'list' | 'delete' | 'media';

export interface BlossomUploadProgress {
  /** 0..1 fraction of the request body sent. */
  fraction: number;
  loaded: number;
  total: number;
}

export interface UploadBlobOptions {
  signer: NostrSigner;
  blossomUrl: string;
  file: File;
  maxBytes?: number;
  expiresInSeconds?: number;
  onProgress?: (progress: BlossomUploadProgress) => void;
  signal?: AbortSignal;
}

export class BlossomUploadError extends Error {
  readonly status: number;
  readonly reason: string;

  constructor(status: number, reason: string, message?: string) {
    super(message ?? reason);
    this.name = 'BlossomUploadError';
    this.status = status;
    this.reason = reason;
  }
}

/**
 * Resolve the configured Blossom base URL. Relative values (e.g. `/media`) are
 * resolved against the current web origin so the client works behind the Vite
 * proxy and on production deployments without hard-coded hosts.
 */
export function resolveBlossomBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.replace(/\/+$/, '');
  }
  const path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin.replace(/\/+$/, '')}${path}`.replace(/\/+$/, '');
  }
  return path.replace(/\/+$/, '');
}

export function blossomServerHostname(blossomUrl: string): string {
  try {
    return new URL(resolveBlossomBaseUrl(blossomUrl)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Compute the lowercase hex SHA-256 of a File/Blob using Web Crypto. */
export async function computeSha256Hex(file: Blob): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto (crypto.subtle) is not available in this browser.');
  }
  const digest = await subtle.digest('SHA-256', await file.arrayBuffer());
  const bytes = new Uint8Array(digest);
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

export function buildBlossomAuthTemplate(input: {
  verb: BlossomVerb;
  sha256: string;
  serverHostname?: string;
  createdAt?: number;
  expiresInSeconds?: number;
  content?: string;
}): UnsignedEventTemplate {
  const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
  const expiresInSeconds = input.expiresInSeconds ?? 3600;
  const tags: string[][] = [
    ['t', input.verb],
    ['x', input.sha256.toLowerCase()],
    ['expiration', String(createdAt + expiresInSeconds)],
  ];
  if (input.serverHostname) {
    tags.push(['server', input.serverHostname.toLowerCase()]);
  }
  return {
    kind: 24242,
    created_at: createdAt,
    tags,
    content: input.content ?? defaultBlossomAuthContent(input.verb),
  };
}

function defaultBlossomAuthContent(verb: BlossomVerb): string {
  switch (verb) {
    case 'upload':
      return 'Upload media to Scruple Talk';
    case 'delete':
      return 'Delete media from Scruple Talk';
    case 'list':
      return 'List media on Scruple Talk';
    case 'get':
      return 'Read media from Scruple Talk';
    case 'media':
      return 'Manage media on Scruple Talk';
  }
}

/** Base64url (no padding) encode a UTF-8 string. */
export function base64UrlEncodeUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function encodeBlossomAuthHeader(event: NostrEvent): string {
  return `Nostr ${base64UrlEncodeUtf8(JSON.stringify(event))}`;
}

function inferMimeType(file: File): string {
  const declared = file.type.trim().toLowerCase();
  if (declared.startsWith('image/') || declared.startsWith('video/')) return declared;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    heic: 'image/heic',
    heif: 'image/heif',
    svg: 'image/svg+xml',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    m4v: 'video/x-m4v',
    ogv: 'video/ogg',
    mkv: 'video/x-matroska',
  };
  return map[ext] ?? 'application/octet-stream';
}

function parseErrorResponse(xhr: XMLHttpRequest): BlossomUploadError {
  const reasonHeader = xhr.getResponseHeader('X-Reason')?.trim() ?? '';
  let message = reasonHeader;
  const raw = xhr.responseText?.trim() ?? '';
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { error?: string; message?: string };
      message = parsed.message ?? parsed.error ?? message;
    } catch {
      message = message || raw;
    }
  }
  if (!message) {
    message = `Blossom upload failed (HTTP ${xhr.status}).`;
  }
  return new BlossomUploadError(xhr.status, reasonHeader || message, message);
}

/**
 * Upload a File to the Blossom server using a signed BUD-11 `kind: 24242`
 * authorization token and XMLHttpRequest so upload progress can be reported.
 */
export function uploadBlob(options: UploadBlobOptions): Promise<BlossomBlobDescriptor> {
  const baseUrl = resolveBlossomBaseUrl(options.blossomUrl);
  if (!baseUrl) {
    return Promise.reject(new BlossomUploadError(0, 'blossom_disabled', 'Media server is not configured.'));
  }
  if (options.maxBytes && options.file.size > options.maxBytes) {
    return Promise.reject(
      new BlossomUploadError(
        413,
        'file_too_large',
        `File is ${(options.file.size / (1024 * 1024)).toFixed(1)} MiB; the limit is ${(
          options.maxBytes /
          (1024 * 1024)
        ).toFixed(1)} MiB.`,
      ),
    );
  }

  return computeSha256Hex(options.file).then((sha256) => {
    const hostname = blossomServerHostname(baseUrl);
    const template = buildBlossomAuthTemplate({
      verb: 'upload',
      sha256,
      serverHostname: hostname,
      expiresInSeconds: options.expiresInSeconds,
    });

    return options.signer.signEvent(template).then(
      (authEvent) =>
        new Promise<BlossomBlobDescriptor>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          const abort = () => xhr.abort();
          const cleanup = () => options.signal?.removeEventListener('abort', abort);
          if (options.signal?.aborted) {
            reject(new BlossomUploadError(0, 'aborted', 'Upload cancelled.'));
            return;
          }
          options.signal?.addEventListener('abort', abort, { once: true });

          xhr.open('PUT', `${baseUrl}/upload`, true);
          xhr.setRequestHeader('Authorization', encodeBlossomAuthHeader(authEvent));
          xhr.setRequestHeader('Content-Type', inferMimeType(options.file));
          xhr.setRequestHeader('X-SHA-256', sha256);
          xhr.responseType = 'text';

          xhr.upload.onprogress = (event) => {
            if (!options.onProgress || !event.lengthComputable || event.total <= 0) return;
            options.onProgress({
              fraction: Math.min(1, event.loaded / event.total),
              loaded: event.loaded,
              total: event.total,
            });
          };

          xhr.onload = () => {
            cleanup();
            if (xhr.status === 200 || xhr.status === 201) {
              try {
                const descriptor = JSON.parse(xhr.responseText) as BlossomBlobDescriptor;
                if (
                  typeof descriptor.url !== 'string' ||
                  typeof descriptor.sha256 !== 'string' ||
                  typeof descriptor.size !== 'number'
                ) {
                  reject(new BlossomUploadError(xhr.status, 'invalid_descriptor', 'Blossom server returned an invalid descriptor.'));
                  return;
                }
                resolve(descriptor);
              } catch {
                reject(new BlossomUploadError(xhr.status, 'invalid_response', 'Blossom server returned malformed JSON.'));
              }
            } else {
              reject(parseErrorResponse(xhr));
            }
          };

          xhr.onerror = () => {
            cleanup();
            reject(
              new BlossomUploadError(
                0,
                'network_error',
                'Unable to reach the Scruple Talk media server.',
              ),
            );
          };
          xhr.ontimeout = () => {
            cleanup();
            reject(new BlossomUploadError(0, 'timeout', 'Media upload timed out.'));
          };
          xhr.onabort = () => {
            cleanup();
            reject(new BlossomUploadError(0, 'aborted', 'Upload cancelled.'));
          };

          xhr.send(options.file);
        }),
    );
  });
}

/** Build a BUD-03 kind: 10063 Blossom server list event template. */
export function buildBlossomServerListTemplate(input: {
  blossomUrl: string;
  existingServers?: readonly string[];
  createdAt?: number;
}): UnsignedEventTemplate {
  const servers = Array.from(
    new Set(
      [input.blossomUrl, ...(input.existingServers ?? [])]
        .map((server) => server.trim().replace(/\/+$/, ''))
        .filter((server) => server.length > 0),
    ),
  );
  return {
    kind: BLOSSOM_SERVER_LIST_KIND,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [['-'], ...servers.map((server) => ['server', server])],
    content: '',
  };
}

/** Extract the `server` tag values from a kind: 10063 event. */
export function blossomServersFromEvent(event: NostrEvent): string[] {
  return event.tags
    .filter((tag) => tag[0] === 'server' && typeof tag[1] === 'string' && tag[1].trim().length > 0)
    .map((tag) => tag[1].trim().replace(/\/+$/, ''));
}
