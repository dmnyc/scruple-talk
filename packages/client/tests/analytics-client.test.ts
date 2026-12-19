import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ForumSummaryResponse,
  LeaderboardResponse,
  NostrEvent,
  UnsignedEventTemplate,
} from '@scruple-talk/shared';
import {
  AnalyticsAuthError,
  clearAnalyticsSession,
  ensureAnalyticsSession,
  fetchForumSummary,
  fetchLeaderboard,
} from '../src/lib/analytics-client';
import type { NostrSigner } from '../src/lib/signer';

const PUBKEY = 'a'.repeat(64);

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeMockSigner(pubkey = PUBKEY): {
  signer: NostrSigner;
  signEvent: ReturnType<typeof vi.fn<(template: UnsignedEventTemplate) => Promise<NostrEvent>>>;
} {
  const signEvent = vi.fn(async (template: UnsignedEventTemplate): Promise<NostrEvent> => ({
    id: 'f'.repeat(64),
    pubkey,
    kind: template.kind,
    created_at: template.created_at,
    tags: template.tags,
    content: template.content,
    sig: '1'.repeat(128),
  }));

  const signer: NostrSigner = {
    mode: 'nip07',
    supportsNip44: true,
    getPublicKey: async () => pubkey,
    signEvent,
    nip44Encrypt: async () => '',
    nip44Decrypt: async () => '',
    disconnect: async () => {},
  };

  return { signer, signEvent };
}

describe('analytics-client', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    globalThis.fetch = vi.fn(async () => makeJsonResponse(200, { ok: true })) as typeof fetch;
    await clearAnalyticsSession();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('uses fast-path 200 with credentials: same-origin and X-Scruple-Pubkey with zero signer prompts', async () => {
    const leaderboardPayload: LeaderboardResponse = {
      entries: [
        {
          pubkey: PUBKEY,
          firstPostAt: 1_700_000_000,
          topicCount: 2,
          replyCount: 3,
          postCount: 5,
          reactionsReceived: 7,
        },
      ],
      computedAt: 1_700_001_000,
    };

    const summaryPayload: ForumSummaryResponse = {
      categories: [],
      topicStats: {},
      postCountByAuthor: { [PUBKEY]: 5 },
      computedAt: 1_700_001_000,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/analytics/leaderboard') {
        return makeJsonResponse(200, leaderboardPayload);
      }
      if (url === '/api/analytics/forum-summary') {
        return makeJsonResponse(200, summaryPayload);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const { signer, signEvent } = makeMockSigner();

    const lb = await fetchLeaderboard(signer, PUBKEY.toUpperCase());
    const summary = await fetchForumSummary(signer, PUBKEY);

    expect(lb).toEqual(leaderboardPayload);
    expect(summary).toEqual(summaryPayload);
    expect(signEvent).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [lbUrl, lbInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(lbUrl).toBe('/api/analytics/leaderboard');
    expect(lbInit.method).toBe('GET');
    expect(lbInit.credentials).toBe('same-origin');
    expect((lbInit.headers as Record<string, string>)['X-Scruple-Pubkey']).toBe(PUBKEY);
  });

  it('deduplicates concurrent 401 challenge/session handshakes into a single signer prompt and retries both GETs once', async () => {
    const leaderboardPayload: LeaderboardResponse = {
      entries: [
        {
          pubkey: PUBKEY,
          firstPostAt: 1_700_000_100,
          topicCount: 1,
          replyCount: 1,
          postCount: 2,
          reactionsReceived: 3,
        },
      ],
      computedAt: 1_700_002_000,
    };
    const summaryPayload: ForumSummaryResponse = {
      categories: [
        {
          slug: 'general-discussion',
          topicCount: 1,
          replyCount: 1,
          lastActivityAt: 1_700_000_200,
          latestTopicId: 'topic-1',
          latestTopicTitle: 'Hello',
          latestAuthorPubkey: PUBKEY,
        },
      ],
      topicStats: {},
      postCountByAuthor: { [PUBKEY]: 2 },
      computedAt: 1_700_002_000,
    };

    let hasSessionCookie = false;
    let challengeCalls = 0;
    let sessionCalls = 0;
    let leaderboardCalls = 0;
    let summaryCalls = 0;
    let capturedSessionEvent: NostrEvent | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);

      if (url === '/api/auth/challenge') {
        challengeCalls += 1;
        // Small microtask delay so both concurrent requests queue onto the same in-flight promise
        await Promise.resolve();
        return makeJsonResponse(200, {
          challenge: 'nonce-hex-1234',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        });
      }

      if (url === '/api/auth/session') {
        sessionCalls += 1;
        expect(init?.method).toBe('POST');
        expect(init?.credentials).toBe('same-origin');
        const parsed = JSON.parse(String(init?.body)) as { event: NostrEvent };
        capturedSessionEvent = parsed.event;
        hasSessionCookie = true;
        return makeJsonResponse(200, {
          pubkey: PUBKEY,
          expiresAt: Math.floor(Date.now() / 1000) + 604_800,
        });
      }

      if (url === '/api/analytics/leaderboard') {
        leaderboardCalls += 1;
        if (!hasSessionCookie) {
          return makeJsonResponse(401, { error: 'unauthorized', message: 'Authentication required.' });
        }
        return makeJsonResponse(200, leaderboardPayload);
      }

      if (url === '/api/analytics/forum-summary') {
        summaryCalls += 1;
        if (!hasSessionCookie) {
          return makeJsonResponse(401, { error: 'unauthorized', message: 'Authentication required.' });
        }
        return makeJsonResponse(200, summaryPayload);
      }

      throw new Error(`Unexpected URL: ${url}`);
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const { signer, signEvent } = makeMockSigner();

    const [lb, summary] = await Promise.all([
      fetchLeaderboard(signer, PUBKEY),
      fetchForumSummary(signer, PUBKEY),
    ]);

    expect(lb).toEqual(leaderboardPayload);
    expect(summary).toEqual(summaryPayload);

    // Strictly ONE challenge, ONE signer prompt, ONE session POST across both concurrent requests
    expect(challengeCalls).toBe(1);
    expect(signEvent).toHaveBeenCalledTimes(1);
    expect(sessionCalls).toBe(1);
    expect(leaderboardCalls).toBe(2); // initial 401 + single retry
    expect(summaryCalls).toBe(2); // initial 401 + single retry

    expect(capturedSessionEvent).not.toBeNull();
    expect(capturedSessionEvent!.kind).toBe(27235);
    expect(capturedSessionEvent!.tags).toEqual([['challenge', 'nonce-hex-1234']]);
    expect(capturedSessionEvent!.content).toBe('');
  });

  it('throws AnalyticsAuthError on 403 without retrying or invoking signer', async () => {
    const fetchMock = vi.fn(async () =>
      makeJsonResponse(403, {
        error: 'not_whitelisted',
        message: 'Active whitelist membership required.',
      }),
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { signer, signEvent } = makeMockSigner();

    await expect(fetchLeaderboard(signer, PUBKEY)).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof AnalyticsAuthError &&
        err.status === 403 &&
        err.code === 'not_whitelisted' &&
        err.message === 'Active whitelist membership required.'
      );
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signEvent).not.toHaveBeenCalled();
  });

  it('throws AnalyticsAuthError on 403 from POST /api/auth/session without retrying analytics GET', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/analytics/leaderboard') {
        return makeJsonResponse(401, { error: 'unauthorized', message: 'Authentication required.' });
      }
      if (url === '/api/auth/challenge') {
        return makeJsonResponse(200, { challenge: 'nonce-403', expiresAt: 2_000_000_000 });
      }
      if (url === '/api/auth/session') {
        return makeJsonResponse(403, {
          error: 'not_whitelisted',
          message: 'Pubkey is not on the Scruple Talk whitelist.',
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const { signer, signEvent } = makeMockSigner();

    await expect(fetchLeaderboard(signer, PUBKEY)).rejects.toSatisfy((err: unknown) => {
      return err instanceof AnalyticsAuthError && err.status === 403 && err.code === 'not_whitelisted';
    });

    expect(signEvent).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial 401 GET, challenge, session 403 — NO retry
  });

  it('throws AnalyticsAuthError on 401 when signer is null without retrying', async () => {
    const fetchMock = vi.fn(async () =>
      makeJsonResponse(401, { error: 'unauthorized', message: 'Authentication required.' }),
    );
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(fetchForumSummary(null, PUBKEY)).rejects.toSatisfy((err: unknown) => {
      return err instanceof AnalyticsAuthError && err.status === 401;
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws AnalyticsAuthError if retry after session handshake still returns 401 without looping', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/analytics/leaderboard') {
        return makeJsonResponse(401, { error: 'unauthorized', message: 'Still unauthorized.' });
      }
      if (url === '/api/auth/challenge') {
        return makeJsonResponse(200, { challenge: 'nonce-retry-401', expiresAt: 2_000_000_000 });
      }
      if (url === '/api/auth/session') {
        return makeJsonResponse(200, { pubkey: PUBKEY, expiresAt: 2_000_000_000 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const { signer, signEvent } = makeMockSigner();

    await expect(fetchLeaderboard(signer, PUBKEY)).rejects.toSatisfy((err: unknown) => {
      return err instanceof AnalyticsAuthError && err.status === 401;
    });

    expect(signEvent).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(4); // initial GET 401 -> challenge -> session -> single retry GET 401
  });

  it('clearAnalyticsSession clears in-flight promise, posts /api/auth/logout, and swallows network errors', async () => {
    let resolveSign!: (ev: NostrEvent) => void;
    let resolveSignStart!: () => void;
    const signStarted = new Promise<void>((resolve) => {
      resolveSignStart = resolve;
    });

    const { signer } = makeMockSigner();
    signer.signEvent = vi.fn(async () => {
      resolveSignStart();
      return new Promise<NostrEvent>((resolve) => {
        resolveSign = resolve;
      });
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/auth/challenge') {
        return makeJsonResponse(200, { challenge: 'pending-nonce', expiresAt: 2_000_000_000 });
      }
      if (url === '/api/auth/logout') {
        expect(init?.method).toBe('POST');
        expect(init?.credentials).toBe('same-origin');
        throw new Error('Network offline');
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const pendingHandshake = ensureAnalyticsSession(signer, PUBKEY);
    await signStarted;

    // Logout must swallow network errors and clear in-flight state
    await expect(clearAnalyticsSession()).resolves.toBeUndefined();

    // Resolving the stale signEvent after logout must NOT call /api/auth/session
    resolveSign({
      id: 'f'.repeat(64),
      pubkey: PUBKEY,
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['challenge', 'pending-nonce']],
      content: '',
      sig: '1'.repeat(128),
    });

    await expect(pendingHandshake).rejects.toSatisfy((err: unknown) => {
      return err instanceof AnalyticsAuthError && err.code === 'session_cleared';
    });

    const calledUrls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(calledUrls).toContain('/api/auth/logout');
    expect(calledUrls).not.toContain('/api/auth/session');
  });
});
