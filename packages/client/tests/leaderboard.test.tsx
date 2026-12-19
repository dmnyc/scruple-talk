import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FORUM_CATEGORIES,
  NOSTR_KINDS,
  type NostrEvent,
  type ParsedReaction,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import {
  buildLeaderboardEntries,
  formatMemberAge,
  sortLeaderboardEntries,
  type LeaderboardEntry,
} from '../src/lib/leaderboard';

const authState = {
  signer: null as unknown,
  mode: null as 'nip07' | 'nip46' | null,
  pubkey: null as string | null,
  npub: null as string | null,
  connecting: false,
  restoring: false,
  statusMessage: null as string | null,
  bunkerAuthUrl: null as string | null,
  error: null as string | null,
  nip07Detected: false,
  connectNip07: vi.fn(async () => false),
  connectBunker: vi.fn(async () => false),
  disconnect: vi.fn(async () => {}),
  clearError: vi.fn(),
};

const relayState = {
  connectionState: 'disconnected' as const,
  relayUrl: 'ws://localhost:3001',
  restrictedReason: null as string | null,
  lastError: null as string | null,
  lastNotice: null as string | null,
  isWhitelistedConnected: false,
  isRestricted: false,
  retryAccess: vi.fn(),
  reconnect: vi.fn(),
  subscribe: vi.fn(() => () => {}),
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
  toggleReaction: vi.fn(),
  deleteOwnEvent: vi.fn(),
  ingestEvent: vi.fn(),
};

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => authState,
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
  useProfile: () => null,
  useHydrateProfiles: () => {},
}));

import { LeaderboardPage } from '../src/pages/LeaderboardPage';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const CAROL = 'c'.repeat(64);
const DAVE = 'd'.repeat(64);
const LURKER = 'e'.repeat(64);

function makeRawEvent(id: string, pubkey: string, kind: number, createdAt: number): NostrEvent {
  return {
    id,
    pubkey,
    kind,
    created_at: createdAt,
    tags: [['-']],
    content: '',
    sig: '0'.repeat(128),
  };
}

function makeTopic(id: string, pubkey: string, createdAt: number, title = 'Topic'): ParsedTopic {
  return {
    id,
    pubkey,
    createdAt,
    title,
    categorySlug: 'general-discussion',
    content: 'Body',
    event: makeRawEvent(id, pubkey, NOSTR_KINDS.FORUM_TOPIC, createdAt),
  };
}

function makeReply(
  id: string,
  pubkey: string,
  topicId: string,
  createdAt: number,
): ParsedReply {
  return {
    id,
    pubkey,
    createdAt,
    topicId,
    topicAuthorPubkey: null,
    parentId: topicId,
    parentKind: NOSTR_KINDS.FORUM_TOPIC,
    parentAuthorPubkey: null,
    categorySlug: 'general-discussion',
    content: 'Reply',
    event: makeRawEvent(id, pubkey, NOSTR_KINDS.FORUM_REPLY, createdAt),
  };
}

function makeReaction(
  id: string,
  pubkey: string,
  targetId: string,
  emoji = '👍',
  createdAt = 1_700_000_500,
): ParsedReaction {
  return {
    id,
    pubkey,
    createdAt,
    targetId,
    topicId: null,
    emoji,
    event: makeRawEvent(id, pubkey, NOSTR_KINDS.REACTION, createdAt),
  };
}

describe('buildLeaderboardEntries & sortLeaderboardEntries', () => {
  it('returns empty array when there are no posts', () => {
    const reactions = new Map<string, ParsedReaction[]>([
      ['deleted-post', [makeReaction('rx1', LURKER, 'deleted-post', '🔥')]],
    ]);
    expect(buildLeaderboardEntries([], [], reactions)).toEqual([]);
  });

  it('aggregates topics, replies, earliest first post across both, and reactions received', () => {
    // Alice: 1 topic at t=2000, 1 earlier reply at t=1000 -> firstPostAt=1000, 2 posts (1T/1R)
    // Bob: 0 topics, 3 replies starting at t=1500 -> firstPostAt=1500, 3 posts (0T/3R)
    // Carol: 1 topic at t=3000 -> firstPostAt=3000, 1 post (1T/0R)
    // Lurker: only reacts, never posts -> excluded
    const topics = [
      makeTopic('t-alice-1', ALICE, 2000),
      makeTopic('t-carol-1', CAROL, 3000),
    ];
    const replies = [
      makeReply('r-alice-0', ALICE, 't-carol-1', 1000),
      makeReply('r-bob-1', BOB, 't-alice-1', 1500),
      makeReply('r-bob-2', BOB, 't-alice-1', 1600),
      makeReply('r-bob-3', BOB, 't-carol-1', 1700),
    ];
    const reactions = new Map<string, ParsedReaction[]>([
      // Alice topic gets 👍 from Bob, duplicate 👍 from Bob (deduped), and 🔥 from Bob (distinct emoji counted)
      [
        't-alice-1',
        [
          makeReaction('rx1', BOB, 't-alice-1', '👍'),
          makeReaction('rx2', BOB, 't-alice-1', '👍'),
          makeReaction('rx3', BOB, 't-alice-1', '🔥'),
        ],
      ],
      // Alice reply gets ❤️ from Carol
      ['r-alice-0', [makeReaction('rx4', CAROL, 'r-alice-0', '❤️')]],
      // Bob reply gets 1 reaction from Lurker
      ['r-bob-2', [makeReaction('rx5', LURKER, 'r-bob-2', '℈')]],
      // Carol topic gets 4 distinct reactions (2 users x 2 emojis)
      [
        't-carol-1',
        [
          makeReaction('rx6', ALICE, 't-carol-1', '👍'),
          makeReaction('rx7', ALICE, 't-carol-1', '🔥'),
          makeReaction('rx8', BOB, 't-carol-1', '👍'),
          makeReaction('rx9', LURKER, 't-carol-1', '⚡'),
        ],
      ],
      // Deleted or unknown target must be ignored completely
      [
        'deleted-topic-999',
        [
          makeReaction('rx10', ALICE, 'deleted-topic-999', '👍'),
          makeReaction('rx11', BOB, 'deleted-topic-999', '🔥'),
        ],
      ],
    ]);

    const entries = buildLeaderboardEntries(topics, replies, reactions);
    const byPk = new Map(entries.map((e) => [e.pubkey, e]));

    expect(entries).toHaveLength(3);
    expect(byPk.has(LURKER)).toBe(false);

    expect(byPk.get(ALICE)).toEqual({
      pubkey: ALICE,
      firstPostAt: 1000,
      topicCount: 1,
      replyCount: 1,
      postCount: 2,
      reactionsReceived: 3, // 👍 + 🔥 on t-alice-1 (duplicate 👍 ignored) + ❤️ on r-alice-0
    });
    expect(byPk.get(BOB)).toEqual({
      pubkey: BOB,
      firstPostAt: 1500,
      topicCount: 0,
      replyCount: 3,
      postCount: 3,
      reactionsReceived: 1,
    });
    expect(byPk.get(CAROL)).toEqual({
      pubkey: CAROL,
      firstPostAt: 3000,
      topicCount: 1,
      replyCount: 0,
      postCount: 1,
      reactionsReceived: 4,
    });

    // Verify all 3 sort orders without mutating `entries`
    const snapshot = entries.map((e) => e.pubkey);
    expect(sortLeaderboardEntries(entries, 'og').map((e) => e.pubkey)).toEqual([ALICE, BOB, CAROL]);
    expect(sortLeaderboardEntries(entries, 'posts').map((e) => e.pubkey)).toEqual([
      BOB,
      ALICE,
      CAROL,
    ]);
    expect(sortLeaderboardEntries(entries, 'reactions').map((e) => e.pubkey)).toEqual([
      CAROL,
      ALICE,
      BOB,
    ]);
    expect(entries.map((e) => e.pubkey)).toEqual(snapshot);
  });

  it('applies deterministic tie-breakers for og, posts, and reactions sorts', () => {
    const tied: LeaderboardEntry[] = [
      // Same firstPostAt=1000, postCount=5, reactionsReceived=2 -> pubkey DAVE
      {
        pubkey: DAVE,
        firstPostAt: 1000,
        topicCount: 2,
        replyCount: 3,
        postCount: 5,
        reactionsReceived: 2,
      },
      // Same firstPostAt=1000, postCount=5, reactionsReceived=2 -> pubkey CAROL (beats DAVE by pubkey ASC)
      {
        pubkey: CAROL,
        firstPostAt: 1000,
        topicCount: 1,
        replyCount: 4,
        postCount: 5,
        reactionsReceived: 2,
      },
      // Same firstPostAt=1000, postCount=5, reactionsReceived=4 -> beats CAROL/DAVE on reactions
      {
        pubkey: BOB,
        firstPostAt: 1000,
        topicCount: 5,
        replyCount: 0,
        postCount: 5,
        reactionsReceived: 4,
      },
      // Same firstPostAt=1000, postCount=6, reactionsReceived=1 -> beats all on postCount for og & posts
      {
        pubkey: ALICE,
        firstPostAt: 1000,
        topicCount: 3,
        replyCount: 3,
        postCount: 6,
        reactionsReceived: 1,
      },
    ];

    // og: firstPostAt ASC -> postCount DESC -> reactionsReceived DESC -> pubkey ASC
    expect(sortLeaderboardEntries(tied, 'og').map((e) => e.pubkey)).toEqual([
      ALICE,
      BOB,
      CAROL,
      DAVE,
    ]);

    // posts: postCount DESC -> reactionsReceived DESC -> firstPostAt ASC -> pubkey ASC
    expect(sortLeaderboardEntries(tied, 'posts').map((e) => e.pubkey)).toEqual([
      ALICE,
      BOB,
      CAROL,
      DAVE,
    ]);

    // reactions: reactionsReceived DESC -> postCount DESC -> firstPostAt ASC -> pubkey ASC
    expect(sortLeaderboardEntries(tied, 'reactions').map((e) => e.pubkey)).toEqual([
      BOB,
      CAROL,
      DAVE,
      ALICE,
    ]);

    // Tie on postCount & reactionsReceived -> earlier firstPostAt wins
    const dateTie: LeaderboardEntry[] = [
      {
        pubkey: ALICE,
        firstPostAt: 2000,
        topicCount: 2,
        replyCount: 0,
        postCount: 2,
        reactionsReceived: 3,
      },
      {
        pubkey: BOB,
        firstPostAt: 1000,
        topicCount: 2,
        replyCount: 0,
        postCount: 2,
        reactionsReceived: 3,
      },
    ];
    expect(sortLeaderboardEntries(dateTie, 'posts').map((e) => e.pubkey)).toEqual([BOB, ALICE]);
    expect(sortLeaderboardEntries(dateTie, 'reactions').map((e) => e.pubkey)).toEqual([BOB, ALICE]);
  });

  it('formats always-relative member ages without duplicating absolute dates for posts >= 30d old', () => {
    const nowSec = 1_780_000_000;
    const nowMs = nowSec * 1000;
    expect(formatMemberAge(nowSec - 10, nowMs)).toBe('just now');
    expect(formatMemberAge(nowSec - 15 * 60, nowMs)).toBe('15m ago');
    expect(formatMemberAge(nowSec - 5 * 3600, nowMs)).toBe('5h ago');
    expect(formatMemberAge(nowSec - 12 * 86400, nowMs)).toBe('12d ago');
    expect(formatMemberAge(nowSec - 45 * 86400, nowMs)).toBe('1mo ago');
    expect(formatMemberAge(nowSec - 190 * 86400, nowMs)).toBe('6mo ago');
    expect(formatMemberAge(nowSec - 365 * 86400, nowMs)).toBe('1y ago');
    expect(formatMemberAge(nowSec - 460 * 86400, nowMs)).toBe('1y 3mo ago');
  });
});

describe('LeaderboardPage component', () => {
  beforeEach(() => {
    relayState.isWhitelistedConnected = false;
    relayState.isRestricted = false;
    relayState.subscribe.mockReset();
    relayState.subscribe.mockImplementation(() => () => {});
    forumState.topics = [];
    forumState.topicsById = new Map();
    forumState.repliesById = new Map();
    forumState.reactionsByTargetId = new Map();
    forumState.indexLoading = false;
    forumState.ingestEvent.mockReset();
  });

  it('renders RelayAccessDeclined when not whitelisted-connected', () => {
    const html = renderToStaticMarkup(
      React.createElement(LeaderboardPage, {
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );

    expect(html).toContain('the leaderboards');
    expect(html).toContain('DECLINED');
    expect(html).not.toContain('data-testid="leaderboard-row"');
  });

  it('renders ranked members and interactively switches between OG, Most Posts, and Most Reactions', () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    relayState.isWhitelistedConnected = true;

    const tAlice = makeTopic('t-a', ALICE, 1_700_000_100, 'Genesis Post');
    const tCarol = makeTopic('t-c', CAROL, 1_700_000_300, 'Popular Post');
    const rBob1 = makeReply('r-b1', BOB, 't-a', 1_700_000_200);
    const rBob2 = makeReply('r-b2', BOB, 't-a', 1_700_000_210);
    const rBob3 = makeReply('r-b3', BOB, 't-c', 1_700_000_220);

    forumState.topics = [tAlice, tCarol];
    forumState.topicsById = new Map([
      [tAlice.id, tAlice],
      [tCarol.id, tCarol],
    ]);
    forumState.repliesById = new Map([
      [rBob1.id, rBob1],
      [rBob2.id, rBob2],
      [rBob3.id, rBob3],
    ]);
    forumState.reactionsByTargetId = new Map([
      [tAlice.id, [makeReaction('rx1', BOB, tAlice.id, '👍')]],
      [
        tCarol.id,
        [
          makeReaction('rx2', ALICE, tCarol.id, '🔥'),
          makeReaction('rx3', BOB, tCarol.id, '👍'),
          makeReaction('rx4', DAVE, tCarol.id, '℈'),
        ],
      ],
    ]);

    const onNavigate = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          React.createElement(LeaderboardPage, {
            onNavigate,
            onOpenAuth: () => {},
          }),
        );
      });

      const getRowPubkeys = () =>
        Array.from(container.querySelectorAll('[data-testid="leaderboard-row"]')).map((el) =>
          el.getAttribute('data-pubkey'),
        );

      // Default sort: Oldest OG (Alice t=100, Bob t=200, Carol t=300)
      expect(getRowPubkeys()).toEqual([ALICE, BOB, CAROL]);
      expect(relayState.subscribe).not.toHaveBeenCalled();

      // Switch to Most Posts (Bob 3, Alice 1 [1 rx], Carol 1 [3 rx] -> Bob, Carol, Alice)
      const postsTab = container.querySelector(
        '[data-testid="leaderboard-sort-posts"]',
      ) as HTMLButtonElement;
      act(() => {
        postsTab.click();
      });
      expect(postsTab.getAttribute('aria-selected')).toBe('true');
      expect(getRowPubkeys()).toEqual([BOB, CAROL, ALICE]);

      // Switch to Most Reactions (Carol 3, Alice 1, Bob 0)
      const reactionsTab = container.querySelector(
        '[data-testid="leaderboard-sort-reactions"]',
      ) as HTMLButtonElement;
      act(() => {
        reactionsTab.click();
      });
      expect(reactionsTab.getAttribute('aria-selected')).toBe('true');
      expect(getRowPubkeys()).toEqual([CAROL, ALICE, BOB]);

      // Clicking a row navigates to that member's profile
      const firstRow = container.querySelector(
        '[data-testid="leaderboard-row"]',
      ) as HTMLTableRowElement;
      act(() => {
        firstRow.click();
      });
      expect(onNavigate).toHaveBeenCalledWith(`/u/${CAROL}`);
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });
});
