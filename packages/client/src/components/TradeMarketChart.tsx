import React, { useId, useMemo, useState } from 'react';
import {
  formatXslFromGrains,
  SCRUPLE_SYMBOL,
  type TradeOrder,
} from '@scruple-talk/shared';
import { formatCount, formatExactTimestamp } from '../lib/format';
import {
  buildOrderbookDepth,
  buildPriceHistory,
  CHART_TIMEFRAMES,
  computeAxisTicks,
  formatBucketLabel,
  formatChartTimeLabel,
  formatCompactNumber,
  formatCompactXslFromGrains,
  formatSignedPercent,
  type ChartTimeframe,
  type DepthLevel,
  type DepthUnit,
  type MarketChartLayout,
  type PriceCandle,
  type PriceChartMode,
  type PriceHistoryPoint,
} from '../lib/trade-chart';
import type { MarketSummary, VerifiedTradeRecord } from '../lib/trade-reputation';
import { ChainIcon } from './TraderBadge';
import { formatBtcFromSats } from './TradeOrderModal';

export interface TradeMarketChartProps {
  openOrders: readonly TradeOrder[];
  verifiedTrades: readonly VerifiedTradeRecord[];
  marketSummary: MarketSummary;
  activeRailFilterLabel?: string | null;
}

const PRICE_W = 640;
const PRICE_H = 264;
const PRICE_PAD = { top: 14, right: 68, bottom: 28, left: 12 };

const DEPTH_W = 540;
const DEPTH_H = 264;
const DEPTH_PAD = { top: 14, right: 16, bottom: 28, left: 56 };

function pointerToViewBoxX(
  e: React.PointerEvent<SVGSVGElement> | React.MouseEvent<SVGSVGElement>,
  viewBoxWidth: number,
): number {
  const rect = e.currentTarget.getBoundingClientRect();
  if (!rect || rect.width <= 0) {
    return viewBoxWidth / 2;
  }
  const ratio = (e.clientX - rect.left) / rect.width;
  return Math.max(0, Math.min(viewBoxWidth, ratio * viewBoxWidth));
}

export const TradeMarketChart: React.FC<TradeMarketChartProps> = ({
  openOrders,
  verifiedTrades,
  marketSummary,
  activeRailFilterLabel = null,
}) => {
  const idPrefix = useId().replace(/:/g, '');
  const [layout, setLayout] = useState<MarketChartLayout>('split');
  const [priceMode, setPriceMode] = useState<PriceChartMode>('line');
  const [timeframe, setTimeframe] = useState<ChartTimeframe>('all');
  const [depthUnit, setDepthUnit] = useState<DepthUnit>('xsl');

  const [hoveredPointIdx, setHoveredPointIdx] = useState<number | null>(null);
  const [hoveredCandleIdx, setHoveredCandleIdx] = useState<number | null>(null);
  const [hoveredDepthKey, setHoveredDepthKey] = useState<string | null>(null);

  const history = useMemo(
    () => buildPriceHistory(verifiedTrades, timeframe),
    [verifiedTrades, timeframe],
  );
  const depth = useMemo(() => buildOrderbookDepth(openOrders), [openOrders]);

  const showPrice = layout === 'split' || layout === 'price';
  const showDepth = layout === 'split' || layout === 'depth';

  // Reset hover indices if underlying dataset shrinks or mode changes
  const activePoint: PriceHistoryPoint | null =
    priceMode === 'line' &&
    hoveredPointIdx !== null &&
    hoveredPointIdx >= 0 &&
    hoveredPointIdx < history.points.length
      ? history.points[hoveredPointIdx]
      : null;

  const activeCandle: PriceCandle | null =
    priceMode === 'ohlc' &&
    hoveredCandleIdx !== null &&
    hoveredCandleIdx >= 0 &&
    hoveredCandleIdx < history.candles.length
      ? history.candles[hoveredCandleIdx]
      : null;

  const allDepthLevels = useMemo(
    () => [...depth.bids, ...depth.asks],
    [depth.bids, depth.asks],
  );

  const activeDepthLevel: DepthLevel | null = useMemo(() => {
    if (!hoveredDepthKey) return null;
    return (
      allDepthLevels.find((lvl) => `${lvl.side}:${lvl.priceSats}` === hoveredDepthKey) ?? null
    );
  }, [allDepthLevels, hoveredDepthKey]);

  // =========================================================================
  // Price History Chart Geometry
  // =========================================================================
  const pricePlot = useMemo(() => {
    const plotLeft = PRICE_PAD.left;
    const plotRight = PRICE_W - PRICE_PAD.right;
    const plotTop = PRICE_PAD.top;
    const plotBottom = PRICE_H - PRICE_PAD.bottom;
    const plotW = plotRight - plotLeft;
    const totalInnerH = plotBottom - plotTop;
    const priceBottom = plotTop + totalInnerH * 0.77;
    const histTop = priceBottom + 8;
    const histBottom = plotBottom;
    const priceH = priceBottom - plotTop;
    const histH = Math.max(12, histBottom - histTop);

    const { points, candles, stats } = history;
    if (points.length === 0) {
      return null;
    }

    let rawMin = stats.lowRate ?? points[0].satsPerXsl;
    let rawMax = stats.highRate ?? points[0].satsPerXsl;
    if (rawMin === rawMax) {
      const pad = Math.max(Math.round(rawMin * 0.08), 10);
      rawMin = Math.max(0, rawMin - pad);
      rawMax = rawMax + pad;
    } else {
      const span = rawMax - rawMin;
      rawMin = Math.max(0, rawMin - span * 0.14);
      rawMax = rawMax + span * 0.14;
    }

    const yTicks = computeAxisTicks(rawMin, rawMax, 4);
    const yMin = yTicks[0] ?? rawMin;
    const yMax = yTicks[yTicks.length - 1] ?? rawMax;
    const ySpan = Math.max(1, yMax - yMin);

    const yForRate = (rate: number) =>
      priceBottom - ((rate - yMin) / ySpan) * priceH;

    // X positioning for line points
    const minTs = stats.minTimestamp ?? points[0].completedAt;
    const maxTs = stats.maxTimestamp ?? points[points.length - 1].completedAt;
    const timeSpan = Math.max(0, maxTs - minTs);
    const innerPadX = 12;
    const usableW = Math.max(1, plotW - innerPadX * 2);

    const xForTimestamp = (ts: number, fallbackIdx: number, total: number) => {
      if (total <= 1) return plotLeft + plotW / 2;
      if (timeSpan <= 0) {
        return plotLeft + innerPadX + (fallbackIdx / (total - 1)) * usableW;
      }
      return plotLeft + innerPadX + ((ts - minTs) / timeSpan) * usableW;
    };

    const plottedPoints = points.map((pt, idx) => ({
      point: pt,
      x: xForTimestamp(pt.completedAt, idx, points.length),
      y: yForRate(pt.satsPerXsl),
    }));

    // X positioning for OHLC candles
    const firstBucket = candles[0]?.bucketStart ?? minTs;
    const lastBucket = candles[candles.length - 1]?.bucketStart ?? maxTs;
    const bucketSpan = Math.max(0, lastBucket - firstBucket);

    const rawCandleXs = candles.map((c, idx) => {
      if (candles.length <= 1) return plotLeft + plotW / 2;
      if (bucketSpan <= 0) {
        return plotLeft + innerPadX + (idx / (candles.length - 1)) * usableW;
      }
      return plotLeft + innerPadX + ((c.bucketStart - firstBucket) / bucketSpan) * usableW;
    });

    let minGap = usableW;
    for (let i = 1; i < rawCandleXs.length; i += 1) {
      const gap = rawCandleXs[i] - rawCandleXs[i - 1];
      if (gap > 0 && gap < minGap) minGap = gap;
    }
    const candleWidth =
      candles.length <= 1
        ? 18
        : Math.max(5, Math.min(20, Math.floor(minGap * 0.68)));

    const maxCount = Math.max(1, history.maxCandleTradeCount);
    const plottedCandles = candles.map((candle, idx) => {
      const x = rawCandleXs[idx];
      const yOpen = yForRate(candle.open);
      const yClose = yForRate(candle.close);
      const yHigh = yForRate(candle.high);
      const yLow = yForRate(candle.low);
      const barH = Math.max(3, (candle.tradeCount / maxCount) * histH);
      return {
        candle,
        x,
        yOpen,
        yClose,
        yHigh,
        yLow,
        bodyTop: Math.min(yOpen, yClose),
        bodyHeight: Math.max(2, Math.abs(yClose - yOpen)),
        up: candle.close >= candle.open,
        histY: histBottom - barH,
        histHeight: barH,
      };
    });

    // Line & area SVG paths
    const linePath = plottedPoints
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ');

    const areaPath =
      plottedPoints.length >= 2
        ? `${linePath} L ${plottedPoints[plottedPoints.length - 1].x.toFixed(1)} ${priceBottom.toFixed(1)} L ${plottedPoints[0].x.toFixed(1)} ${priceBottom.toFixed(1)} Z`
        : '';

    // X-axis timestamp ticks (up to 4)
    const xTicks: { x: number; label: string }[] = [];
    if (points.length === 1 || timeSpan === 0) {
      xTicks.push({
        x: plotLeft + plotW / 2,
        label: formatChartTimeLabel(minTs, 0),
      });
    } else {
      const tickCount = Math.min(4, Math.max(2, Math.floor(plotW / 120)));
      for (let i = 0; i < tickCount; i += 1) {
        const frac = i / (tickCount - 1);
        const ts = Math.round(minTs + timeSpan * frac);
        xTicks.push({
          x: plotLeft + innerPadX + frac * usableW,
          label: formatChartTimeLabel(ts, timeSpan),
        });
      }
    }

    const bestBidY =
      marketSummary.bestBidSatsPerXsl !== null &&
      marketSummary.bestBidSatsPerXsl >= yMin &&
      marketSummary.bestBidSatsPerXsl <= yMax
        ? yForRate(marketSummary.bestBidSatsPerXsl)
        : null;

    const bestAskY =
      marketSummary.bestAskSatsPerXsl !== null &&
      marketSummary.bestAskSatsPerXsl >= yMin &&
      marketSummary.bestAskSatsPerXsl <= yMax
        ? yForRate(marketSummary.bestAskSatsPerXsl)
        : null;

    const trendUp = (stats.changeSats ?? 0) > 0;
    const trendDown = (stats.changeSats ?? 0) < 0;

    return {
      plotLeft,
      plotRight,
      plotTop,
      plotBottom,
      plotW,
      priceBottom,
      histTop,
      histBottom,
      yTicks,
      yForRate,
      xTicks,
      plottedPoints,
      plottedCandles,
      candleWidth,
      linePath,
      areaPath,
      bestBidY,
      bestAskY,
      trendUp,
      trendDown,
    };
  }, [history, marketSummary.bestAskSatsPerXsl, marketSummary.bestBidSatsPerXsl]);

  // =========================================================================
  // Orderbook Depth Chart Geometry
  // =========================================================================
  const depthPlot = useMemo(() => {
    const plotLeft = DEPTH_PAD.left;
    const plotRight = DEPTH_W - DEPTH_PAD.right;
    const plotTop = DEPTH_PAD.top;
    const plotBottom = DEPTH_H - DEPTH_PAD.bottom;
    const plotW = plotRight - plotLeft;
    const plotH = plotBottom - plotTop;

    if (depth.bids.length === 0 && depth.asks.length === 0) {
      return null;
    }

    const allPrices = [
      ...depth.bids.map((b) => b.priceSats),
      ...depth.asks.map((a) => a.priceSats),
    ];
    let minPrice = Math.min(...allPrices);
    let maxPrice = Math.max(...allPrices);

    if (minPrice === maxPrice) {
      const pad = Math.max(Math.round(minPrice * 0.08), 25);
      minPrice = Math.max(0, minPrice - pad);
      maxPrice = maxPrice + pad;
    } else {
      const span = maxPrice - minPrice;
      minPrice = Math.max(0, minPrice - span * 0.06);
      maxPrice = maxPrice + span * 0.06;
    }

    const priceSpan = Math.max(1, maxPrice - minPrice);
    const xForPrice = (price: number) =>
      plotLeft + ((price - minPrice) / priceSpan) * plotW;

    const maxCumRaw =
      depthUnit === 'xsl' ? depth.maxCumulativeGrains : depth.maxCumulativeSats;
    const maxCum = Math.max(1, maxCumRaw * 1.12);
    const yTicks = computeAxisTicks(0, maxCum, 4);
    const yMax = yTicks[yTicks.length - 1] ?? maxCum;
    const yForCum = (val: number) => plotBottom - (val / Math.max(1, yMax)) * plotH;

    const getCum = (lvl: DepthLevel) =>
      depthUnit === 'xsl' ? lvl.cumulativeGrains : lvl.cumulativeSats;

    // Bids step-area (left-to-right, descending cumulative toward bestBid)
    let bidLinePath = '';
    let bidAreaPath = '';
    const plottedBids = depth.bids.map((lvl) => ({
      level: lvl,
      x: xForPrice(lvl.priceSats),
      y: yForCum(getCum(lvl)),
    }));

    if (plottedBids.length > 0) {
      const first = plottedBids[0];
      const parts: string[] = [
        `M ${plotLeft.toFixed(1)} ${first.y.toFixed(1)}`,
        `L ${first.x.toFixed(1)} ${first.y.toFixed(1)}`,
      ];
      for (let i = 1; i < plottedBids.length; i += 1) {
        const prev = plottedBids[i - 1];
        const curr = plottedBids[i];
        // Drop vertically at prev.x to curr.y, then step horizontally to curr.x
        parts.push(`L ${prev.x.toFixed(1)} ${curr.y.toFixed(1)}`);
        parts.push(`L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`);
      }
      const last = plottedBids[plottedBids.length - 1];
      parts.push(`L ${last.x.toFixed(1)} ${plotBottom.toFixed(1)}`);
      bidLinePath = parts.join(' ');
      bidAreaPath = `${bidLinePath} L ${plotLeft.toFixed(1)} ${plotBottom.toFixed(1)} Z`;
    }

    // Asks step-area (left-to-right, ascending cumulative from bestAsk)
    let askLinePath = '';
    let askAreaPath = '';
    const plottedAsks = depth.asks.map((lvl) => ({
      level: lvl,
      x: xForPrice(lvl.priceSats),
      y: yForCum(getCum(lvl)),
    }));

    if (plottedAsks.length > 0) {
      const first = plottedAsks[0];
      const parts: string[] = [
        `M ${first.x.toFixed(1)} ${plotBottom.toFixed(1)}`,
        `L ${first.x.toFixed(1)} ${first.y.toFixed(1)}`,
      ];
      for (let i = 1; i < plottedAsks.length; i += 1) {
        const curr = plottedAsks[i];
        const prev = plottedAsks[i - 1];
        // Hold flat horizontally to curr.x at prev.y, then step vertically up to curr.y
        parts.push(`L ${curr.x.toFixed(1)} ${prev.y.toFixed(1)}`);
        parts.push(`L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`);
      }
      const last = plottedAsks[plottedAsks.length - 1];
      parts.push(`L ${plotRight.toFixed(1)} ${last.y.toFixed(1)}`);
      askLinePath = parts.join(' ');
      askAreaPath = `${askLinePath} L ${plotRight.toFixed(1)} ${plotBottom.toFixed(1)} L ${first.x.toFixed(1)} ${plotBottom.toFixed(1)} Z`;
    }

    const midX = depth.midPrice !== null ? xForPrice(depth.midPrice) : null;
    const xTicks = computeAxisTicks(minPrice, maxPrice, 4).map((p) => ({
      x: xForPrice(p),
      label: formatCompactNumber(Math.round(p)),
    }));

    return {
      plotLeft,
      plotRight,
      plotTop,
      plotBottom,
      plotW,
      plotH,
      yTicks,
      yForCum,
      xTicks,
      plottedBids,
      plottedAsks,
      bidLinePath,
      bidAreaPath,
      askLinePath,
      askAreaPath,
      midX,
    };
  }, [depth, depthUnit]);

  // =========================================================================
  // Pointer Interactions
  // =========================================================================
  const handlePricePointerMove = (
    e: React.PointerEvent<SVGSVGElement> | React.MouseEvent<SVGSVGElement>,
  ) => {
    if (!pricePlot) return;
    const vx = pointerToViewBoxX(e, PRICE_W);

    if (priceMode === 'line') {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < pricePlot.plottedPoints.length; i += 1) {
        const dist = Math.abs(pricePlot.plottedPoints[i].x - vx);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      setHoveredPointIdx(bestIdx);
      setHoveredCandleIdx(null);
    } else {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < pricePlot.plottedCandles.length; i += 1) {
        const dist = Math.abs(pricePlot.plottedCandles[i].x - vx);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      setHoveredCandleIdx(bestIdx);
      setHoveredPointIdx(null);
    }
  };

  const handleDepthPointerMove = (
    e: React.PointerEvent<SVGSVGElement> | React.MouseEvent<SVGSVGElement>,
  ) => {
    if (!depthPlot) return;
    const vx = pointerToViewBoxX(e, DEPTH_W);
    const candidates =
      depthPlot.midX !== null && depthPlot.plottedBids.length > 0 && depthPlot.plottedAsks.length > 0
        ? vx <= depthPlot.midX
          ? depthPlot.plottedBids
          : depthPlot.plottedAsks
        : [...depthPlot.plottedBids, ...depthPlot.plottedAsks];

    let bestKey: string | null = null;
    let bestDist = Infinity;
    for (const item of candidates) {
      const dist = Math.abs(item.x - vx);
      if (dist < bestDist) {
        bestDist = dist;
        bestKey = `${item.level.side}:${item.level.priceSats}`;
      }
    }
    setHoveredDepthKey(bestKey);
  };

  const hoveredPlottedPoint =
    pricePlot && priceMode === 'line' && hoveredPointIdx !== null
      ? (pricePlot.plottedPoints[hoveredPointIdx] ?? null)
      : null;

  const hoveredPlottedCandle =
    pricePlot && priceMode === 'ohlc' && hoveredCandleIdx !== null
      ? (pricePlot.plottedCandles[hoveredCandleIdx] ?? null)
      : null;

  const hoveredPlottedDepth = useMemo(() => {
    if (!depthPlot || !hoveredDepthKey) return null;
    return (
      [...depthPlot.plottedBids, ...depthPlot.plottedAsks].find(
        (item) => `${item.level.side}:${item.level.priceSats}` === hoveredDepthKey,
      ) ?? null
    );
  }, [depthPlot, hoveredDepthKey]);

  const trendTone =
    (history.stats.changeSats ?? 0) > 0
      ? 'up'
      : (history.stats.changeSats ?? 0) < 0
        ? 'down'
        : 'flat';

  const lineStrokeColor =
    trendTone === 'up'
      ? 'var(--olive)'
      : trendTone === 'down'
        ? 'var(--rust)'
        : 'var(--ink)';

  const totalHistoricalTrades = verifiedTrades.length;

  return (
    <section
      className="trade-chart-panel"
      data-testid="trade-market-chart"
      aria-label="Market price history and orderbook depth charts"
    >
      {/* Top Toolbar */}
      <div className="trade-chart-toolbar">
        <div className="seg-tabs trade-chart-layout-tabs" role="tablist" aria-label="Chart layout">
          <button
            type="button"
            role="tab"
            aria-selected={layout === 'split'}
            className={`seg-tab ${layout === 'split' ? 'active' : ''}`}
            data-testid="chart-layout-split"
            onClick={() => setLayout('split')}
          >
            SPLIT VIEW
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={layout === 'price'}
            className={`seg-tab ${layout === 'price' ? 'active' : ''}`}
            data-testid="chart-layout-price"
            onClick={() => setLayout('price')}
          >
            PRICE HISTORY
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={layout === 'depth'}
            className={`seg-tab ${layout === 'depth' ? 'active' : ''}`}
            data-testid="chart-layout-depth"
            onClick={() => setLayout('depth')}
          >
            DEPTH CHART
          </button>
        </div>

        <div className="trade-chart-controls">
          {showPrice && (
            <>
              <div className="trade-chart-control-group" role="group" aria-label="Price chart style">
                <button
                  type="button"
                  className={`trade-filter-pill ${priceMode === 'line' ? 'active' : ''}`}
                  data-testid="price-mode-line"
                  onClick={() => {
                    setPriceMode('line');
                    setHoveredCandleIdx(null);
                  }}
                >
                  LINE
                </button>
                <button
                  type="button"
                  className={`trade-filter-pill ${priceMode === 'ohlc' ? 'active' : ''}`}
                  data-testid="price-mode-ohlc"
                  onClick={() => {
                    setPriceMode('ohlc');
                    setHoveredPointIdx(null);
                  }}
                >
                  OHLC
                </button>
              </div>

              <div className="trade-chart-control-group" role="group" aria-label="Timeframe">
                {CHART_TIMEFRAMES.map((tf) => (
                  <button
                    key={tf.id}
                    type="button"
                    className={`trade-filter-pill ${timeframe === tf.id ? 'active' : ''}`}
                    data-testid={`timeframe-${tf.id}`}
                    onClick={() => {
                      setTimeframe(tf.id);
                      setHoveredPointIdx(null);
                      setHoveredCandleIdx(null);
                    }}
                  >
                    {tf.label}
                  </button>
                ))}
              </div>
            </>
          )}

          {showDepth && (
            <div className="trade-chart-control-group" role="group" aria-label="Depth axis unit">
              <span className="trade-filter-label">DEPTH:</span>
              <button
                type="button"
                className={`trade-filter-pill ${depthUnit === 'xsl' ? 'active' : ''}`}
                data-testid="depth-unit-xsl"
                onClick={() => setDepthUnit('xsl')}
              >
                <span className="glyph">{SCRUPLE_SYMBOL}</span> XSL
              </button>
              <button
                type="button"
                className={`trade-filter-pill ${depthUnit === 'sats' ? 'active' : ''}`}
                data-testid="depth-unit-sats"
                onClick={() => setDepthUnit('sats')}
              >
                SATS
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Charts Grid */}
      <div className={`trade-chart-grid ${layout === 'split' ? 'is-split' : 'is-single'}`}>
        {/* ===============================================================
            PANE 1: PRICE HISTORY (VERIFIED TRADE TAPE — STRICTLY NO VOLUME)
           =============================================================== */}
        {showPrice && (
          <div className="trade-chart-pane" data-testid="price-history-pane">
            <div className="trade-chart-pane-head">
              <div className="trade-chart-pane-title-row">
                <span className="trade-chart-pane-title">
                  PRICE HISTORY · SATS / <span className="glyph">{SCRUPLE_SYMBOL}</span>
                </span>
                <span className="trade-chart-privacy-tag" title="Mutually signed trade receipts omit grain and satoshi amounts">
                  {priceMode === 'ohlc'
                    ? `${formatBucketLabel(history.bucketSeconds)} CANDLES · TRADE COUNT ONLY`
                    : 'VERIFIED RATES · NO VOLUME'}
                </span>
              </div>

              <div className="trade-chart-readout" data-testid="price-chart-readout">
                {activePoint ? (
                  <>
                    <span className="trade-chart-stat-primary">
                      {formatCount(activePoint.satsPerXsl)}{' '}
                      <span className="muted">
                        sats/<span className="glyph">{SCRUPLE_SYMBOL}</span>
                      </span>
                    </span>
                    <span className="trade-chart-stat-sep">·</span>
                    <span className="muted">{formatExactTimestamp(activePoint.completedAt)}</span>
                    <span className="trade-chart-stat-sep">·</span>
                    {activePoint.chainVerified ? (
                      <span className="trade-chart-delta up">
                        <ChainIcon size={10} /> CHAIN-VERIFIED ({activePoint.chainConfirmations} CONF)
                      </span>
                    ) : (
                      <span className="muted">✓ MUTUALLY VERIFIED</span>
                    )}
                  </>
                ) : activeCandle ? (
                  <>
                    <span className="muted">{formatExactTimestamp(activeCandle.bucketStart)}</span>
                    <span className="trade-chart-stat-sep">·</span>
                    <span>
                      O <strong>{formatCount(activeCandle.open)}</strong>
                    </span>
                    <span>
                      H <strong>{formatCount(activeCandle.high)}</strong>
                    </span>
                    <span>
                      L <strong>{formatCount(activeCandle.low)}</strong>
                    </span>
                    <span>
                      C{' '}
                      <strong
                        className={
                          activeCandle.close >= activeCandle.open
                            ? 'trade-chart-delta up'
                            : 'trade-chart-delta down'
                        }
                      >
                        {formatCount(activeCandle.close)}
                      </strong>
                    </span>
                    <span className="trade-chart-stat-sep">·</span>
                    <span className="muted">
                      {formatCount(activeCandle.tradeCount)}{' '}
                      {activeCandle.tradeCount === 1 ? 'TRADE' : 'TRADES'}
                    </span>
                  </>
                ) : history.stats.lastRate !== null ? (
                  <>
                    <span className="trade-chart-stat-primary">
                      {formatCount(history.stats.lastRate)}{' '}
                      <span className="muted">
                        sats/<span className="glyph">{SCRUPLE_SYMBOL}</span>
                      </span>
                    </span>
                    {history.stats.changePercent !== null && history.points.length > 1 && (
                      <span className={`trade-chart-delta ${trendTone}`}>
                        {formatSignedPercent(history.stats.changePercent)}
                      </span>
                    )}
                    <span className="trade-chart-stat-sep">·</span>
                    <span className="muted">
                      H {formatCount(history.stats.highRate ?? 0)} / L{' '}
                      {formatCount(history.stats.lowRate ?? 0)}
                    </span>
                    <span className="trade-chart-stat-sep">·</span>
                    <span className="muted">
                      {formatCount(history.stats.tradeCount)}{' '}
                      {history.stats.tradeCount === 1 ? 'TRADE' : 'TRADES'}
                      {history.stats.chainVerifiedCount > 0
                        ? ` (${history.stats.chainVerifiedCount} CHAIN)`
                        : ''}
                    </span>
                  </>
                ) : (
                  <span className="muted">AWAITING VERIFIED EXECUTIONS</span>
                )}
              </div>
            </div>

            <div className="trade-chart-canvas-wrap">
              {pricePlot ? (
                <svg
                  className="trade-chart-svg"
                  viewBox={`0 0 ${PRICE_W} ${PRICE_H}`}
                  role="img"
                  aria-label={`Price history chart showing ${history.stats.tradeCount} verified trades`}
                  data-testid="price-chart-svg"
                  onPointerMove={handlePricePointerMove}
                  onMouseMove={handlePricePointerMove}
                  onPointerLeave={() => {
                    setHoveredPointIdx(null);
                    setHoveredCandleIdx(null);
                  }}
                  onMouseLeave={() => {
                    setHoveredPointIdx(null);
                    setHoveredCandleIdx(null);
                  }}
                >
                  <defs>
                    <linearGradient id={`${idPrefix}-price-grad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={lineStrokeColor} stopOpacity="0.22" />
                      <stop offset="100%" stopColor={lineStrokeColor} stopOpacity="0.01" />
                    </linearGradient>
                  </defs>

                  {/* Horizontal Gridlines & Right Y-Axis Ticks */}
                  {pricePlot.yTicks.map((tick, idx) => {
                    const y = pricePlot.yForRate(tick);
                    return (
                      <g key={idx}>
                        <line
                          x1={pricePlot.plotLeft}
                          y1={y}
                          x2={pricePlot.plotRight}
                          y2={y}
                          className="chart-grid-line"
                        />
                        <text
                          x={pricePlot.plotRight + 6}
                          y={y + 3}
                          className="chart-axis-text"
                          textAnchor="start"
                        >
                          {formatCompactNumber(Math.round(tick))}
                        </text>
                      </g>
                    );
                  })}

                  {/* Divider between price plot and trade-count bars */}
                  <line
                    x1={pricePlot.plotLeft}
                    y1={pricePlot.priceBottom + 3}
                    x2={pricePlot.plotRight}
                    y2={pricePlot.priceBottom + 3}
                    className="chart-sub-divider"
                  />
                  <text
                    x={pricePlot.plotRight + 6}
                    y={pricePlot.histBottom - 2}
                    className="chart-axis-micro"
                    textAnchor="start"
                  >
                    COUNT
                  </text>

                  {/* Privacy-safe Trade Count Bars (NEVER volume) */}
                  {pricePlot.plottedCandles.map((c) => (
                    <rect
                      key={`cnt-${c.candle.bucketStart}`}
                      x={c.x - Math.max(2, pricePlot.candleWidth * 0.36)}
                      y={c.histY}
                      width={Math.max(4, pricePlot.candleWidth * 0.72)}
                      height={c.histHeight}
                      className={
                        hoveredPlottedCandle?.candle.bucketStart === c.candle.bucketStart
                          ? 'chart-count-bar active'
                          : 'chart-count-bar'
                      }
                    />
                  ))}

                  {/* Live Best Bid / Best Ask Reference Lines */}
                  {pricePlot.bestBidY !== null && (
                    <g data-testid="price-ref-bid">
                      <line
                        x1={pricePlot.plotLeft}
                        y1={pricePlot.bestBidY}
                        x2={pricePlot.plotRight}
                        y2={pricePlot.bestBidY}
                        className="chart-ref-line bid"
                      />
                      <text
                        x={pricePlot.plotRight + 6}
                        y={pricePlot.bestBidY + 3}
                        className="chart-ref-label bid"
                        textAnchor="start"
                      >
                        BID
                      </text>
                    </g>
                  )}

                  {pricePlot.bestAskY !== null && (
                    <g data-testid="price-ref-ask">
                      <line
                        x1={pricePlot.plotLeft}
                        y1={pricePlot.bestAskY}
                        x2={pricePlot.plotRight}
                        y2={pricePlot.bestAskY}
                        className="chart-ref-line ask"
                      />
                      <text
                        x={pricePlot.plotRight + 6}
                        y={pricePlot.bestAskY + 3}
                        className="chart-ref-label ask"
                        textAnchor="start"
                      >
                        ASK
                      </text>
                    </g>
                  )}

                  {/* Line/Area Mode */}
                  {priceMode === 'line' && (
                    <g data-testid="price-series-line">
                      {pricePlot.areaPath && (
                        <path
                          d={pricePlot.areaPath}
                          fill={`url(#${idPrefix}-price-grad)`}
                        />
                      )}
                      {pricePlot.plottedPoints.length >= 2 && (
                        <path
                          d={pricePlot.linePath}
                          fill="none"
                          stroke={lineStrokeColor}
                          strokeWidth={1.8}
                          strokeLinejoin="round"
                          strokeLinecap="round"
                        />
                      )}
                      {pricePlot.plottedPoints.map((pt, idx) => {
                        const isHovered = hoveredPointIdx === idx;
                        return (
                          <circle
                            key={pt.point.tradeId}
                            cx={pt.x}
                            cy={pt.y}
                            r={isHovered ? 4.8 : pricePlot.plottedPoints.length <= 24 ? 3.1 : 2.1}
                            fill={pt.point.chainVerified ? lineStrokeColor : 'var(--paper-hi)'}
                            stroke={lineStrokeColor}
                            strokeWidth={isHovered ? 2 : 1.5}
                          />
                        );
                      })}
                    </g>
                  )}

                  {/* OHLC Candlestick Mode */}
                  {priceMode === 'ohlc' && (
                    <g data-testid="price-series-ohlc">
                      {pricePlot.plottedCandles.map((c, idx) => {
                        const isHovered = hoveredCandleIdx === idx;
                        const toneClass = c.up ? 'up' : 'down';
                        return (
                          <g
                            key={c.candle.bucketStart}
                            className={`chart-candle ${toneClass} ${isHovered ? 'active' : ''}`}
                          >
                            <line
                              x1={c.x}
                              y1={c.yHigh}
                              x2={c.x}
                              y2={c.yLow}
                              className="chart-candle-wick"
                            />
                            <rect
                              x={c.x - pricePlot.candleWidth / 2}
                              y={c.bodyTop}
                              width={pricePlot.candleWidth}
                              height={c.bodyHeight}
                              className="chart-candle-body"
                            />
                          </g>
                        );
                      })}
                    </g>
                  )}

                  {/* Hover Crosshair */}
                  {hoveredPlottedPoint && (
                    <g className="chart-crosshair" pointerEvents="none">
                      <line
                        x1={hoveredPlottedPoint.x}
                        y1={pricePlot.plotTop}
                        x2={hoveredPlottedPoint.x}
                        y2={pricePlot.histBottom}
                      />
                      <line
                        x1={pricePlot.plotLeft}
                        y1={hoveredPlottedPoint.y}
                        x2={pricePlot.plotRight}
                        y2={hoveredPlottedPoint.y}
                      />
                    </g>
                  )}
                  {hoveredPlottedCandle && (
                    <g className="chart-crosshair" pointerEvents="none">
                      <line
                        x1={hoveredPlottedCandle.x}
                        y1={pricePlot.plotTop}
                        x2={hoveredPlottedCandle.x}
                        y2={pricePlot.histBottom}
                      />
                      <line
                        x1={pricePlot.plotLeft}
                        y1={hoveredPlottedCandle.yClose}
                        x2={pricePlot.plotRight}
                        y2={hoveredPlottedCandle.yClose}
                      />
                    </g>
                  )}

                  {/* X-Axis Timestamps */}
                  {pricePlot.xTicks.map((tick, idx) => (
                    <text
                      key={idx}
                      x={tick.x}
                      y={PRICE_H - 8}
                      className="chart-axis-text"
                      textAnchor={
                        idx === 0 && pricePlot.xTicks.length > 1
                          ? 'start'
                          : idx === pricePlot.xTicks.length - 1 && pricePlot.xTicks.length > 1
                            ? 'end'
                            : 'middle'
                      }
                    >
                      {tick.label}
                    </text>
                  ))}
                </svg>
              ) : (
                <div className="trade-chart-empty" data-testid="price-chart-empty">
                  {totalHistoricalTrades > 0 && timeframe !== 'all' ? (
                    <>
                      <div className="trade-chart-empty-title">
                        No verified trades in the last {timeframe.toUpperCase()}.
                      </div>
                      <p className="trade-chart-empty-sub">
                        {formatCount(totalHistoricalTrades)} earlier mutually signed{' '}
                        {totalHistoricalTrades === 1 ? 'trade is' : 'trades are'} recorded on the
                        ledger.
                      </p>
                      <button
                        type="button"
                        className="btn btn-xs btn-subtle"
                        onClick={() => setTimeframe('all')}
                      >
                        SHOW ALL HISTORY
                      </button>
                    </>
                  ) : (
                    <>
                      <div className="trade-chart-empty-title">No verified trade history yet.</div>
                      <p className="trade-chart-empty-sub">
                        Mutually signed trade receipts plot execution rates here without exposing
                        trade sizes or txids.
                      </p>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Compact Legend Footer */}
            <div className="trade-chart-foot">
              <span className="trade-chart-legend-item">
                <span className="trade-chart-dot filled" /> CHAIN-VERIFIED
              </span>
              <span className="trade-chart-legend-item">
                <span className="trade-chart-dot hollow" /> MUTUAL RECEIPT
              </span>
              {marketSummary.bestBidSatsPerXsl !== null && (
                <span className="trade-chart-legend-item bid">
                  — BID {formatCount(marketSummary.bestBidSatsPerXsl)}
                </span>
              )}
              {marketSummary.bestAskSatsPerXsl !== null && (
                <span className="trade-chart-legend-item ask">
                  — ASK {formatCount(marketSummary.bestAskSatsPerXsl)}
                </span>
              )}
            </div>
          </div>
        )}

        {/* ===============================================================
            PANE 2: ORDERBOOK DEPTH CHART (LIVE OPEN ORDERS)
           =============================================================== */}
        {showDepth && (
          <div className="trade-chart-pane" data-testid="depth-chart-pane">
            <div className="trade-chart-pane-head">
              <div className="trade-chart-pane-title-row">
                <span className="trade-chart-pane-title">
                  ORDERBOOK DEPTH · CUMULATIVE{' '}
                  {depthUnit === 'xsl' ? (
                    <span className="glyph">{SCRUPLE_SYMBOL}</span>
                  ) : (
                    'SATS'
                  )}
                </span>
                {activeRailFilterLabel ? (
                  <span className="trade-chart-privacy-tag active-filter">
                    RAIL: {activeRailFilterLabel}
                  </span>
                ) : (
                  <span className="trade-chart-privacy-tag">
                    {formatCount(depth.bidOrderCount)} BIDS · {formatCount(depth.askOrderCount)}{' '}
                    ASKS
                  </span>
                )}
              </div>

              <div className="trade-chart-readout" data-testid="depth-chart-readout">
                {activeDepthLevel ? (
                  <>
                    <span
                      className={`trade-chart-side-pill ${
                        activeDepthLevel.side === 'buy' ? 'bid' : 'ask'
                      }`}
                    >
                      {activeDepthLevel.side === 'buy' ? 'BID' : 'ASK'}
                    </span>
                    <span className="trade-chart-stat-primary">
                      {formatCount(activeDepthLevel.priceSats)}{' '}
                      <span className="muted">
                        sats/<span className="glyph">{SCRUPLE_SYMBOL}</span>
                      </span>
                    </span>
                    {activeDepthLevel.distanceFromMidPercent !== null && (
                      <span className="muted">
                        ({formatSignedPercent(activeDepthLevel.distanceFromMidPercent)} mid)
                      </span>
                    )}
                    <span className="trade-chart-stat-sep">·</span>
                    <span>
                      CUM{' '}
                      <strong>
                        {formatXslFromGrains(activeDepthLevel.cumulativeGrains)}{' '}
                        <span className="glyph">{SCRUPLE_SYMBOL}</span>
                      </strong>{' '}
                      <span className="muted">
                        ({formatCount(activeDepthLevel.cumulativeSats)} sats /{' '}
                        {formatBtcFromSats(activeDepthLevel.cumulativeSats)})
                      </span>
                    </span>
                    <span className="trade-chart-stat-sep">·</span>
                    <span className="muted">
                      {activeDepthLevel.orderCount}{' '}
                      {activeDepthLevel.orderCount === 1 ? 'ORDER' : 'ORDERS'} @ LEVEL
                    </span>
                  </>
                ) : depthPlot ? (
                  <>
                    <span>
                      MID{' '}
                      <strong>
                        {depth.midPrice !== null ? formatCount(Math.round(depth.midPrice)) : '—'}
                      </strong>
                    </span>
                    <span className="trade-chart-stat-sep">·</span>
                    <span>
                      SPREAD{' '}
                      <strong className={depth.crossed ? 'trade-chart-delta down' : ''}>
                        {depth.spreadSats !== null
                          ? depth.crossed
                            ? `CROSSED (${formatCount(depth.spreadSats)})`
                            : `${formatCount(depth.spreadSats)} sats (${
                                depth.spreadPercent !== null
                                  ? `${depth.spreadPercent.toFixed(2)}%`
                                  : '—'
                              })`
                          : 'ONE-SIDED'}
                      </strong>
                    </span>
                    <span className="trade-chart-stat-sep">·</span>
                    <span className="trade-chart-delta up">
                      BIDS {formatCompactXslFromGrains(depth.totalBidGrains)}{' '}
                      <span className="glyph">{SCRUPLE_SYMBOL}</span>
                    </span>
                    <span className="trade-chart-delta down">
                      ASKS {formatCompactXslFromGrains(depth.totalAskGrains)}{' '}
                      <span className="glyph">{SCRUPLE_SYMBOL}</span>
                    </span>
                  </>
                ) : (
                  <span className="muted">NO OPEN LIQUIDITY ON BOOK</span>
                )}
              </div>
            </div>

            <div className="trade-chart-canvas-wrap">
              {depthPlot ? (
                <svg
                  className="trade-chart-svg"
                  viewBox={`0 0 ${DEPTH_W} ${DEPTH_H}`}
                  role="img"
                  aria-label={`Orderbook depth chart with ${depth.bidOrderCount} open bids and ${depth.askOrderCount} open asks`}
                  data-testid="depth-chart-svg"
                  onPointerMove={handleDepthPointerMove}
                  onMouseMove={handleDepthPointerMove}
                  onPointerLeave={() => setHoveredDepthKey(null)}
                  onMouseLeave={() => setHoveredDepthKey(null)}
                >
                  <defs>
                    <linearGradient id={`${idPrefix}-bid-grad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--olive)" stopOpacity="0.34" />
                      <stop offset="100%" stopColor="var(--olive)" stopOpacity="0.04" />
                    </linearGradient>
                    <linearGradient id={`${idPrefix}-ask-grad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--rust)" stopOpacity="0.32" />
                      <stop offset="100%" stopColor="var(--rust)" stopOpacity="0.04" />
                    </linearGradient>
                  </defs>

                  {/* Horizontal Gridlines & Left Y-Axis Cumulative Ticks */}
                  {depthPlot.yTicks.map((tick, idx) => {
                    const y = depthPlot.yForCum(tick);
                    const label =
                      depthUnit === 'xsl'
                        ? formatCompactXslFromGrains(tick)
                        : formatCompactNumber(Math.round(tick));
                    return (
                      <g key={idx}>
                        <line
                          x1={depthPlot.plotLeft}
                          y1={y}
                          x2={depthPlot.plotRight}
                          y2={y}
                          className="chart-grid-line"
                        />
                        <text
                          x={depthPlot.plotLeft - 7}
                          y={y + 3}
                          className="chart-axis-text"
                          textAnchor="end"
                        >
                          {label}
                        </text>
                      </g>
                    );
                  })}

                  {/* Bid Cumulative Step Area */}
                  {depthPlot.bidAreaPath && (
                    <g data-testid="depth-bid-series">
                      <path
                        d={depthPlot.bidAreaPath}
                        fill={`url(#${idPrefix}-bid-grad)`}
                      />
                      <path
                        d={depthPlot.bidLinePath}
                        fill="none"
                        stroke="var(--olive)"
                        strokeWidth={1.9}
                        strokeLinejoin="miter"
                      />
                    </g>
                  )}

                  {/* Ask Cumulative Step Area */}
                  {depthPlot.askAreaPath && (
                    <g data-testid="depth-ask-series">
                      <path
                        d={depthPlot.askAreaPath}
                        fill={`url(#${idPrefix}-ask-grad)`}
                      />
                      <path
                        d={depthPlot.askLinePath}
                        fill="none"
                        stroke="var(--rust)"
                        strokeWidth={1.9}
                        strokeLinejoin="miter"
                      />
                    </g>
                  )}

                  {/* Mid-Price Vertical Reference */}
                  {depthPlot.midX !== null && (
                    <g className="chart-mid-marker" pointerEvents="none">
                      <line
                        x1={depthPlot.midX}
                        y1={depthPlot.plotTop}
                        x2={depthPlot.midX}
                        y2={depthPlot.plotBottom}
                      />
                      <text
                        x={depthPlot.midX}
                        y={depthPlot.plotTop - 3}
                        className="chart-axis-micro"
                        textAnchor="middle"
                      >
                        MID
                      </text>
                    </g>
                  )}

                  {/* Interactive Hover Crosshair & Highlight */}
                  {hoveredPlottedDepth && (
                    <g pointerEvents="none">
                      {depthPlot.midX !== null && (
                        <rect
                          x={Math.min(hoveredPlottedDepth.x, depthPlot.midX)}
                          y={depthPlot.plotTop}
                          width={Math.abs(hoveredPlottedDepth.x - depthPlot.midX)}
                          height={depthPlot.plotH}
                          fill={
                            hoveredPlottedDepth.level.side === 'buy'
                              ? 'var(--olive)'
                              : 'var(--rust)'
                          }
                          opacity="0.08"
                        />
                      )}
                      <g className="chart-crosshair">
                        <line
                          x1={hoveredPlottedDepth.x}
                          y1={depthPlot.plotTop}
                          x2={hoveredPlottedDepth.x}
                          y2={depthPlot.plotBottom}
                        />
                        <line
                          x1={depthPlot.plotLeft}
                          y1={hoveredPlottedDepth.y}
                          x2={depthPlot.plotRight}
                          y2={hoveredPlottedDepth.y}
                        />
                      </g>
                      <circle
                        cx={hoveredPlottedDepth.x}
                        cy={hoveredPlottedDepth.y}
                        r={4.5}
                        fill="var(--paper-hi)"
                        stroke={
                          hoveredPlottedDepth.level.side === 'buy'
                            ? 'var(--olive)'
                            : 'var(--rust)'
                        }
                        strokeWidth={2.2}
                      />
                    </g>
                  )}

                  {/* X-Axis Price Ticks */}
                  {depthPlot.xTicks.map((tick, idx) => (
                    <text
                      key={idx}
                      x={tick.x}
                      y={DEPTH_H - 8}
                      className="chart-axis-text"
                      textAnchor={
                        idx === 0
                          ? 'start'
                          : idx === depthPlot.xTicks.length - 1
                            ? 'end'
                            : 'middle'
                      }
                    >
                      {tick.label}
                    </text>
                  ))}
                </svg>
              ) : (
                <div className="trade-chart-empty" data-testid="depth-chart-empty">
                  <div className="trade-chart-empty-title">No open orders to chart.</div>
                  <p className="trade-chart-empty-sub">
                    Post a buy or sell listing to visualize cumulative bid and ask walls across the
                    book.
                  </p>
                </div>
              )}
            </div>

            {/* Compact Legend Footer */}
            <div className="trade-chart-foot">
              <span className="trade-chart-legend-item bid">
                <span className="trade-chart-swatch bid" /> BID DEPTH (
                {formatCount(depth.totalBidSats)} sats)
              </span>
              <span className="trade-chart-legend-item ask">
                <span className="trade-chart-swatch ask" /> ASK DEPTH (
                {formatCount(depth.totalAskSats)} sats)
              </span>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
