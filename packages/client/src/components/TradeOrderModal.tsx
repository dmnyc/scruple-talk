import React, { useEffect, useMemo, useState } from 'react';
import {
  BTC_RAILS,
  calcSatsTotal,
  formatGrains,
  formatXslFromGrains,
  GRAINS_PER_XSL,
  SCRUPLE_RAILS,
  SCRUPLE_SYMBOL,
  validateTradeOrderInput,
  type BtcRail,
  type OrderSide,
  type OrderStatus,
  type ScrupleRail,
  type TradeOrder,
  type TradeRail,
} from '@scruple-talk/shared';
import { formatCount } from '../lib/format';
import { useTrade } from '../state/TradeContext';

export function formatRailLabel(rail: TradeRail): string {
  switch (rail) {
    case 'btc-onchain':
      return 'BTC On-Chain';
    case 'btc-lightning':
      return 'Lightning';
    case 'xsl-l1':
      return 'Scruple L1';
    case 'xsl-ecash':
      return 'Scruple eCash';
  }
}

export function formatBtcFromSats(sats: number): string {
  if (!Number.isFinite(sats) || sats <= 0) return '0 BTC';
  const val = BigInt(Math.trunc(sats));
  const whole = val / 100_000_000n;
  const frac = (val % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole.toString()}.${frac} BTC` : `${whole.toString()} BTC`;
}

/**
 * Exact decimal XSL string -> integer grains conversion without floating-point drift.
 * Accepts up to 8 decimal places (1 ℈ = 100,000,000 grains).
 */
export function parseXslToGrains(raw: string): number | null {
  const cleaned = raw.trim().replace(/,/g, '');
  if (!cleaned) return null;
  if (!/^\d+(?:\.\d{0,8})?$/.test(cleaned)) return null;
  const [wholeStr, fracStr = ''] = cleaned.split('.');
  const whole = BigInt(wholeStr || '0');
  const frac = BigInt(fracStr.padEnd(8, '0'));
  const total = whole * GRAINS_PER_XSL + frac;
  if (total <= 0n || total > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(total);
}

interface TradeOrderModalProps {
  open: boolean;
  editingOrder?: TradeOrder | null;
  onClose: () => void;
  onSaved?: (order: TradeOrder) => void;
}

export const TradeOrderModal: React.FC<TradeOrderModalProps> = ({
  open,
  editingOrder = null,
  onClose,
  onSaved,
}) => {
  const { publishOrder, updateOrderStatus, deleteOrder } = useTrade();

  const [side, setSide] = useState<OrderSide>('sell');
  const [minXsl, setMinXsl] = useState('1');
  const [maxXsl, setMaxXsl] = useState('10');
  const [satsPerXslInput, setSatsPerXslInput] = useState('50000');
  const [btcRails, setBtcRails] = useState<BtcRail[]>(['btc-lightning', 'btc-onchain']);
  const [xslRails, setXslRails] = useState<ScrupleRail[]>(['xsl-l1']);
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [statusBusy, setStatusBusy] = useState<OrderStatus | 'delete' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSubmitting(false);
    setStatusBusy(null);
    if (editingOrder) {
      setSide(editingOrder.side);
      setMinXsl(formatXslFromGrains(editingOrder.minGrains));
      setMaxXsl(formatXslFromGrains(editingOrder.maxGrains));
      setSatsPerXslInput(String(editingOrder.satsPerXsl));
      setBtcRails([...editingOrder.btcRails]);
      setXslRails([...editingOrder.xslRails]);
      setNotes(editingOrder.notes);
    } else {
      setSide('sell');
      setMinXsl('1');
      setMaxXsl('10');
      setSatsPerXslInput('50000');
      setBtcRails(['btc-lightning', 'btc-onchain']);
      setXslRails(['xsl-l1']);
      setNotes('');
    }
  }, [open, editingOrder]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting && !statusBusy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, submitting, statusBusy, onClose]);

  const minGrains = useMemo(() => parseXslToGrains(minXsl), [minXsl]);
  const maxGrains = useMemo(() => parseXslToGrains(maxXsl), [maxXsl]);
  const satsPerXsl = useMemo(() => {
    const cleaned = satsPerXslInput.trim().replace(/,/g, '');
    if (!/^\d+$/.test(cleaned)) return null;
    const parsed = Number(cleaned);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }, [satsPerXslInput]);

  const minSatsTotal = useMemo(
    () => (minGrains && satsPerXsl ? calcSatsTotal(minGrains, satsPerXsl) : 0),
    [minGrains, satsPerXsl],
  );
  const maxSatsTotal = useMemo(
    () => (maxGrains && satsPerXsl ? calcSatsTotal(maxGrains, satsPerXsl) : 0),
    [maxGrains, satsPerXsl],
  );

  if (!open) return null;

  const toggleBtcRail = (rail: BtcRail) => {
    setBtcRails((prev) =>
      prev.includes(rail) ? prev.filter((r) => r !== rail) : [...prev, rail],
    );
  };

  const toggleXslRail = (rail: ScrupleRail) => {
    setXslRails((prev) =>
      prev.includes(rail) ? prev.filter((r) => r !== rail) : [...prev, rail],
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!minGrains) {
      setError('Enter a valid minimum amount in Scruple (up to 8 decimal places).');
      return;
    }
    if (!maxGrains) {
      setError('Enter a valid maximum amount in Scruple (up to 8 decimal places).');
      return;
    }
    if (maxGrains < minGrains) {
      setError('Maximum amount must be greater than or equal to minimum amount.');
      return;
    }
    if (!satsPerXsl) {
      setError('Enter a valid positive integer price in sats per 1 ℈.');
      return;
    }
    if (btcRails.length === 0) {
      setError('Select at least one Bitcoin settlement rail.');
      return;
    }
    if (xslRails.length === 0) {
      setError('Select at least one Scruple settlement rail.');
      return;
    }

    const previewCheck = validateTradeOrderInput({
      orderId: editingOrder?.orderId ?? 'preview',
      side,
      status: editingOrder?.status === 'paused' ? 'paused' : 'open',
      minGrains,
      maxGrains,
      satsPerXsl,
      btcRails,
      xslRails,
      notes: notes.trim(),
    });
    if (!previewCheck.ok) {
      setError(previewCheck.error);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const saved = await publishOrder({
        ...(editingOrder ? { orderId: editingOrder.orderId } : {}),
        side,
        status: editingOrder?.status === 'paused' ? 'paused' : 'open',
        minGrains,
        maxGrains,
        satsPerXsl,
        btcRails,
        xslRails,
        notes: notes.trim(),
      });
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to publish trade order.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickStatus = async (nextStatus: OrderStatus) => {
    if (!editingOrder) return;
    setStatusBusy(nextStatus);
    setError(null);
    try {
      const updated = await updateOrderStatus(editingOrder, nextStatus);
      onSaved?.(updated);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update order status.');
    } finally {
      setStatusBusy(null);
    }
  };

  const handleDeleteOrder = async () => {
    if (!editingOrder) return;
    setStatusBusy('delete');
    setError(null);
    try {
      await deleteOrder(editingOrder.orderId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete order.');
    } finally {
      setStatusBusy(null);
    }
  };

  const busy = submitting || statusBusy !== null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="trade-order-modal-title"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className="modal-dialog modal-dialog-wide"
        data-testid="trade-order-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <div className="eyebrow" style={{ marginBottom: '0.35rem' }}>
              KIND 38383 · NIP-70 ORDERBOOK LISTING
            </div>
            <h2 id="trade-order-modal-title" className="modal-title">
              {editingOrder ? 'Manage order listing' : 'Post P2P trade order'}
            </h2>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            disabled={busy}
            aria-label="Close order modal"
          >
            ×
          </button>
        </div>

        <form className="modal-body" onSubmit={(e) => void handleSubmit(e)}>
          {editingOrder && (
            <div className="trade-status-controls">
              <span className="mono-micro" style={{ color: 'var(--muted)', marginRight: 'auto' }}>
                STATUS: <strong style={{ color: 'var(--ink)' }}>{editingOrder.status.toUpperCase()}</strong>
              </span>
              {editingOrder.status === 'open' ? (
                <button
                  type="button"
                  className="btn btn-xs btn-subtle"
                  disabled={busy}
                  onClick={() => void handleQuickStatus('paused')}
                >
                  {statusBusy === 'paused' ? 'PAUSING…' : 'PAUSE ORDER'}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-xs btn-olive"
                  disabled={busy}
                  onClick={() => void handleQuickStatus('open')}
                >
                  {statusBusy === 'open' ? 'RESUMING…' : 'RESUME OPEN'}
                </button>
              )}
              <button
                type="button"
                className="btn btn-xs btn-subtle"
                disabled={busy}
                onClick={() => void handleQuickStatus('filled')}
              >
                {statusBusy === 'filled' ? 'UPDATING…' : 'MARK FILLED'}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-rust-outline"
                disabled={busy}
                onClick={() => void handleQuickStatus('cancelled')}
              >
                {statusBusy === 'cancelled' ? 'CANCELLING…' : 'CANCEL ORDER'}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                disabled={busy}
                onClick={() => void handleDeleteOrder()}
              >
                {statusBusy === 'delete' ? 'DELETING…' : 'DELETE'}
              </button>
            </div>
          )}

          {/* Side toggle */}
          <label className="field-label">ORDER SIDE</label>
          <div className="trade-side-toggle" role="radiogroup" aria-label="Order side">
            <button
              type="button"
              role="radio"
              aria-checked={side === 'buy'}
              className={`trade-side-opt ${side === 'buy' ? 'active-buy' : ''}`}
              disabled={busy}
              onClick={() => setSide('buy')}
            >
              BUY <span className="glyph">{SCRUPLE_SYMBOL}</span> SCRUPLE (PAY BTC)
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={side === 'sell'}
              className={`trade-side-opt ${side === 'sell' ? 'active-sell' : ''}`}
              disabled={busy}
              onClick={() => setSide('sell')}
            >
              SELL <span className="glyph">{SCRUPLE_SYMBOL}</span> SCRUPLE (RECEIVE BTC)
            </button>
          </div>

          {/* Min & Max Scruple */}
          <div className="trade-form-grid">
            <div>
              <label htmlFor="order-min-xsl" className="field-label">
                MIN AMOUNT (<span className="glyph">{SCRUPLE_SYMBOL}</span> XSL)
              </label>
              <input
                id="order-min-xsl"
                type="text"
                inputMode="decimal"
                className="input input-mono"
                value={minXsl}
                onChange={(e) => setMinXsl(e.target.value)}
                placeholder="1"
                disabled={busy}
                required
              />
              <div className="mono-micro muted" style={{ marginTop: '0.28rem' }}>
                {minGrains ? formatGrains(minGrains) : 'Up to 8 decimals'}
              </div>
            </div>

            <div>
              <label htmlFor="order-max-xsl" className="field-label">
                MAX AMOUNT (<span className="glyph">{SCRUPLE_SYMBOL}</span> XSL)
              </label>
              <input
                id="order-max-xsl"
                type="text"
                inputMode="decimal"
                className="input input-mono"
                value={maxXsl}
                onChange={(e) => setMaxXsl(e.target.value)}
                placeholder="10"
                disabled={busy}
                required
              />
              <div className="mono-micro muted" style={{ marginTop: '0.28rem' }}>
                {maxGrains ? formatGrains(maxGrains) : 'Up to 8 decimals'}
              </div>
            </div>
          </div>

          {/* Price */}
          <div style={{ marginBottom: '1rem' }}>
            <label htmlFor="order-sats-per-xsl" className="field-label">
              PRICE (SATS PER 1 <span className="glyph">{SCRUPLE_SYMBOL}</span>)
            </label>
            <input
              id="order-sats-per-xsl"
              type="text"
              inputMode="numeric"
              className="input input-mono"
              value={satsPerXslInput}
              onChange={(e) => setSatsPerXslInput(e.target.value)}
              placeholder="50000"
              disabled={busy}
              required
            />
          </div>

          {/* Live Calculation Preview */}
          <div className="trade-calc-preview">
            <dl className="ledger-dl">
              <div className="ledger-row">
                <dt>LISTED RATE</dt>
                <dd>
                  {satsPerXsl ? `${formatCount(satsPerXsl)} sats / ${SCRUPLE_SYMBOL}` : '—'}
                </dd>
              </div>
              <div className="ledger-row">
                <dt>MIN FILL TOTAL</dt>
                <dd>
                  {minSatsTotal > 0
                    ? `${formatCount(minSatsTotal)} sats (${formatBtcFromSats(minSatsTotal)})`
                    : '—'}
                </dd>
              </div>
              <div className="ledger-row">
                <dt>MAX FILL TOTAL</dt>
                <dd>
                  {maxSatsTotal > 0
                    ? `${formatCount(maxSatsTotal)} sats (${formatBtcFromSats(maxSatsTotal)})`
                    : '—'}
                </dd>
              </div>
            </dl>
          </div>

          {/* Settlement Rails */}
          <div className="trade-form-grid">
            <div>
              <label className="field-label">ACCEPTED BITCOIN RAILS</label>
              <div className="rail-toggle-grid" style={{ gridTemplateColumns: '1fr', marginBottom: 0 }}>
                {BTC_RAILS.map((rail) => {
                  const selected = btcRails.includes(rail);
                  return (
                    <button
                      key={rail}
                      type="button"
                      className={`rail-toggle-btn ${selected ? 'selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => toggleBtcRail(rail)}
                    >
                      <span>{formatRailLabel(rail)}</span>
                      <span>{selected ? '✓' : '+'}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="field-label">ACCEPTED SCRUPLE RAILS</label>
              <div className="rail-toggle-grid" style={{ gridTemplateColumns: '1fr', marginBottom: 0 }}>
                {SCRUPLE_RAILS.map((rail) => {
                  const selected = xslRails.includes(rail);
                  return (
                    <button
                      key={rail}
                      type="button"
                      className={`rail-toggle-btn ${selected ? 'selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => toggleXslRail(rail)}
                    >
                      <span>{formatRailLabel(rail)}</span>
                      <span>{selected ? '✓' : '+'}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Optional Terms */}
          <div style={{ marginTop: '1rem' }}>
            <label htmlFor="order-terms-notes" className="field-label">
              TERMS &amp; NOTES (OPTIONAL)
            </label>
            <textarea
              id="order-terms-notes"
              className="textarea"
              style={{ minHeight: '78px' }}
              maxLength={400}
              placeholder="e.g. Fast Lightning or 0-conf clean Scruple L1 accepted. Online 12:00–22:00 UTC."
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              disabled={busy}
            />
          </div>

          {error && (
            <div className="callout" role="alert" style={{ marginTop: '0.85rem' }}>
              {error}
            </div>
          )}

          <div className="trade-modal-footer">
            <span className="mono-micro muted">
              PUBLISHED TO EXCLUSIVE RELAY · NEGOTIATIONS STAY NIP-44 ENCRYPTED
            </span>
            <div style={{ display: 'flex', gap: '0.55rem' }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onClose}
                disabled={busy}
              >
                CLOSE
              </button>
              <button type="submit" className="btn btn-sm" disabled={busy}>
                {submitting
                  ? 'SIGNING ORDER…'
                  : editingOrder
                    ? 'SAVE ORDER CHANGES →'
                    : 'PUBLISH ORDER →'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
