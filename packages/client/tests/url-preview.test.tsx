// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LinkPreviewResponse, ParsedReply, ParsedTopic } from '@scruple-talk/shared';
import type { DirectMessage } from '../src/lib/nip17';
import { clearLinkPreviewCache, isPreviewablePublicUrl } from '../src/lib/link-preview';

const SELF_PUBKEY = 'a'.repeat(64);
const PEER_PUBKEY = 'b'.repeat(64);
const TOPIC_ID = '1'.repeat(64);
const REPLY_ID = '2'.repeat(64);

const fetchLinkPreviewMock = vi.fn<(url: string) => Promise<LinkPreviewResponse>>();

vi.mock('../src/lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api-client')>('../src/lib/api-client');
  return {
    ...actual,
    fetchLinkPreview: (url: string) => fetchLinkPreviewMock(url),
  };
});

const forumState = {
  postCountByAuthor: new Map<string, number>(),
  topicsById: new Map<string, ParsedTopic>(),
  repliesById: new Map<string, ParsedReply>(),
  repliesByTopicId: new Map<string, ParsedReply[]>(),
  reactionsByTargetId: new Map(),
  createReply: vi.fn(),
  toggleReaction: vi.fn(),
  deleteOwnEvent: vi.fn(),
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

vi.mock('../src/state/ConfigContext', () => ({
  useConfig: () => ({
    config: {
      categories: [{ slug: 'general', name: 'General', description: '', order: 1 }],
      relayUrl: 'wss://relay.talk.scruple.money',
    },
  }),
  useOptionalConfig: () => ({
    config: {
      categories: [{ slug: 'general', name: 'General', description: '', order: 1 }],
      relayUrl: 'wss://relay.talk.scruple.money',
    },
  }),
}));

vi.mock('../src/state/RelayContext', () => ({
  useRelay: () => ({
    connectionState: 'connected',
    relayUrl: 'wss://relay.talk.scruple.money',
    restrictedReason: null,
    lastError: null,
    lastNotice: null,
    isWhitelistedConnected: true,
    isRestricted: false,
    retryAccess: vi.fn(),
    reconnect: vi.fn(),
    subscribe: vi.fn((_id: string, _f: unknown, cb: { onEose?: () => void }) => {
      cb?.onEose?.();
      return () => {};
    }),
    publishEvent: vi.fn(),
    publishSignedEvent: vi.fn(),
  }),
}));

vi.mock('../src/state/ForumContext', () => ({
  useForum: () => forumState,
}));

vi.mock('../src/state/MessagesContext', () => ({
  useMessages: () => messagesState,
}));

vi.mock('../src/state/useProfile', () => ({
  useProfile: () => ({ displayName: 'Alice', name: 'alice' }),
  useHydrateProfiles: () => {},
}));

import { MessagesPage } from '../src/pages/MessagesPage';
import { TopicPage } from '../src/pages/TopicPage';

function makePreview(url: string, overrides?: Partial<LinkPreviewResponse>): LinkPreviewResponse {
  const parsed = new URL(url);
  return {
    url,
    finalUrl: url,
    hostname: parsed.hostname.replace(/^www\./, ''),
    title: 'Bitcoin Whitepaper & Architecture',
    description: 'A peer-to-peer electronic cash system.',
    siteName: 'Bitcoin.org',
    image: 'https://bitcoin.org/img/opengraph.png',
    favicon: 'https://bitcoin.org/favicon.png',
    fetchedAt: 1_700_000_000,
    ...overrides,
  };
}

async function flushPromises(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('isPreviewablePublicUrl', () => {
  it('accepts public web URLs and rejects local, private, direct media, and forum post URLs', () => {
    expect(isPreviewablePublicUrl('https://bitcoin.org/en/')).toBe(true);
    expect(isPreviewablePublicUrl('https://news.ycombinator.com/item?id=123')).toBe(true);
    expect(isPreviewablePublicUrl('http://localhost:5173/test')).toBe(false);
    expect(isPreviewablePublicUrl('http://192.168.1.5/admin')).toBe(false);
    expect(isPreviewablePublicUrl('https://cdn.example.com/photo.png')).toBe(false);
    expect(isPreviewablePublicUrl(`https://talk.scruple.money/t/${TOPIC_ID}`)).toBe(false);
  });
});

describe('Public URL preview cards in Forum Posts (TopicPage) and DMs (MessagesPage)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    clearLinkPreviewCache();
    fetchLinkPreviewMock.mockReset();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    forumState.topicsById = new Map();
    forumState.repliesById = new Map();
    forumState.repliesByTopicId = new Map();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    clearLinkPreviewCache();
  });

  it('renders a rich public URL preview card inside a forum post and ignores URLs inside code spans', async () => {
    const publicUrl = 'https://bitcoin.org/en/bitcoin-paper';
    fetchLinkPreviewMock.mockResolvedValue(makePreview(publicUrl));

    const topic: ParsedTopic = {
      id: TOPIC_ID,
      pubkey: SELF_PUBKEY,
      createdAt: 1_700_000_000,
      title: 'Reading list',
      categorySlug: 'general',
      tags: [],
      content: `Worth re-reading:\n\n${publicUrl}\n\nCode example: \`https://ignored.example.com/code\``,
      event: {} as ParsedTopic['event'],
    };

    const reply: ParsedReply = {
      id: REPLY_ID,
      pubkey: PEER_PUBKEY,
      createdAt: 1_700_000_120,
      topicId: TOPIC_ID,
      parentId: TOPIC_ID,
      categorySlug: 'general',
      content: `Also see [this write-up](${publicUrl}) for details.`,
      event: {} as ParsedReply['event'],
    };

    forumState.topicsById = new Map([[TOPIC_ID, topic]]);
    forumState.repliesById = new Map([[REPLY_ID, reply]]);
    forumState.repliesByTopicId = new Map([[TOPIC_ID, [reply]]]);

    act(() => {
      root.render(<TopicPage topicId={TOPIC_ID} onNavigate={vi.fn()} onOpenAuth={vi.fn()} />);
    });

    await flushPromises();

    // Only the public URL was fetched, never the URL inside inline code
    expect(fetchLinkPreviewMock).toHaveBeenCalledTimes(1);
    expect(fetchLinkPreviewMock).toHaveBeenCalledWith(publicUrl);

    const cards = container.querySelectorAll('[data-testid="url-preview-card"]');
    expect(cards).toHaveLength(2); // OP raw URL + reply custom-labeled markdown link

    const opCard = cards[0] as HTMLAnchorElement;
    expect(opCard.getAttribute('data-preview-status')).toBe('ready');
    expect(opCard.getAttribute('href')).toBe(publicUrl);
    expect(opCard.textContent).toContain('BITCOIN.ORG');
    expect(opCard.textContent).toContain('Bitcoin Whitepaper & Architecture');
    expect(opCard.textContent).toContain('A peer-to-peer electronic cash system.');
    expect(opCard.querySelector('.url-preview-media img')?.getAttribute('src')).toBe(
      'https://bitcoin.org/img/opengraph.png',
    );

    // Inline code span preserved as code
    expect(container.querySelector('code.inline-code')?.textContent).toBe(
      'https://ignored.example.com/code',
    );
  });

  it('renders a public URL preview card inside DM bubbles and falls back to a clickable link when metadata is unavailable', async () => {
    const okUrl = 'https://mempool.space/docs';
    const failUrl = 'https://blocked.example.net/private';

    fetchLinkPreviewMock.mockImplementation(async (url: string) => {
      if (url === okUrl) {
        return makePreview(okUrl, {
          title: 'Mempool API Docs',
          description: 'Explore real-time Bitcoin blocks and fees.',
          siteName: 'mempool.space',
          image: null,
        });
      }
      throw new Error('fetch failed');
    });

    const msgs: DirectMessage[] = [
      {
        id: 'dm-1',
        wrapId: 'w-1',
        senderPubkey: SELF_PUBKEY,
        recipientPubkey: PEER_PUBKEY,
        peerPubkey: PEER_PUBKEY,
        content: `Check this out:\n\n${okUrl}`,
        createdAt: 1_700_001_000,
        outgoing: true,
      },
      {
        id: 'dm-2',
        wrapId: 'w-2',
        senderPubkey: PEER_PUBKEY,
        recipientPubkey: SELF_PUBKEY,
        peerPubkey: PEER_PUBKEY,
        content: failUrl,
        createdAt: 1_700_001_060,
        outgoing: false,
      },
    ];

    messagesState.messagesByPeer = new Map([[PEER_PUBKEY, msgs]]);
    messagesState.conversations = [
      {
        peerPubkey: PEER_PUBKEY,
        lastMessage: msgs[1],
        messageCount: 2,
        unreadCount: 0,
      },
    ];

    act(() => {
      root.render(<MessagesPage peerPubkeyParam={PEER_PUBKEY} onNavigate={vi.fn()} />);
    });

    await flushPromises();

    const bubbles = container.querySelectorAll('.dm-bubble');
    expect(bubbles).toHaveLength(2);

    // First DM: raw URL replaced with rich preview card
    const dmCard = bubbles[0].querySelector('[data-testid="url-preview-card"]') as HTMLAnchorElement | null;
    expect(dmCard).not.toBeNull();
    expect(dmCard!.getAttribute('data-preview-status')).toBe('ready');
    expect(dmCard!.textContent).toContain('Mempool API Docs');
    expect(dmCard!.textContent).toContain('Explore real-time Bitcoin blocks and fees.');

    // Second DM: failed preview gracefully falls back to a standard clickable link
    expect(bubbles[1].querySelector('[data-testid="url-preview-card"]')).toBeNull();
    const fallbackLink = bubbles[1].querySelector('a.content-link') as HTMLAnchorElement | null;
    expect(fallbackLink).not.toBeNull();
    expect(fallbackLink!.getAttribute('href')).toBe(failUrl);
    expect(fallbackLink!.textContent).toBe(failUrl);
  });
});
