import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FORUM_CATEGORIES,
  NOSTR_KINDS,
  type LeaderboardResponse,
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

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const CAROL = 'c'.repeat(64);
const DAVE = 'd'.repeat(64);
const LURKER = 'e'.repeat(64);

const mockSigner = {
  mode: 'nip07' as const,
  supportsNip44: true,
  getPublicKey: vi.fn(async () => ALICE),
  signEvent: vi.fn(),
  nip44Encrypt: vi.fn(async () => ''),
  nip44Decrypt: vi.fn(async () => ''),
  disconnect: vi.fn(async () => {}),
};

const authState = {
  signer: null as typeof mockSigner | null,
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

const fetchLeaderboardMock = vi.fn<
  (signer: unknown, pubkey: string, signal?: AbortSignal) => Promise<LeaderboardResponse>
>();

const useProfileMock = vi.fn((_pubkey: string) => null);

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

vi.mock('../src/lib/analytics-client', () => ({
  fetchLeaderboard: (signer: unknown, pubkey: string, signal?: AbortSignal) =>
    fetchLeaderboardMock(signer, pubkey, signal),
}));

vi.mock('../src/state/useProfile', () => ({
  useProfile: (pubkey: string) => useProfileMock(pubkey),
  useHydrateProfiles: () => {},
}));

import { LeaderboardPage } from '../src/pages/LeaderboardPage';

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

function makeMockMatchMedia(matches: boolean): typeof window.matchMedia {
  return vi.fn((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }));
}

const SAMPLE_LEADERBOARD_ENTRIES: LeaderboardEntry[] = [
  // Alice: earliest OG (100), 1 post (1T/0R), 1 reaction
  {
    pubkey: ALICE,
    firstPostAt: 1_700_000_100,
    topicCount: 1,
    replyCount: 0,
    postCount: 1,
    reactionsReceived: 1,
  },
  // Bob: 2nd OG (200), 3 posts (0T/3R), 0 reactions
  {
    pubkey: BOB,
    firstPostAt: 1_700_000_200,
    topicCount: 0,
    replyCount: 3,
    postCount: 3,
    reactionsReceived: 0,
  },
  // Carol: 3rd OG (300), 1 post (1T/0R), 3 reactions
  {
    pubkey: CAROL,
    firstPostAt: 1_700_000_300,
    topicCount: 1,
    replyCount: 0,
    postCount: 1,
    reactionsReceived: 3,
  },
];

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
      [
        't-alice-1',
        [
          makeReaction('rx1', BOB, 't-alice-1', '👍'),
          makeReaction('rx2', BOB, 't-alice-1', '👍'),
          makeReaction('rx3', BOB, 't-alice-1', '🔥'),
        ],
      ],
      ['r-alice-0', [makeReaction('rx4', CAROL, 'r-alice-0', '❤️')]],
      ['r-bob-2', [makeReaction('rx5', LURKER, 'r-bob-2', '℈')]],
      [
        't-carol-1',
        [
          makeReaction('rx6', ALICE, 't-carol-1', '👍'),
          makeReaction('rx7', ALICE, 't-carol-1', '🔥'),
          makeReaction('rx8', BOB, 't-carol-1', '👍'),
          makeReaction('rx9', LURKER, 't-carol-1', '⚡'),
        ],
      ],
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
      reactionsReceived: 3,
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
      {
        pubkey: DAVE,
        firstPostAt: 1000,
        topicCount: 2,
        replyCount: 3,
        postCount: 5,
        reactionsReceived: 2,
      },
      {
        pubkey: CAROL,
        firstPostAt: 1000,
        topicCount: 1,
        replyCount: 4,
        postCount: 5,
        reactionsReceived: 2,
      },
      {
        pubkey: BOB,
        firstPostAt: 1000,
        topicCount: 5,
        replyCount: 0,
        postCount: 5,
        reactionsReceived: 4,
      },
      {
        pubkey: ALICE,
        firstPostAt: 1000,
        topicCount: 3,
        replyCount: 3,
        postCount: 6,
        reactionsReceived: 1,
      },
    ];

    expect(sortLeaderboardEntries(tied, 'og').map((e) => e.pubkey)).toEqual([
      ALICE,
      BOB,
      CAROL,
      DAVE,
    ]);

    expect(sortLeaderboardEntries(tied, 'posts').map((e) => e.pubkey)).toEqual([
      ALICE,
      BOB,
      CAROL,
      DAVE,
    ]);

    expect(sortLeaderboardEntries(tied, 'reactions').map((e) => e.pubkey)).toEqual([
      BOB,
      CAROL,
      DAVE,
      ALICE,
    ]);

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
  const originalMatchMedia = typeof window !== 'undefined' ? window.matchMedia : undefined;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    authState.signer = null;
    authState.pubkey = null;
    relayState.isWhitelistedConnected = false;
    relayState.isRestricted = false;
    relayState.subscribe.mockReset();
    relayState.subscribe.mockImplementation(() => () => {});
    fetchLeaderboardMock.mockReset();
    useProfileMock.mockReset();
    useProfileMock.mockReturnValue(null);

    if (typeof window !== 'undefined') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: makeMockMatchMedia(false),
      });
    }
  });

  afterEach(() => {
    if (typeof window !== 'undefined') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('renders RelayAccessDeclined when not whitelisted-connected and does not fetch analytics', () => {
    const html = renderToStaticMarkup(
      React.createElement(LeaderboardPage, {
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );

    expect(html).toContain('the leaderboards');
    expect(html).toContain('DECLINED');
    expect(html).not.toContain('data-testid="leaderboard-row"');
    expect(fetchLeaderboardMock).not.toHaveBeenCalled();
  });

  it('shows loading state, renders ranked members from /api/analytics/leaderboard, switches all 3 sorts, and navigates on click', async () => {
    relayState.isWhitelistedConnected = true;
    authState.signer = mockSigner;
    authState.pubkey = ALICE;

    let resolveFetch!: (res: LeaderboardResponse) => void;
    fetchLeaderboardMock.mockImplementationOnce(
      () =>
        new Promise<LeaderboardResponse>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const onNavigate = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          React.createElement(LeaderboardPage, {
            onNavigate,
            onOpenAuth: () => {},
          }),
        );
      });

      // Loading state shown while request is pending
      expect(container.querySelector('[data-testid="leaderboard-loading"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="leaderboard-loading-badge"]')).not.toBeNull();
      expect(fetchLeaderboardMock).toHaveBeenCalledTimes(1);
      expect(fetchLeaderboardMock.mock.calls[0]?.[0]).toBe(mockSigner);
      expect(fetchLeaderboardMock.mock.calls[0]?.[1]).toBe(ALICE);
      expect(relayState.subscribe).not.toHaveBeenCalled();

      // Resolve API response
      await act(async () => {
        resolveFetch({
          entries: SAMPLE_LEADERBOARD_ENTRIES,
          computedAt: 1_700_005_000,
        });
      });

      const getRowPubkeys = () =>
        Array.from(container.querySelectorAll('[data-testid="leaderboard-row"]')).map((el) =>
          el.getAttribute('data-pubkey'),
        );

      // Desktop mode mounts ONLY table rows, not mobile cards
      expect(container.querySelector('[data-testid="leaderboard-loading"]')).toBeNull();
      expect(container.querySelectorAll('[data-testid="leaderboard-mobile-card"]')).toHaveLength(0);

      // Default sort: Oldest OG (Alice 100, Bob 200, Carol 300)
      expect(getRowPubkeys()).toEqual([ALICE, BOB, CAROL]);

      // Switch to Most Posts (Bob 3, Carol 1 [3 rx], Alice 1 [1 rx])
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

      // Switch back to Oldest OG
      const ogTab = container.querySelector(
        '[data-testid="leaderboard-sort-og"]',
      ) as HTMLButtonElement;
      act(() => {
        ogTab.click();
      });
      expect(ogTab.getAttribute('aria-selected')).toBe('true');
      expect(getRowPubkeys()).toEqual([ALICE, BOB, CAROL]);

      // Sorting is pure client-side — still only 1 API call total and 0 WebSocket subscriptions
      expect(fetchLeaderboardMock).toHaveBeenCalledTimes(1);
      expect(relayState.subscribe).not.toHaveBeenCalled();

      // Clicking a row navigates to that member's profile
      const firstRow = container.querySelector(
        '[data-testid="leaderboard-row"]',
      ) as HTMLTableRowElement;
      act(() => {
        firstRow.click();
      });
      expect(onNavigate).toHaveBeenCalledWith(`/u/${ALICE}`);
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('displays an error banner with Retry button on API failure and recovers on retry', async () => {
    relayState.isWhitelistedConnected = true;
    authState.signer = mockSigner;
    authState.pubkey = ALICE;

    fetchLeaderboardMock
      .mockRejectedValueOnce(new Error('Analytics service temporarily unavailable'))
      .mockResolvedValueOnce({
        entries: SAMPLE_LEADERBOARD_ENTRIES,
        computedAt: 1_700_005_000,
      });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          React.createElement(LeaderboardPage, {
            onNavigate: () => {},
            onOpenAuth: () => {},
          }),
        );
      });

      const errEl = container.querySelector('[data-testid="leaderboard-error"]');
      expect(errEl).not.toBeNull();
      expect(errEl?.textContent).toContain('Analytics service temporarily unavailable');
      expect(container.textContent).not.toContain('No members have filed posts');

      const retryBtn = container.querySelector(
        '[data-testid="leaderboard-retry"]',
      ) as HTMLButtonElement;
      expect(retryBtn).not.toBeNull();

      await act(async () => {
        retryBtn.click();
      });

      expect(fetchLeaderboardMock).toHaveBeenCalledTimes(2);
      expect(container.querySelector('[data-testid="leaderboard-error"]')).toBeNull();
      expect(container.querySelectorAll('[data-testid="leaderboard-row"]')).toHaveLength(3);
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('mounts only mobile cards on mobile viewports without double-mounting desktop rows', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: makeMockMatchMedia(true),
    });

    relayState.isWhitelistedConnected = true;
    authState.signer = mockSigner;
    authState.pubkey = ALICE;

    fetchLeaderboardMock.mockResolvedValueOnce({
      entries: SAMPLE_LEADERBOARD_ENTRIES,
      computedAt: 1_700_005_000,
    });

    const onNavigate = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          React.createElement(LeaderboardPage, {
            onNavigate,
            onOpenAuth: () => {},
          }),
        );
      });

      expect(container.querySelectorAll('[data-testid="leaderboard-row"]')).toHaveLength(0);
      const mobileCards = container.querySelectorAll('[data-testid="leaderboard-mobile-card"]');
      expect(mobileCards).toHaveLength(3);
      // Exactly 1 useProfile call per member (3), never 2xM (6)
      expect(useProfileMock).toHaveBeenCalledTimes(3);

      act(() => {
        (mobileCards[0] as HTMLDivElement).click();
      });
      expect(onNavigate).toHaveBeenCalledWith(`/u/${ALICE}`);
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });
});
