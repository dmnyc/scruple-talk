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
  buildTradeOrderTemplate,
  buildTradeReceiptTemplate,
  buildTradeReviewTemplate,
  NOSTR_KINDS,
  normalizePubkey,
  parseTradeOrderEvent,
  parseTradeReceiptEvent,
  parseTradeReviewEvent,
  type NostrEvent,
  type OrderStatus,
  type SimulateTradeTxRequest,
  type SimulateTradeTxResponse,
  type TradeAttestationRecordDTO,
  type TradeAttestRequest,
  type TradeAttestResponse,
  type TradeOrder,
  type TradeOrderInput,
  type TradeReceipt,
  type TradeReceiptInput,
  type TradeReview,
  type TradeReviewInput,
  type TradeStepPayload,
  type TradeVerifyTxResponse,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';
import {
  attestTradeTx as apiAttestTradeTx,
  fetchTradeAttestations as apiFetchTradeAttestations,
  simulateTradeTx as apiSimulateTradeTx,
  verifyTradeTx as apiVerifyTradeTx,
  type VerifyTradeTxOptions,
} from '../lib/api-client';
import { profilePool } from '../lib/profile-pool';
import {
  createTradeStepWraps,
  deriveActiveTrades,
  generateOrderId,
  NonTradeStepRumorKindError,
  unwrapTradeStepGiftWrap,
  type ActiveTrade,
  type DecryptedTradeStep,
} from '../lib/trade-crypto';
import {
  buildTraderLeaderboard,
  buildVerifiedTradesTape,
  computeMarketSummary,
  computeTraderStats,
  type MarketSummary,
  type TraderStats,
  type VerifiedTradeRecord,
} from '../lib/trade-reputation';
import { useAuth } from './AuthContext';
import { useRelay } from './RelayContext';

export type PublishOrderInput = Omit<TradeOrderInput, 'orderId'> & {
  orderId?: string;
};

export interface TradeContextValue {
  orders: TradeOrder[];
  openOrders: TradeOrder[];
  myOrders: TradeOrder[];
  ordersById: ReadonlyMap<string, TradeOrder>;
  ordersByKey: ReadonlyMap<string, TradeOrder>;
  receipts: TradeReceipt[];
  receiptsByTradeId: ReadonlyMap<string, TradeReceipt[]>;
  reviews: TradeReview[];
  reviewsByTradeId: ReadonlyMap<string, TradeReview[]>;
  attestations: Readonly<Record<string, TradeAttestationRecordDTO>>;
  activeTrades: ActiveTrade[];
  activeTradesById: ReadonlyMap<string, ActiveTrade>;
  actionNeededTrades: ActiveTrade[];
  actionNeededCount: number;
  verifiedTradesTape: VerifiedTradeRecord[];
  marketSummary: MarketSummary;
  traderLeaderboard: TraderStats[];
  loading: boolean;
  decrypting: boolean;
  nip44Supported: boolean;
  decryptError: string | null;
  getTraderStats: (targetPubkey: string) => TraderStats;
  getOrdersByPubkey: (targetPubkey: string) => TradeOrder[];
  publishOrder: (input: PublishOrderInput) => Promise<TradeOrder>;
  updateOrderStatus: (
    order: TradeOrder,
    status: OrderStatus,
    newMaxGrains?: number,
  ) => Promise<TradeOrder>;
  deleteOrder: (orderId: string) => Promise<void>;
  sendTradeStep: (
    recipientPubkey: string,
    payload: TradeStepPayload,
  ) => Promise<DecryptedTradeStep>;
  publishTradeReceipt: (input: TradeReceiptInput) => Promise<TradeReceipt>;
  publishTradeReview: (input: TradeReviewInput) => Promise<TradeReview>;
  verifyTradeTx: (
    txid: string,
    opts?: VerifyTradeTxOptions,
  ) => Promise<TradeVerifyTxResponse>;
  attestTradeTx: (req: TradeAttestRequest) => Promise<TradeAttestResponse>;
  simulateTradeTx: (req: SimulateTradeTxRequest) => Promise<SimulateTradeTxResponse>;
  refreshAttestations: (tradeIds?: readonly string[]) => Promise<void>;
  retryDecrypt: () => void;
}

const STEP_FLUSH_INTERVAL_MS = 60;
const ATTESTATION_FETCH_DEBOUNCE_MS = 120;

function isNewerAddressable(
  candidate: { createdAt: number; id: string },
  existing: { createdAt: number; id: string },
): boolean {
  return (
    candidate.createdAt > existing.createdAt ||
    (candidate.createdAt === existing.createdAt && candidate.id > existing.id)
  );
}

function orderAddrKey(pubkey: string, orderId: string): string {
  return `${pubkey}:${orderId}`;
}

function receiptAddrKey(pubkey: string, tradeId: string): string {
  return `${pubkey}:${tradeId}`;
}

function reviewAddrKey(pubkey: string, tradeId: string): string {
  return `${pubkey}:${tradeId}`;
}

function addressableCoord(kind: number, pubkey: string, dTag: string): string {
  return `${kind}:${pubkey}:${dTag}`;
}

function isDeletedByEventOrAddr(
  eventId: string,
  kind: number,
  authorPubkey: string,
  dTag: string,
  createdAt: number,
  deletedByEventId: ReadonlyMap<string, ReadonlySet<string>>,
  deletedAddrAt: ReadonlyMap<string, number>,
): boolean {
  if (deletedByEventId.get(eventId)?.has(authorPubkey)) {
    return true;
  }
  const addrDeletedAt = deletedAddrAt.get(addressableCoord(kind, authorPubkey, dTag));
  if (addrDeletedAt !== undefined && createdAt <= addrDeletedAt) {
    return true;
  }
  return false;
}

const TradeContext = createContext<TradeContextValue | null>(null);

export function TradeProvider({ children }: { children: ReactNode }): ReactElement {
  const { signer, pubkey } = useAuth();
  const { isWhitelistedConnected, subscribe, publishEvent, publishSignedEvent } = useRelay();

  // Public addressable event maps keyed by `${authorPubkey}:${dTag}`
  const [ordersMap, setOrdersMap] = useState<Map<string, TradeOrder>>(() => new Map());
  const [receiptsMap, setReceiptsMap] = useState<Map<string, TradeReceipt>>(() => new Map());
  const [reviewsMap, setReviewsMap] = useState<Map<string, TradeReview>>(() => new Map());
  const [deletedByEventId, setDeletedByEventId] = useState<Map<string, Set<string>>>(
    () => new Map(),
  );
  const [deletedAddrAt, setDeletedAddrAt] = useState<Map<string, number>>(() => new Map());

  // Private decrypted trade steps keyed by rumor id
  const [stepsMap, setStepsMap] = useState<Map<string, DecryptedTradeStep>>(() => new Map());
  const [attestations, setAttestations] = useState<Record<string, TradeAttestationRecordDTO>>(
    () => ({}),
  );

  const [publicLoading, setPublicLoading] = useState(false);
  const [stepsLoading, setStepsLoading] = useState(false);
  const [decrypting, setDecrypting] = useState(false);
  const [decryptError, setDecryptError] = useState<string | null>(null);

  // Refs for stable async access without stale closures
  const signerRef = useRef(signer);
  signerRef.current = signer;
  const pubkeyRef = useRef(pubkey);
  pubkeyRef.current = pubkey;
  const ordersMapRef = useRef(ordersMap);
  ordersMapRef.current = ordersMap;
  const stepsMapRef = useRef(stepsMap);
  stepsMapRef.current = stepsMap;

  // Batch queue for public events (flushed once per rAF or 16ms)
  const pendingPublicRef = useRef<NostrEvent[]>([]);
  const publicFlushHandleRef = useRef<
    { type: 'raf'; id: number } | { type: 'timeout'; id: ReturnType<typeof setTimeout> } | null
  >(null);

  // Sequential decryption queue for private kind:1059 -> kind:1410 wraps
  const sessionGenRef = useRef(0);
  const seenWrapIdsRef = useRef<Set<string>>(new Set());
  const failedWrapsRef = useRef<Map<string, NostrEvent>>(new Map());
  const wrapQueueRef = useRef<NostrEvent[]>([]);
  const processingWrapsRef = useRef(false);
  const pendingStepsRef = useRef<Map<string, DecryptedTradeStep>>(new Map());
  const stepFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Track which tradeIds have already been queried for attestations
  const fetchedAttestationIdsRef = useRef<Set<string>>(new Set());
  const attestationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const nip44Supported = Boolean(signer?.supportsNip44);

  const cancelPublicFlush = useCallback(() => {
    const handle = publicFlushHandleRef.current;
    if (!handle) return;
    publicFlushHandleRef.current = null;
    if (
      handle.type === 'raf' &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(handle.id);
    } else if (handle.type === 'timeout') {
      clearTimeout(handle.id);
    }
  }, []);

  const flushPendingPublicEvents = useCallback(() => {
    cancelPublicFlush();
    const batch = pendingPublicRef.current;
    if (batch.length === 0) return;
    pendingPublicRef.current = [];

    const parsedOrders: TradeOrder[] = [];
    const parsedReceipts: TradeReceipt[] = [];
    const parsedReviews: TradeReview[] = [];
    const eventDeletions: Array<{ pubkey: string; targetIds: string[] }> = [];
    const addrDeletions: Array<{ coord: string; createdAt: number }> = [];
    const pubkeysToHydrate = new Set<string>();

    for (const ev of batch) {
      if (ev.kind === NOSTR_KINDS.DELETION) {
        const author = normalizePubkey(ev.pubkey);
        if (!author) continue;

        const targetIds: string[] = [];
        for (const tag of ev.tags) {
          if (tag[0] === 'e' && typeof tag[1] === 'string' && tag[1].length > 0) {
            targetIds.push(tag[1]);
          } else if (tag[0] === 'a' && typeof tag[1] === 'string' && tag[1].length > 0) {
            // NIP-09 addressable deletion format: "<kind>:<pubkey>:<d-tag>"
            const parts = tag[1].split(':');
            if (parts.length >= 3) {
              const coordKind = Number.parseInt(parts[0], 10);
              const coordPubkey = normalizePubkey(parts[1]);
              const dTag = parts.slice(2).join(':');
              // Enforce strict author-only deletion
              if (Number.isSafeInteger(coordKind) && coordPubkey === author && dTag.length > 0) {
                addrDeletions.push({
                  coord: addressableCoord(coordKind, coordPubkey, dTag),
                  createdAt: ev.created_at,
                });
              }
            }
          }
        }
        if (targetIds.length > 0) {
          eventDeletions.push({ pubkey: author, targetIds });
        }
        continue;
      }

      if (ev.kind === NOSTR_KINDS.TRADE_ORDER) {
        const parsed = parseTradeOrderEvent(ev);
        if (parsed) {
          parsedOrders.push(parsed);
          pubkeysToHydrate.add(parsed.pubkey);
        }
      } else if (ev.kind === NOSTR_KINDS.TRADE_RECEIPT) {
        const parsed = parseTradeReceiptEvent(ev);
        if (parsed) {
          parsedReceipts.push(parsed);
          pubkeysToHydrate.add(parsed.pubkey);
          pubkeysToHydrate.add(parsed.counterpartyPubkey);
        }
      } else if (ev.kind === NOSTR_KINDS.TRADE_REVIEW) {
        const parsed = parseTradeReviewEvent(ev);
        if (parsed) {
          parsedReviews.push(parsed);
          pubkeysToHydrate.add(parsed.pubkey);
          pubkeysToHydrate.add(parsed.targetPubkey);
        }
      }
    }

    if (pubkeysToHydrate.size > 0) {
      profilePool.request(Array.from(pubkeysToHydrate));
    }

    if (parsedOrders.length > 0) {
      setOrdersMap((prev) => {
        let next: Map<string, TradeOrder> | null = null;
        for (const order of parsedOrders) {
          const key = orderAddrKey(order.pubkey, order.orderId);
          const current = next ?? prev;
          const existing = current.get(key);
          if (existing && !isNewerAddressable(order, existing)) continue;
          if (!next) next = new Map(prev);
          next.set(key, order);
        }
        if (next) {
          ordersMapRef.current = next;
          return next;
        }
        return prev;
      });
    }

    if (parsedReceipts.length > 0) {
      setReceiptsMap((prev) => {
        let next: Map<string, TradeReceipt> | null = null;
        for (const receipt of parsedReceipts) {
          const key = receiptAddrKey(receipt.pubkey, receipt.tradeId);
          const current = next ?? prev;
          const existing = current.get(key);
          if (existing && !isNewerAddressable(receipt, existing)) continue;
          if (!next) next = new Map(prev);
          next.set(key, receipt);
        }
        return next ?? prev;
      });
    }

    if (parsedReviews.length > 0) {
      setReviewsMap((prev) => {
        let next: Map<string, TradeReview> | null = null;
        for (const review of parsedReviews) {
          const key = reviewAddrKey(review.pubkey, review.tradeId);
          const current = next ?? prev;
          const existing = current.get(key);
          if (existing && !isNewerAddressable(review, existing)) continue;
          if (!next) next = new Map(prev);
          next.set(key, review);
        }
        return next ?? prev;
      });
    }

    if (eventDeletions.length > 0) {
      setDeletedByEventId((prev) => {
        let next: Map<string, Set<string>> | null = null;
        for (const del of eventDeletions) {
          for (const id of del.targetIds) {
            const current = next ?? prev;
            const existing = current.get(id);
            if (existing?.has(del.pubkey)) continue;
            if (!next) next = new Map(prev);
            const updated = new Set(existing ?? []);
            updated.add(del.pubkey);
            next.set(id, updated);
          }
        }
        return next ?? prev;
      });
    }

    if (addrDeletions.length > 0) {
      setDeletedAddrAt((prev) => {
        let next: Map<string, number> | null = null;
        for (const del of addrDeletions) {
          const current = next ?? prev;
          const existing = current.get(del.coord);
          if (existing !== undefined && existing >= del.createdAt) continue;
          if (!next) next = new Map(prev);
          next.set(del.coord, del.createdAt);
        }
        return next ?? prev;
      });
    }
  }, [cancelPublicFlush]);

  const schedulePublicFlush = useCallback(() => {
    if (publicFlushHandleRef.current !== null) return;
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const id = window.requestAnimationFrame(() => {
        publicFlushHandleRef.current = null;
        flushPendingPublicEvents();
      });
      publicFlushHandleRef.current = { type: 'raf', id };
    } else {
      const id = setTimeout(() => {
        publicFlushHandleRef.current = null;
        flushPendingPublicEvents();
      }, 16);
      publicFlushHandleRef.current = { type: 'timeout', id };
    }
  }, [flushPendingPublicEvents]);

  const ingestPublicEvent = useCallback(
    (event: NostrEvent) => {
      pendingPublicRef.current.push(event);
      schedulePublicFlush();
    },
    [schedulePublicFlush],
  );

  const ingestPublicEventImmediate = useCallback(
    (event: NostrEvent) => {
      pendingPublicRef.current.push(event);
      flushPendingPublicEvents();
    },
    [flushPendingPublicEvents],
  );

  // Flush decrypted private trade steps
  const flushPendingSteps = useCallback(() => {
    if (stepFlushTimerRef.current !== null) {
      clearTimeout(stepFlushTimerRef.current);
      stepFlushTimerRef.current = null;
    }
    if (pendingStepsRef.current.size === 0) return;

    const batch = pendingStepsRef.current;
    pendingStepsRef.current = new Map();

    const peersToHydrate = new Set<string>();
    for (const step of batch.values()) {
      peersToHydrate.add(step.peerPubkey);
      if (step.payload.type === 'offer_take') {
        peersToHydrate.add(step.payload.orderAuthorPubkey);
      }
    }
    if (peersToHydrate.size > 0) {
      profilePool.request(Array.from(peersToHydrate));
    }

    setStepsMap((prev) => {
      let next: Map<string, DecryptedTradeStep> | null = null;
      for (const [id, step] of batch.entries()) {
        if (prev.has(id)) continue;
        if (!next) next = new Map(prev);
        next.set(id, step);
      }
      if (next) {
        stepsMapRef.current = next;
        return next;
      }
      return prev;
    });
  }, []);

  const scheduleStepFlush = useCallback(() => {
    if (stepFlushTimerRef.current !== null) return;
    stepFlushTimerRef.current = setTimeout(() => {
      stepFlushTimerRef.current = null;
      flushPendingSteps();
    }, STEP_FLUSH_INTERVAL_MS);
  }, [flushPendingSteps]);

  const drainWrapQueue = useCallback(async () => {
    if (processingWrapsRef.current) return;
    processingWrapsRef.current = true;
    const gen = sessionGenRef.current;
    setDecrypting(true);

    try {
      while (wrapQueueRef.current.length > 0) {
        if (sessionGenRef.current !== gen) break;
        const currentSigner = signerRef.current;
        const currentPubkey = pubkeyRef.current;
        if (!currentSigner || !currentPubkey) break;

        if (!currentSigner.supportsNip44) {
          while (wrapQueueRef.current.length > 0) {
            const skipped = wrapQueueRef.current.shift();
            if (skipped) failedWrapsRef.current.set(skipped.id, skipped);
          }
          setDecryptError(
            'Your Nostr signer does not support NIP-44 decryption (required for private trade steps).',
          );
          break;
        }

        const wrap = wrapQueueRef.current.shift();
        if (!wrap) continue;

        try {
          const step = await unwrapTradeStepGiftWrap(currentSigner, currentPubkey, wrap);
          if (sessionGenRef.current !== gen) break;

          failedWrapsRef.current.delete(wrap.id);

          if (!stepsMapRef.current.has(step.id) && !pendingStepsRef.current.has(step.id)) {
            pendingStepsRef.current.set(step.id, step);
            scheduleStepFlush();
          }
        } catch (err) {
          if (sessionGenRef.current !== gen) break;
          // Cleanly ignore non-trade NIP-59 wraps (e.g. kind:14 regular DMs)
          if (err instanceof NonTradeStepRumorKindError) {
            failedWrapsRef.current.delete(wrap.id);
            continue;
          }
          failedWrapsRef.current.set(wrap.id, wrap);
          const msg =
            err instanceof Error
              ? err.message
              : 'Unable to decrypt one or more private trade steps.';
          setDecryptError(msg);
        }
      }
    } finally {
      if (sessionGenRef.current === gen) {
        flushPendingSteps();
        processingWrapsRef.current = false;
        setDecrypting(false);
      }
    }
  }, [flushPendingSteps, scheduleStepFlush]);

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
      wrapQueueRef.current.push(wrap);
    }
    void drainWrapQueue();
  }, [drainWrapQueue]);

  // Reset private trade step state immediately on sign-out or account switch
  useEffect(() => {
    sessionGenRef.current += 1;
    seenWrapIdsRef.current.clear();
    failedWrapsRef.current.clear();
    wrapQueueRef.current = [];
    processingWrapsRef.current = false;
    if (stepFlushTimerRef.current !== null) {
      clearTimeout(stepFlushTimerRef.current);
      stepFlushTimerRef.current = null;
    }
    pendingStepsRef.current.clear();

    setStepsMap(new Map());
    stepsMapRef.current = new Map();
    setStepsLoading(false);
    setDecrypting(false);
    setDecryptError(null);
  }, [pubkey]);

  // Cleanup pending timers on unmount
  useEffect(() => {
    return () => {
      cancelPublicFlush();
      if (stepFlushTimerRef.current !== null) {
        clearTimeout(stepFlushTimerRef.current);
        stepFlushTimerRef.current = null;
      }
      if (attestationTimerRef.current !== null) {
        clearTimeout(attestationTimerRef.current);
        attestationTimerRef.current = null;
      }
      pendingStepsRef.current.clear();
    };
  }, [cancelPublicFlush]);

  // 1. Public trade subscription: kinds [38383, 38384, 38385, 5]
  useEffect(() => {
    if (!isWhitelistedConnected) {
      setPublicLoading(false);
      return;
    }

    setPublicLoading(true);
    const unsub = subscribe(
      'trade-public',
      [
        {
          kinds: [
            NOSTR_KINDS.TRADE_ORDER,
            NOSTR_KINDS.TRADE_RECEIPT,
            NOSTR_KINDS.TRADE_REVIEW,
            NOSTR_KINDS.DELETION,
          ],
          limit: 500,
        },
      ],
      {
        onEvent: (ev) => {
          ingestPublicEvent(ev);
        },
        onEose: () => {
          flushPendingPublicEvents();
          setPublicLoading(false);
        },
        onClosed: () => {
          flushPendingPublicEvents();
          setPublicLoading(false);
        },
      },
    );

    return () => {
      unsub();
    };
  }, [isWhitelistedConnected, subscribe, ingestPublicEvent, flushPendingPublicEvents]);

  // 2. Private trade steps subscription: kinds [1059], '#p': [pubkey]
  useEffect(() => {
    if (!pubkey || !isWhitelistedConnected) {
      setStepsLoading(false);
      return;
    }

    const gen = sessionGenRef.current;
    setStepsLoading(true);

    const unsub = subscribe(
      'trade-steps',
      [{ kinds: [NOSTR_KINDS.GIFT_WRAP], '#p': [pubkey], limit: 200 }],
      {
        onEvent: (ev) => {
          if (sessionGenRef.current !== gen) return;
          if (ev.kind !== NOSTR_KINDS.GIFT_WRAP) return;
          if (seenWrapIdsRef.current.has(ev.id)) return;
          seenWrapIdsRef.current.add(ev.id);
          wrapQueueRef.current.push(ev);
          void drainWrapQueue();
        },
        onEose: () => {
          if (sessionGenRef.current === gen) {
            setStepsLoading(false);
          }
        },
        onClosed: () => {
          if (sessionGenRef.current === gen) {
            setStepsLoading(false);
          }
        },
      },
    );

    return () => {
      unsub();
    };
  }, [pubkey, isWhitelistedConnected, subscribe, drainWrapQueue]);

  // Active (non-deleted) public collections
  const ordersByKey = useMemo(() => {
    const map = new Map<string, TradeOrder>();
    for (const [key, order] of ordersMap.entries()) {
      if (
        isDeletedByEventOrAddr(
          order.id,
          NOSTR_KINDS.TRADE_ORDER,
          order.pubkey,
          order.orderId,
          order.createdAt,
          deletedByEventId,
          deletedAddrAt,
        )
      ) {
        continue;
      }
      map.set(key, order);
    }
    return map;
  }, [ordersMap, deletedByEventId, deletedAddrAt]);

  const orders = useMemo(() => {
    const list = Array.from(ordersByKey.values());
    list.sort((a, b) => b.createdAt - a.createdAt || a.orderId.localeCompare(b.orderId));
    return list;
  }, [ordersByKey]);

  const ordersById = useMemo(() => {
    const map = new Map<string, TradeOrder>();
    for (const order of orders) {
      if (!map.has(order.orderId)) {
        map.set(order.orderId, order);
      }
    }
    return map;
  }, [orders]);

  const openOrders = useMemo(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    return orders.filter(
      (order) =>
        order.status === 'open' && (order.expiresAt === null || order.expiresAt > nowSec),
    );
  }, [orders]);

  const myOrders = useMemo(() => {
    if (!pubkey) return [];
    return orders.filter((order) => order.pubkey === pubkey);
  }, [orders, pubkey]);

  const receipts = useMemo(() => {
    const list: TradeReceipt[] = [];
    for (const receipt of receiptsMap.values()) {
      if (
        isDeletedByEventOrAddr(
          receipt.id,
          NOSTR_KINDS.TRADE_RECEIPT,
          receipt.pubkey,
          receipt.tradeId,
          receipt.createdAt,
          deletedByEventId,
          deletedAddrAt,
        )
      ) {
        continue;
      }
      list.push(receipt);
    }
    list.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return list;
  }, [receiptsMap, deletedByEventId, deletedAddrAt]);

  const receiptsByTradeId = useMemo(() => {
    const map = new Map<string, TradeReceipt[]>();
    for (const receipt of receipts) {
      const list = map.get(receipt.tradeId) ?? [];
      list.push(receipt);
      map.set(receipt.tradeId, list);
    }
    return map;
  }, [receipts]);

  const reviews = useMemo(() => {
    const list: TradeReview[] = [];
    for (const review of reviewsMap.values()) {
      if (
        isDeletedByEventOrAddr(
          review.id,
          NOSTR_KINDS.TRADE_REVIEW,
          review.pubkey,
          review.tradeId,
          review.createdAt,
          deletedByEventId,
          deletedAddrAt,
        )
      ) {
        continue;
      }
      list.push(review);
    }
    list.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return list;
  }, [reviewsMap, deletedByEventId, deletedAddrAt]);

  const reviewsByTradeId = useMemo(() => {
    const map = new Map<string, TradeReview[]>();
    for (const review of reviews) {
      const list = map.get(review.tradeId) ?? [];
      list.push(review);
      map.set(review.tradeId, list);
    }
    return map;
  }, [reviews]);

  // Derive private active trades for the signed-in user
  const activeTrades = useMemo(() => {
    if (!pubkey) return [];
    // Combine ordersByKey (maker-scoped) and ordersById for lookup fidelity
    const lookup = new Map<string, TradeOrder>(ordersById);
    for (const [key, order] of ordersByKey.entries()) {
      lookup.set(key, order);
    }
    return deriveActiveTrades(
      stepsMap.values(),
      pubkey,
      lookup,
      receiptsByTradeId,
      reviewsByTradeId,
      attestations,
    );
  }, [pubkey, stepsMap, ordersById, ordersByKey, receiptsByTradeId, reviewsByTradeId, attestations]);

  const activeTradesById = useMemo(() => {
    const map = new Map<string, ActiveTrade>();
    for (const trade of activeTrades) {
      map.set(trade.tradeId, trade);
    }
    return map;
  }, [activeTrades]);

  const actionNeededTrades = useMemo(
    () => activeTrades.filter((trade) => trade.needsMyAction),
    [activeTrades],
  );

  const actionNeededCount = actionNeededTrades.length;

  // All known tradeIds (from public receipts and private active trades) for batch attestation fetch
  const allKnownTradeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const tradeId of receiptsByTradeId.keys()) {
      ids.add(tradeId);
    }
    for (const trade of activeTrades) {
      ids.add(trade.tradeId);
    }
    return Array.from(ids).sort();
  }, [receiptsByTradeId, activeTrades]);

  const allKnownTradeIdsRef = useRef<string[]>(allKnownTradeIds);
  allKnownTradeIdsRef.current = allKnownTradeIds;

  const refreshAttestations = useCallback(async (tradeIds?: readonly string[]) => {
    const idsToFetch = tradeIds ? Array.from(tradeIds) : allKnownTradeIdsRef.current;
    if (idsToFetch.length === 0) return;

    try {
      const res = await apiFetchTradeAttestations(idsToFetch);
      for (const id of idsToFetch) {
        fetchedAttestationIdsRef.current.add(id);
      }
      if (res.attestations && Object.keys(res.attestations).length > 0) {
        setAttestations((prev) => ({
          ...prev,
          ...res.attestations,
        }));
      }
    } catch {
      // Swallow gracefully in offline / unit-test environments
    }
  }, []);

  // Automatically batch-fetch attestations for newly seen tradeIds
  useEffect(() => {
    if (allKnownTradeIds.length === 0) return;
    const unfetched = allKnownTradeIds.filter((id) => !fetchedAttestationIdsRef.current.has(id));
    if (unfetched.length === 0) return;

    if (attestationTimerRef.current !== null) {
      clearTimeout(attestationTimerRef.current);
    }
    attestationTimerRef.current = setTimeout(() => {
      attestationTimerRef.current = null;
      const pendingIds = allKnownTradeIdsRef.current.filter(
        (id) => !fetchedAttestationIdsRef.current.has(id),
      );
      if (pendingIds.length > 0) {
        void refreshAttestations(pendingIds);
      }
    }, ATTESTATION_FETCH_DEBOUNCE_MS);
  }, [allKnownTradeIds, refreshAttestations]);

  // Privacy-safe public market & reputation derivations (ZERO volume figures!)
  const verifiedTradesTape = useMemo(
    () => buildVerifiedTradesTape(receipts, attestations),
    [receipts, attestations],
  );

  const marketSummary = useMemo(
    () => computeMarketSummary(orders, receipts),
    [orders, receipts],
  );

  const traderLeaderboard = useMemo(
    () => buildTraderLeaderboard(receipts, reviews, attestations),
    [receipts, reviews, attestations],
  );

  const traderStatsCache = useMemo(() => {
    const cache = new Map<string, TraderStats>();
    for (const entry of traderLeaderboard) {
      cache.set(entry.pubkey, entry);
    }
    return cache;
  }, [traderLeaderboard]);

  const getTraderStats = useCallback(
    (targetPubkey: string): TraderStats => {
      const norm = normalizePubkey(targetPubkey) ?? targetPubkey.trim().toLowerCase();
      const cached = traderStatsCache.get(norm);
      if (cached) return cached;
      const computed = computeTraderStats(norm, receipts, reviews, attestations);
      traderStatsCache.set(norm, computed);
      return computed;
    },
    [traderStatsCache, receipts, reviews, attestations],
  );

  const getOrdersByPubkey = useCallback(
    (targetPubkey: string): TradeOrder[] => {
      const norm = normalizePubkey(targetPubkey) ?? targetPubkey.trim().toLowerCase();
      return orders.filter((order) => order.pubkey === norm);
    },
    [orders],
  );

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  const publishOrder = useCallback(
    async (input: PublishOrderInput): Promise<TradeOrder> => {
      const orderId = input.orderId?.trim() || generateOrderId();
      const template = buildTradeOrderTemplate({
        ...input,
        orderId,
      });
      const signed = await publishEvent(template);
      ingestPublicEventImmediate(signed);
      const parsed = parseTradeOrderEvent(signed);
      if (!parsed) {
        throw new Error('Published trade order could not be parsed.');
      }
      return parsed;
    },
    [publishEvent, ingestPublicEventImmediate],
  );

  const updateOrderStatus = useCallback(
    async (
      order: TradeOrder,
      status: OrderStatus,
      newMaxGrains?: number,
    ): Promise<TradeOrder> => {
      const nextMaxGrains = newMaxGrains ?? order.maxGrains;
      const nextMinGrains = Math.min(order.minGrains, nextMaxGrains);
      const template = buildTradeOrderTemplate({
        orderId: order.orderId,
        side: order.side,
        status,
        minGrains: nextMinGrains,
        maxGrains: nextMaxGrains,
        satsPerXsl: order.satsPerXsl,
        btcRails: order.btcRails,
        xslRails: order.xslRails,
        expiresAt: order.expiresAt,
        notes: order.notes,
      });
      const signed = await publishEvent(template);
      ingestPublicEventImmediate(signed);
      const parsed = parseTradeOrderEvent(signed);
      if (!parsed) {
        throw new Error('Updated trade order could not be parsed.');
      }
      return parsed;
    },
    [publishEvent, ingestPublicEventImmediate],
  );

  const deleteOrder = useCallback(
    async (orderId: string): Promise<void> => {
      const currentPubkey = pubkeyRef.current;
      if (!currentPubkey) {
        throw new Error('Sign in before deleting an order.');
      }
      const trimmedId = orderId.trim();
      const existing = ordersMapRef.current.get(orderAddrKey(currentPubkey, trimmedId));
      if (!existing) {
        throw new Error('Order not found or not owned by the active account.');
      }

      const template: UnsignedEventTemplate = {
        kind: NOSTR_KINDS.DELETION,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['-'],
          ['e', existing.id],
          ['a', addressableCoord(NOSTR_KINDS.TRADE_ORDER, currentPubkey, trimmedId)],
          ['k', String(NOSTR_KINDS.TRADE_ORDER)],
        ],
        content: '',
      };

      const signed = await publishEvent(template);
      ingestPublicEventImmediate(signed);
    },
    [publishEvent, ingestPublicEventImmediate],
  );

  const sendTradeStep = useCallback(
    async (
      recipientPubkey: string,
      payload: TradeStepPayload,
    ): Promise<DecryptedTradeStep> => {
      const gen = sessionGenRef.current;
      const currentSigner = signerRef.current;
      const currentPubkey = pubkeyRef.current;
      if (!currentSigner || !currentPubkey) {
        throw new Error('Sign in before sending trade steps.');
      }
      if (!isWhitelistedConnected) {
        throw new Error('Connect to the exclusive relay before sending trade steps.');
      }
      if (!currentSigner.supportsNip44) {
        throw new Error(
          'Your Nostr signer does not support NIP-44 encryption (required for private trade steps).',
        );
      }

      const normRecipient = normalizePubkey(recipientPubkey);
      if (!normRecipient) {
        throw new Error('Invalid recipient public key.');
      }

      const bundle = await createTradeStepWraps(
        currentSigner,
        currentPubkey,
        normRecipient,
        payload,
      );

      if (sessionGenRef.current !== gen) {
        throw new Error('Active session changed while preparing private trade step.');
      }

      // Mark our own wrap IDs as seen BEFORE publishing so self-copy echo does not re-decrypt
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

      if (sessionGenRef.current !== gen) {
        return bundle.step;
      }

      pendingStepsRef.current.set(bundle.step.id, bundle.step);
      flushPendingSteps();

      return bundle.step;
    },
    [isWhitelistedConnected, publishSignedEvent, flushPendingSteps],
  );

  const publishTradeReceipt = useCallback(
    async (input: TradeReceiptInput): Promise<TradeReceipt> => {
      // buildTradeReceiptTemplate strictly enforces privacy: NO grains/amount/txid tags
      const template = buildTradeReceiptTemplate(input);
      const signed = await publishEvent(template);
      ingestPublicEventImmediate(signed);
      const parsed = parseTradeReceiptEvent(signed);
      if (!parsed) {
        throw new Error('Published trade receipt could not be parsed.');
      }
      return parsed;
    },
    [publishEvent, ingestPublicEventImmediate],
  );

  const publishTradeReview = useCallback(
    async (input: TradeReviewInput): Promise<TradeReview> => {
      const template = buildTradeReviewTemplate(input);
      const signed = await publishEvent(template);
      ingestPublicEventImmediate(signed);
      const parsed = parseTradeReviewEvent(signed);
      if (!parsed) {
        throw new Error('Published trade review could not be parsed.');
      }
      return parsed;
    },
    [publishEvent, ingestPublicEventImmediate],
  );

  const verifyTradeTx = useCallback(
    (txid: string, opts?: VerifyTradeTxOptions): Promise<TradeVerifyTxResponse> => {
      return apiVerifyTradeTx(txid, opts);
    },
    [],
  );

  const attestTradeTx = useCallback(
    async (req: TradeAttestRequest): Promise<TradeAttestResponse> => {
      const res = await apiAttestTradeTx(req);
      if (res.verified) {
        const tradeId = res.tradeId || req.tradeId.trim();
        fetchedAttestationIdsRef.current.add(tradeId);
        setAttestations((prev) => ({
          ...prev,
          [tradeId]: {
            verified: true,
            confirmations: res.confirmations,
            verifiedAt: res.verifiedAt,
          },
        }));
      }
      return res;
    },
    [],
  );

  const simulateTradeTx = useCallback(
    (req: SimulateTradeTxRequest): Promise<SimulateTradeTxResponse> => {
      return apiSimulateTradeTx(req);
    },
    [],
  );

  const loading = publicLoading || stepsLoading;

  const value = useMemo<TradeContextValue>(
    () => ({
      orders,
      openOrders,
      myOrders,
      ordersById,
      ordersByKey,
      receipts,
      receiptsByTradeId,
      reviews,
      reviewsByTradeId,
      attestations,
      activeTrades,
      activeTradesById,
      actionNeededTrades,
      actionNeededCount,
      verifiedTradesTape,
      marketSummary,
      traderLeaderboard,
      loading,
      decrypting,
      nip44Supported,
      decryptError,
      getTraderStats,
      getOrdersByPubkey,
      publishOrder,
      updateOrderStatus,
      deleteOrder,
      sendTradeStep,
      publishTradeReceipt,
      publishTradeReview,
      verifyTradeTx,
      attestTradeTx,
      simulateTradeTx,
      refreshAttestations,
      retryDecrypt,
    }),
    [
      orders,
      openOrders,
      myOrders,
      ordersById,
      ordersByKey,
      receipts,
      receiptsByTradeId,
      reviews,
      reviewsByTradeId,
      attestations,
      activeTrades,
      activeTradesById,
      actionNeededTrades,
      actionNeededCount,
      verifiedTradesTape,
      marketSummary,
      traderLeaderboard,
      loading,
      decrypting,
      nip44Supported,
      decryptError,
      getTraderStats,
      getOrdersByPubkey,
      publishOrder,
      updateOrderStatus,
      deleteOrder,
      sendTradeStep,
      publishTradeReceipt,
      publishTradeReview,
      verifyTradeTx,
      attestTradeTx,
      simulateTradeTx,
      refreshAttestations,
      retryDecrypt,
    ],
  );

  return <TradeContext.Provider value={value}>{children}</TradeContext.Provider>;
}

export function useOptionalTrade(): TradeContextValue | null {
  return useContext(TradeContext);
}

export function useTrade(): TradeContextValue {
  const ctx = useContext(TradeContext);
  if (!ctx) throw new Error('useTrade must be used inside TradeProvider');
  return ctx;
}
