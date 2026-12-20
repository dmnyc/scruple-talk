// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOSTR_KINDS, type ParsedReply, type ParsedTopic } from '@scruple-talk/shared';
import type { DirectMessage } from '../src/lib/nip17';
import { extractForumPostLinks, summarizePostExcerpt } from '../src/lib/content';
import { parseForumPostLink } from '../src/lib/routes';
import { collectMissingDmPreviewIds } from '../src/components/ForumPostPreviewCard';

const SELF_PUBKEY = 'a'.repeat(64);
const PEER_PUBKEY = 'b'.repeat(64);
const AUTHOR_PUBKEY = 'c'.repeat(64);
const TOPIC_ID = '212ee4434325a119c8019755a8d27478f170155993e607890af79bf9e61196e0';
const REPLY_ID = 'c4c5fad4b83fece7048c661b0b0d3c87ad7548507b9dffcc0f38ec5dcc766a10';
const MISSING_TOPIC_ID = 'd'.repeat(64);

interface SubCallbacks {
  onEvent: (ev: unknown) => void;
  onEose?: () => void;
  onClosed?: () => void;
}

const subscribeCalls: Array<{
  subId: string;
  filters: unknown[];
  callbacks: SubCallbacks;
  unsub: ReturnType<typeof vi.fn>;
}> = [];

const relayState = {
  connectionState: 'connected' as const,
  relayUrl: 'wss://relay.talk.scruple.money',
  restrictedReason: null as string | null,
  lastError: null as string | null,
  lastNotice: null as string | null,
  isWhitelistedConnected: true,
  isRestricted: false,
  retryAccess: vi.fn(),
  reconnect: vi.fn(),
  subscribe: vi.fn((subId: string, filters: unknown[], callbacks: SubCallbacks) => {
    const unsub = vi.fn();
    subscribeCalls.push({ subId, filters, callbacks, unsub });
    return unsub;
  }),
  publishEvent: vi.fn(),
  publishSignedEvent: vi.fn(),
};

const forumState = {
  postCountByAuthor: new Map<string, number>(),
  topicsById: new Map<string, ParsedTopic>(),
  repliesById: new Map<string, ParsedReply>(),
  ingestEvent: vi.fn(),
};

const messagesState = {
  conversations: [] as Array<{
    peerPubkey: string;
    lastMessage: DirectMessage;
    messageCount: number;
    unreadCount: number;
  }>,
  messagesByPeer: new Map<string, DirectMessage[]>(),
  loading: false,
  decrypting: false,
  nip44Supported: true,
  decryptError: null as string | null,
  unreadDmCountByPeer: new Map<string, number>(),
  unreadDmIds: new Set<string>(),
  totalUnreadDms: 0,
  sendDirectMessage: vi.fn(),
  markConversationRead: vi.fn(),
  setActivePeerPubkey: vi.fn(),
  retryDecrypt: vi.fn(),
};

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => ({
    signer: null,
    mode: 'nip46',
    pubkey: SELF_PUBKEY,
    npub: null,
    connecting: false,
    restoring: false,
    statusMessage: null,
    bunkerAuthUrl: null,
    error: null,
    nip07Detected: false,
    connectNip07: vi.fn(),
    connectBunker: vi.fn(),
    disconnect: vi.fn(),
    clearError: vi.fn(),
  }),
}));

vi.mock('../src/state/RelayContext', () => ({
  useRelay: () => relayState,
}));

vi.mock('../src/state/ForumContext', () => ({
  useForum: () => forumState,
}));

vi.mock('../src/state/MessagesContext', () => ({
  useMessages: () => messagesState,
}));

vi.mock('../src/state/useProfile', () => ({
  useProfile: (pubkey?: string | null) =>
    pubkey === AUTHOR_PUBKEY ? { displayName: 'Satoshi', name: 'satoshi' } : null,
  useHydrateProfiles: () => {},
}));

import { MessagesPage } from '../src/pages/MessagesPage';

function makeTopic(overrides?: Partial<ParsedTopic>): ParsedTopic {
  return {
    id: TOPIC_ID,
    pubkey: AUTHOR_PUBKEY,
    createdAt: 1_700_000_000,
    title: 'Settlement finality design notes',
    categorySlug: 'general',
    tags: [],
    content: 'Here is the **complete** write-up on settlement guarantees and relay federation.',
    event: {} as ParsedTopic['event'],
    ...overrides,
  };
}

function makeReply(overrides?: Partial<ParsedReply>): ParsedReply {
  return {
    id: REPLY_ID,
    pubkey: AUTHOR_PUBKEY,
    createdAt: 1_700_000_300,
    topicId: TOPIC_ID,
    parentId: TOPIC_ID,
    categorySlug: 'general',
    content: 'Confirmed on mainnet — latency dropped by 40% after the batching fix.',
    event: {} as ParsedReply['event'],
    ...overrides,
  };
}

function makeDm(content: string, id = 'dm-1'): DirectMessage {
  return {
    id,
    wrapId: `wrap-${id}`,
    senderPubkey: SELF_PUBKEY,
    recipientPubkey: PEER_PUBKEY,
    peerPubkey: PEER_PUBKEY,
    content,
    createdAt: 1_700_001_000,
    outgoing: true,
  };
}

describe('parseForumPostLink', () => {
  it('parses Scruple Talk topic and reply URLs across supported path and hash formats', () => {
    expect(parseForumPostLink(`https://talk.scruple.money/t/${TOPIC_ID}/${REPLY_ID}`)).toEqual({
      url: `https://talk.scruple.money/t/${TOPIC_ID}/${REPLY_ID}`,
      path: `/t/${TOPIC_ID}/${REPLY_ID}`,
      topicId: TOPIC_ID,
      targetPostId: REPLY_ID,
    });

    expect(parseForumPostLink(`https://talk.scruple.money/t/${TOPIC_ID}`)).toEqual({
      url: `https://talk.scruple.money/t/${TOPIC_ID}`,
      path: `/t/${TOPIC_ID}`,
      topicId: TOPIC_ID,
    });

    expect(parseForumPostLink(`https://talk.scruple.money/topic/${TOPIC_ID}#post-${REPLY_ID}`)).toEqual({
      url: `https://talk.scruple.money/topic/${TOPIC_ID}#post-${REPLY_ID}`,
      path: `/t/${TOPIC_ID}/${REPLY_ID}`,
      topicId: TOPIC_ID,
      targetPostId: REPLY_ID,
    });

    expect(parseForumPostLink(`https://talk.scruple.money/t/${TOPIC_ID}#${REPLY_ID}`)).toEqual({
      url: `https://talk.scruple.money/t/${TOPIC_ID}#${REPLY_ID}`,
      path: `/t/${TOPIC_ID}/${REPLY_ID}`,
      topicId: TOPIC_ID,
      targetPostId: REPLY_ID,
    });

    // Redundant topicId/topicId collapses to topic link
    expect(parseForumPostLink(`https://talk.scruple.money/t/${TOPIC_ID}/${TOPIC_ID}`)).toEqual({
      url: `https://talk.scruple.money/t/${TOPIC_ID}/${TOPIC_ID}`,
      path: `/t/${TOPIC_ID}`,
      topicId: TOPIC_ID,
    });
  });

  it('supports same-origin and relay-derived hosts while rejecting external sites or invalid IDs', () => {
    expect(
      parseForumPostLink(`http://localhost:5174/t/${TOPIC_ID}`, {
        currentOrigin: 'http://localhost:5174',
      }),
    ).toMatchObject({ topicId: TOPIC_ID, path: `/t/${TOPIC_ID}` });

    expect(
      parseForumPostLink(`https://forum.example.org/t/${TOPIC_ID}`, {
        currentOrigin: 'http://localhost:5174',
        relayUrl: 'wss://relay.forum.example.org',
      }),
    ).toMatchObject({ topicId: TOPIC_ID, path: `/t/${TOPIC_ID}` });

    expect(parseForumPostLink(`https://meta.discourse.org/t/${TOPIC_ID}`)).toBeNull();
    expect(parseForumPostLink('https://talk.scruple.money/t/not-a-hex-id')).toBeNull();
    expect(parseForumPostLink(`https://talk.scruple.money/t/${TOPIC_ID}/bad-post-id`)).toBeNull();
    expect(parseForumPostLink('https://talk.scruple.money/c/general')).toBeNull();
    expect(parseForumPostLink('https://talk.scruple.money/messages')).toBeNull();
  });
});

describe('extractForumPostLinks & summarizePostExcerpt', () => {
  it('extracts unique forum post links while ignoring inline code and fenced code blocks', () => {
    const content = [
      `Check https://talk.scruple.money/t/${TOPIC_ID}/${REPLY_ID}`,
      `Duplicate: https://talk.scruple.money/topic/${TOPIC_ID}#post-${REPLY_ID}`,
      `Inline code: \`https://talk.scruple.money/t/${MISSING_TOPIC_ID}\``,
      '```',
      `https://talk.scruple.money/t/${MISSING_TOPIC_ID}`,
      '```',
    ].join('\n');

    const links = extractForumPostLinks(content);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      topicId: TOPIC_ID,
      targetPostId: REPLY_ID,
      path: `/t/${TOPIC_ID}/${REPLY_ID}`,
    });
  });

  it('strips markdown formatting and truncates long excerpts with an ellipsis', () => {
    const raw = '## Heading\n> **Bold** quote with [a link](https://example.com) and `code`';
    expect(summarizePostExcerpt(raw, 200)).toBe('Heading Bold quote with a link and code');
    expect(summarizePostExcerpt('a'.repeat(50), 20)).toBe(`${'a'.repeat(19)}…`);
  });
});

describe('collectMissingDmPreviewIds', () => {
  it('returns missing event IDs, respects requested set, and includes parent topic ID for bare reply links', () => {
    const link = parseForumPostLink(`https://talk.scruple.money/t/${REPLY_ID}`)!;

    // Before reply is loaded, requests the bare ID
    expect(
      collectMissingDmPreviewIds({
        links: [link],
        topicsById: new Map(),
        repliesById: new Map(),
      }),
    ).toEqual([REPLY_ID]);

    // Once reply is loaded without its parent topic, requests parent topic ID
    expect(
      collectMissingDmPreviewIds({
        links: [link],
        topicsById: new Map(),
        repliesById: new Map([[REPLY_ID, makeReply()]]),
      }),
    ).toEqual([TOPIC_ID]);

    // Skips already-requested IDs
    expect(
      collectMissingDmPreviewIds({
        links: [link],
        topicsById: new Map(),
        repliesById: new Map([[REPLY_ID, makeReply()]]),
        alreadyRequestedIds: new Set([TOPIC_ID]),
      }),
    ).toEqual([]);
  });
});

describe('MessagesPage forum post preview cards', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    subscribeCalls.length = 0;
    relayState.subscribe.mockClear();
    forumState.topicsById = new Map();
    forumState.repliesById = new Map();
    forumState.ingestEvent.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function setActiveMessages(msgs: DirectMessage[]) {
    messagesState.messagesByPeer = new Map([[PEER_PUBKEY, msgs]]);
    messagesState.conversations = [
      {
        peerPubkey: PEER_PUBKEY,
        lastMessage: msgs[msgs.length - 1],
        messageCount: msgs.length,
        unreadCount: 0,
      },
    ];
  }

  it('replaces a raw linked forum reply URL with a rich preview card and navigates in-app on click', () => {
    const rawUrl = `https://talk.scruple.money/t/${TOPIC_ID}/${REPLY_ID}`;
    forumState.topicsById = new Map([[TOPIC_ID, makeTopic()]]);
    forumState.repliesById = new Map([[REPLY_ID, makeReply()]]);
    setActiveMessages([makeDm(`Hey nice, it works 😄\n\n${rawUrl}`)]);

    const onNavigate = vi.fn();
    act(() => {
      root.render(<MessagesPage peerPubkeyParam={PEER_PUBKEY} onNavigate={onNavigate} />);
    });

    const bubble = container.querySelector('.dm-bubble') as HTMLElement | null;
    expect(bubble).not.toBeNull();
    expect(bubble!.textContent).toContain('Hey nice, it works 😄');
    expect(bubble!.textContent).not.toContain(rawUrl);

    const card = bubble!.querySelector('[data-testid="dm-post-preview"]') as HTMLAnchorElement | null;
    expect(card).not.toBeNull();
    expect(card!.getAttribute('data-preview-kind')).toBe('reply');
    expect(card!.getAttribute('href')).toBe(`/t/${TOPIC_ID}/${REPLY_ID}`);
    expect(card!.textContent).toContain('REPLY');
    expect(card!.textContent).toContain('GENERAL');
    expect(card!.textContent).toContain('Settlement finality design notes');
    expect(card!.textContent).toContain('Satoshi');
    expect(card!.textContent).toContain('Confirmed on mainnet');

    act(() => {
      card!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(onNavigate).toHaveBeenCalledWith(`/t/${TOPIC_ID}/${REPLY_ID}`);
  });

  it('renders a topic preview card for linked forum topics and keeps custom markdown link labels', () => {
    const rawTopicUrl = `https://talk.scruple.money/t/${TOPIC_ID}`;
    forumState.topicsById = new Map([[TOPIC_ID, makeTopic()]]);
    setActiveMessages([
      makeDm(rawTopicUrl, 'dm-1'),
      makeDm(`Read [this thread](${rawTopicUrl}) when you get a chance.`, 'dm-2'),
    ]);

    const onNavigate = vi.fn();
    act(() => {
      root.render(<MessagesPage peerPubkeyParam={PEER_PUBKEY} onNavigate={onNavigate} />);
    });

    const bubbles = container.querySelectorAll('.dm-bubble');
    expect(bubbles).toHaveLength(2);

    // First bubble: standalone raw URL replaced cleanly by topic preview card
    expect(bubbles[0].textContent).not.toContain(rawTopicUrl);
    const firstCard = bubbles[0].querySelector('[data-testid="dm-post-preview"]') as HTMLAnchorElement;
    expect(firstCard.getAttribute('data-preview-kind')).toBe('topic');
    expect(firstCard.textContent).toContain('TOPIC');
    expect(firstCard.textContent).toContain('Settlement finality design notes');
    expect(firstCard.textContent).toContain('Here is the complete write-up');

    // Second bubble: custom label stays clickable in-app AND renders preview card below
    const inlineLink = bubbles[1].querySelector('a.content-link') as HTMLAnchorElement | null;
    expect(inlineLink).not.toBeNull();
    expect(inlineLink!.textContent).toBe('this thread');
    expect(inlineLink!.getAttribute('href')).toBe(`/t/${TOPIC_ID}`);
    expect(bubbles[1].querySelector('[data-testid="dm-post-preview"]')).not.toBeNull();

    act(() => {
      inlineLink!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(onNavigate).toHaveBeenCalledWith(`/t/${TOPIC_ID}`);
  });

  it('fetches missing linked forum events on demand and marks unresolved posts unavailable after EOSE', () => {
    vi.useFakeTimers();
    const missingUrl = `https://talk.scruple.money/t/${MISSING_TOPIC_ID}`;
    setActiveMessages([makeDm(missingUrl)]);

    act(() => {
      root.render(<MessagesPage peerPubkeyParam={PEER_PUBKEY} />);
    });

    const loadingCard = container.querySelector('[data-testid="dm-post-preview"]');
    expect(loadingCard?.getAttribute('data-preview-kind')).toBe('loading');
    expect(loadingCard?.textContent).toContain('Loading forum post preview');

    act(() => {
      vi.advanceTimersByTime(60);
    });

    expect(subscribeCalls).toHaveLength(1);
    expect(subscribeCalls[0].filters).toEqual([
      {
        ids: [MISSING_TOPIC_ID],
        kinds: [NOSTR_KINDS.FORUM_TOPIC, NOSTR_KINDS.FORUM_REPLY],
      },
    ]);

    // Simulate relay EOSE without returning the missing event
    act(() => {
      subscribeCalls[0].callbacks.onEose?.();
    });

    expect(subscribeCalls[0].unsub).toHaveBeenCalledTimes(1);
    const settledCard = container.querySelector('[data-testid="dm-post-preview"]');
    expect(settledCard?.getAttribute('data-preview-kind')).toBe('unavailable');
    expect(settledCard?.textContent).toContain('could not be found');
  });

  it('renders public non-forum links via UrlPreviewCard rather than ForumPostPreviewCard and keeps localhost links plain', () => {
    setActiveMessages([
      makeDm('See https://example.com/posts/123 and http://localhost:5173/dev for details'),
    ]);

    act(() => {
      root.render(<MessagesPage peerPubkeyParam={PEER_PUBKEY} />);
    });

    const bubble = container.querySelector('.dm-bubble')!;
    expect(bubble.querySelector('[data-testid="dm-post-preview"]')).toBeNull();
    const urlCard = bubble.querySelector('[data-testid="url-preview-card"]') as HTMLAnchorElement | null;
    expect(urlCard).not.toBeNull();
    expect(urlCard!.getAttribute('href')).toBe('https://example.com/posts/123');
    expect(urlCard!.getAttribute('target')).toBe('_blank');

    const localLink = bubble.querySelector('a.content-link') as HTMLAnchorElement | null;
    expect(localLink).not.toBeNull();
    expect(localLink!.getAttribute('href')).toBe('http://localhost:5173/dev');
    expect(localLink!.getAttribute('target')).toBe('_blank');
  });
});
