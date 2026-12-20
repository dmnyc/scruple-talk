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
import { NOSTR_KINDS, normalizePubkey, type NostrEvent } from '@scruple-talk/shared';
import {
  createNip17Wraps,
  NonDmRumorKindError,
  unwrapNip17GiftWrap,
  type DirectMessage,
} from '../lib/nip17';
import { profilePool } from '../lib/profile-pool';
import { useAuth } from './AuthContext';
import { useRelay } from './RelayContext';

export interface DmConversation {
  peerPubkey: string;
  lastMessage: DirectMessage;
  messageCount: number;
  unreadCount: number;
}

export interface DmReadState {
  watermarks: Record<string, number>;
  readIds: string[];
}

export interface MessagesContextValue {
  conversations: DmConversation[];
  messagesByPeer: ReadonlyMap<string, DirectMessage[]>;
  loading: boolean;
  decrypting: boolean;
  nip44Supported: boolean;
  decryptError: string | null;
  unreadDmCountByPeer: ReadonlyMap<string, number>;
  unreadDmIds: ReadonlySet<string>;
  totalUnreadDms: number;
  sendDirectMessage: (recipientPubkey: string, content: string) => Promise<DirectMessage>;
  markConversationRead: (peerPubkey: string) => void;
  setActivePeerPubkey: (peerPubkey: string | null) => void;
  retryDecrypt: () => void;
}

const DM_READ_STORAGE_PREFIX = 'scruple-talk:dm-read:v1:';
const MAX_PERSISTED_DM_READ_IDS = 500;
const MESSAGE_FLUSH_INTERVAL_MS = 60;

export function dmReadStorageKey(pubkey: string): string {
  return `${DM_READ_STORAGE_PREFIX}${pubkey}`;
}

export function loadDmReadState(pubkey: string | null): DmReadState {
  if (!pubkey || typeof window === 'undefined') {
    return { watermarks: {}, readIds: [] };
  }
  try {
    const raw = window.localStorage.getItem(dmReadStorageKey(pubkey));
    if (!raw) return { watermarks: {}, readIds: [] };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { watermarks: {}, readIds: [] };
    }
    const obj = parsed as Record<string, unknown>;

    // Structured format: { watermarks: Record<string, number>, readIds: string[] }
    if (
      ('watermarks' in obj && typeof obj.watermarks === 'object' && obj.watermarks !== null) ||
      Array.isArray(obj.readIds)
    ) {
      const watermarks: Record<string, number> = {};
      if (obj.watermarks && typeof obj.watermarks === 'object' && !Array.isArray(obj.watermarks)) {
        for (const [peer, ts] of Object.entries(obj.watermarks as Record<string, unknown>)) {
          const normPeer = normalizePubkey(peer);
          if (normPeer && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
            watermarks[normPeer] = Math.floor(ts);
          }
        }
      }
      const readIds = Array.isArray(obj.readIds)
        ? obj.readIds
            .filter((id): id is string => typeof id === 'string' && id.length > 0)
            .slice(-MAX_PERSISTED_DM_READ_IDS)
        : [];
      return { watermarks, readIds };
    }

    // Legacy flat Record<peerPubkey, number> fallback
    const watermarks: Record<string, number> = {};
    for (const [peer, ts] of Object.entries(obj)) {
      const normPeer = normalizePubkey(peer);
      if (normPeer && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        watermarks[normPeer] = Math.floor(ts);
      }
    }
    return { watermarks, readIds: [] };
  } catch {
    return { watermarks: {}, readIds: [] };
  }
}

export function saveDmReadState(pubkey: string, state: DmReadState): void {
  if (!pubkey || typeof window === 'undefined') return;
  try {
    const trimmed: DmReadState = {
      watermarks: state.watermarks,
      readIds: state.readIds.slice(-MAX_PERSISTED_DM_READ_IDS),
    };
    window.localStorage.setItem(dmReadStorageKey(pubkey), JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

/**
 * Pure check for whether a single DM is unread.
 * Uses strict `<` against the peer's watermark combined with explicit opaque `readIds`
 * so a second incoming DM arriving in the same Unix second (or with slight clock skew)
 * is never swallowed.
 */
export function isIncomingDmUnread(
  msg: DirectMessage,
  readState: DmReadState,
  activePeerPubkey: string | null,
  readIdSet?: ReadonlySet<string>,
): boolean {
  if (msg.outgoing) return false;
  if (activePeerPubkey && msg.peerPubkey === activePeerPubkey) return false;
  const ids = readIdSet ?? new Set(readState.readIds);
  if (ids.has(msg.id)) return false;
  const cutoff = readState.watermarks[msg.peerPubkey] ?? 0;
  if (cutoff > 0 && msg.createdAt < cutoff) return false;
  return true;
}

/**
 * Pure helper computing both per-peer unread counts and the exact set of unread DM IDs.
 */
export function computeUnreadDmState(
  messagesByPeer: ReadonlyMap<string, readonly DirectMessage[]>,
  readState: DmReadState,
  activePeerPubkey: string | null,
): {
  unreadDmCountByPeer: Map<string, number>;
  unreadDmIds: Set<string>;
  totalUnreadDms: number;
} {
  const unreadDmCountByPeer = new Map<string, number>();
  const unreadDmIds = new Set<string>();
  const readIdSet = new Set(readState.readIds);
  let totalUnreadDms = 0;

  for (const [peer, msgs] of messagesByPeer.entries()) {
    let unread = 0;
    for (const msg of msgs) {
      if (isIncomingDmUnread(msg, readState, activePeerPubkey, readIdSet)) {
        unread += 1;
        unreadDmIds.add(msg.id);
      }
    }
    unreadDmCountByPeer.set(peer, unread);
    totalUnreadDms += unread;
  }

  return { unreadDmCountByPeer, unreadDmIds, totalUnreadDms };
}

/**
 * Pure helper updating `DmReadState` when marking a peer conversation read.
 * Adds only actually-loaded incoming message IDs and raises the peer watermark ONLY
 * to the max `createdAt` of those read incoming messages (never to `Date.now()`).
 */
export function applyMarkPeerRead(
  prev: DmReadState,
  peerPubkey: string,
  incomingMessages: readonly DirectMessage[],
): DmReadState {
  if (incomingMessages.length === 0) return prev;

  const existingWatermark = prev.watermarks[peerPubkey] ?? 0;
  let nextWatermark = existingWatermark;
  const existingSet = new Set(prev.readIds);
  let idsChanged = false;
  const nextIds = [...prev.readIds];

  for (const msg of incomingMessages) {
    if (msg.outgoing) continue;
    if (msg.createdAt > nextWatermark) {
      nextWatermark = msg.createdAt;
    }
    if (!existingSet.has(msg.id)) {
      existingSet.add(msg.id);
      nextIds.push(msg.id);
      idsChanged = true;
    }
  }

  if (!idsChanged && nextWatermark === existingWatermark) {
    return prev;
  }

  return {
    watermarks:
      nextWatermark > existingWatermark
        ? { ...prev.watermarks, [peerPubkey]: nextWatermark }
        : prev.watermarks,
    readIds: nextIds.slice(-MAX_PERSISTED_DM_READ_IDS),
  };
}

const MessagesContext = createContext<MessagesContextValue | null>(null);

export function MessagesProvider({ children }: { children: ReactNode }): ReactElement {
  const { signer, pubkey } = useAuth();
  const { isWhitelistedConnected, subscribe, publishSignedEvent } = useRelay();

  const [messagesMap, setMessagesMap] = useState<Map<string, DirectMessage>>(() => new Map());
  const [loading, setLoading] = useState(false);
  const [decrypting, setDecrypting] = useState(false);
  const [decryptError, setDecryptError] = useState<string | null>(null);
  const [activePeerPubkey, setActivePeerPubkeyState] = useState<string | null>(null);
  const [readState, setReadState] = useState<DmReadState>(() => loadDmReadState(pubkey));

  // Refs for sequential (concurrency-1) decryption without stale closures
  const signerRef = useRef(signer);
  signerRef.current = signer;
  const pubkeyRef = useRef(pubkey);
  pubkeyRef.current = pubkey;
  const activePeerRef = useRef<string | null>(activePeerPubkey);
  activePeerRef.current = activePeerPubkey;
  const messagesMapRef = useRef(messagesMap);
  messagesMapRef.current = messagesMap;

  const sessionGenRef = useRef(0);
  const seenWrapIdsRef = useRef<Set<string>>(new Set());
  const failedWrapsRef = useRef<Map<string, NostrEvent>>(new Map());
  const queueRef = useRef<NostrEvent[]>([]);
  const processingRef = useRef(false);
  const pendingMessagesRef = useRef<Map<string, DirectMessage>>(new Map());
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const nip44Supported = Boolean(signer?.supportsNip44);

  const markPeerMessagesRead = useCallback(
    (peer: string, extraIncoming?: DirectMessage | readonly DirectMessage[]) => {
      const currentPubkey = pubkeyRef.current;
      const normPeer = normalizePubkey(peer);
      if (!currentPubkey || !normPeer) return;

      const incoming: DirectMessage[] = [];
      for (const msg of messagesMapRef.current.values()) {
        if (!msg.outgoing && msg.peerPubkey === normPeer) {
          incoming.push(msg);
        }
      }
      for (const msg of pendingMessagesRef.current.values()) {
        if (!msg.outgoing && msg.peerPubkey === normPeer) {
          incoming.push(msg);
        }
      }
      if (extraIncoming) {
        const extras = Array.isArray(extraIncoming) ? extraIncoming : [extraIncoming];
        for (const msg of extras) {
          if (!msg.outgoing && msg.peerPubkey === normPeer) {
            incoming.push(msg);
          }
        }
      }

      if (incoming.length === 0) return;

      setReadState((prev) => {
        const next = applyMarkPeerRead(prev, normPeer, incoming);
        if (next === prev) return prev;
        saveDmReadState(currentPubkey, next);
        return next;
      });
    },
    [],
  );

  const flushPendingMessages = useCallback(() => {
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (pendingMessagesRef.current.size === 0) return;

    const batch = pendingMessagesRef.current;
    pendingMessagesRef.current = new Map();

    const peersToHydrate = new Set<string>();
    const activePeer = activePeerRef.current;
    const activePeerIncoming: DirectMessage[] = [];

    for (const dm of batch.values()) {
      peersToHydrate.add(dm.peerPubkey);
      if (!dm.outgoing && activePeer && dm.peerPubkey === activePeer) {
        activePeerIncoming.push(dm);
      }
    }

    if (peersToHydrate.size > 0) {
      profilePool.request(peersToHydrate);
    }

    setMessagesMap((prev) => {
      let next: Map<string, DirectMessage> | null = null;
      for (const [id, dm] of batch.entries()) {
        if (prev.has(id)) continue;
        if (!next) next = new Map(prev);
        next.set(id, dm);
      }
      if (next) {
        messagesMapRef.current = next;
        return next;
      }
      return prev;
    });

    if (activePeer && activePeerIncoming.length > 0) {
      markPeerMessagesRead(activePeer, activePeerIncoming);
    }
  }, [markPeerMessagesRead]);

  const schedulePendingFlush = useCallback(() => {
    if (flushTimerRef.current !== null) return;
    flushTimerRef.current = setTimeout(() => {
      flushTimerRef.current = null;
      flushPendingMessages();
    }, MESSAGE_FLUSH_INTERVAL_MS);
  }, [flushPendingMessages]);

  const markConversationRead = useCallback(
    (peerPubkey: string) => {
      markPeerMessagesRead(peerPubkey);
    },
    [markPeerMessagesRead],
  );

  const setActivePeerPubkey = useCallback(
    (peerPubkey: string | null) => {
      const norm = peerPubkey ? normalizePubkey(peerPubkey) : null;
      activePeerRef.current = norm;
      setActivePeerPubkeyState(norm);
      if (norm) {
        markPeerMessagesRead(norm);
      }
    },
    [markPeerMessagesRead],
  );

  const drainQueue = useCallback(async () => {
    if (processingRef.current) return;
    processingRef.current = true;
    const gen = sessionGenRef.current;
    setDecrypting(true);

    try {
      while (queueRef.current.length > 0) {
        if (sessionGenRef.current !== gen) break;
        const currentSigner = signerRef.current;
        const currentPubkey = pubkeyRef.current;
        if (!currentSigner || !currentPubkey) break;

        if (!currentSigner.supportsNip44) {
          while (queueRef.current.length > 0) {
            const skipped = queueRef.current.shift();
            if (skipped) failedWrapsRef.current.set(skipped.id, skipped);
          }
          setDecryptError(
            'Your Nostr signer does not support NIP-44 decryption (required for NIP-17 private messages).',
          );
          break;
        }

        const wrap = queueRef.current.shift();
        if (!wrap) continue;

        try {
          const dm = await unwrapNip17GiftWrap(currentSigner, wrap, currentPubkey);
          if (sessionGenRef.current !== gen) break;

          failedWrapsRef.current.delete(wrap.id);

          if (!messagesMapRef.current.has(dm.id) && !pendingMessagesRef.current.has(dm.id)) {
            pendingMessagesRef.current.set(dm.id, dm);
            schedulePendingFlush();
          }
        } catch (err) {
          if (sessionGenRef.current !== gen) break;
          // Silently ignore non-DM NIP-59 wraps (e.g., kind:1410 private trade steps)
          if (err instanceof NonDmRumorKindError) {
            failedWrapsRef.current.delete(wrap.id);
            continue;
          }
          failedWrapsRef.current.set(wrap.id, wrap);
          const msg =
            err instanceof Error
              ? err.message
              : 'Unable to decrypt one or more private messages.';
          setDecryptError(msg);
        }
      }
    } finally {
      if (sessionGenRef.current === gen) {
        flushPendingMessages();
        processingRef.current = false;
        setDecrypting(false);
      }
    }
  }, [flushPendingMessages, schedulePendingFlush]);

  const retryDecrypt = useCallback(() => {
    if (!pubkeyRef.current || !signerRef.current) return;
    if (failedWrapsRef.current.size === 0) {
      setDecryptError(null);
      return;
    }
    setDecryptError(null);
    const toRetry = Array.from(failedWrapsRef.current.values());
    failedWrapsRef.current.clear();
    for (const wrap of toRetry) {
      queueRef.current.push(wrap);
    }
    void drainQueue();
  }, [drainQueue]);

  // Reset all in-memory DM state immediately on sign-out or account switch
  useEffect(() => {
    sessionGenRef.current += 1;
    seenWrapIdsRef.current.clear();
    failedWrapsRef.current.clear();
    queueRef.current = [];
    processingRef.current = false;
    activePeerRef.current = null;
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    pendingMessagesRef.current.clear();

    setMessagesMap(new Map());
    setLoading(false);
    setDecrypting(false);
    setDecryptError(null);
    setActivePeerPubkeyState(null);
    setReadState(loadDmReadState(pubkey));
  }, [pubkey]);

  // Clear any pending flush timer on unmount
  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      pendingMessagesRef.current.clear();
    };
  }, []);

  // Subscribe to kind: 1059 gift wraps ONLY on our single configured exclusive relay
  // and ONLY when logged in and whitelisted.
  useEffect(() => {
    if (!pubkey || !isWhitelistedConnected) {
      setLoading(false);
      return;
    }

    const gen = sessionGenRef.current;
    setLoading(true);

    const unsub = subscribe(
      'dm-inbox',
      [{ kinds: [NOSTR_KINDS.GIFT_WRAP], '#p': [pubkey], limit: 200 }],
      {
        onEvent: (ev) => {
          if (sessionGenRef.current !== gen) return;
          if (ev.kind !== NOSTR_KINDS.GIFT_WRAP) return;
          if (seenWrapIdsRef.current.has(ev.id)) return;
          seenWrapIdsRef.current.add(ev.id);
          queueRef.current.push(ev);
          void drainQueue();
        },
        onEose: () => {
          if (sessionGenRef.current === gen) {
            setLoading(false);
          }
        },
        onClosed: () => {
          if (sessionGenRef.current === gen) {
            setLoading(false);
          }
        },
      },
    );

    return () => {
      unsub();
    };
  }, [pubkey, isWhitelistedConnected, subscribe, drainQueue]);

  const sendDirectMessage = useCallback(
    async (recipientPubkey: string, content: string): Promise<DirectMessage> => {
      const gen = sessionGenRef.current;
      const currentSigner = signerRef.current;
      const currentPubkey = pubkeyRef.current;
      if (!currentSigner || !currentPubkey) {
        throw new Error('Sign in before sending private messages.');
      }
      if (!isWhitelistedConnected) {
        throw new Error('Connect to the exclusive relay before sending private messages.');
      }
      if (!currentSigner.supportsNip44) {
        throw new Error(
          'Your Nostr signer does not support NIP-44 encryption (required for NIP-17 private messages).',
        );
      }

      const normRecipient = normalizePubkey(recipientPubkey);
      if (!normRecipient) {
        throw new Error('Invalid recipient public key.');
      }
      const trimmed = content.trim();
      if (!trimmed) {
        throw new Error('Message cannot be empty.');
      }

      const bundle = await createNip17Wraps(currentSigner, currentPubkey, normRecipient, trimmed);

      // Guard against logout or account switch while awaiting signer encryption/signing
      if (sessionGenRef.current !== gen) {
        throw new Error('Active session changed while preparing private message.');
      }

      // Mark our own wrap IDs as seen BEFORE publishing so the relay echo of selfWrap
      // does not trigger redundant signer decryption prompts.
      for (const wrap of bundle.wraps) {
        seenWrapIdsRef.current.add(wrap.id);
      }

      try {
        for (const wrap of bundle.wraps) {
          await publishSignedEvent(wrap);
        }
      } catch (err) {
        if (sessionGenRef.current === gen) {
          for (const wrap of bundle.wraps) {
            seenWrapIdsRef.current.delete(wrap.id);
          }
        }
        throw err;
      }

      // Guard against logout or account switch while awaiting relay publish OK
      if (sessionGenRef.current !== gen) {
        return bundle.message;
      }

      // Commit outgoing DM (and any buffered decrypted DMs) immediately
      pendingMessagesRef.current.set(bundle.message.id, bundle.message);
      flushPendingMessages();

      markPeerMessagesRead(bundle.message.peerPubkey);

      return bundle.message;
    },
    [isWhitelistedConnected, publishSignedEvent, flushPendingMessages, markPeerMessagesRead],
  );

  const messagesByPeer = useMemo(() => {
    const grouped = new Map<string, DirectMessage[]>();
    for (const msg of messagesMap.values()) {
      const list = grouped.get(msg.peerPubkey) ?? [];
      list.push(msg);
      grouped.set(msg.peerPubkey, list);
    }
    for (const list of grouped.values()) {
      list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    }
    return grouped;
  }, [messagesMap]);

  const { unreadDmCountByPeer, unreadDmIds, totalUnreadDms } = useMemo(
    () => computeUnreadDmState(messagesByPeer, readState, activePeerPubkey),
    [messagesByPeer, readState, activePeerPubkey],
  );

  const conversations = useMemo<DmConversation[]>(() => {
    const list: DmConversation[] = [];
    for (const [peerPubkey, msgs] of messagesByPeer.entries()) {
      if (msgs.length === 0) continue;
      list.push({
        peerPubkey,
        lastMessage: msgs[msgs.length - 1],
        messageCount: msgs.length,
        unreadCount: unreadDmCountByPeer.get(peerPubkey) ?? 0,
      });
    }
    list.sort(
      (a, b) =>
        b.lastMessage.createdAt - a.lastMessage.createdAt ||
        a.peerPubkey.localeCompare(b.peerPubkey),
    );
    return list;
  }, [messagesByPeer, unreadDmCountByPeer]);

  const value = useMemo<MessagesContextValue>(
    () => ({
      conversations,
      messagesByPeer,
      loading,
      decrypting,
      nip44Supported,
      decryptError,
      unreadDmCountByPeer,
      unreadDmIds,
      totalUnreadDms,
      sendDirectMessage,
      markConversationRead,
      setActivePeerPubkey,
      retryDecrypt,
    }),
    [
      conversations,
      messagesByPeer,
      loading,
      decrypting,
      nip44Supported,
      decryptError,
      unreadDmCountByPeer,
      unreadDmIds,
      totalUnreadDms,
      sendDirectMessage,
      markConversationRead,
      setActivePeerPubkey,
      retryDecrypt,
    ],
  );

  return <MessagesContext.Provider value={value}>{children}</MessagesContext.Provider>;
}

export function useMessages(): MessagesContextValue {
  const ctx = useContext(MessagesContext);
  if (!ctx) throw new Error('useMessages must be used inside MessagesProvider');
  return ctx;
}
