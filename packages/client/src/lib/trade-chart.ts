import {
  calcSatsTotal,
  GRAINS_PER_XSL,
  type OrderSide,
  type TradeOrder,
} from '@scruple-talk/shared';
import type { VerifiedTradeRecord } from './trade-reputation';

export type ChartTimeframe = '24h' | '7d' | '30d' | '90d' | 'all';
export type PriceChartMode = 'line' | 'ohlc';
export type DepthUnit = 'xsl' | 'sats';
export type MarketChartLayout = 'split' | 'price' | 'depth';

export interface ChartTimeframeOption {
  id: ChartTimeframe;
  label: string;
  windowSeconds: number | null;
}

export const CHART_TIMEFRAMES: readonly ChartTimeframeOption[] = [
  { id: '24h', label: '24H', windowSeconds: 24 * 60 * 60 },
  { id: '7d', label: '7D', windowSeconds: 7 * 24 * 60 * 60 },
  { id: '30d', label: '30D', windowSeconds: 30 * 24 * 60 * 60 },
  { id: '90d', label: '90D', windowSeconds: 90 * 24 * 60 * 60 },
  { id: 'all', label: 'ALL', windowSeconds: null },
] as const;

const HOUR_SEC = 60 * 60;
const DAY_SEC = 24 * HOUR_SEC;

/**
 * Privacy-safe historical trade point derived from a mutually verified `kind: 38384` receipt.
 * PRIVACY INVARIANT: Strictly omits grain amounts, satoshi totals, and txids.
 */
export interface PriceHistoryPoint {
  tradeId: string;
  orderId: string;
  satsPerXsl: number;
  completedAt: number;
  chainVerified: boolean;
  chainConfirmations: number;
}

/**
 * Privacy-safe OHLC bucket of mutually verified trades.
 * PRIVACY INVARIANT: Tracks execution count (`tradeCount`) ONLY — never volume.
 */
export interface PriceCandle {
  bucketStart: number;
  bucketEnd: number;
  open: number;
  high: number;
  low: number;
  close: number;
  tradeCount: number;
  chainVerifiedCount: number;
}

export interface PriceHistoryStats {
  firstRate: number | null;
  lastRate: number | null;
  changeSats: number | null;
  changePercent: number | null;
  highRate: number | null;
  lowRate: number | null;
  tradeCount: number;
  chainVerifiedCount: number;
  minTimestamp: number | null;
  maxTimestamp: number | null;
}

export interface PriceHistorySeries {
  timeframe: ChartTimeframe;
  bucketSeconds: number;
  points: PriceHistoryPoint[];
  candles: PriceCandle[];
  stats: PriceHistoryStats;
  maxCandleTradeCount: number;
}

export interface DepthLevel {
  side: OrderSide;
  priceSats: number;
  levelGrains: number;
  levelSats: number;
  orderCount: number;
  cumulativeGrains: number;
  cumulativeSats: number;
  distanceFromMidPercent: number | null;
}

export interface OrderbookDepthData {
  /** Bid levels sorted ascending by price (left-to-right for charting; cumulative decreases toward bestBid). */
  bids: DepthLevel[];
  /** Ask levels sorted ascending by price (left-to-right for charting; cumulative increases away from bestAsk). */
  asks: DepthLevel[];
  bestBid: number | null;
  bestAsk: number | null;
  midPrice: number | null;
  spreadSats: number | null;
  spreadPercent: number | null;
  crossed: boolean;
  totalBidGrains: number;
  totalAskGrains: number;
  totalBidSats: number;
  totalAskSats: number;
  bidOrderCount: number;
  askOrderCount: number;
  maxCumulativeGrains: number;
  maxCumulativeSats: number;
}

function selectBucketSeconds(timeframe: ChartTimeframe, spanSeconds: number): number {
  switch (timeframe) {
    case '24h':
      return HOUR_SEC;
    case '7d':
      return 6 * HOUR_SEC;
    case '30d':
      return DAY_SEC;
    case '90d':
      return 3 * DAY_SEC;
    case 'all': {
      if (spanSeconds <= 2 * DAY_SEC) return HOUR_SEC;
      if (spanSeconds <= 14 * DAY_SEC) return 6 * HOUR_SEC;
      if (spanSeconds <= 60 * DAY_SEC) return DAY_SEC;
      if (spanSeconds <= 240 * DAY_SEC) return 3 * DAY_SEC;
      return 7 * DAY_SEC;
    }
  }
}

/**
 * Build chronological price history points, OHLC candles, and summary stats from
 * mutually verified trade receipts.
 *
 * Strictly privacy-safe: uses only execution rate (`satsPerXsl`), timestamp, and count.
 */
export function buildPriceHistory(
  trades: readonly VerifiedTradeRecord[],
  timeframe: ChartTimeframe = 'all',
  nowSec = Math.floor(Date.now() / 1000),
): PriceHistorySeries {
  const option = CHART_TIMEFRAMES.find((t) => t.id === timeframe) ?? CHART_TIMEFRAMES[4];
  const cutoff = option.windowSeconds !== null ? nowSec - option.windowSeconds : null;

  const points: PriceHistoryPoint[] = [];
  for (const t of trades) {
    if (!Number.isFinite(t.satsPerXsl) || t.satsPerXsl <= 0) continue;
    if (!Number.isFinite(t.completedAt) || t.completedAt <= 0) continue;
    if (cutoff !== null && t.completedAt < cutoff) continue;
    points.push({
      tradeId: t.tradeId,
      orderId: t.orderId,
      satsPerXsl: t.satsPerXsl,
      completedAt: t.completedAt,
      chainVerified: t.chainVerified,
      chainConfirmations: t.chainConfirmations,
    });
  }

  // Chronological ascending order; tie-break deterministically by tradeId
  points.sort((a, b) => a.completedAt - b.completedAt || a.tradeId.localeCompare(b.tradeId));

  if (points.length === 0) {
    return {
      timeframe,
      bucketSeconds: selectBucketSeconds(timeframe, 0),
      points: [],
      candles: [],
      stats: {
        firstRate: null,
        lastRate: null,
        changeSats: null,
        changePercent: null,
        highRate: null,
        lowRate: null,
        tradeCount: 0,
        chainVerifiedCount: 0,
        minTimestamp: null,
        maxTimestamp: null,
      },
      maxCandleTradeCount: 0,
    };
  }

  const minTimestamp = points[0].completedAt;
  const maxTimestamp = points[points.length - 1].completedAt;
  const spanSeconds = Math.max(0, maxTimestamp - minTimestamp);
  const bucketSeconds = selectBucketSeconds(timeframe, spanSeconds);

  let highRate = -Infinity;
  let lowRate = Infinity;
  let chainVerifiedCount = 0;

  const candleMap = new Map<number, PriceCandle>();

  for (const pt of points) {
    if (pt.satsPerXsl > highRate) highRate = pt.satsPerXsl;
    if (pt.satsPerXsl < lowRate) lowRate = pt.satsPerXsl;
    if (pt.chainVerified) chainVerifiedCount += 1;

    const bucketStart = Math.floor(pt.completedAt / bucketSeconds) * bucketSeconds;
    const existing = candleMap.get(bucketStart);
    if (!existing) {
      candleMap.set(bucketStart, {
        bucketStart,
        bucketEnd: bucketStart + bucketSeconds,
        open: pt.satsPerXsl,
        high: pt.satsPerXsl,
        low: pt.satsPerXsl,
        close: pt.satsPerXsl,
        tradeCount: 1,
        chainVerifiedCount: pt.chainVerified ? 1 : 0,
      });
    } else {
      if (pt.satsPerXsl > existing.high) existing.high = pt.satsPerXsl;
      if (pt.satsPerXsl < existing.low) existing.low = pt.satsPerXsl;
      existing.close = pt.satsPerXsl;
      existing.tradeCount += 1;
      if (pt.chainVerified) existing.chainVerifiedCount += 1;
    }
  }

  const candles = Array.from(candleMap.values()).sort((a, b) => a.bucketStart - b.bucketStart);
  let maxCandleTradeCount = 0;
  for (const c of candles) {
    if (c.tradeCount > maxCandleTradeCount) maxCandleTradeCount = c.tradeCount;
  }

  const firstRate = points[0].satsPerXsl;
  const lastRate = points[points.length - 1].satsPerXsl;
  const changeSats = lastRate - firstRate;
  const changePercent = firstRate > 0 ? (changeSats / firstRate) * 100 : null;

  return {
    timeframe,
    bucketSeconds,
    points,
    candles,
    stats: {
      firstRate,
      lastRate,
      changeSats,
      changePercent,
      highRate,
      lowRate,
      tradeCount: points.length,
      chainVerifiedCount,
      minTimestamp,
      maxTimestamp,
    },
    maxCandleTradeCount,
  };
}

/**
 * Aggregate live open `kind: 38383` orders into cumulative bid & ask depth curves.
 * Uses each open order's published `maxGrains` liquidity and `satsPerXsl` rate.
 */
export function buildOrderbookDepth(orders: readonly TradeOrder[]): OrderbookDepthData {
  const bidMap = new Map<number, { grains: number; sats: number; count: number }>();
  const askMap = new Map<number, { grains: number; sats: number; count: number }>();

  let bidOrderCount = 0;
  let askOrderCount = 0;

  for (const order of orders) {
    if (order.status !== 'open') continue;
    if (!Number.isFinite(order.satsPerXsl) || order.satsPerXsl <= 0) continue;
    if (!Number.isFinite(order.maxGrains) || order.maxGrains <= 0) continue;

    const grains = Math.round(order.maxGrains);
    const sats = calcSatsTotal(grains, order.satsPerXsl);
    const targetMap = order.side === 'buy' ? bidMap : askMap;

    if (order.side === 'buy') bidOrderCount += 1;
    else askOrderCount += 1;

    const existing = targetMap.get(order.satsPerXsl);
    if (existing) {
      existing.grains += grains;
      existing.sats += sats;
      existing.count += 1;
    } else {
      targetMap.set(order.satsPerXsl, { grains, sats, count: 1 });
    }
  }

  // Bids: accumulate from highest bid downward, then reverse to ascending price for left-to-right plot
  const bidPricesDesc = Array.from(bidMap.keys()).sort((a, b) => b - a);
  const bidsDesc: DepthLevel[] = [];
  let cumBidGrains = 0;
  let cumBidSats = 0;
  for (const priceSats of bidPricesDesc) {
    const agg = bidMap.get(priceSats)!;
    cumBidGrains += agg.grains;
    cumBidSats += agg.sats;
    bidsDesc.push({
      side: 'buy',
      priceSats,
      levelGrains: agg.grains,
      levelSats: agg.sats,
      orderCount: agg.count,
      cumulativeGrains: cumBidGrains,
      cumulativeSats: cumBidSats,
      distanceFromMidPercent: null,
    });
  }
  const bids = bidsDesc.reverse();

  // Asks: accumulate from lowest ask upward (already ascending price for left-to-right plot)
  const askPricesAsc = Array.from(askMap.keys()).sort((a, b) => a - b);
  const asks: DepthLevel[] = [];
  let cumAskGrains = 0;
  let cumAskSats = 0;
  for (const priceSats of askPricesAsc) {
    const agg = askMap.get(priceSats)!;
    cumAskGrains += agg.grains;
    cumAskSats += agg.sats;
    asks.push({
      side: 'sell',
      priceSats,
      levelGrains: agg.grains,
      levelSats: agg.sats,
      orderCount: agg.count,
      cumulativeGrains: cumAskGrains,
      cumulativeSats: cumAskSats,
      distanceFromMidPercent: null,
    });
  }

  const bestBid = bidPricesDesc.length > 0 ? bidPricesDesc[0] : null;
  const bestAsk = askPricesAsc.length > 0 ? askPricesAsc[0] : null;
  const midPrice =
    bestBid !== null && bestAsk !== null
      ? (bestBid + bestAsk) / 2
      : (bestBid ?? bestAsk ?? null);
  const spreadSats = bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null;
  const spreadPercent =
    midPrice !== null && midPrice > 0 && spreadSats !== null
      ? (spreadSats / midPrice) * 100
      : null;
  const crossed = bestBid !== null && bestAsk !== null && bestBid >= bestAsk;

  if (midPrice !== null && midPrice > 0) {
    for (const lvl of bids) {
      lvl.distanceFromMidPercent = ((lvl.priceSats - midPrice) / midPrice) * 100;
    }
    for (const lvl of asks) {
      lvl.distanceFromMidPercent = ((lvl.priceSats - midPrice) / midPrice) * 100;
    }
  }

  return {
    bids,
    asks,
    bestBid,
    bestAsk,
    midPrice,
    spreadSats,
    spreadPercent,
    crossed,
    totalBidGrains: cumBidGrains,
    totalAskGrains: cumAskGrains,
    totalBidSats: cumBidSats,
    totalAskSats: cumAskSats,
    bidOrderCount,
    askOrderCount,
    maxCumulativeGrains: Math.max(cumBidGrains, cumAskGrains),
    maxCumulativeSats: Math.max(cumBidSats, cumAskSats),
  };
}

/**
 * Compute evenly spaced, human-readable axis ticks for a numeric range.
 */
export function computeAxisTicks(min: number, max: number, count = 4): number[] {
  const safeCount = Math.max(2, Math.floor(count));
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (max <= min) {
    return [min];
  }
  const step = (max - min) / (safeCount - 1);
  const ticks: number[] = [];
  for (let i = 0; i < safeCount; i += 1) {
    ticks.push(min + step * i);
  }
  return ticks;
}

/**
 * Format compact numeric labels for chart axes (e.g. `1,250`, `14.5k`, `2.1M`).
 */
export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(abs >= 10_000_000_000 ? 1 : 2).replace(/\.?0+$/, '')}B`;
  }
  if (abs >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(abs >= 10_000_000 ? 1 : 2).replace(/\.?0+$/, '')}M`;
  }
  if (abs >= 10_000) {
    return `${(value / 1_000).toFixed(abs >= 100_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  }
  if (abs >= 100) {
    return Math.round(value).toLocaleString('en-US');
  }
  if (abs >= 1) {
    return value.toFixed(abs >= 10 ? 1 : 2).replace(/\.?0+$/, '');
  }
  if (abs === 0) return '0';
  return value.toFixed(3).replace(/\.?0+$/, '');
}

/**
 * Format compact Scruple (`℈`) quantity from integer grains for depth chart axes.
 */
export function formatCompactXslFromGrains(grains: number): string {
  if (!Number.isFinite(grains) || grains <= 0) return '0';
  const xsl = grains / Number(GRAINS_PER_XSL);
  return formatCompactNumber(xsl);
}

/**
 * Format signed percentage deltas (e.g. `+4.25%`, `-1.80%`, `0.00%`).
 */
export function formatSignedPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const rounded = Math.abs(value) < 0.005 ? 0 : value;
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toFixed(2)}%`;
}

/**
 * Format concise timestamp labels for the Price History X-axis.
 */
export function formatChartTimeLabel(unixSeconds: number, spanSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  if (spanSeconds <= 36 * HOUR_SEC) {
    return d.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }
  if (spanSeconds <= 180 * DAY_SEC) {
    return d.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    });
  }
  return d.toLocaleDateString('en-US', {
    month: 'short',
    year: '2-digit',
  });
}

export function formatBucketLabel(bucketSeconds: number): string {
  if (bucketSeconds < DAY_SEC) {
    const hours = Math.round(bucketSeconds / HOUR_SEC);
    return `${hours}H`;
  }
  const days = Math.round(bucketSeconds / DAY_SEC);
  return `${days}D`;
}
