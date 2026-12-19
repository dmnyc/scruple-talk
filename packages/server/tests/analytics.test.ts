import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import WebSocket from 'ws';
import {
  buildAuthTemplate,
  buildDeletionTemplate,
  buildReactionTemplate,
  buildReplyTemplate,
  buildTopicTemplate,
  NOSTR_KINDS,
  type AuthChallengeResponse,
  type AuthSessionResponse,
  type ForumSummaryResponse,
  type LeaderboardResponse,
  type NostrEvent,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';
import {
  createScrupleTalkServer,
  NIP98_HTTP_AUTH_KIND,
  SESSION_COOKIE_NAME,
  SESSION_HMAC_KV_KEY,
  type ScrupleTalkServerInstance,
} from '../src/index.js';

interface TestUser {
  sk: Uint8Array;
  pk: string;
  sign(template: UnsignedEventTemplate): NostrEvent;
}

function createTestUser(): TestUser {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  return {
    sk,
    pk,
    sign(template: UnsignedEventTemplate): NostrEvent {
      return finalizeEvent(template, sk) as unknown as NostrEvent;
    },
  };
}

class WsRelayHelper {
  private readonly queue: unknown[][] = [];
  private readonly waiters: Array<(msg: unknown[]) => void> = [];

  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString()) as unknown[];
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(parsed);
      } else {
        this.queue.push(parsed);
      }
    });
  }

  static async connectAndAuth(relayUrl: string, user: TestUser): Promise<WsRelayHelper> {
    const ws = new WebSocket(relayUrl);
    const helper = new WsRelayHelper(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const authFrame = await helper.nextMatching((m) => m[0] === 'AUTH');
    const challenge = String(authFrame[1]);
    const authEvent = user.sign(buildAuthTemplate(relayUrl, challenge));
    helper.send(['AUTH', authEvent]);
    const ok = await helper.nextMatching((m) => m[0] === 'OK' && m[1] === authEvent.id);
    if (ok[2] !== true) {
      throw new Error(`WS auth failed: ${String(ok[3])}`);
    }
    return helper;
  }

  send(msg: unknown[]): void {
    this.ws.send(JSON.stringify(msg));
  }

  async nextMessage(timeoutMs = 3000): Promise<unknown[]> {
    const queued = this.queue.shift();
    if (queued) return queued;
    return await new Promise<unknown[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
      }, timeoutMs);
      const onMsg = (msg: unknown[]) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  async nextMatching(predicate: (msg: unknown[]) => boolean, timeoutMs = 3000): Promise<unknown[]> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = await this.nextMessage(Math.max(100, deadline - Date.now()));
      if (predicate(msg)) return msg;
    }
    throw new Error('Timed out waiting for matching WS message');
  }

  async publish(event: NostrEvent): Promise<[string, string, boolean, string]> {
    this.send(['EVENT', event]);
    const ok = await this.nextMatching((m) => m[0] === 'OK' && m[1] === event.id);
    return ok as [string, string, boolean, string];
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

function extractCookiePair(setCookieHeader: string | null): string {
  if (!setCookieHeader) throw new Error('Missing Set-Cookie header');
  const firstSegment = setCookieHeader.split(';')[0]?.trim();
  if (!firstSegment) throw new Error(`Malformed Set-Cookie header: ${setCookieHeader}`);
  return firstSegment;
}

async function authenticateHttpSession(
  httpUrl: string,
  user: TestUser,
  extraHeaders?: Record<string, string>,
): Promise<{ res: Response; setCookie: string | null; cookieHeader: string | null }> {
  const challengeRes = await fetch(`${httpUrl}/api/auth/challenge`);
  expect(challengeRes.status).toBe(200);
  const { challenge } = (await challengeRes.json()) as AuthChallengeResponse;
  expect(challenge).toMatch(/^[0-9a-f]{64}$/);

  const event = user.sign({
    kind: NIP98_HTTP_AUTH_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['challenge', challenge]],
    content: '',
  });

  const sessionRes = await fetch(`${httpUrl}/api/auth/session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify({ event }),
  });

  const setCookie = sessionRes.headers.get('set-cookie');
  const cookieHeader = setCookie ? extractCookiePair(setCookie) : null;
  return { res: sessionRes, setCookie, cookieHeader };
}

function buildNip98AuthHeader(user: TestUser, url: string, method = 'GET', createdAt?: number): string {
  const event = user.sign({
    kind: NIP98_HTTP_AUTH_KIND,
    created_at: createdAt ?? Math.floor(Date.now() / 1000),
    tags: [
      ['u', url],
      ['method', method.toUpperCase()],
    ],
    content: '',
  });
  const encoded = Buffer.from(JSON.stringify(event), 'utf8').toString('base64');
  return `Nostr ${encoded}`;
}

describe('Server-Side SQLite Analytics & Whitelisted Session Auth', () => {
  let server: ScrupleTalkServerInstance | null = null;
  const openClients: WsRelayHelper[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const c of openClients.splice(0)) {
      await c.close();
    }
    if (server) {
      await server.close();
      server = null;
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startTestServer(opts?: {
    dbPath?: string;
    seedPubkeys?: string[];
  }): Promise<ScrupleTalkServerInstance> {
    return await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: opts?.dbPath ?? ':memory:',
      startPoller: false,
      seedPubkeys: opts?.seedPubkeys ?? [],
      blossomOptions: { enabled: false },
      env: {
        NODE_ENV: 'test',
        SCRUPLE_PAYMENT_BACKEND: 'mock',
        SCRUPLE_NETWORK: 'devnet',
        SCRUPLE_MIN_PAYMENT_GRAINS: '5000',
      },
    });
  }

  it('enforces exclusive privacy: 401 unauthenticated, 403 non-whitelisted, single-use challenge, cookie attributes, NIP-98, X-Scruple-Pubkey mismatch, live revocation, and logout', async () => {
    const alice = createTestUser();
    const bob = createTestUser();
    const outsider = createTestUser();

    server = await startTestServer({ seedPubkeys: [alice.pk, bob.pk] });

    // 1. Unauthenticated requests -> 401 on both analytics endpoints
    const unauthLb = await fetch(`${server.httpUrl}/api/analytics/leaderboard`);
    expect(unauthLb.status).toBe(401);
    const unauthSummary = await fetch(`${server.httpUrl}/api/analytics/forum-summary`);
    expect(unauthSummary.status).toBe(401);

    // 2. Non-whitelisted user gets 403 on POST /api/auth/session even with valid signed challenge
    const outsiderSession = await authenticateHttpSession(server.httpUrl, outsider);
    expect(outsiderSession.res.status).toBe(403);
    expect(outsiderSession.setCookie).toBeNull();

    // Non-whitelisted user also gets 403 with valid NIP-98 Authorization header
    const outsiderNip98 = await fetch(`${server.httpUrl}/api/analytics/leaderboard`, {
      headers: {
        Authorization: buildNip98AuthHeader(
          outsider,
          `${server.httpUrl}/api/analytics/leaderboard`,
        ),
      },
    });
    expect(outsiderNip98.status).toBe(403);

    // 3. Challenge is single-use: replaying the same signed session event fails with 401
    const chRes = await fetch(`${server.httpUrl}/api/auth/challenge`);
    const chBody = (await chRes.json()) as AuthChallengeResponse;
    const aliceSessionEvent = alice.sign({
      kind: NIP98_HTTP_AUTH_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['challenge', chBody.challenge]],
      content: '',
    });

    const firstLogin = await fetch(`${server.httpUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: aliceSessionEvent }),
    });
    expect(firstLogin.status).toBe(200);
    const sessionBody = (await firstLogin.json()) as AuthSessionResponse;
    expect(sessionBody.pubkey).toBe(alice.pk);
    expect(sessionBody.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));

    const setCookieHttp = firstLogin.headers.get('set-cookie') ?? '';
    expect(setCookieHttp).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookieHttp).toContain('HttpOnly');
    expect(setCookieHttp).toContain('SameSite=Lax');
    expect(setCookieHttp).toContain('Path=/api');
    expect(setCookieHttp).toContain('Max-Age=604800');
    expect(setCookieHttp).not.toContain('Secure');

    // Replay same signed challenge event -> 401
    const replayLogin = await fetch(`${server.httpUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: aliceSessionEvent }),
    });
    expect(replayLogin.status).toBe(401);

    // HTTPS (via x-forwarded-proto: https) adds `; Secure`
    const httpsLogin = await authenticateHttpSession(server.httpUrl, bob, {
      'x-forwarded-proto': 'https',
    });
    expect(httpsLogin.res.status).toBe(200);
    expect(httpsLogin.setCookie).toContain('Secure');

    const aliceCookie = extractCookiePair(setCookieHttp);

    // 4. Valid session cookie grants access to analytics endpoints
    const okLb = await fetch(`${server.httpUrl}/api/analytics/leaderboard`, {
      headers: { Cookie: aliceCookie, 'X-Scruple-Pubkey': alice.pk },
    });
    expect(okLb.status).toBe(200);
    expect(okLb.headers.get('cache-control')).toContain('no-store');

    // 5. X-Scruple-Pubkey mismatch (account switch) -> 401
    const mismatchRes = await fetch(`${server.httpUrl}/api/analytics/leaderboard`, {
      headers: { Cookie: aliceCookie, 'X-Scruple-Pubkey': bob.pk },
    });
    expect(mismatchRes.status).toBe(401);

    // 6. NIP-98 Authorization header works for whitelisted user, rejects wrong URL/method/timestamp
    const nip98Ok = await fetch(`${server.httpUrl}/api/analytics/forum-summary`, {
      headers: {
        Authorization: buildNip98AuthHeader(
          alice,
          `${server.httpUrl}/api/analytics/forum-summary`,
          'GET',
        ),
      },
    });
    expect(nip98Ok.status).toBe(200);

    const nip98WrongUrl = await fetch(`${server.httpUrl}/api/analytics/forum-summary`, {
      headers: {
        Authorization: buildNip98AuthHeader(
          alice,
          `${server.httpUrl}/api/analytics/leaderboard`,
          'GET',
        ),
      },
    });
    expect(nip98WrongUrl.status).toBe(401);

    const nip98Stale = await fetch(`${server.httpUrl}/api/analytics/forum-summary`, {
      headers: {
        Authorization: buildNip98AuthHeader(
          alice,
          `${server.httpUrl}/api/analytics/forum-summary`,
          'GET',
          Math.floor(Date.now() / 1000) - 300,
        ),
      },
    });
    expect(nip98Stale.status).toBe(401);

    // 7. Live whitelist revocation -> immediate 403 on previously valid session cookie
    server.db.prepare('DELETE FROM whitelist WHERE pubkey = ?').run(alice.pk);
    const revokedRes = await fetch(`${server.httpUrl}/api/analytics/leaderboard`, {
      headers: { Cookie: aliceCookie },
    });
    expect(revokedRes.status).toBe(403);

    // 8. Logout clears cookie (`Max-Age=0`)
    const logoutRes = await fetch(`${server.httpUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: httpsLogin.cookieHeader! },
    });
    expect(logoutRes.status).toBe(200);
    const clearCookie = logoutRes.headers.get('set-cookie') ?? '';
    expect(clearCookie).toContain(`${SESSION_COOKIE_NAME}=;`);
    expect(clearCookie).toContain('Max-Age=0');
  });

  it('persists session HMAC secret in server_kv across server restarts', async () => {
    const alice = createTestUser();
    const dir = mkdtempSync(join(tmpdir(), 'scruple-analytics-kv-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'test.sqlite');

    server = await startTestServer({ dbPath, seedPubkeys: [alice.pk] });
    const login = await authenticateHttpSession(server.httpUrl, alice);
    expect(login.res.status).toBe(200);
    const cookie = login.cookieHeader!;

    const kvRow = server.db
      .prepare('SELECT value FROM server_kv WHERE key = ?')
      .get(SESSION_HMAC_KV_KEY) as { value: string } | undefined;
    expect(kvRow?.value).toMatch(/^[0-9a-f]{64}$/);

    await server.close();
    server = null;

    // Restart server against same SQLite DB; cookie minted before restart remains valid!
    server = await startTestServer({ dbPath });
    const afterRestart = await fetch(`${server.httpUrl}/api/analytics/leaderboard`, {
      headers: { Cookie: cookie },
    });
    expect(afterRestart.status).toBe(200);
  });

  it('computes exact leaderboard, forum-summary, reaction dedup/normalization, NIP-09 deletions, and invalidates cache on live relay events', async () => {
    const alice = createTestUser(); // OG via topic
    const bob = createTestUser(); // OG via reply (earlier than his topic)
    const carol = createTestUser(); // Single post later deleted via NIP-09
    const lurker = createTestUser(); // Whitelisted, only reacts (0 posts -> excluded from leaderboard)

    server = await startTestServer({
      seedPubkeys: [alice.pk, bob.pk, carol.pk, lurker.pk],
    });

    const login = await authenticateHttpSession(server.httpUrl, alice);
    expect(login.res.status).toBe(200);
    const cookie = login.cookieHeader!;

    const aliceWs = await WsRelayHelper.connectAndAuth(server.relayUrl, alice);
    const bobWs = await WsRelayHelper.connectAndAuth(server.relayUrl, bob);
    const carolWs = await WsRelayHelper.connectAndAuth(server.relayUrl, carol);
    const lurkerWs = await WsRelayHelper.connectAndAuth(server.relayUrl, lurker);
    openClients.push(aliceWs, bobWs, carolWs, lurkerWs);

    const now = Math.floor(Date.now() / 1000);

    // Alice publishes Topic 1 in `mining` at now - 500
    const topic1 = alice.sign(
      buildTopicTemplate({
        title: 'RandomX Tuning',
        categorySlug: 'mining',
        content: 'Mining notes',
        createdAt: now - 500,
      }),
    );
    expect((await aliceWs.publish(topic1))[2]).toBe(true);

    // Bob replies to Topic 1 at now - 400 (Bob's earliest post!)
    const bobReply1 = bob.sign(
      buildReplyTemplate({
        topicId: topic1.id,
        topicAuthorPubkey: alice.pk,
        parentId: topic1.id,
        parentAuthorPubkey: alice.pk,
        parentKind: 11,
        categorySlug: 'mining',
        relayUrl: server.relayUrl,
        content: 'Great benchmark',
        createdAt: now - 400,
      }),
    );
    expect((await bobWs.publish(bobReply1))[2]).toBe(true);

    // Bob publishes Topic 2 WITHOUT a `t` tag at now - 300 -> falls back to `general-discussion`
    const topic2NoCategory = bob.sign({
      kind: NOSTR_KINDS.FORUM_TOPIC,
      created_at: now - 300,
      tags: [['-'], ['title', 'Fallback Category Topic']],
      content: 'No t tag provided',
    });
    expect((await bobWs.publish(topic2NoCategory))[2]).toBe(true);

    // Carol publishes Topic 3 in `mining` at now - 200 (will be deleted later)
    const carolTopic = carol.sign(
      buildTopicTemplate({
        title: 'Carol Temporary Topic',
        categorySlug: 'mining',
        content: 'Soon deleted',
        createdAt: now - 200,
      }),
    );
    expect((await carolWs.publish(carolTopic))[2]).toBe(true);

    // Reactions on Alice's topic1:
    // - Lurker reacts with '' (normalizes to 👍)
    // - Lurker ALSO reacts with '+' (normalizes to 👍 -> DEDUPED with '')
    // - Lurker ALSO reacts with '👍' (DEDUPED with '')
    // - Lurker reacts with '🔥' (distinct emoji -> counts!)
    // - Bob reacts with '+' (normalizes to 👍, distinct reactor -> counts!)
    // Expected unique reactions on topic1 = 3 (lurker/👍, lurker/🔥, bob/👍)
    const rxLurkerEmpty = lurker.sign(
      buildReactionTemplate({
        targetId: topic1.id,
        targetAuthorPubkey: alice.pk,
        targetKind: 11,
        topicId: topic1.id,
        relayUrl: server.relayUrl,
        emoji: '',
        createdAt: now - 150,
      }),
    );
    const rxLurkerPlus = lurker.sign(
      buildReactionTemplate({
        targetId: topic1.id,
        targetAuthorPubkey: alice.pk,
        targetKind: 11,
        topicId: topic1.id,
        relayUrl: server.relayUrl,
        emoji: '+',
        createdAt: now - 149,
      }),
    );
    const rxLurkerThumb = lurker.sign(
      buildReactionTemplate({
        targetId: topic1.id,
        targetAuthorPubkey: alice.pk,
        targetKind: 11,
        topicId: topic1.id,
        relayUrl: server.relayUrl,
        emoji: '👍',
        createdAt: now - 148,
      }),
    );
    const rxLurkerFire = lurker.sign(
      buildReactionTemplate({
        targetId: topic1.id,
        targetAuthorPubkey: alice.pk,
        targetKind: 11,
        topicId: topic1.id,
        relayUrl: server.relayUrl,
        emoji: '🔥',
        createdAt: now - 147,
      }),
    );
    const rxBobPlus = bob.sign(
      buildReactionTemplate({
        targetId: topic1.id,
        targetAuthorPubkey: alice.pk,
        targetKind: 11,
        topicId: topic1.id,
        relayUrl: server.relayUrl,
        emoji: '+',
        createdAt: now - 146,
      }),
    );
    // Reaction on Bob's reply (counts toward Bob's reactionsReceived, NOT topic1 OP reactionCount)
    const rxAliceOnBobReply = alice.sign(
      buildReactionTemplate({
        targetId: bobReply1.id,
        targetAuthorPubkey: bob.pk,
        targetKind: 1111,
        topicId: topic1.id,
        relayUrl: server.relayUrl,
        emoji: '⚡',
        createdAt: now - 145,
      }),
    );
    // Reaction on Carol's topic (will disappear when Carol deletes her topic)
    const rxAliceOnCarol = alice.sign(
      buildReactionTemplate({
        targetId: carolTopic.id,
        targetAuthorPubkey: carol.pk,
        targetKind: 11,
        topicId: carolTopic.id,
        relayUrl: server.relayUrl,
        emoji: '❤️',
        createdAt: now - 144,
      }),
    );

    for (const rx of [
      rxLurkerEmpty,
      rxLurkerPlus,
      rxLurkerThumb,
      rxLurkerFire,
      rxBobPlus,
      rxAliceOnBobReply,
      rxAliceOnCarol,
    ]) {
      expect((await (rx.pubkey === lurker.pk ? lurkerWs : rx.pubkey === bob.pk ? bobWs : aliceWs).publish(rx))[2]).toBe(true);
    }

    // Fetch leaderboard & forum-summary (1 compute, then cached!)
    expect(server.analytics.recomputeCount).toBe(0);

    const lbRes1 = await fetch(`${server.httpUrl}/api/analytics/leaderboard`, {
      headers: { Cookie: cookie },
    });
    expect(lbRes1.status).toBe(200);
    const lb1 = (await lbRes1.json()) as LeaderboardResponse;
    expect(server.analytics.recomputeCount).toBe(1);

    // Second read hits RAM cache without recomputing
    const summaryRes1 = await fetch(`${server.httpUrl}/api/analytics/forum-summary`, {
      headers: { Cookie: cookie },
    });
    expect(summaryRes1.status).toBe(200);
    const summary1 = (await summaryRes1.json()) as ForumSummaryResponse;
    expect(server.analytics.recomputeCount).toBe(1);

    // Verify leaderboard entries (lurker MUST be excluded!)
    expect(lb1.entries).toEqual([
      {
        pubkey: alice.pk,
        firstPostAt: now - 500,
        topicCount: 1,
        replyCount: 0,
        postCount: 1,
        reactionsReceived: 3, // lurker 👍 (deduped across '', '+', '👍'), lurker 🔥, bob 👍
      },
      {
        pubkey: bob.pk,
        firstPostAt: now - 400, // from bobReply1 (earlier than topic2NoCategory at now - 300)
        topicCount: 1,
        replyCount: 1,
        postCount: 2,
        reactionsReceived: 1, // alice ⚡ on bobReply1
      },
      {
        pubkey: carol.pk,
        firstPostAt: now - 200,
        topicCount: 1,
        replyCount: 0,
        postCount: 1,
        reactionsReceived: 1, // alice ❤️ on carolTopic
      },
    ]);
    expect(lb1.entries.some((e) => e.pubkey === lurker.pk)).toBe(false);

    // Verify forum-summary exactness
    expect(summary1.postCountByAuthor).toEqual({
      [alice.pk]: 1,
      [bob.pk]: 2,
      [carol.pk]: 1,
    });
    expect(summary1.topicStats[topic1.id]).toEqual({
      topicId: topic1.id,
      replyCount: 1,
      reactionCount: 3, // OP reactions only, deduped
      lastActivityAt: now - 400,
      lastAuthorPubkey: bob.pk,
    });
    expect(summary1.topicStats[topic2NoCategory.id]).toEqual({
      topicId: topic2NoCategory.id,
      replyCount: 0,
      reactionCount: 0,
      lastActivityAt: now - 300,
      lastAuthorPubkey: bob.pk,
    });

    const miningCat = summary1.categories.find((c) => c.slug === 'mining');
    expect(miningCat).toEqual({
      slug: 'mining',
      topicCount: 2,
      replyCount: 1,
      lastActivityAt: now - 200,
      latestTopicId: carolTopic.id,
      latestTopicTitle: 'Carol Temporary Topic',
      latestAuthorPubkey: carol.pk,
    });

    const generalCat = summary1.categories.find((c) => c.slug === 'general-discussion');
    expect(generalCat).toEqual({
      slug: 'general-discussion',
      topicCount: 1,
      replyCount: 0,
      lastActivityAt: now - 300,
      latestTopicId: topic2NoCategory.id,
      latestTopicTitle: 'Fallback Category Topic',
      latestAuthorPubkey: bob.pk,
    });

    // NIP-09 deletion via relay MUST immediately invalidate analytics cache!
    // Carol deletes her only topic; Bob deletes his reaction on Alice's topic1
    const carolDel = carol.sign(
      buildDeletionTemplate({
        targetIds: [carolTopic.id],
        targetKind: NOSTR_KINDS.FORUM_TOPIC,
        createdAt: now - 100,
      }),
    );
    expect((await carolWs.publish(carolDel))[2]).toBe(true);

    const bobDelRx = bob.sign(
      buildDeletionTemplate({
        targetIds: [rxBobPlus.id],
        targetKind: NOSTR_KINDS.REACTION,
        createdAt: now - 99,
      }),
    );
    expect((await bobWs.publish(bobDelRx))[2]).toBe(true);

    const lbRes2 = await fetch(`${server.httpUrl}/api/analytics/leaderboard`, {
      headers: { Cookie: cookie },
    });
    expect(lbRes2.status).toBe(200);
    const lb2 = (await lbRes2.json()) as LeaderboardResponse;
    expect(server.analytics.recomputeCount).toBe(2);

    // Carol is completely removed; Alice's reactionsReceived drops from 3 to 2
    expect(lb2.entries).toEqual([
      {
        pubkey: alice.pk,
        firstPostAt: now - 500,
        topicCount: 1,
        replyCount: 0,
        postCount: 1,
        reactionsReceived: 2,
      },
      {
        pubkey: bob.pk,
        firstPostAt: now - 400,
        topicCount: 1,
        replyCount: 1,
        postCount: 2,
        reactionsReceived: 1,
      },
    ]);

    const summaryRes2 = await fetch(`${server.httpUrl}/api/analytics/forum-summary`, {
      headers: { Cookie: cookie },
    });
    const summary2 = (await summaryRes2.json()) as ForumSummaryResponse;
    expect(server.analytics.recomputeCount).toBe(2); // still cached

    expect(summary2.topicStats[carolTopic.id]).toBeUndefined();
    expect(summary2.topicStats[topic1.id]?.reactionCount).toBe(2);
    expect(summary2.postCountByAuthor[carol.pk]).toBeUndefined();

    const miningAfterDel = summary2.categories.find((c) => c.slug === 'mining');
    expect(miningAfterDel).toEqual({
      slug: 'mining',
      topicCount: 1,
      replyCount: 1,
      lastActivityAt: now - 400,
      latestTopicId: topic1.id,
      latestTopicTitle: 'RandomX Tuning',
      latestAuthorPubkey: bob.pk,
    });

    // Live reply on topic1 invalidates cache again and updates category + topicStats immediately
    const aliceReply = alice.sign(
      buildReplyTemplate({
        topicId: topic1.id,
        topicAuthorPubkey: alice.pk,
        parentId: bobReply1.id,
        parentAuthorPubkey: bob.pk,
        parentKind: 1111,
        categorySlug: 'mining',
        relayUrl: server.relayUrl,
        content: 'Follow-up reply',
        createdAt: now - 50,
      }),
    );
    expect((await aliceWs.publish(aliceReply))[2]).toBe(true);

    const summaryRes3 = await fetch(`${server.httpUrl}/api/analytics/forum-summary`, {
      headers: { Cookie: cookie },
    });
    const summary3 = (await summaryRes3.json()) as ForumSummaryResponse;
    expect(server.analytics.recomputeCount).toBe(3);
    expect(summary3.topicStats[topic1.id]).toEqual({
      topicId: topic1.id,
      replyCount: 2,
      reactionCount: 2,
      lastActivityAt: now - 50,
      lastAuthorPubkey: alice.pk,
    });
    expect(summary3.categories.find((c) => c.slug === 'mining')).toEqual({
      slug: 'mining',
      topicCount: 1,
      replyCount: 2,
      lastActivityAt: now - 50,
      latestTopicId: topic1.id,
      latestTopicTitle: 'RandomX Tuning',
      latestAuthorPubkey: alice.pk,
    });
  });
});
