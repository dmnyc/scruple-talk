import { beforeEach, describe, expect, it } from 'vitest';
import { nip19 } from 'nostr-tools';
import {
  NOSTR_KINDS,
  type NostrEvent,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import type { DirectMessage } from '../src/lib/nip17';
import {
  applyMarkPeerRead,
  computeUnreadDmState,
  dmReadStorageKey,
  loadDmReadState,
  saveDmReadState,
  type DmReadState,
} from '../src/state/MessagesContext';
import {
  applyMarkAllNotificationsRead,
  buildNotifications,
  isReplyNotificationForUser,
  loadNotificationReadState,
  notifReadStorageKey,
  saveNotificationReadState,
  type NotificationReadState,
} from '../src/state/NotificationsContext';
import { decodePeerPubkey } from '../src/pages/MessagesPage';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const CAROL = 'c'.repeat(64);
const TOPIC_1 = '1'.repeat(64);
const TOPIC_2 = '2'.repeat(64);

function makeFakeEvent(
  id: string,
  pubkey: string,
  kind: number,
  createdAt: number,
  content: string,
): NostrEvent {
  return {
    id,
    pubkey,
    created_at: createdAt,
    kind,
    tags: [['-']],
    content,
    sig: '0'.repeat(128),
  };
}

function makeTopic(
  id: string,
  pubkey: string,
  title: string,
  createdAt = 1_750_000_000,
): ParsedTopic {
  return {
    id,
    pubkey,
    createdAt,
    title,
    categorySlug: 'general-discussion',
    content: `Body for ${title}`,
    event: makeFakeEvent(id, pubkey, NOSTR_KINDS.FORUM_TOPIC, createdAt, `Body for ${title}`),
  };
}

function makeReply(overrides: {
  id: string;
  pubkey: string;
  createdAt: number;
  topicId: string;
  topicAuthorPubkey: string | null;
  parentId?: string;
  parentAuthorPubkey?: string | null;
  parentKind?: number;
  content?: string;
}): ParsedReply {
  const content = overrides.content ?? 'Reply body';
  const parentId = overrides.parentId ?? overrides.topicId;
  const parentKind = overrides.parentKind ?? NOSTR_KINDS.FORUM_TOPIC;
  const parentAuthorPubkey =
    overrides.parentAuthorPubkey !== undefined
      ? overrides.parentAuthorPubkey
      : overrides.topicAuthorPubkey;
  return {
    id: overrides.id,
    pubkey: overrides.pubkey,
    createdAt: overrides.createdAt,
    topicId: overrides.topicId,
    topicAuthorPubkey: overrides.topicAuthorPubkey,
    parentId,
    parentKind,
    parentAuthorPubkey,
    categorySlug: 'general-discussion',
    content,
    event: makeFakeEvent(
      overrides.id,
      overrides.pubkey,
      NOSTR_KINDS.FORUM_REPLY,
      overrides.createdAt,
      content,
    ),
  };
}

function makeDm(overrides: {
  id: string;
  senderPubkey: string;
  recipientPubkey: string;
  peerPubkey: string;
  content: string;
  createdAt: number;
  outgoing: boolean;
}): DirectMessage {
  return {
    id: overrides.id,
    wrapId: `wrap-${overrides.id}`,
    senderPubkey: overrides.senderPubkey,
    recipientPubkey: overrides.recipientPubkey,
    peerPubkey: overrides.peerPubkey,
    content: overrides.content,
    createdAt: overrides.createdAt,
    outgoing: overrides.outgoing,
  };
}

describe('isReplyNotificationForUser — thread & post reply rules', () => {
  const aliceTopic = makeTopic(TOPIC_1, ALICE, 'Scruple Governance');
  const carolTopic = makeTopic(TOPIC_2, CAROL, 'Mining Hardware');

  it('notifies when someone replies to the user’s own thread (via topicAuthorPubkey or topic lookup)', () => {
    const replyWithTag = makeReply({
      id: 'r1'.padEnd(64, '0'),
      pubkey: BOB,
      createdAt: 1_750_000_100,
      topicId: TOPIC_1,
      topicAuthorPubkey: ALICE,
    });
    expect(
      isReplyNotificationForUser({
        reply: replyWithTag,
        myPubkey: ALICE,
        topic: null,
      }),
    ).toBe(true);

    // Fallback when P tag is missing on reply, using loaded topic owner
    const replyWithoutTag = makeReply({
      id: 'r2'.padEnd(64, '0'),
      pubkey: BOB,
      createdAt: 1_750_000_101,
      topicId: TOPIC_1,
      topicAuthorPubkey: null,
      parentAuthorPubkey: null,
    });
    expect(
      isReplyNotificationForUser({
        reply: replyWithoutTag,
        myPubkey: ALICE,
        topic: aliceTopic,
      }),
    ).toBe(true);
  });

  it('notifies when someone replies directly to the user’s comment inside another user’s thread', () => {
    const aliceComment = makeReply({
      id: 'a1'.padEnd(64, '0'),
      pubkey: ALICE,
      createdAt: 1_750_000_050,
      topicId: TOPIC_2,
      topicAuthorPubkey: CAROL,
    });
    const bobReplyToAlice = makeReply({
      id: 'b1'.padEnd(64, '0'),
      pubkey: BOB,
      createdAt: 1_750_000_120,
      topicId: TOPIC_2,
      topicAuthorPubkey: CAROL,
      parentId: aliceComment.id,
      parentAuthorPubkey: ALICE,
      parentKind: NOSTR_KINDS.FORUM_REPLY,
    });

    expect(
      isReplyNotificationForUser({
        reply: bobReplyToAlice,
        myPubkey: ALICE,
        topic: carolTopic,
        parentReply: aliceComment,
      }),
    ).toBe(true);

    // Even without parentAuthorPubkey tag, parentReply lookup catches it
    const bobReplyNoPTag = { ...bobReplyToAlice, parentAuthorPubkey: null };
    expect(
      isReplyNotificationForUser({
        reply: bobReplyNoPTag,
        myPubkey: ALICE,
        topic: carolTopic,
        parentReply: aliceComment,
      }),
    ).toBe(true);
  });

  it('excludes self-replies, deleted replies, unrelated replies, and logged-out users', () => {
    const selfReply = makeReply({
      id: 's1'.padEnd(64, '0'),
      pubkey: ALICE,
      createdAt: 1_750_000_150,
      topicId: TOPIC_1,
      topicAuthorPubkey: ALICE,
    });
    expect(
      isReplyNotificationForUser({ reply: selfReply, myPubkey: ALICE, topic: aliceTopic }),
    ).toBe(false);

    const deletedReply = makeReply({
      id: 'd1'.padEnd(64, '0'),
      pubkey: BOB,
      createdAt: 1_750_000_160,
      topicId: TOPIC_1,
      topicAuthorPubkey: ALICE,
    });
    expect(
      isReplyNotificationForUser({
        reply: deletedReply,
        myPubkey: ALICE,
        topic: aliceTopic,
        isDeleted: true,
      }),
    ).toBe(false);

    const unrelatedReply = makeReply({
      id: 'u1'.padEnd(64, '0'),
      pubkey: BOB,
      createdAt: 1_750_000_170,
      topicId: TOPIC_2,
      topicAuthorPubkey: CAROL,
      parentAuthorPubkey: CAROL,
    });
    expect(
      isReplyNotificationForUser({ reply: unrelatedReply, myPubkey: ALICE, topic: carolTopic }),
    ).toBe(false);

    // Logged out
    expect(
      isReplyNotificationForUser({ reply: deletedReply, myPubkey: null, topic: aliceTopic }),
    ).toBe(false);
  });
});

describe('buildNotifications — combined replies + NIP-17 DMs & unread tracking', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('returns empty list when logged out (myPubkey is null)', () => {
    const topic = makeTopic(TOPIC_1, ALICE, 'Test Thread');
    const reply = makeReply({
      id: 'r1'.padEnd(64, '0'),
      pubkey: BOB,
      createdAt: 1_750_000_200,
      topicId: TOPIC_1,
      topicAuthorPubkey: ALICE,
    });
    const dm = makeDm({
      id: 'dm1',
      senderPubkey: BOB,
      recipientPubkey: ALICE,
      peerPubkey: BOB,
      content: 'Hey Alice!',
      createdAt: 1_750_000_300,
      outgoing: false,
    });

    const items = buildNotifications({
      myPubkey: null,
      replies: [reply],
      topicsById: new Map([[TOPIC_1, topic]]),
      repliesById: new Map([[reply.id, reply]]),
      messagesByPeer: new Map([[BOB, [dm]]]),
      unreadDmIds: new Set(['dm1']),
      readState: { readIds: [] },
    });

    expect(items).toEqual([]);
  });

  it('combines thread replies and incoming DMs newest-first, ignores outgoing DMs and deleted replies', () => {
    const aliceTopic = makeTopic(TOPIC_1, ALICE, 'Scruple Consensus');
    const carolTopic = makeTopic(TOPIC_2, CAROL, 'Pool Payouts');

    const aliceComment = makeReply({
      id: 'ac1'.padEnd(64, '0'),
      pubkey: ALICE,
      createdAt: 1_750_000_050,
      topicId: TOPIC_2,
      topicAuthorPubkey: CAROL,
    });
    const bobReplyOnAliceThread = makeReply({
      id: 'br1'.padEnd(64, '0'),
      pubkey: BOB,
      createdAt: 1_750_000_100,
      topicId: TOPIC_1,
      topicAuthorPubkey: ALICE,
      content: 'Great point on difficulty adjustment!',
    });
    const carolReplyToAlicePost = makeReply({
      id: 'cr1'.padEnd(64, '0'),
      pubkey: CAROL,
      createdAt: 1_750_000_250,
      topicId: TOPIC_2,
      topicAuthorPubkey: CAROL,
      parentId: aliceComment.id,
      parentAuthorPubkey: ALICE,
      parentKind: NOSTR_KINDS.FORUM_REPLY,
      content: 'Agreed with your benchmark numbers.',
    });
    const deletedReply = makeReply({
      id: 'dr1'.padEnd(64, '0'),
      pubkey: BOB,
      createdAt: 1_750_000_260,
      topicId: TOPIC_1,
      topicAuthorPubkey: ALICE,
      content: 'Deleted reply',
    });

    const outgoingDm = makeDm({
      id: 'dm-out',
      senderPubkey: ALICE,
      recipientPubkey: BOB,
      peerPubkey: BOB,
      content: 'Hi Bob',
      createdAt: 1_750_000_150,
      outgoing: true,
    });
    const incomingDm = makeDm({
      id: 'dm-in',
      senderPubkey: BOB,
      recipientPubkey: ALICE,
      peerPubkey: BOB,
      content: 'Hey Alice, check this out',
      createdAt: 1_750_000_300,
      outgoing: false,
    });

    const replies = [aliceComment, bobReplyOnAliceThread, carolReplyToAlicePost, deletedReply];
    const items = buildNotifications({
      myPubkey: ALICE,
      replies,
      topicsById: new Map([
        [TOPIC_1, aliceTopic],
        [TOPIC_2, carolTopic],
      ]),
      repliesById: new Map(replies.map((r) => [r.id, r])),
      deletedEventIds: new Set([deletedReply.id]),
      messagesByPeer: new Map([[BOB, [outgoingDm, incomingDm]]]),
      unreadDmIds: new Set(['dm-in']),
      readState: { readIds: [] },
    });

    expect(items).toHaveLength(3);
    // Sorted newest-first: dm-in (300), carolReply (250), bobReply (100)
    expect(items.map((i) => i.id)).toEqual([
      'dm:dm-in',
      `reply:${carolReplyToAlicePost.id}`,
      `reply:${bobReplyOnAliceThread.id}`,
    ]);

    expect(items[0]).toMatchObject({
      kind: 'dm',
      actorPubkey: BOB,
      read: false,
      href: `/messages/${BOB}`,
      peerPubkey: BOB,
      preview: 'Hey Alice, check this out',
    });
    expect(items[1]).toMatchObject({
      kind: 'reply',
      actorPubkey: CAROL,
      read: false,
      title: 'Replied to your post in "Pool Payouts"',
      href: `/t/${TOPIC_2}`,
      topicId: TOPIC_2,
      replyId: carolReplyToAlicePost.id,
    });
    expect(items[2]).toMatchObject({
      kind: 'reply',
      actorPubkey: BOB,
      read: false,
      title: 'Replied to "Scruple Consensus"',
      href: `/t/${TOPIC_1}`,
      topicId: TOPIC_1,
      replyId: bobReplyOnAliceThread.id,
    });
  });

  it('does not swallow a second incoming DM arriving in the same Unix second', () => {
    const T = 1_750_001_000;
    const dmFirst = makeDm({
      id: 'dm-same-sec-1',
      senderPubkey: BOB,
      recipientPubkey: ALICE,
      peerPubkey: BOB,
      content: 'First message in second T',
      createdAt: T,
      outgoing: false,
    });
    const dmSecond = makeDm({
      id: 'dm-same-sec-2',
      senderPubkey: BOB,
      recipientPubkey: ALICE,
      peerPubkey: BOB,
      content: 'Second message in same second T',
      createdAt: T,
      outgoing: false,
    });

    // Alice reads the conversation when only dmFirst has arrived
    const afterFirstRead = applyMarkPeerRead({ watermarks: {}, readIds: [] }, BOB, [dmFirst]);
    expect(afterFirstRead.watermarks[BOB]).toBe(T);
    expect(afterFirstRead.readIds).toContain('dm-same-sec-1');

    // Now Alice leaves Bob's thread and dmSecond arrives in the exact same Unix second T
    const messagesByPeer = new Map([[BOB, [dmFirst, dmSecond]]]);
    const unreadState = computeUnreadDmState(messagesByPeer, afterFirstRead, null);

    expect(unreadState.unreadDmCountByPeer.get(BOB)).toBe(1);
    expect(unreadState.totalUnreadDms).toBe(1);
    expect(unreadState.unreadDmIds.has('dm-same-sec-1')).toBe(false);
    expect(unreadState.unreadDmIds.has('dm-same-sec-2')).toBe(true);

    // Exact 1:1 parity in NotificationsContext
    const notifs = buildNotifications({
      myPubkey: ALICE,
      replies: [],
      topicsById: new Map(),
      repliesById: new Map(),
      messagesByPeer,
      unreadDmIds: unreadState.unreadDmIds,
      readState: { readIds: [] },
    });
    const byId = new Map(notifs.map((n) => [n.id, n]));
    expect(byId.get('dm:dm-same-sec-1')?.read).toBe(true);
    expect(byId.get('dm:dm-same-sec-2')?.read).toBe(false);
  });

  it('opening an empty thread does not advance watermark to Date.now() or swallow a same-second/clock-skew DM', () => {
    const initial: DmReadState = { watermarks: {}, readIds: [] };
    // Opening an empty or outgoing-only thread must NOT set a watermark
    const afterEmptyOpen = applyMarkPeerRead(initial, BOB, []);
    expect(afterEmptyOpen).toBe(initial);
    expect(afterEmptyOpen.watermarks[BOB]).toBeUndefined();

    const outgoingOnly = makeDm({
      id: 'dm-out-1',
      senderPubkey: ALICE,
      recipientPubkey: BOB,
      peerPubkey: BOB,
      content: 'Starting a thread',
      createdAt: 1_750_002_000,
      outgoing: true,
    });
    const afterOutgoingOnly = applyMarkPeerRead(afterEmptyOpen, BOB, [outgoingOnly]);
    expect(afterOutgoingOnly.watermarks[BOB]).toBeUndefined();

    // Bob replies with slight clock skew (10s earlier than Alice's clock) after Alice leaves the thread
    const bobSkewedReply = makeDm({
      id: 'dm-bob-skew',
      senderPubkey: BOB,
      recipientPubkey: ALICE,
      peerPubkey: BOB,
      content: 'Got it!',
      createdAt: 1_750_001_990,
      outgoing: false,
    });
    const unreadState = computeUnreadDmState(
      new Map([[BOB, [outgoingOnly, bobSkewedReply]]]),
      afterOutgoingOnly,
      null,
    );
    expect(unreadState.unreadDmCountByPeer.get(BOB)).toBe(1);
    expect(unreadState.unreadDmIds.has('dm-bob-skew')).toBe(true);
  });

  it('markAllRead does not swallow a new reply arriving in the same Unix second', () => {
    const T = 1_750_003_000;
    const aliceTopic = makeTopic(TOPIC_1, ALICE, 'Same-Second Thread', T - 100);
    const reply1 = makeReply({
      id: 'r-sec-1'.padEnd(64, '0'),
      pubkey: BOB,
      createdAt: T,
      topicId: TOPIC_1,
      topicAuthorPubkey: ALICE,
      content: 'First reply at T',
    });

    const initialNotifs = buildNotifications({
      myPubkey: ALICE,
      replies: [reply1],
      topicsById: new Map([[TOPIC_1, aliceTopic]]),
      repliesById: new Map([[reply1.id, reply1]]),
      messagesByPeer: new Map(),
      unreadDmIds: new Set(),
      readState: { readIds: [] },
    });
    expect(initialNotifs).toHaveLength(1);
    expect(initialNotifs[0].read).toBe(false);

    // Alice clicks "Mark all read" right after reply1 arrives at second T
    const readStateAfterMarkAll = applyMarkAllNotificationsRead({ readIds: [] }, initialNotifs);
    expect(readStateAfterMarkAll.clearedBefore).toBe(T);
    expect(readStateAfterMarkAll.readIds).toContain(`reply:${reply1.id}`);

    // Carol posts reply2 in the EXACT SAME Unix second T
    const reply2 = makeReply({
      id: 'r-sec-2'.padEnd(64, '0'),
      pubkey: CAROL,
      createdAt: T,
      topicId: TOPIC_1,
      topicAuthorPubkey: ALICE,
      content: 'Second reply at same second T',
    });
    const updatedNotifs = buildNotifications({
      myPubkey: ALICE,
      replies: [reply1, reply2],
      topicsById: new Map([[TOPIC_1, aliceTopic]]),
      repliesById: new Map([
        [reply1.id, reply1],
        [reply2.id, reply2],
      ]),
      messagesByPeer: new Map(),
      unreadDmIds: new Set(),
      readState: readStateAfterMarkAll,
    });

    const byId = new Map(updatedNotifs.map((n) => [n.id, n]));
    expect(byId.get(`reply:${reply1.id}`)?.read).toBe(true);
    expect(byId.get(`reply:${reply2.id}`)?.read).toBe(false);
  });

  it('syncs DM read state when actively viewing a conversation and persists per-pubkey state in localStorage', () => {
    const dm1 = makeDm({
      id: 'dm1',
      senderPubkey: BOB,
      recipientPubkey: ALICE,
      peerPubkey: BOB,
      content: 'Old DM',
      createdAt: 1000,
      outgoing: false,
    });
    const dm2 = makeDm({
      id: 'dm2',
      senderPubkey: BOB,
      recipientPubkey: ALICE,
      peerPubkey: BOB,
      content: 'New DM',
      createdAt: 2500,
      outgoing: false,
    });

    const messagesByPeer = new Map([[BOB, [dm1, dm2]]]);
    const readAfterDm1 = applyMarkPeerRead({ watermarks: {}, readIds: [] }, BOB, [dm1]);

    // While not viewing Bob, dm2 is unread
    const unreadOutside = computeUnreadDmState(messagesByPeer, readAfterDm1, null);
    expect(unreadOutside.unreadDmCountByPeer.get(BOB)).toBe(1);
    expect(unreadOutside.unreadDmIds.has('dm2')).toBe(true);

    // While actively viewing Bob's conversation, Bob's unread count is 0
    const unreadWhileViewing = computeUnreadDmState(messagesByPeer, readAfterDm1, BOB);
    expect(unreadWhileViewing.unreadDmCountByPeer.get(BOB)).toBe(0);
    expect(unreadWhileViewing.unreadDmIds.size).toBe(0);

    // Per-pubkey persistence (structured format & legacy flat fallback)
    saveDmReadState(ALICE, readAfterDm1);
    expect(window.localStorage.getItem(dmReadStorageKey(ALICE))).toBeTruthy();
    expect(loadDmReadState(ALICE)).toEqual(readAfterDm1);
    expect(loadDmReadState(BOB)).toEqual({ watermarks: {}, readIds: [] });
    expect(loadDmReadState(null)).toEqual({ watermarks: {}, readIds: [] });

    // Legacy flat { [peer]: ts } upgrades cleanly
    window.localStorage.setItem(dmReadStorageKey(CAROL), JSON.stringify({ [BOB]: 1234 }));
    expect(loadDmReadState(CAROL)).toEqual({ watermarks: { [BOB]: 1234 }, readIds: [] });

    const notifState: NotificationReadState = {
      readIds: ['reply:1', 'dm:2'],
      clearedBefore: 1_750_000_999,
    };
    saveNotificationReadState(ALICE, notifState);
    expect(window.localStorage.getItem(notifReadStorageKey(ALICE))).toBeTruthy();
    expect(loadNotificationReadState(ALICE)).toEqual(notifState);
    expect(loadNotificationReadState(CAROL)).toEqual({ readIds: [] });
    expect(loadNotificationReadState(null)).toEqual({ readIds: [] });
  });
});

describe('decodePeerPubkey helper for /messages/:peerPubkeyParam', () => {
  it('decodes 64-char hex, npub, nprofile, and nostr:-prefixed identifiers', () => {
    const npub = nip19.npubEncode(BOB);
    const nprofile = nip19.nprofileEncode({ pubkey: BOB, relays: ['wss://talk.scruple.money'] });

    expect(decodePeerPubkey(BOB)).toBe(BOB);
    expect(decodePeerPubkey(BOB.toUpperCase())).toBe(BOB);
    expect(decodePeerPubkey(npub)).toBe(BOB);
    expect(decodePeerPubkey(`nostr:${npub}`)).toBe(BOB);
    expect(decodePeerPubkey(nprofile)).toBe(BOB);
    expect(decodePeerPubkey(`nostr:${nprofile}`)).toBe(BOB);
    expect(decodePeerPubkey('not-a-valid-key')).toBeNull();
    expect(decodePeerPubkey('')).toBeNull();
    expect(decodePeerPubkey(undefined)).toBeNull();
  });
});
