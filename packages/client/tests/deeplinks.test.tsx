// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FORUM_CATEGORIES,
  NOSTR_KINDS,
  type ParsedReaction,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import {
  buildTopicPostPath,
  buildTopicPostUrl,
  matchRoute,
  parsePostHash,
} from '../src/lib/routes';

const TOPIC_ID = 'a'.repeat(64);
const REPLY_1_ID = 'b'.repeat(64);
const REPLY_2_ID = 'c'.repeat(64);
const MISSING_ID = 'd'.repeat(64);
const ALICE = '1'.repeat(64);
const BOB = '2'.repeat(64);

type SubCallbacks = {
  onEvent?: (ev: unknown) => void;
  onEose?: () => void;
  onClosed?: () => void;
};

const subscriptions: Array<{
  subId: string;
  filters: unknown[];
  callbacks: SubCallbacks;
}> = [];

const relayState = {
  connectionState: 'connected' as const,
  relayUrl: 'ws://localhost:3001',
  restrictedReason: null as string | null,
  lastError: null as string | null,
  lastNotice: null as string | null,
  isWhitelistedConnected: true,
  isRestricted: false,
  retryAccess: vi.fn(),
  reconnect: vi.fn(),
  subscribe: vi.fn((subId: string, filters: unknown[], callbacks: SubCallbacks) => {
    subscriptions.push({ subId, filters, callbacks });
    return () => {};
  }),
  publishEvent: vi.fn(),
  publishSignedEvent: vi.fn(),
};

const forumState = {
  topics: [] as ParsedTopic[],
  topicsById: new Map<string, ParsedTopic>(),
  repliesByTopicId: new Map<string, ParsedReply[]>(),
  repliesById: new Map<string, ParsedReply>(),
  reactionsByTargetId: new Map<string, ParsedReaction[]>(),
  reactionsByAuthorPubkey: new Map<string, ParsedReaction[]>(),
  postCountByAuthor: new Map<string, number>(),
  deletedEventIds: new Set<string>(),
  categorySummaries: [],
  indexLoading: false,
  totalTopics: 0,
  totalReplies: 0,
  getTopicsForCategory: () => [],
  getAllTopicsWithStats: () => [],
  createTopic: vi.fn(),
  createReply: vi.fn(),
  toggleReaction: vi.fn(async () => {}),
  deleteOwnEvent: vi.fn(async () => {}),
  ingestEvent: vi.fn(),
};

const copyToClipboardMock = vi.fn(async (_text: string) => true);

vi.mock('../src/lib/format', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/format')>('../src/lib/format');
  return {
    ...actual,
    copyToClipboard: (text: string) => copyToClipboardMock(text),
  };
});

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => ({
    signer: null,
    mode: null,
    pubkey: ALICE,
    npub: null,
    connecting: false,
    restoring: false,
    statusMessage: null,
    bunkerAuthUrl: null,
    error: null,
    nip07Detected: false,
    connectNip07: vi.fn(async () => false),
    connectBunker: vi.fn(async () => false),
    disconnect: vi.fn(async () => {}),
    clearError: vi.fn(),
  }),
}));

vi.mock('../src/state/RelayContext', () => ({
  useRelay: () => relayState,
}));

vi.mock('../src/state/ConfigContext', () => ({
  useConfig: () => ({
    config: {
      relayUrl: 'ws://localhost:3001',
      requiredGrains: 5000,
      symbol: '℈',
      categories: DEFAULT_FORUM_CATEGORIES,
      devSimulateEnabled: false,
      profileRelays: [],
      blossomUrl: '',
      blossomUploadMaxBytes: 0,
    },
    loading: false,
    error: null,
    refreshConfig: vi.fn(),
  }),
}));

vi.mock('../src/state/ForumContext', () => ({
  useForum: () => forumState,
}));

vi.mock('../src/state/useProfile', () => ({
  useProfile: () => undefined,
  useHydrateProfiles: () => {},
}));

import { ProfilePage } from '../src/pages/ProfilePage';
import { TopicPage } from '../src/pages/TopicPage';

function makeTopic(overrides: Partial<ParsedTopic> = {}): ParsedTopic {
  return {
    id: TOPIC_ID,
    pubkey: ALICE,
    createdAt: 1_750_000_000,
    title: 'Ledger Sync Discussion',
    content: 'Opening post for testing forum message deeplinks.',
    categorySlug: 'general-discussion',
    hashtags: [],
    raw: {
      id: TOPIC_ID,
      pubkey: ALICE,
      created_at: 1_750_000_000,
      kind: NOSTR_KINDS.FORUM_TOPIC,
      tags: [],
      content: 'Opening post for testing forum message deeplinks.',
      sig: '0'.repeat(128),
    },
    ...overrides,
  };
}

function makeReply(overrides: Partial<ParsedReply> = {}): ParsedReply {
  const id = overrides.id ?? REPLY_1_ID;
  return {
    id,
    pubkey: BOB,
    createdAt: 1_750_000_100,
    content: 'This is a specific reply worth deeplinking.',
    topicId: TOPIC_ID,
    topicAuthorPubkey: ALICE,
    parentId: TOPIC_ID,
    parentAuthorPubkey: ALICE,
    parentKind: 11,
    categorySlug: 'general-discussion',
    raw: {
      id,
      pubkey: overrides.pubkey ?? BOB,
      created_at: overrides.createdAt ?? 1_750_000_100,
      kind: NOSTR_KINDS.FORUM_REPLY,
      tags: [],
      content: overrides.content ?? 'This is a specific reply worth deeplinking.',
      sig: '0'.repeat(128),
    },
    ...overrides,
  };
}

describe('forum message deeplink routes', () => {
  it('builds canonical paths and absolute URLs for topics and individual messages', () => {
    expect(buildTopicPostPath(TOPIC_ID)).toBe(`/t/${TOPIC_ID}`);
    expect(buildTopicPostPath(TOPIC_ID, null)).toBe(`/t/${TOPIC_ID}`);
    expect(buildTopicPostPath(TOPIC_ID, TOPIC_ID)).toBe(`/t/${TOPIC_ID}`);
    expect(buildTopicPostPath(TOPIC_ID, REPLY_1_ID)).toBe(`/t/${TOPIC_ID}/${REPLY_1_ID}`);

    expect(buildTopicPostUrl(TOPIC_ID, REPLY_1_ID, 'https://talk.scruple.money/')).toBe(
      `https://talk.scruple.money/t/${TOPIC_ID}/${REPLY_1_ID}`,
    );
    expect(buildTopicPostUrl(TOPIC_ID, undefined, 'https://talk.scruple.money')).toBe(
      `https://talk.scruple.money/t/${TOPIC_ID}`,
    );
  });

  it('matches /t/<topicId>/<postId> and /topic/<topicId>/<postId> paths', () => {
    expect(matchRoute(`/t/${TOPIC_ID}/${REPLY_1_ID}`)).toEqual({
      view: 'topic',
      topicId: TOPIC_ID,
      targetPostId: REPLY_1_ID,
    });
    expect(matchRoute(`/topic/${TOPIC_ID}/${REPLY_2_ID}/`)).toEqual({
      view: 'topic',
      topicId: TOPIC_ID,
      targetPostId: REPLY_2_ID,
    });
  });

  it('matches #post-<postId> and bare 64-hex #<eventId> hash anchors while ignoring page anchors', () => {
    expect(matchRoute(`/t/${TOPIC_ID}#post-${REPLY_1_ID}`)).toEqual({
      view: 'topic',
      topicId: TOPIC_ID,
      targetPostId: REPLY_1_ID,
    });
    expect(matchRoute(`/t/${TOPIC_ID}#${REPLY_2_ID.toUpperCase()}`)).toEqual({
      view: 'topic',
      topicId: TOPIC_ID,
      targetPostId: REPLY_2_ID,
    });
    expect(matchRoute(`/t/${TOPIC_ID}#main-content`)).toEqual({
      view: 'topic',
      topicId: TOPIC_ID,
    });
    expect(parsePostHash('#post-custom-id')).toBe('custom-id');
    expect(parsePostHash('#main-content')).toBeUndefined();
    expect(matchRoute('/#pay')).toEqual({ view: 'access' });
  });
});

describe('TopicPage message deeplinks', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let scrollIntoViewSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    subscriptions.length = 0;
    relayState.subscribe.mockClear();
    copyToClipboardMock.mockClear();

    forumState.topics = [];
    forumState.topicsById = new Map();
    forumState.repliesByTopicId = new Map();
    forumState.repliesById = new Map();
    forumState.reactionsByTargetId = new Map();
    forumState.reactionsByAuthorPubkey = new Map();

    scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it('scrolls to and highlights a deeplinked reply once loaded asynchronously', async () => {
    const topic = makeTopic();
    const reply1 = makeReply({ id: REPLY_1_ID, content: 'First reply' });
    const reply2 = makeReply({
      id: REPLY_2_ID,
      createdAt: 1_750_000_200,
      content: 'Target second reply',
    });

    // Topic is cached, replies have not arrived yet
    forumState.topics = [topic];
    forumState.topicsById = new Map([[topic.id, topic]]);
    forumState.repliesByTopicId = new Map([[topic.id, []]]);

    const onNavigate = vi.fn();

    await act(async () => {
      root.render(
        <TopicPage
          topicId={TOPIC_ID}
          targetPostId={REPLY_2_ID}
          onNavigate={onNavigate}
          onOpenAuth={() => {}}
        />,
      );
    });

    // Before EOSE, no missing notice should flash and target is not scrolled yet
    expect(container.querySelector('[data-testid="deeplink-missing-notice"]')).toBeNull();
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    // Replies arrive asynchronously from the relay
    forumState.repliesByTopicId = new Map([[topic.id, [reply1, reply2]]]);
    forumState.repliesById = new Map([
      [reply1.id, reply1],
      [reply2.id, reply2],
    ]);

    await act(async () => {
      root.render(
        <TopicPage
          topicId={TOPIC_ID}
          targetPostId={REPLY_2_ID}
          onNavigate={onNavigate}
          onOpenAuth={() => {}}
        />,
      );
    });

    const targetArticle = container.querySelector(`#post-${REPLY_2_ID}`);
    expect(targetArticle).not.toBeNull();
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
    expect(targetArticle?.className).toContain('post-card-highlighted');

    // Highlight clears cleanly after timeout
    await act(async () => {
      vi.advanceTimersByTime(3500);
    });
    expect(targetArticle?.className).not.toContain('post-card-highlighted');
  });

  it('renders clickable #N permalinks and copies full message deeplink URL via LINK button', async () => {
    const topic = makeTopic();
    const reply1 = makeReply({ id: REPLY_1_ID });
    forumState.topics = [topic];
    forumState.topicsById = new Map([[topic.id, topic]]);
    forumState.repliesByTopicId = new Map([[topic.id, [reply1]]]);
    forumState.repliesById = new Map([[reply1.id, reply1]]);

    const onNavigate = vi.fn();

    await act(async () => {
      root.render(
        <TopicPage topicId={TOPIC_ID} onNavigate={onNavigate} onOpenAuth={() => {}} />,
      );
    });

    const opPermalink = container.querySelector<HTMLAnchorElement>('[data-testid="post-permalink-1"]');
    const replyPermalink = container.querySelector<HTMLAnchorElement>('[data-testid="post-permalink-2"]');
    expect(opPermalink?.getAttribute('href')).toBe(`/t/${TOPIC_ID}`);
    expect(replyPermalink?.getAttribute('href')).toBe(`/t/${TOPIC_ID}/${REPLY_1_ID}`);

    // Clicking reply #2 permalink jumps, highlights, and updates URL via replaceState
    await act(async () => {
      replyPermalink?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith(`/t/${TOPIC_ID}/${REPLY_1_ID}`, { replace: true });
    expect(container.querySelector(`#post-${REPLY_1_ID}`)?.className).toContain('post-card-highlighted');

    // Clicking LINK button copies full absolute deeplink URL
    const copyReplyBtn = container.querySelector<HTMLButtonElement>('[data-testid="copy-post-link-2"]');
    expect(copyReplyBtn?.textContent).toBe('LINK');
    await act(async () => {
      copyReplyBtn?.click();
      await Promise.resolve();
    });
    expect(copyToClipboardMock).toHaveBeenCalledWith(
      `${window.location.origin}/t/${TOPIC_ID}/${REPLY_1_ID}`,
    );
    expect(copyReplyBtn?.textContent).toBe('COPIED ✓');
  });

  it('shows a dismissible notice after EOSE when the deeplinked message is not found', async () => {
    const topic = makeTopic();
    forumState.topics = [topic];
    forumState.topicsById = new Map([[topic.id, topic]]);
    forumState.repliesByTopicId = new Map([[topic.id, []]]);

    const onNavigate = vi.fn();

    await act(async () => {
      root.render(
        <TopicPage
          topicId={TOPIC_ID}
          targetPostId={MISSING_ID}
          onNavigate={onNavigate}
          onOpenAuth={() => {}}
        />,
      );
    });

    // Not shown before EOSE
    expect(container.querySelector('[data-testid="deeplink-missing-notice"]')).toBeNull();

    // Trigger relay EOSE
    await act(async () => {
      subscriptions[0]?.callbacks.onEose?.();
    });

    const notice = container.querySelector('[data-testid="deeplink-missing-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('could not be found');

    // Dismissing hides notice and strips missing postId from URL
    const dismissBtn = notice?.querySelector('button');
    await act(async () => {
      dismissBtn?.click();
    });
    expect(container.querySelector('[data-testid="deeplink-missing-notice"]')).toBeNull();
    expect(onNavigate).toHaveBeenCalledWith(`/t/${TOPIC_ID}`, { replace: true });
  });

  it('resolves a bare /t/<replyId> link to its parent topic and canonicalizes the URL', async () => {
    const topic = makeTopic();
    const reply1 = makeReply({ id: REPLY_1_ID });
    forumState.topics = [topic];
    forumState.topicsById = new Map([[topic.id, topic]]);
    forumState.repliesByTopicId = new Map([[topic.id, [reply1]]]);
    forumState.repliesById = new Map([[reply1.id, reply1]]);

    const onNavigate = vi.fn();

    await act(async () => {
      root.render(
        <TopicPage topicId={REPLY_1_ID} onNavigate={onNavigate} onOpenAuth={() => {}} />,
      );
    });

    expect(onNavigate).toHaveBeenCalledWith(`/t/${TOPIC_ID}/${REPLY_1_ID}`, { replace: true });
    expect(container.textContent).toContain('Ledger Sync Discussion');
    expect(container.querySelector(`#post-${REPLY_1_ID}`)?.className).toContain('post-card-highlighted');
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
  });

  it('links profile replies and reply reactions to individual message deeplinks', async () => {
    const topic = makeTopic();
    const reply1 = makeReply({ id: REPLY_1_ID, pubkey: ALICE });
    const reactionOnTopic: ParsedReaction = {
      id: 'e'.repeat(64),
      pubkey: ALICE,
      createdAt: 1_750_000_200,
      emoji: '🔥',
      targetId: TOPIC_ID,
      targetAuthorPubkey: ALICE,
      topicId: TOPIC_ID,
      raw: {
        id: 'e'.repeat(64),
        pubkey: ALICE,
        created_at: 1_750_000_200,
        kind: NOSTR_KINDS.REACTION,
        tags: [],
        content: '🔥',
        sig: '0'.repeat(128),
      },
    };
    const reactionOnReply: ParsedReaction = {
      id: 'f'.repeat(64),
      pubkey: ALICE,
      createdAt: 1_750_000_300,
      emoji: '👍',
      targetId: REPLY_1_ID,
      targetAuthorPubkey: BOB,
      topicId: TOPIC_ID,
      raw: {
        id: 'f'.repeat(64),
        pubkey: ALICE,
        created_at: 1_750_000_300,
        kind: NOSTR_KINDS.REACTION,
        tags: [],
        content: '👍',
        sig: '0'.repeat(128),
      },
    };

    forumState.topics = [topic];
    forumState.topicsById = new Map([[topic.id, topic]]);
    forumState.repliesByTopicId = new Map([[topic.id, [reply1]]]);
    forumState.repliesById = new Map([[reply1.id, reply1]]);
    forumState.reactionsByAuthorPubkey = new Map([[ALICE, [reactionOnReply, reactionOnTopic]]]);

    await act(async () => {
      root.render(
        <ProfilePage pubkeyParam={ALICE} onNavigate={vi.fn()} onOpenAuth={() => {}} />,
      );
    });

    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('a.profile-item')).map(
      (a) => a.getAttribute('href'),
    );

    expect(links).toContain(`/t/${TOPIC_ID}`);
    expect(links).toContain(`/t/${TOPIC_ID}/${REPLY_1_ID}`);
    // 1 reply + 1 reaction on reply = 2 deeplinks to REPLY_1_ID
    expect(links.filter((href) => href === `/t/${TOPIC_ID}/${REPLY_1_ID}`)).toHaveLength(2);
    // 1 topic + 1 reaction on topic = 2 links to TOPIC_ID
    expect(links.filter((href) => href === `/t/${TOPIC_ID}`)).toHaveLength(2);
  });
});
