export type RouteMatch =
  | { view: 'index' }
  | { view: 'latest' }
  | { view: 'leaderboards' }
  | { view: 'access' }
  | { view: 'category'; slug: string }
  | { view: 'topic'; topicId: string; targetPostId?: string }
  | { view: 'profile'; pubkeyParam: string }
  | { view: 'messages'; peerPubkeyParam?: string };

export interface NavigateOptions {
  replace?: boolean;
}

const HEX_EVENT_ID_RE = /^[0-9a-f]{64}$/i;

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Extracts a target forum message ID from a URL hash fragment.
 * Supports `#post-<id>` (matching `<article id="post-<id>">`) and bare 64-char
 * hex event IDs (`#<eventId>`), while ignoring unrelated page anchors such as
 * `#main-content`.
 */
export function parsePostHash(rawHash: string): string | undefined {
  const hash = rawHash.replace(/^#/, '').trim();
  if (!hash) return undefined;

  if (hash.startsWith('post-')) {
    const rest = safeDecode(hash.slice('post-'.length)).trim();
    return rest || undefined;
  }

  const decoded = safeDecode(hash).trim();
  if (HEX_EVENT_ID_RE.test(decoded)) {
    return decoded.toLowerCase();
  }

  return undefined;
}

/**
 * Builds the canonical in-app path for a forum topic or an individual message
 * inside that topic. When `postId` is omitted or equals `topicId` (the OP),
 * returns `/t/<topicId>`; otherwise returns `/t/<topicId>/<postId>`.
 */
export function buildTopicPostPath(topicId: string, postId?: string | null): string {
  const encodedTopic = encodeURIComponent(topicId);
  if (!postId || postId === topicId) {
    return `/t/${encodedTopic}`;
  }
  return `/t/${encodedTopic}/${encodeURIComponent(postId)}`;
}

/**
 * Builds a shareable absolute URL for a forum topic or individual message.
 */
export function buildTopicPostUrl(
  topicId: string,
  postId?: string | null,
  origin?: string,
): string {
  const path = buildTopicPostPath(topicId, postId);
  const resolvedOrigin =
    origin ?? (typeof window !== 'undefined' && window.location ? window.location.origin : '');
  return resolvedOrigin ? `${resolvedOrigin.replace(/\/+$/, '')}${path}` : path;
}

export function readCurrentLocation(): string {
  if (typeof window === 'undefined') return '/';
  const { pathname, hash } = window.location;
  if (hash === '#pay' || hash === '#/access') {
    return '/access';
  }
  return `${pathname || '/'}${hash || ''}`;
}

export function matchRoute(locationStr: string): RouteMatch {
  const trimmed = (locationStr || '/').trim();
  const hashIdx = trimmed.indexOf('#');
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawHash = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : '';
  const queryIdx = withoutHash.indexOf('?');
  const rawPath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;

  if (rawHash === 'pay' || rawHash === '/access') {
    return { view: 'access' };
  }

  const clean = rawPath.replace(/\/+$/, '') || '/';
  if (clean === '/' || clean === '/forums') return { view: 'index' };
  if (clean === '/latest') return { view: 'latest' };
  if (clean === '/leaderboards' || clean === '/leaderboard') return { view: 'leaderboards' };
  if (clean === '/access' || clean === '/pay') return { view: 'access' };

  const catMatch = clean.match(/^\/(?:c|forum)\/([^/]+)$/);
  if (catMatch) {
    return { view: 'category', slug: safeDecode(catMatch[1]) };
  }

  const topicPostMatch = clean.match(/^\/(?:t|topic)\/([^/]+)\/([^/]+)$/);
  if (topicPostMatch) {
    return {
      view: 'topic',
      topicId: safeDecode(topicPostMatch[1]),
      targetPostId: safeDecode(topicPostMatch[2]),
    };
  }

  const topicMatch = clean.match(/^\/(?:t|topic)\/([^/]+)$/);
  if (topicMatch) {
    const topicId = safeDecode(topicMatch[1]);
    const targetPostId = parsePostHash(rawHash);
    return targetPostId ? { view: 'topic', topicId, targetPostId } : { view: 'topic', topicId };
  }

  const profileMatch = clean.match(/^\/(?:u|p|people)\/([^/]+)$/);
  if (profileMatch) {
    return { view: 'profile', pubkeyParam: safeDecode(profileMatch[1]) };
  }

  if (clean === '/messages') {
    return { view: 'messages' };
  }

  const dmMatch = clean.match(/^\/messages\/([^/]+)$/);
  if (dmMatch) {
    return { view: 'messages', peerPubkeyParam: safeDecode(dmMatch[1]) };
  }

  return { view: 'index' };
}
