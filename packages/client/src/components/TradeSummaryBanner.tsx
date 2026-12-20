import React from 'react';
import { SCRUPLE_SYMBOL } from '@scruple-talk/shared';
import { formatCount } from '../lib/format';
import { useOptionalTrade } from '../state/TradeContext';

interface TradeSummaryBannerProps {
  onNavigate: (path: string) => void;
}

function formatRate(satsPerXsl: number | null): string {
  if (satsPerXsl === null) return '—';
  return `${formatCount(satsPerXsl)}`;
}

/**
 * Compact archival-ledger banner displayed at the top of `/c/p2p-trading`.
 * Displays ONLY top-of-book rates, last verified trade rate, and open order count (NO volume).
 */
export const TradeSummaryBanner: React.FC<TradeSummaryBannerProps> = ({ onNavigate }) => {
  const trade = useOptionalTrade();
  const summary = trade?.marketSummary;

  return (
    <section
      className="trade-banner"
      data-testid="trade-summary-banner"
      aria-label="Scruple P2P Orderbook summary"
    >
      <div className="trade-banner-main">
        <div className="eyebrow">P2P ORDERBOOK · ZERO-DM WORKBENCH</div>
        <h2 className="trade-banner-title">
          Trade <span className="glyph">{SCRUPLE_SYMBOL}</span> Scruple for Bitcoin{' '}
          <em>directly on the ledger.</em>
        </h2>
      </div>

      <div className="trade-banner-metrics">
        <div className="trade-banner-metric">
          <div className="trade-banner-metric-label">BEST BID</div>
          <div className="trade-banner-metric-val bid">
            {formatRate(summary?.bestBidSatsPerXsl ?? null)}{' '}
            {summary?.bestBidSatsPerXsl !== null && summary?.bestBidSatsPerXsl !== undefined && (
              <span className="muted" style={{ fontSize: '0.62rem' }}>
                sats/<span className="glyph">{SCRUPLE_SYMBOL}</span>
              </span>
            )}
          </div>
        </div>

        <div className="trade-banner-metric">
          <div className="trade-banner-metric-label">BEST ASK</div>
          <div className="trade-banner-metric-val ask">
            {formatRate(summary?.bestAskSatsPerXsl ?? null)}{' '}
            {summary?.bestAskSatsPerXsl !== null && summary?.bestAskSatsPerXsl !== undefined && (
              <span className="muted" style={{ fontSize: '0.62rem' }}>
                sats/<span className="glyph">{SCRUPLE_SYMBOL}</span>
              </span>
            )}
          </div>
        </div>

        <div className="trade-banner-metric">
          <div className="trade-banner-metric-label">LAST RATE</div>
          <div className="trade-banner-metric-val">
            {formatRate(summary?.lastTradeSatsPerXsl ?? null)}{' '}
            {summary?.lastTradeSatsPerXsl !== null &&
              summary?.lastTradeSatsPerXsl !== undefined && (
                <span className="muted" style={{ fontSize: '0.62rem' }}>
                  sats/<span className="glyph">{SCRUPLE_SYMBOL}</span>
                </span>
              )}
          </div>
        </div>

        <div className="trade-banner-metric">
          <div className="trade-banner-metric-label">OPEN ORDERS</div>
          <div className="trade-banner-metric-val">
            {formatCount(summary?.openOrdersCount ?? 0)}
          </div>
        </div>
      </div>

      <div className="trade-banner-actions">
        <a
          href="/trade"
          className="btn btn-sm"
          data-testid="open-orderbook-btn"
          onClick={(e) => {
            e.preventDefault();
            onNavigate('/trade');
          }}
        >
          OPEN ORDERBOOK <span className="arrow">→</span>
        </a>
      </div>
    </section>
  );
};
