import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import type { NostrEvent, WhitelistStore } from '@scruple-talk/shared';
import { openDatabase } from '@scruple-talk/shared/db';
import {
  BlossomStore,
  createBlossomServer,
  type BlossomServer,
} from '../src/index.js';

interface TestContext {
  server: Server;
  blossom: BlossomServer;
  store: BlossomStore;
  baseUrl: string;
  storageDir: string;
  db: ReturnType<typeof openDatabase>;
}

const openServers: Server[] = [];

function createWhitelist(pubkeys: string[]): WhitelistStore {
  const set = new Set(pubkeys.map((pk) => pk.toLowerCase()));
  return {
    isWhitelisted: (pubkey) => set.has(pubkey.toLowerCase()),
    hasAnyWhitelisted: (values) => {
      for (const value of values) {
        if (set.has(value.toLowerCase())) return true;
      }
      return false;
    },
    getWhitelistEntry: (pubkey) =>
      set.has(pubkey.toLowerCase())
        ? {
            pubkey,
            grantedAt: 1,
            grantReason: 'seed',
            invoiceId: null,
            paidGrains: 0,
            txid: null,
          }
        : null,
    seedPubkeys: () => undefined,
    count: () => set.size,
  };
}

async function startBlossom(options: {
  whitelisted: string[];
  maxUploadBytes?: number;
}): Promise<TestContext> {
  const storageDir = mkdtempSync(join(tmpdir(), 'scruple-blossom-'));
  const db = openDatabase(':memory:');
  const store = new BlossomStore(db, storageDir);
  const blossom = createBlossomServer({
    store,
    whitelistStore: createWhitelist(options.whitelisted),
    mountPath: '/media',
    maxUploadBytes: options.maxUploadBytes ?? 1024 * 1024,
    allowedMimeTypes: ['image/', 'video/'],
  });

  const server = createServer((req, res) => {
    void blossom.handler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
      }
    });
  });
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    blossom,
    store,
    storageDir,
    db,
    baseUrl: `http://127.0.0.1:${port}/media`,
  };
}

function signAuth(input: {
  sk: Uint8Array;
  verb: 'get' | 'upload' | 'list' | 'delete' | 'media';
  sha256: string;
  serverHostname?: string;
  createdAt?: number;
  expiresIn?: number;
}): NostrEvent {
  const now = input.createdAt ?? Math.floor(Date.now() / 1000);
  const tags: string[][] = [
    ['t', input.verb],
    ['x', input.sha256],
    ['expiration', String(now + (input.expiresIn ?? 3600))],
  ];
  if (input.serverHostname) {
    tags.push(['server', input.serverHostname]);
  }
  return finalizeEvent(
    {
      kind: 24242,
      created_at: now,
      tags,
      content: `Test ${input.verb}`,
    },
    input.sk,
  ) as unknown as NostrEvent;
}

function authHeader(event: NostrEvent): string {
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64url')}`;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('Blossom media server (BUD-01/BUD-02/BUD-11/BUD-12)', () => {
  let ctx: TestContext;
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const otherSk = generateSecretKey();
  const otherPk = getPublicKey(otherSk);
  const pngBytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03,
  ]);
  const pngSha = sha256Hex(pngBytes);

  beforeEach(async () => {
    ctx = await startBlossom({ whitelisted: [pk] });
  });

  afterEach(async () => {
    for (const server of openServers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    ctx?.db.close();
    if (ctx?.storageDir) rmSync(ctx.storageDir, { recursive: true, force: true });
  });

  it('advertises supported methods via OPTIONS', async () => {
    const res = await fetch(`${ctx.baseUrl}/upload`, { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(res.headers.get('allow')).toContain('PUT');
    expect(res.headers.get('access-control-allow-methods')).toContain('PUT');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('rejects uploads without a valid Nostr authorization token', async () => {
    const res = await fetch(`${ctx.baseUrl}/upload`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(pngBytes.length),
        'X-SHA-256': pngSha,
      },
      body: pngBytes,
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('x-reason')).toContain('authorization');
  });

  it('rejects uploads from authenticated but non-whitelisted pubkeys', async () => {
    const auth = signAuth({
      sk: otherSk,
      verb: 'upload',
      sha256: pngSha,
      serverHostname: '127.0.0.1',
    });
    const res = await fetch(`${ctx.baseUrl}/upload`, {
      method: 'PUT',
      headers: {
        Authorization: authHeader(auth),
        'Content-Type': 'image/png',
        'Content-Length': String(pngBytes.length),
        'X-SHA-256': pngSha,
      },
      body: pngBytes,
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('x-reason')).toContain('restricted:');
  });

  it('uploads a blob, returns a BUD-02 descriptor, and serves it with range support', async () => {
    const auth = signAuth({
      sk,
      verb: 'upload',
      sha256: pngSha,
      serverHostname: '127.0.0.1',
    });
    const uploadRes = await fetch(`${ctx.baseUrl}/upload`, {
      method: 'PUT',
      headers: {
        Authorization: authHeader(auth),
        'Content-Type': 'image/png',
        'Content-Length': String(pngBytes.length),
        'X-SHA-256': pngSha,
      },
      body: pngBytes,
    });
    expect(uploadRes.status).toBe(201);
    const descriptor = (await uploadRes.json()) as {
      url: string;
      sha256: string;
      size: number;
      type: string;
      uploaded: number;
    };
    expect(descriptor.sha256).toBe(pngSha);
    expect(descriptor.size).toBe(pngBytes.length);
    expect(descriptor.type).toBe('image/png');
    expect(descriptor.url).toBe(`${ctx.baseUrl}/${pngSha}.png`);

    const getRes = await fetch(descriptor.url);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('image/png');
    expect(getRes.headers.get('accept-ranges')).toBe('bytes');
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(pngBytes);

    const headRes = await fetch(`${ctx.baseUrl}/${pngSha}`, { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-length')).toBe(String(pngBytes.length));

    const rangeRes = await fetch(`${ctx.baseUrl}/${pngSha}.png`, {
      headers: { Range: 'bytes=0-3' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-3/${pngBytes.length}`);
    expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(pngBytes.slice(0, 4));
  });

  it('returns 409 when X-SHA-256 does not match the uploaded bytes', async () => {
    const wrongSha = sha256Hex(new Uint8Array([9, 9, 9]));
    const auth = signAuth({
      sk,
      verb: 'upload',
      sha256: wrongSha,
      serverHostname: '127.0.0.1',
    });
    const res = await fetch(`${ctx.baseUrl}/upload`, {
      method: 'PUT',
      headers: {
        Authorization: authHeader(auth),
        'Content-Type': 'image/png',
        'Content-Length': String(pngBytes.length),
        'X-SHA-256': wrongSha,
      },
      body: pngBytes,
    });
    expect(res.status).toBe(409);
  });

  it('rejects uploads larger than the configured limit', async () => {
    const small = await startBlossom({ whitelisted: [pk], maxUploadBytes: 4 });
    try {
      const bytes = new Uint8Array([1, 2, 3, 4, 5]);
      const sha = sha256Hex(bytes);
      const auth = signAuth({
        sk,
        verb: 'upload',
        sha256: sha,
        serverHostname: '127.0.0.1',
      });
      const res = await fetch(`${small.baseUrl}/upload`, {
        method: 'PUT',
        headers: {
          Authorization: authHeader(auth),
          'Content-Type': 'image/png',
          'Content-Length': String(bytes.length),
          'X-SHA-256': sha,
        },
        body: bytes,
      });
      expect(res.status).toBe(413);
    } finally {
      await new Promise<void>((resolve) => small.server.close(() => resolve()));
      small.db.close();
      rmSync(small.storageDir, { recursive: true, force: true });
    }
  });

  it('allows the uploader to delete their blob and lists owned blobs', async () => {
    const auth = signAuth({
      sk,
      verb: 'upload',
      sha256: pngSha,
      serverHostname: '127.0.0.1',
    });
    const uploadRes = await fetch(`${ctx.baseUrl}/upload`, {
      method: 'PUT',
      headers: {
        Authorization: authHeader(auth),
        'Content-Type': 'image/png',
        'Content-Length': String(pngBytes.length),
        'X-SHA-256': pngSha,
      },
      body: pngBytes,
    });
    expect(uploadRes.status).toBe(201);

    const listRes = await fetch(`${ctx.baseUrl}/list/${pk}`);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{ sha256: string }>;
    expect(listed.map((item) => item.sha256)).toContain(pngSha);

    const deleteAuth = signAuth({
      sk,
      verb: 'delete',
      sha256: pngSha,
      serverHostname: '127.0.0.1',
    });
    const deleteRes = await fetch(`${ctx.baseUrl}/${pngSha}`, {
      method: 'DELETE',
      headers: { Authorization: authHeader(deleteAuth) },
    });
    expect(deleteRes.status).toBe(204);

    const getRes = await fetch(`${ctx.baseUrl}/${pngSha}`);
    expect(getRes.status).toBe(404);
  });

  it('refuses deletion by a different pubkey', async () => {
    const auth = signAuth({
      sk,
      verb: 'upload',
      sha256: pngSha,
      serverHostname: '127.0.0.1',
    });
    await fetch(`${ctx.baseUrl}/upload`, {
      method: 'PUT',
      headers: {
        Authorization: authHeader(auth),
        'Content-Type': 'image/png',
        'Content-Length': String(pngBytes.length),
        'X-SHA-256': pngSha,
      },
      body: pngBytes,
    });

    const deleteAuth = signAuth({
      sk: otherSk,
      verb: 'delete',
      sha256: pngSha,
      serverHostname: '127.0.0.1',
    });
    const res = await fetch(`${ctx.baseUrl}/${pngSha}`, {
      method: 'DELETE',
      headers: { Authorization: authHeader(deleteAuth) },
    });
    expect(res.status).toBe(403);
  });
});
