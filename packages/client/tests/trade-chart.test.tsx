// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GRAINS_PER_XSL,
  NOSTR_KINDS,
  type TradeOrder,
} from '@scruple-talk/shared';
import { TradeMarketChart } from '../src/components/TradeMarketChart';
import {
  buildOrderbookDepth,
  buildPriceHistory,
  computeAxisTicks,
  formatCompactNumber,
  formatCompactXslFromGrains,
  formatSignedPercent,
} from '../src/lib/trade-chart';
import type { MarketSummary, VerifiedTradeRecord } from '../src/lib/trade-reputation';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PK_A = 'a'.repeat(64);
const PK_B = 'b'.repeat(64);
const BASE_NOW = 1_760_000_000;
const ONE_XSL = Number(GRAINS_PER_XSL);

function makeVerifiedTrade(
  overrides: Partial<VerifiedTradeRecord> & { tradeId: string; satsPerXsl: number; completedAt: number },
): VerifiedTradeRecord {
  return {
    orderId: `ord-${overrides.tradeId}`,
    pubkeys: [PK_A, PK_B],
    chainVerified: false,
    chainConfirmations: 0,
    ...overrides,
  };
}

function makeOrder(
  overrides: Partial<TradeOrder> & {
    orderId: string;
    side: 'buy' | 'sell';
    satsPerXsl: number;
    maxGrains: number;
  },
): TradeOrder {
  const minGrains = overrides.minGrains ?? Math.min(overrides.maxGrains, ONE_XSL);
  return {
    id: `ev-${overrides.orderId}`,
    pubkey: PK_A,
    createdAt: BASE_NOW - 600,
    status: 'open',
    minGrains,
    btcRails: ['btc-lightning'],
    xslRails: ['xsl-l1'],
    expiresAt: null,
    notes: '',
    event: {
      id: `ev-${overrides.orderId}`,
      pubkey: PK_A,
      created_at: BASE_NOW - 600,
      kind: NOSTR_KINDS.TRADE_ORDER,
      tags: [],
      content: '',
      sig: '0'.repeat(128),
    },
    ...overrides,
  };
}

describe('trade-chart pure calculations', () => {
  describe('buildPriceHistory', () => {
    it('sorts trades chronologically, filters by timeframe, and computes OHLC + period stats without volume', () => {
      const hour = 3600;
      const day = 86400;
      const trades: VerifiedTradeRecord[] = [
        // Out of order intentionally
        makeVerifiedTrade({
          tradeId: 't4',
          satsPerXsl: 5400,
          completedAt: BASE_NOW - 2 * hour,
          chainVerified: true,
          chainConfirmations: 6,
        }),
        makeVerifiedTrade({
          tradeId: 't1',
          satsPerXsl: 4800,
          completedAt: BASE_NOW - 10 * day,
          chainVerified: false,
        }),
        makeVerifiedTrade({
          tradeId: 't3',
          satsPerXsl: 5100,
          completedAt: BASE_NOW - 2 * hour - 900, // same 1h bucket as t4? check below
          chainVerified: true,
          chainConfirmations: 12,
        }),
        makeVerifiedTrade({
          tradeId: 't2',
          satsPerXsl: 5000,
          completedAt: BASE_NOW - 10 * hour,
          chainVerified: false,
        }),
      ];

      const all = buildPriceHistory(trades, 'all', BASE_NOW);
      expect(all.points.map((p) => p.tradeId)).toEqual(['t1', 't2', 't3', 't4']);
      expect(all.stats.firstRate).toBe(4800);
      expect(all.stats.lastRate).toBe(5400);
      expect(all.stats.changeSats).toBe(600);
      expect(all.stats.changePercent).toBeCloseTo(12.5, 5);
      expect(all.stats.highRate).toBe(5400);
      expect(all.stats.lowRate).toBe(4800);
      expect(all.stats.tradeCount).toBe(4);
      expect(all.stats.chainVerifiedCount).toBe(2);

      // Privacy invariant: strictly no volume keys on any point, candle, or stats object
      for (const pt of all.points) {
        expect('volume' in pt).toBe(false);
        expect('grains' in pt).toBe(false);
        expect('satsTotal' in pt).toBe(false);
      }
      for (const c of all.candles) {
        expect('volume' in c).toBe(false);
        expect('grains' in c).toBe(false);
      }
      expect('volume' in all.stats).toBe(false);

      // 24h window excludes the 10-day-old trade
      const last24h = buildPriceHistory(trades, '24h', BASE_NOW);
      expect(last24h.points.map((p) => p.tradeId)).toEqual(['t2', 't3', 't4']);
      expect(last24h.stats.firstRate).toBe(5000);
      expect(last24h.stats.lastRate).toBe(5400);
      expect(last24h.stats.changePercent).toBeCloseTo(8.0, 5);

      // Verify OHLC bucket aggregation when multiple trades share a bucket
      const bucketBase = Math.floor((BASE_NOW - 3 * hour) / hour) * hour;
      const sameBucketTrades: VerifiedTradeRecord[] = [
        makeVerifiedTrade({ tradeId: 'b1', satsPerXsl: 5000, completedAt: bucketBase + 60 }),
        makeVerifiedTrade({ tradeId: 'b2', satsPerXsl: 5300, completedAt: bucketBase + 120 }),
        makeVerifiedTrade({ tradeId: 'b3', satsPerXsl: 4900, completedAt: bucketBase + 180 }),
        makeVerifiedTrade({
          tradeId: 'b4',
          satsPerXsl: 5200,
          completedAt: bucketBase + 240,
          chainVerified: true,
        }),
      ];
      const bucketed = buildPriceHistory(sameBucketTrades, '24h', BASE_NOW);
      expect(bucketed.candles).toHaveLength(1);
      expect(bucketed.candles[0]).toMatchObject({
        bucketStart: bucketBase,
        open: 5000,
        high: 5300,
        low: 4900,
        close: 5200,
        tradeCount: 4,
        chainVerifiedCount: 1,
      });
    });

    it('handles empty, single-trade, and invalid-rate inputs gracefully', () => {
      const empty = buildPriceHistory([], 'all', BASE_NOW);
      expect(empty.points).toHaveLength(0);
      expect(empty.candles).toHaveLength(0);
      expect(empty.stats.lastRate).toBeNull();
      expect(empty.stats.changePercent).toBeNull();

      const single = buildPriceHistory(
        [
          makeVerifiedTrade({ tradeId: 'bad', satsPerXsl: 0, completedAt: BASE_NOW - 60 }),
          makeVerifiedTrade({ tradeId: 'ok', satsPerXsl: 6100, completedAt: BASE_NOW - 30 }),
        ],
        'all',
        BASE_NOW,
      );
      expect(single.points).toHaveLength(1);
      expect(single.candles).toHaveLength(1);
      expect(single.stats.changeSats).toBe(0);
      expect(single.stats.changePercent).toBe(0);
    });
  });

  describe('buildOrderbookDepth', () => {
    it('aggregates open orders by price level, ignores non-open orders, and builds cumulative bid/ask curves', () => {
      const orders: TradeOrder[] = [
        // Two open bids at 4900, one at 5000, one paused bid (must be ignored)
        makeOrder({ orderId: 'b1', side: 'buy', satsPerXsl: 4900, maxGrains: 2 * ONE_XSL }),
        makeOrder({ orderId: 'b2', side: 'buy', satsPerXsl: 4900, maxGrains: 3 * ONE_XSL }),
        makeOrder({ orderId: 'b3', side: 'buy', satsPerXsl: 5000, maxGrains: 4 * ONE_XSL }),
        makeOrder({
          orderId: 'b-paused',
          side: 'buy',
          status: 'paused',
          satsPerXsl: 5050,
          maxGrains: 10 * ONE_XSL,
        }),
        // Open asks at 5200 and 5400, plus a filled ask (must be ignored)
        makeOrder({ orderId: 'a1', side: 'sell', satsPerXsl: 5200, maxGrains: 2 * ONE_XSL }),
        makeOrder({ orderId: 'a2', side: 'sell', satsPerXsl: 5400, maxGrains: 5 * ONE_XSL }),
        makeOrder({
          orderId: 'a-filled',
          side: 'sell',
          status: 'filled',
          satsPerXsl: 5100,
          maxGrains: 10 * ONE_XSL,
        }),
      ];

      const depth = buildOrderbookDepth(orders);

      expect(depth.bestBid).toBe(5000);
      expect(depth.bestAsk).toBe(5200);
      expect(depth.midPrice).toBe(5100);
      expect(depth.spreadSats).toBe(200);
      expect(depth.spreadPercent).toBeCloseTo((200 / 5100) * 100, 4);
      expect(depth.crossed).toBe(false);
      expect(depth.bidOrderCount).toBe(3);
      expect(depth.askOrderCount).toBe(2);

      // Bids sorted ascending by price (left-to-right), cumulative highest at deepest price
      expect(depth.bids).toHaveLength(2);
      expect(depth.bids[0]).toMatchObject({
        priceSats: 4900,
        orderCount: 2,
        levelGrains: 5 * ONE_XSL,
        cumulativeGrains: 9 * ONE_XSL,
      });
      expect(depth.bids[1]).toMatchObject({
        priceSats: 5000,
        orderCount: 1,
        levelGrains: 4 * ONE_XSL,
        cumulativeGrains: 4 * ONE_XSL,
      });

      // Asks sorted ascending by price, cumulative increasing away from bestAsk
      expect(depth.asks).toHaveLength(2);
      expect(depth.asks[0]).toMatchObject({
        priceSats: 5200,
        orderCount: 1,
        levelGrains: 2 * ONE_XSL,
        cumulativeGrains: 2 * ONE_XSL,
      });
      expect(depth.asks[1]).toMatchObject({
        priceSats: 5400,
        orderCount: 1,
        levelGrains: 5 * ONE_XSL,
        cumulativeGrains: 7 * ONE_XSL,
      });

      expect(depth.totalBidGrains).toBe(9 * ONE_XSL);
      expect(depth.totalAskGrains).toBe(7 * ONE_XSL);
      expect(depth.maxCumulativeGrains).toBe(9 * ONE_XSL);
    });

    it('detects crossed books and handles one-sided or empty books', () => {
      const crossed = buildOrderbookDepth([
        makeOrder({ orderId: 'b', side: 'buy', satsPerXsl: 5300, maxGrains: ONE_XSL }),
        makeOrder({ orderId: 'a', side: 'sell', satsPerXsl: 5200, maxGrains: ONE_XSL }),
      ]);
      expect(crossed.crossed).toBe(true);
      expect(crossed.spreadSats).toBe(-100);

      const oneSided = buildOrderbookDepth([
        makeOrder({ orderId: 'b', side: 'buy', satsPerXsl: 5000, maxGrains: ONE_XSL }),
      ]);
      expect(oneSided.bestBid).toBe(5000);
      expect(oneSided.bestAsk).toBeNull();
      expect(oneSided.midPrice).toBe(5000);
      expect(oneSided.spreadSats).toBeNull();

      const empty = buildOrderbookDepth([]);
      expect(empty.bids).toHaveLength(0);
      expect(empty.asks).toHaveLength(0);
      expect(empty.midPrice).toBeNull();
    });
  });

  describe('formatters & ticks', () => {
    it('formats compact numbers, XSL grains, signed percentages, and axis ticks', () => {
      expect(formatCompactNumber(950)).toBe('950');
      expect(formatCompactNumber(14_500)).toBe('14.5k');
      expect(formatCompactNumber(2_500_000)).toBe('2.5M');
      expect(formatCompactXslFromGrains(250_000_000)).toBe('2.5');
      expect(formatSignedPercent(4.256)).toBe('+4.26%');
      expect(formatSignedPercent(-1.2)).toBe('-1.20%');
      expect(formatSignedPercent(null)).toBe('—');
      expect(computeAxisTicks(100, 400, 4)).toEqual([100, 200, 300, 400]);
    });
  });
});

describe('TradeMarketChart component', () => {
  let container: HTMLDivElement;
  let root: Root;

  const sampleOrders: TradeOrder[] = [
    makeOrder({ orderId: 'b1', side: 'buy', satsPerXsl: 4850, maxGrains: 5 * ONE_XSL }),
    makeOrder({ orderId: 'b2', side: 'buy', satsPerXsl: 5000, maxGrains: 3 * ONE_XSL }),
    makeOrder({ orderId: 'a1', side: 'sell', satsPerXsl: 5150, maxGrains: 4 * ONE_XSL }),
    makeOrder({ orderId: 'a2', side: 'sell', satsPerXsl: 5350, maxGrains: 6 * ONE_XSL }),
  ];

  const nowSec = Math.floor(Date.now() / 1000);
  const sampleTrades: VerifiedTradeRecord[] = [
    makeVerifiedTrade({
      tradeId: 'old',
      satsPerXsl: 4700,
      completedAt: nowSec - 45 * 86400,
      chainVerified: false,
    }),
    makeVerifiedTrade({
      tradeId: 'mid',
      satsPerXsl: 4950,
      completedAt: nowSec - 6 * 3600,
      chainVerified: true,
      chainConfirmations: 18,
    }),
    makeVerifiedTrade({
      tradeId: 'latest',
      satsPerXsl: 5100,
      completedAt: nowSec - 1800,
      chainVerified: true,
      chainConfirmations: 3,
    }),
  ];

  const sampleSummary: MarketSummary = {
    bestBidSatsPerXsl: 5000,
    bestAskSatsPerXsl: 5150,
    lastTradeSatsPerXsl: 5100,
    openOrdersCount: 4,
    openBuyCount: 2,
    openSellCount: 2,
    verifiedTrades7dCount: 2,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('renders split view with both price history and depth charts, supports mode/timeframe/unit toggles and layout tabs', () => {
    act(() => {
      root.render(
        <TradeMarketChart
          openOrders={sampleOrders}
          verifiedTrades={sampleTrades}
          marketSummary={sampleSummary}
          activeRailFilterLabel="LIGHTNING"
        />,
      );
    });

    expect(container.querySelector('[data-testid="price-history-pane"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="depth-chart-pane"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="price-series-line"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="depth-bid-series"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="depth-ask-series"]')).not.toBeNull();
    expect(container.textContent).toContain('RAIL: LIGHTNING');
    expect(container.textContent).toContain('VERIFIED RATES · NO VOLUME');

    // Toggle OHLC candlestick mode
    const ohlcBtn = container.querySelector('[data-testid="price-mode-ohlc"]') as HTMLButtonElement;
    act(() => {
      ohlcBtn.click();
    });
    expect(container.querySelector('[data-testid="price-series-ohlc"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="price-series-line"]')).toBeNull();

    // Switch layout to DEPTH CHART only
    const depthTab = container.querySelector('[data-testid="chart-layout-depth"]') as HTMLButtonElement;
    act(() => {
      depthTab.click();
    });
    expect(container.querySelector('[data-testid="price-history-pane"]')).toBeNull();
    expect(container.querySelector('[data-testid="depth-chart-pane"]')).not.toBeNull();

    // Switch depth Y-axis unit to SATS
    const satsBtn = container.querySelector('[data-testid="depth-unit-sats"]') as HTMLButtonElement;
    act(() => {
      satsBtn.click();
    });
    expect(container.querySelector('[data-testid="depth-chart-pane"]')?.textContent).toContain(
      'CUMULATIVE SATS',
    );

    // Switch layout to PRICE HISTORY only and filter to 24H
    const priceTab = container.querySelector('[data-testid="chart-layout-price"]') as HTMLButtonElement;
    act(() => {
      priceTab.click();
    });
    expect(container.querySelector('[data-testid="price-history-pane"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="depth-chart-pane"]')).toBeNull();

    const tf24h = container.querySelector('[data-testid="timeframe-24h"]') as HTMLButtonElement;
    act(() => {
      tf24h.click();
    });
    expect(container.querySelector('[data-testid="price-chart-readout"]')?.textContent).toContain(
      '2 TRADES',
    );
  });

  it('updates live readouts on pointer hover over both SVGs and restores summary on leave', () => {
    act(() => {
      root.render(
        <TradeMarketChart
          openOrders={sampleOrders}
          verifiedTrades={sampleTrades}
          marketSummary={sampleSummary}
        />,
      );
    });

    const priceSvg = container.querySelector('[data-testid="price-chart-svg"]') as SVGSVGElement;
    const depthSvg = container.querySelector('[data-testid="depth-chart-svg"]') as SVGSVGElement;

    // Mock bounding boxes for deterministic hover coordinate mapping in jsdom
    priceSvg.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 640,
        height: 264,
        right: 640,
        bottom: 264,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    depthSvg.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 540,
        height: 264,
        right: 540,
        bottom: 264,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    // Hover near right edge of price history (latest chain-verified trade @ 5,100)
    act(() => {
      priceSvg.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 560 }));
    });
    const priceReadout = container.querySelector('[data-testid="price-chart-readout"]');
    expect(priceReadout?.textContent).toContain('5,100');
    expect(priceReadout?.textContent).toContain('CHAIN-VERIFIED (3 CONF)');

    act(() => {
      priceSvg.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(priceReadout?.textContent).toContain('3 TRADES');

    // Hover on bid side (left of mid) of depth chart
    act(() => {
      depthSvg.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 120 }));
    });
    const depthReadout = container.querySelector('[data-testid="depth-chart-readout"]');
    expect(depthReadout?.textContent).toContain('BID');
    expect(depthReadout?.textContent).toContain('4,850');
    expect(depthReadout?.textContent).toContain('ORDER @ LEVEL');

    // Hover on ask side (right of mid) of depth chart
    act(() => {
      depthSvg.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 460 }));
    });
    expect(depthReadout?.textContent).toContain('ASK');
    expect(depthReadout?.textContent).toContain('5,350');

    act(() => {
      depthSvg.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(depthReadout?.textContent).toContain('SPREAD');
  });

  it('renders empty states cleanly and allows recovering from an empty timeframe window', () => {
    const emptySummary: MarketSummary = {
      bestBidSatsPerXsl: null,
      bestAskSatsPerXsl: null,
      lastTradeSatsPerXsl: null,
      openOrdersCount: 0,
      openBuyCount: 0,
      openSellCount: 0,
      verifiedTrades7dCount: 0,
    };

    act(() => {
      root.render(
        <TradeMarketChart
          openOrders={[]}
          verifiedTrades={[]}
          marketSummary={emptySummary}
        />,
      );
    });

    expect(container.querySelector('[data-testid="price-chart-empty"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="depth-chart-empty"]')).not.toBeNull();

    // Render with only an old trade (> 24h), switch to 24H, then click SHOW ALL HISTORY
    act(() => {
      root.render(
        <TradeMarketChart
          openOrders={sampleOrders}
          verifiedTrades={[
            makeVerifiedTrade({
              tradeId: 'ancient',
              satsPerXsl: 4600,
              completedAt: nowSec - 20 * 86400,
            }),
          ]}
          marketSummary={sampleSummary}
        />,
      );
    });

    const tf24h = container.querySelector('[data-testid="timeframe-24h"]') as HTMLButtonElement;
    act(() => {
      tf24h.click();
    });
    expect(container.querySelector('[data-testid="price-chart-empty"]')?.textContent).toContain(
      'No verified trades in the last 24H',
    );

    const showAllBtn = container.querySelector(
      '[data-testid="price-chart-empty"] button',
    ) as HTMLButtonElement;
    act(() => {
      showAllBtn.click();
    });
    expect(container.querySelector('[data-testid="price-chart-svg"]')).not.toBeNull();
  });
});
