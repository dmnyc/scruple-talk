import React from 'react';
import { formatCount } from '../lib/format';
import type { TraderStats } from '../lib/trade-reputation';
import { useOptionalTrade } from '../state/TradeContext';

/**
 * Crisp 0px architectural chain-link SVG icon (replaces emoji glyphs that can render
 * as missing-glyph tofu boxes across headless/Linux fonts).
 */
export const ChainIcon: React.FC<{ size?: number }> = ({ size = 12 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="square"
    strokeLinejoin="miter"
    aria-hidden="true"
    style={{ display: 'inline-block', verticalAlign: '-0.12em', flexShrink: 0 }}
  >
    <path d="M6.5 5H2.5V11H6.5" />
    <path d="M9.5 5H13.5V11H9.5" />
    <path d="M5.5 8H10.5" />
  </svg>
);

interface TraderBadgeProps {
  pubkey: string;
  stats?: TraderStats;
  compact?: boolean;
}

/**
 * Privacy-safe inline trader reputation badge.
 * Displays ONLY verified trade count, chain-verified count, positive %, and open disputes.
 * NEVER displays per-user total volume or bought/sold amounts.
 */
export const TraderBadge: React.FC<TraderBadgeProps> = ({ pubkey, stats, compact = false }) => {
  const trade = useOptionalTrade();
  const resolved = stats ?? trade?.getTraderStats(pubkey);

  if (!resolved) return null;

  const hasTrades = resolved.verifiedTradesCount > 0;
  const hasDisputes = resolved.openDisputesCount > 0;

  if (!hasTrades && !hasDisputes) {
    return (
      <span className="trader-badge" data-testid="trader-badge">
        <span className="trader-badge-pill">NEW TRADER</span>
      </span>
    );
  }

  return (
    <span className="trader-badge" data-testid="trader-badge">
      <span
        className="trader-badge-pill verified"
        title={`${resolved.verifiedTradesCount} mutually verified ${
          resolved.verifiedTradesCount === 1 ? 'trade' : 'trades'
        }`}
      >
        {formatCount(resolved.verifiedTradesCount)} ✓
      </span>
      {resolved.chainVerifiedCount > 0 && (
        <span
          className="trader-badge-pill chain"
          title={`${resolved.chainVerifiedCount} chain-verified Scruple ${
            resolved.chainVerifiedCount === 1 ? 'trade' : 'trades'
          }`}
        >
          <ChainIcon size={11} />
          <span>{formatCount(resolved.chainVerifiedCount)}</span>
        </span>
      )}
      {resolved.positivePercent !== null && (
        <span
          className="trader-badge-pill"
          title={`${resolved.positiveCount} positive · ${resolved.neutralCount} neutral · ${resolved.negativeCount} negative`}
        >
          {resolved.positivePercent}%{compact ? '' : ' POS'}
        </span>
      )}
      {hasDisputes && (
        <span
          className="trader-badge-pill dispute"
          title={`${resolved.openDisputesCount} open ${
            resolved.openDisputesCount === 1 ? 'dispute' : 'disputes'
          }`}
        >
          ! {formatCount(resolved.openDisputesCount)}{' '}
          {resolved.openDisputesCount === 1 ? 'DISPUTE' : 'DISPUTES'}
        </span>
      )}
    </span>
  );
};

interface TraderStatsStripProps {
  stats: TraderStats;
}

/**
 * Privacy-safe 4-column trader reputation summary strip for profile views.
 * Exposes ONLY counts and percentages — NEVER bought/sold totals or volume.
 */
export const TraderStatsStrip: React.FC<TraderStatsStripProps> = ({ stats }) => {
  const ratedCount = stats.positiveCount + stats.neutralCount + stats.negativeCount;

  return (
    <div className="trader-stats-grid" data-testid="trader-stats-strip">
      <div className="trader-stat-box">
        <div className={`trader-stat-val ${stats.verifiedTradesCount > 0 ? 'olive' : ''}`}>
          {formatCount(stats.verifiedTradesCount)}
        </div>
        <div className="trader-stat-label">VERIFIED TRADES</div>
      </div>

      <div className="trader-stat-box">
        <div className="trader-stat-val">{formatCount(stats.chainVerifiedCount)}</div>
        <div className="trader-stat-label">CHAIN-VERIFIED</div>
      </div>

      <div className="trader-stat-box">
        <div className={`trader-stat-val ${stats.positivePercent !== null ? 'olive' : ''}`}>
          {stats.positivePercent !== null ? `${stats.positivePercent}%` : '—'}
        </div>
        <div className="trader-stat-label">
          POSITIVE{ratedCount > 0 ? ` (${formatCount(ratedCount)})` : ''}
        </div>
      </div>

      <div className="trader-stat-box">
        <div className={`trader-stat-val ${stats.openDisputesCount > 0 ? 'rust' : ''}`}>
          {formatCount(stats.openDisputesCount)}
        </div>
        <div className="trader-stat-label">OPEN DISPUTES</div>
      </div>
    </div>
  );
};
