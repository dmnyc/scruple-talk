import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  NOSTR_KINDS,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import type { DirectMessage } from '../lib/nip17';
import { useAuth } from './AuthContext';
import { useForum } from './ForumContext';
import { useMessages } from './MessagesContext';
import { useRelay } from './RelayContext';

export type NotificationKind = 'reply' | 'dm';

export interface NotificationItem {
  id: string;
  kind: NotificationKind;
  actorPubkey: string;
  createdAt: number;
  read: boolean;
  title: string;
  preview: string;
  href: string;
  topicId?: string;
  replyId?: string;
  peerPubkey?: string;
}

export interface NotificationsContextValue {
  notifications: NotificationItem[];
  unreadCount: number;
  hasUnread: boolean;
  markRead: (id: string) => void;
  markAllRead: () => void;
}

export interface NotificationReadState {
  readIds: string[];
  clearedBefore?: number;
}

const NOTIF_READ_STORAGE_PREFIX = 'scruple-talk:notif-read:v1:';
const MAX_PERSISTED_READ_IDS = 500;
const MAX_MISSING_TOPICS_PER_REQ = 200;

export function notifReadStorageKey(pubkey: string): string {
  return `${NOTIF_READ_STORAGE_PREFIX}${pubkey}`;
}

export function loadNotificationReadState(pubkey: string | null): NotificationReadState {
  if (!pubkey || typeof window === 'undefined') {
    return { readIds: [] };
  }
  try {
    const raw = window.localStorage.getItem(notifReadStorageKey(pubkey));
    if (!raw) return { readIds: [] };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { readIds: [] };
    }
    const obj = parsed as Record<string, unknown>;
    const readIds = Array.isArray(obj.readIds)
      ? obj.readIds
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
          .slice(-MAX_PERSISTED_READ_IDS)
      : [];
    const clearedBefore =
      typeof obj.clearedBefore === 'number' &&
      Number.isFinite(obj.clearedBefore) &&
      obj.clearedBefore > 0
        ? Math.floor(obj.clearedBefore)
        : undefined;
    return clearedBefore !== undefined ? { readIds, clearedBefore } : { readIds };
  } catch {
    return { readIds: [] };
  }
}

export function saveNotificationReadState(
  pubkey: string,
  state: NotificationReadState,
): void {
  if (!pubkey || typeof window === 'undefined') return;
  try {
    const trimmed: NotificationReadState = {
      readIds: state.readIds.slice(-MAX_PERSISTED_READ_IDS),
      ...(state.clearedBefore !== undefined ? { clearedBefore: state.clearedBefore } : {}),
    };
    window.localStorage.setItem(notifReadStorageKey(pubkey), JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

/**
 * Pure helper computing the updated `NotificationReadState` when clicking "Mark all read".
 * Adds all current notification IDs to `readIds` and advances `clearedBefore` ONLY to the
 * max timestamp of existing reply notifications (never `Date.now()`), paired with strict `<`
 * checks so a new reply arriving in the same Unix second stays unread.
 */
export function applyMarkAllNotificationsRead(
  prev: NotificationReadState,
  currentItems: readonly NotificationItem[],
): NotificationReadState {
  const mergedIds = new Set(prev.readIds);
  let maxReplyCreatedAt = 0;

  for (const item of currentItems) {
    mergedIds.add(item.id);
    if (item.kind === 'reply' && item.createdAt > maxReplyCreatedAt) {
      maxReplyCreatedAt = item.createdAt;
    }
  }

  const nextClearedBefore =
    maxReplyCreatedAt > 0
      ? Math.max(prev.clearedBefore ?? 0, maxReplyCreatedAt)
      : prev.clearedBefore;

  return {
    readIds: Array.from(mergedIds).slice(-MAX_PERSISTED_READ_IDS),
    ...(nextClearedBefore !== undefined ? { clearedBefore: nextClearedBefore } : {}),
  };
}

export interface ReplyNotificationCheckInput {
  reply: ParsedReply;
  myPubkey: string | null;
  topic?: ParsedTopic | null;
  parentReply?: ParsedReply | null;
  isDeleted?: boolean;
}

/**
 * Pure rule determining whether a forum reply (`kind: 1111`) should notify `myPubkey`.
 * Returns true iff:
 * - `myPubkey` is present (logged in)
 * - reply is not deleted
 * - reply is NOT authored by `myPubkey` (no self-notifications)
 * - reply targets a thread owned by `myPubkey` OR directly replies to a post by `myPubkey`.
 */
export function isReplyNotificationForUser({
  reply,
  myPubkey,
  topic,
  parentReply,
  isDeleted = false,
}: ReplyNotificationCheckInput): boolean {
  if (!myPubkey) return false;
  if (isDeleted) return false;
  if (reply.pubkey === myPubkey) return false;

  if (reply.topicAuthorPubkey === myPubkey) return true;
  if (topic && topic.pubkey === myPubkey) return true;
  if (reply.parentAuthorPubkey === myPubkey) return true;
  if (parentReply && parentReply.pubkey === myPubkey) return true;

  return false;
}

function summarizePreview(content: string): string {
  return content.replace(/\s+/g, ' ').trim().slice(0, 140);
}

export interface BuildNotificationsInput {
  myPubkey: string | null;
  replies: Iterable<ParsedReply>;
  topicsById: ReadonlyMap<string, ParsedTopic>;
  repliesById: ReadonlyMap<string, ParsedReply>;
  deletedEventIds?: ReadonlySet<string>;
  messagesByPeer: ReadonlyMap<string, readonly DirectMessage[]>;
  unreadDmIds: ReadonlySet<string>;
  readState: NotificationReadState;
}

/**
 * Pure builder combining thread-reply notifications and incoming NIP-17 DM notifications
 * into a single newest-first `NotificationItem[]` list with exact 1:1 DM unread parity.
 */
export function buildNotifications({
  myPubkey,
  replies,
  topicsById,
  repliesById,
  deletedEventIds,
  messagesByPeer,
  unreadDmIds,
  readState,
}: BuildNotificationsInput): NotificationItem[] {
  if (!myPubkey) return [];

  const readIdSet = new Set(readState.readIds);
  const clearedBefore = readState.clearedBefore ?? 0;
  const items: NotificationItem[] = [];
  const seenIds = new Set<string>();

  // 1. Forum thread / post replies
  for (const reply of replies) {
    const isDeleted = deletedEventIds?.has(reply.id) ?? false;
    const topic = topicsById.get(reply.topicId) ?? null;
    const parentReply =
      reply.parentId && reply.parentId !== reply.topicId
        ? (repliesById.get(reply.parentId) ?? null)
        : null;

    if (
      !isReplyNotificationForUser({
        reply,
        myPubkey,
        topic,
        parentReply,
        isDeleted,
      })
    ) {
      continue;
    }

    const id = `reply:${reply.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const isReplyToOwnThread =
      reply.topicAuthorPubkey === myPubkey || topic?.pubkey === myPubkey;
    const isDirectReplyToOwnPost =
      reply.parentId !== reply.topicId &&
      (reply.parentAuthorPubkey === myPubkey || parentReply?.pubkey === myPubkey);

    let title: string;
    if (topic) {
      title =
        isDirectReplyToOwnPost && !isReplyToOwnThread
          ? `Replied to your post in "${topic.title}"`
          : `Replied to "${topic.title}"`;
    } else {
      title =
        isDirectReplyToOwnPost && !isReplyToOwnThread
          ? 'Replied to your post'
          : 'Replied to your thread';
    }

    // Strict `<` against clearedBefore ensures a new reply arriving in the same Unix
    // second after `markAllRead()` is NOT swallowed.
    const read =
      readIdSet.has(id) || (clearedBefore > 0 && reply.createdAt < clearedBefore);

    items.push({
      id,
      kind: 'reply',
      actorPubkey: reply.pubkey,
      createdAt: reply.createdAt,
      read,
      title,
      preview: summarizePreview(reply.content),
      href: `/t/${reply.topicId}`,
      topicId: reply.topicId,
      replyId: reply.id,
    });
  }

  // 2. Incoming private messages (exact 1:1 parity with MessagesContext.unreadDmIds)
  for (const [peerPubkey, msgs] of messagesByPeer.entries()) {
    for (const msg of msgs) {
      if (msg.outgoing) continue;

      const id = `dm:${msg.id}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const read = !unreadDmIds.has(msg.id) || readIdSet.has(id);

      items.push({
        id,
        kind: 'dm',
        actorPubkey: msg.senderPubkey,
        createdAt: msg.createdAt,
        read,
        title: 'Private message',
        preview: summarizePreview(msg.content),
        href: `/messages/${peerPubkey}`,
        peerPubkey,
      });
    }
  }

  items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  return items;
}

const NotificationsContext = createContext<NotificationsContextValue | null>(null);

export function NotificationsProvider({ children }: { children: ReactNode }): ReactElement {
  const { pubkey } = useAuth();
  const { isWhitelistedConnected, subscribe } = useRelay();
  const { topicsById, repliesById, deletedEventIds, ingestEvent } = useForum();
  const { messagesByPeer, unreadDmIds, markConversationRead } = useMessages();

  const [readState, setReadState] = useState<NotificationReadState>(() =>
    loadNotificationReadState(pubkey),
  );

  const pubkeyRef = useRef(pubkey);
  pubkeyRef.current = pubkey;

  // Reset immediately on sign-out or account switch
  useEffect(() => {
    setReadState(loadNotificationReadState(pubkey));
  }, [pubkey]);

  // Targeted subscription for replies referencing this user via NIP-22 #P or #p tags.
  // Feeds directly into ForumContext.ingestEvent so ForumContext's NIP-09 author-only
  // deletion tracking applies uniformly and live-deleted replies can never resurrect.
  useEffect(() => {
    if (!pubkey || !isWhitelistedConnected) return;

    const unsub = subscribe(
      'notif-replies',
      [
        { kinds: [NOSTR_KINDS.FORUM_REPLY], '#P': [pubkey], limit: 200 },
        { kinds: [NOSTR_KINDS.FORUM_REPLY], '#p': [pubkey], limit: 200 },
      ],
      {
        onEvent: (ev) => {
          ingestEvent(ev);
        },
      },
    );

    return () => {
      unsub();
    };
  }, [pubkey, isWhitelistedConnected, subscribe, ingestEvent]);

  // Fetch topic titles for any older thread referenced by a notification reply
  const missingTopicIds = useMemo(() => {
    if (!pubkey) return '';
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const reply of repliesById.values()) {
      if (reply.pubkey === pubkey) continue;
      if (!topicsById.has(reply.topicId) && !seen.has(reply.topicId)) {
        seen.add(reply.topicId);
        ids.push(reply.topicId);
        if (ids.length >= MAX_MISSING_TOPICS_PER_REQ) break;
      }
    }
    ids.sort();
    return ids.join(',');
  }, [pubkey, repliesById, topicsById]);

  useEffect(() => {
    if (!pubkey || !isWhitelistedConnected || !missingTopicIds) return;
    const ids = missingTopicIds.split(',');
    const unsub = subscribe(
      'notif-topics',
      [{ ids, kinds: [NOSTR_KINDS.FORUM_TOPIC] }],
      {
        onEvent: (ev) => ingestEvent(ev),
      },
    );
    return () => {
      unsub();
    };
  }, [pubkey, isWhitelistedConnected, missingTopicIds, subscribe, ingestEvent]);

  const notifications = useMemo(
    () =>
      buildNotifications({
        myPubkey: pubkey,
        replies: repliesById.values(),
        topicsById,
        repliesById,
        deletedEventIds,
        messagesByPeer,
        unreadDmIds,
        readState,
      }),
    [
      pubkey,
      repliesById,
      topicsById,
      deletedEventIds,
      messagesByPeer,
      unreadDmIds,
      readState,
    ],
  );

  const notificationsRef = useRef(notifications);
  notificationsRef.current = notifications;

  const unreadCount = useMemo(() => {
    let count = 0;
    for (const item of notifications) {
      if (!item.read) count += 1;
    }
    return count;
  }, [notifications]);

  const hasUnread = unreadCount > 0;

  const markRead = useCallback(
    (id: string) => {
      const currentPubkey = pubkeyRef.current;
      if (!currentPubkey || !id) return;

      const target = notificationsRef.current.find((n) => n.id === id);
      if (target?.kind === 'dm' && target.peerPubkey) {
        markConversationRead(target.peerPubkey);
      }

      setReadState((prev) => {
        if (prev.readIds.includes(id)) return prev;
        const next: NotificationReadState = {
          ...prev,
          readIds: [...prev.readIds, id].slice(-MAX_PERSISTED_READ_IDS),
        };
        saveNotificationReadState(currentPubkey, next);
        return next;
      });
    },
    [markConversationRead],
  );

  const markAllRead = useCallback(() => {
    const currentPubkey = pubkeyRef.current;
    if (!currentPubkey) return;

    const currentItems = notificationsRef.current;
    const dmPeers = new Set<string>();
    for (const item of currentItems) {
      if (item.kind === 'dm' && item.peerPubkey) {
        dmPeers.add(item.peerPubkey);
      }
    }

    for (const peer of dmPeers) {
      markConversationRead(peer);
    }

    setReadState((prev) => {
      const next = applyMarkAllNotificationsRead(prev, currentItems);
      saveNotificationReadState(currentPubkey, next);
      return next;
    });
  }, [markConversationRead]);

  const value = useMemo<NotificationsContextValue>(
    () => ({
      notifications,
      unreadCount,
      hasUnread,
      markRead,
      markAllRead,
    }),
    [notifications, unreadCount, hasUnread, markRead, markAllRead],
  );

  return (
    <NotificationsContext.Provider value={value}>
      {children}
    </NotificationsContext.Provider>
  );
}

export function useNotifications(): NotificationsContextValue {
  const ctx = useContext(NotificationsContext);
  if (!ctx) throw new Error('useNotifications must be used inside NotificationsProvider');
  return ctx;
}
