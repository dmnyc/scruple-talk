import type {
  ApiError,
  AuthChallengeResponse,
  AuthSessionResponse,
  ForumSummaryResponse,
  LeaderboardResponse,
  UnsignedEventTemplate,
} from '@scruple-talk/shared';
import type { NostrSigner } from './signer';

const AUTH_EVENT_KIND = 27235;

export class AnalyticsAuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AnalyticsAuthError';
    this.status = status;
    this.code = code;
  }
}

const inFlightSessions = new Map<string, Promise<AuthSessionResponse>>();
let sessionGeneration = 0;

function normalizeClientPubkey(pubkey: string): string {
  return pubkey.trim().toLowerCase();
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError());

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractApiError(
  status: number,
  data: unknown,
  fallbackMessage?: string,
): { code: string; message: string } {
  const apiErr =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Partial<ApiError>)
      : null;
  return {
    code: typeof apiErr?.error === 'string' && apiErr.error ? apiErr.error : `http_${status}`,
    message:
      typeof apiErr?.message === 'string' && apiErr.message
        ? apiErr.message
        : (fallbackMessage ?? `Request failed (${status})`),
  };
}

/**
 * Establish an HttpOnly `scruple_session` cookie for `pubkey` via challenge-response.
 * Deduplicated per-pubkey so concurrent analytics requests trigger at most one signer prompt.
 */
export function ensureAnalyticsSession(
  signer: NostrSigner,
  pubkey: string,
): Promise<AuthSessionResponse> {
  const normalizedPubkey = normalizeClientPubkey(pubkey);
  const existing = inFlightSessions.get(normalizedPubkey);
  if (existing) {
    return existing;
  }

  const startGen = sessionGeneration;

  const handshakePromise = (async (): Promise<AuthSessionResponse> => {
    const challengeRes = await fetch('/api/auth/challenge', {
      method: 'GET',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
      },
    });
    const challengeData = await parseJsonSafe(challengeRes);
    if (!challengeRes.ok) {
      const { code, message } = extractApiError(
        challengeRes.status,
        challengeData,
        'Failed to obtain authentication challenge.',
      );
      if (challengeRes.status === 401 || challengeRes.status === 403) {
        throw new AnalyticsAuthError(challengeRes.status, code, message);
      }
      throw new Error(message);
    }

    const challengeBody = challengeData as Partial<AuthChallengeResponse> | null;
    if (!challengeBody || typeof challengeBody.challenge !== 'string' || !challengeBody.challenge) {
      throw new Error('Server returned an invalid authentication challenge.');
    }

    const template: UnsignedEventTemplate = {
      kind: AUTH_EVENT_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['challenge', challengeBody.challenge]],
      content: '',
    };

    const signedEvent = await signer.signEvent(template);

    if (sessionGeneration !== startGen) {
      throw new AnalyticsAuthError(401, 'session_cleared', 'Analytics session was cleared.');
    }

    const sessionRes = await fetch('/api/auth/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ event: signedEvent }),
    });
    const sessionData = await parseJsonSafe(sessionRes);
    if (!sessionRes.ok) {
      const { code, message } = extractApiError(
        sessionRes.status,
        sessionData,
        'Failed to establish analytics session.',
      );
      if (sessionRes.status === 401 || sessionRes.status === 403) {
        throw new AnalyticsAuthError(sessionRes.status, code, message);
      }
      throw new Error(message);
    }

    return sessionData as AuthSessionResponse;
  })();

  const cleanup = () => {
    if (inFlightSessions.get(normalizedPubkey) === handshakePromise) {
      inFlightSessions.delete(normalizedPubkey);
    }
  };
  inFlightSessions.set(normalizedPubkey, handshakePromise);
  handshakePromise.then(cleanup, cleanup);

  return handshakePromise;
}

/**
 * Clear in-flight session handshakes and invalidate the server HttpOnly `scruple_session` cookie.
 * Swallows network errors so logout is never blocked.
 */
export async function clearAnalyticsSession(): Promise<void> {
  sessionGeneration += 1;
  inFlightSessions.clear();
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
      },
    });
  } catch {
    // Ignore network errors during logout cleanup
  }
}

async function fetchAnalyticsJson<T>(
  url: string,
  signer: NostrSigner | null,
  pubkey: string,
  signal?: AbortSignal,
): Promise<T> {
  const normalizedPubkey = normalizeClientPubkey(pubkey);
  const doGet = () =>
    fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      signal,
      headers: {
        Accept: 'application/json',
        'X-Scruple-Pubkey': normalizedPubkey,
      },
    });

  // Fast path: reuse existing HttpOnly scruple_session cookie with zero signer prompts
  const initialRes = await doGet();
  const initialData = await parseJsonSafe(initialRes);

  if (initialRes.ok) {
    return initialData as T;
  }

  if (initialRes.status === 403) {
    const { code, message } = extractApiError(
      403,
      initialData,
      'Active whitelist membership required.',
    );
    throw new AnalyticsAuthError(403, code, message);
  }

  if (initialRes.status !== 401) {
    const { message } = extractApiError(initialRes.status, initialData);
    throw new Error(message);
  }

  if (!signer) {
    const { code, message } = extractApiError(401, initialData, 'Authentication required.');
    throw new AnalyticsAuthError(401, code, message);
  }

  if (signal?.aborted) {
    throw createAbortError();
  }

  await raceWithAbort(ensureAnalyticsSession(signer, normalizedPubkey), signal);

  if (signal?.aborted) {
    throw createAbortError();
  }

  const retryRes = await doGet();
  const retryData = await parseJsonSafe(retryRes);

  if (retryRes.ok) {
    return retryData as T;
  }

  const { code, message } = extractApiError(retryRes.status, retryData);
  if (retryRes.status === 401 || retryRes.status === 403) {
    throw new AnalyticsAuthError(retryRes.status, code, message);
  }
  throw new Error(message);
}

export function fetchLeaderboard(
  signer: NostrSigner | null,
  pubkey: string,
  signal?: AbortSignal,
): Promise<LeaderboardResponse> {
  return fetchAnalyticsJson<LeaderboardResponse>(
    '/api/analytics/leaderboard',
    signer,
    pubkey,
    signal,
  );
}

export function fetchForumSummary(
  signer: NostrSigner | null,
  pubkey: string,
  signal?: AbortSignal,
): Promise<ForumSummaryResponse> {
  return fetchAnalyticsJson<ForumSummaryResponse>(
    '/api/analytics/forum-summary',
    signer,
    pubkey,
    signal,
  );
}
