import {
  normalizePubkey,
  type TradeAttestationRecordDTO,
  type TradeOrder,
  type TradeReceipt,
  type TradeReview,
} from '@scruple-talk/shared';

/**
 * Privacy-safe public record of a mutually verified completed trade.
 *
 * PRIVACY INVARIANT: Never contains grain amounts, satoshi totals, or txids.
 * Exposes ONLY trade/order identifiers, participant pubkeys, agreed market rate
 * (`satsPerXsl`), completion timestamp, and chain-verification status.
 */
export interface VerifiedTradeRecord {
  tradeId: string;
  orderId: string;
  pubkeys: [string, string];
  satsPerXsl: number;
  completedAt: number;
  chainVerified: boolean;
  chainConfirmations: number;
}

export interface TraderReviewEntry {
  review: TradeReview;
  verifiedTrade: boolean;
  chainVerified: boolean;
}

/**
 * Privacy-safe public trader reputation summary.
 *
 * PRIVACY INVARIANT: Strictly exposes counts, ratings, and signed reviews ONLY.
 * NEVER computes or exposes bought/sold totals or cumulative volume.
 */
export interface TraderStats {
  pubkey: string;
  verifiedTradesCount: number;
  chainVerifiedCount: number;
  positiveCount: number;
  neutralCount: number;
  negativeCount: number;
  positivePercent: number | null;
  openDisputesCount: number;
  reviewsReceived: TraderReviewEntry[];
}

/**
 * Privacy-safe public market ledger summary.
 *
 * PRIVACY INVARIANT: Exposes top-of-book rates, last verified trade rate, and
 * order/trade counts ONLY — zero volume figures.
 */
export interface MarketSummary {
  bestBidSatsPerXsl: number | null;
  bestAskSatsPerXsl: number | null;
  lastTradeSatsPerXsl: number | null;
  openOrdersCount: number;
  openBuyCount: number;
  openSellCount: number;
  verifiedTrades7dCount: number;
}

export type AttestationsLookup =
  | Readonly<Record<string, TradeAttestationRecordDTO>>
  | ReadonlyMap<string, TradeAttestationRecordDTO>;

const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;

function lookupAttestation(
  attestations: AttestationsLookup | undefined,
  tradeId: string,
): TradeAttestationRecordDTO | undefined {
  if (!attestations) return undefined;
  if (attestations instanceof Map) {
    return attestations.get(tradeId);
  }
  return (attestations as Readonly<Record<string, TradeAttestationRecordDTO>>)[tradeId];
}

function isNewerAddressable(
  candidate: { createdAt: number; id: string },
  existing: { createdAt: number; id: string },
): boolean {
  return (
    candidate.createdAt > existing.createdAt ||
    (candidate.createdAt === existing.createdAt && candidate.id > existing.id)
  );
}

/**
 * Deduplicate addressable `kind: 38384` receipts by `(tradeId, authorPubkey)`,
 * keeping the newest event per participant.
 */
function deduplicateReceiptsByTrade(
  receipts: Iterable<TradeReceipt>,
): Map<string, Map<string, TradeReceipt>> {
  const byTrade = new Map<string, Map<string, TradeReceipt>>();

  for (const receipt of receipts) {
    if (receipt.outcome !== 'completed') continue;
    const author = normalizePubkey(receipt.pubkey);
    const counterparty = normalizePubkey(receipt.counterpartyPubkey);
    if (!author || !counterparty || author === counterparty) continue;

    let authorsMap = byTrade.get(receipt.tradeId);
    if (!authorsMap) {
      authorsMap = new Map<string, TradeReceipt>();
      byTrade.set(receipt.tradeId, authorsMap);
    }
    const existing = authorsMap.get(author);
    if (!existing || isNewerAddressable(receipt, existing)) {
      authorsMap.set(author, receipt);
    }
  }

  return byTrade;
}

/**
 * Deduplicate addressable `kind: 38385` reviews/disputes by `(tradeId, authorPubkey)`,
 * keeping the newest event per reviewer.
 */
function deduplicateReviews(reviews: Iterable<TradeReview>): TradeReview[] {
  const latestByKey = new Map<string, TradeReview>();

  for (const review of reviews) {
    const author = normalizePubkey(review.pubkey);
    const target = normalizePubkey(review.targetPubkey);
    if (!author || !target || author === target) continue;

    const key = `${review.tradeId}\u0000${author}`;
    const existing = latestByKey.get(key);
    if (!existing || isNewerAddressable(review, existing)) {
      latestByKey.set(key, review);
    }
  }

  return Array.from(latestByKey.values());
}

/**
 * Build the public tape of mutually verified completed trades.
 *
 * A trade is **mutually verified** iff TWO distinct pubkeys `(A, B)` have both signed
 * `kind: 38384` receipts referencing the same `tradeId` AND referencing each other's
 * pubkey as `counterpartyPubkey`.
 *
 * Strictly privacy-safe: exposes NO amounts or txids.
 */
export function buildVerifiedTradesTape(
  receipts: Iterable<TradeReceipt>,
  attestations?: AttestationsLookup,
): VerifiedTradeRecord[] {
  const byTrade = deduplicateReceiptsByTrade(receipts);
  const verified: VerifiedTradeRecord[] = [];

  for (const [tradeId, authorsMap] of byTrade.entries()) {
    const authors = Array.from(authorsMap.keys()).sort();
    let matchedPair: [TradeReceipt, TradeReceipt] | null = null;

    for (let i = 0; i < authors.length && !matchedPair; i += 1) {
      const pubA = authors[i];
      const recA = authorsMap.get(pubA)!;
      const counterA = normalizePubkey(recA.counterpartyPubkey);
      if (!counterA || counterA === pubA) continue;

      const recB = authorsMap.get(counterA);
      if (!recB) continue;

      const counterB = normalizePubkey(recB.counterpartyPubkey);
      if (counterB === pubA) {
        matchedPair = [recA, recB];
      }
    }

    if (!matchedPair) continue;

    const [recA, recB] = matchedPair;
    const pubA = normalizePubkey(recA.pubkey)!;
    const pubB = normalizePubkey(recB.pubkey)!;
    const pubkeys: [string, string] = pubA < pubB ? [pubA, pubB] : [pubB, pubA];
    const newer = isNewerAddressable(recB, recA) ? recB : recA;
    const completedAt = Math.max(recA.createdAt, recB.createdAt);
    const att = lookupAttestation(attestations, tradeId);

    verified.push({
      tradeId,
      orderId: newer.orderId,
      pubkeys,
      satsPerXsl: newer.satsPerXsl,
      completedAt,
      chainVerified: Boolean(att?.verified),
      chainConfirmations: att?.confirmations ?? 0,
    });
  }

  verified.sort((a, b) => b.completedAt - a.completedAt || a.tradeId.localeCompare(b.tradeId));
  return verified;
}

/**
 * Compute privacy-safe public reputation statistics for a single trader pubkey.
 *
 * - `verifiedTradesCount` counts ONLY trades with mutual `kind: 38384` receipts from both parties.
 * - `chainVerifiedCount` counts mutually verified trades that also have a server chain attestation.
 * - `positiveCount` / `neutralCount` / `negativeCount` count ratings received from verified
 *   counterparties on mutually verified trades (preventing sybil rating inflation).
 * - `openDisputesCount` counts active `kindType === 'dispute'` events targeting this trader
 *   (so stalled trades where a counterparty refuses to sign a receipt remain visible).
 * - Strictly ZERO volume or amount totals!
 */
export function computeTraderStats(
  pubkey: string,
  receipts: Iterable<TradeReceipt>,
  reviews: Iterable<TradeReview>,
  attestations?: AttestationsLookup,
): TraderStats {
  const normPubkey = normalizePubkey(pubkey) ?? pubkey.trim().toLowerCase();
  const verifiedTape = buildVerifiedTradesTape(receipts, attestations);
  const verifiedByTradeId = new Map<string, VerifiedTradeRecord>();

  let verifiedTradesCount = 0;
  let chainVerifiedCount = 0;

  for (const record of verifiedTape) {
    verifiedByTradeId.set(record.tradeId, record);
    if (record.pubkeys[0] === normPubkey || record.pubkeys[1] === normPubkey) {
      verifiedTradesCount += 1;
      if (record.chainVerified) {
        chainVerifiedCount += 1;
      }
    }
  }

  const dedupedReviews = deduplicateReviews(reviews);
  let positiveCount = 0;
  let neutralCount = 0;
  let negativeCount = 0;
  let openDisputesCount = 0;
  const reviewsReceived: TraderReviewEntry[] = [];

  for (const review of dedupedReviews) {
    const target = normalizePubkey(review.targetPubkey);
    const author = normalizePubkey(review.pubkey);
    if (target !== normPubkey || !author || author === normPubkey) continue;

    const verifiedRecord = verifiedByTradeId.get(review.tradeId);
    const isVerifiedPair = Boolean(
      verifiedRecord &&
        ((verifiedRecord.pubkeys[0] === normPubkey && verifiedRecord.pubkeys[1] === author) ||
          (verifiedRecord.pubkeys[1] === normPubkey && verifiedRecord.pubkeys[0] === author)),
    );
    const chainVerified = isVerifiedPair ? Boolean(verifiedRecord?.chainVerified) : false;

    if (review.kindType === 'dispute') {
      openDisputesCount += 1;
    }

    if (isVerifiedPair) {
      if (review.rating === 'positive') {
        positiveCount += 1;
      } else if (review.rating === 'neutral') {
        neutralCount += 1;
      } else if (review.rating === 'negative') {
        negativeCount += 1;
      }
    }

    reviewsReceived.push({
      review,
      verifiedTrade: isVerifiedPair,
      chainVerified,
    });
  }

  reviewsReceived.sort(
    (a, b) => b.review.createdAt - a.review.createdAt || a.review.id.localeCompare(b.review.id),
  );

  const ratedTotal = positiveCount + neutralCount + negativeCount;
  const positivePercent = ratedTotal > 0 ? Math.round((positiveCount / ratedTotal) * 100) : null;

  return {
    pubkey: normPubkey,
    verifiedTradesCount,
    chainVerifiedCount,
    positiveCount,
    neutralCount,
    negativeCount,
    positivePercent,
    openDisputesCount,
    reviewsReceived,
  };
}

/**
 * Build a privacy-safe trader leaderboard ranked by verified trades count,
 * chain-verified count, and positive rating percentage (strictly NO volume!).
 */
export function buildTraderLeaderboard(
  receipts: Iterable<TradeReceipt>,
  reviews: Iterable<TradeReview>,
  attestations?: AttestationsLookup,
): TraderStats[] {
  const receiptList = Array.from(receipts);
  const reviewList = Array.from(reviews);
  const verifiedTape = buildVerifiedTradesTape(receiptList, attestations);

  const pubkeys = new Set<string>();
  for (const record of verifiedTape) {
    pubkeys.add(record.pubkeys[0]);
    pubkeys.add(record.pubkeys[1]);
  }
  for (const review of deduplicateReviews(reviewList)) {
    const target = normalizePubkey(review.targetPubkey);
    if (target) pubkeys.add(target);
  }

  const entries: TraderStats[] = [];
  for (const pk of pubkeys) {
    const stats = computeTraderStats(pk, receiptList, reviewList, attestations);
    if (stats.verifiedTradesCount > 0 || stats.reviewsReceived.length > 0) {
      entries.push(stats);
    }
  }

  entries.sort(
    (a, b) =>
      b.verifiedTradesCount - a.verifiedTradesCount ||
      b.chainVerifiedCount - a.chainVerifiedCount ||
      (b.positivePercent ?? -1) - (a.positivePercent ?? -1) ||
      b.positiveCount - a.positiveCount ||
      a.openDisputesCount - b.openDisputesCount ||
      a.pubkey.localeCompare(b.pubkey),
  );

  return entries;
}

/**
 * Compute privacy-safe market summary from open orderbook listings and public receipts.
 *
 * PRIVACY INVARIANT: Returns ONLY best bid/ask rates, last verified trade rate,
 * open order counts, and 7-day verified trade count — zero volume figures.
 */
export function computeMarketSummary(
  orders: Iterable<TradeOrder>,
  receipts: Iterable<TradeReceipt>,
  nowSec = Math.floor(Date.now() / 1000),
): MarketSummary {
  let bestBidSatsPerXsl: number | null = null;
  let bestAskSatsPerXsl: number | null = null;
  let openBuyCount = 0;
  let openSellCount = 0;

  for (const order of orders) {
    if (order.status !== 'open') continue;
    if (order.expiresAt !== null && order.expiresAt <= nowSec) continue;

    if (order.side === 'buy') {
      openBuyCount += 1;
      if (bestBidSatsPerXsl === null || order.satsPerXsl > bestBidSatsPerXsl) {
        bestBidSatsPerXsl = order.satsPerXsl;
      }
    } else {
      openSellCount += 1;
      if (bestAskSatsPerXsl === null || order.satsPerXsl < bestAskSatsPerXsl) {
        bestAskSatsPerXsl = order.satsPerXsl;
      }
    }
  }

  const verifiedTape = buildVerifiedTradesTape(receipts);
  const lastTradeSatsPerXsl = verifiedTape.length > 0 ? verifiedTape[0].satsPerXsl : null;
  const sevenDaysAgo = nowSec - SEVEN_DAYS_SECONDS;
  let verifiedTrades7dCount = 0;
  for (const record of verifiedTape) {
    if (record.completedAt >= sevenDaysAgo) {
      verifiedTrades7dCount += 1;
    }
  }

  return {
    bestBidSatsPerXsl,
    bestAskSatsPerXsl,
    lastTradeSatsPerXsl,
    openOrdersCount: openBuyCount + openSellCount,
    openBuyCount,
    openSellCount,
    verifiedTrades7dCount,
  };
}
