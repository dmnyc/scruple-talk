import React, { useCallback, useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import {
  calcSatsTotal,
  extractScashToken,
  formatGrains,
  formatXslFromGrains,
  isHex64,
  isValidTxid,
  SCRUPLE_SYMBOL,
  SUGGESTED_REVIEW_TAGS,
  validateBtcAddressOrInvoice,
  validateScrupleTradeAddress,
  type BtcRail,
  type ReviewRating,
  type ScrupleRail,
  type TradeOrder,
  type TradeVerifyTxResponse,
} from '@scruple-talk/shared';
import {
  copyToClipboard,
  explorerTxUrl,
  formatCount,
  formatRelativeTime,
  truncateMiddle,
} from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { generateTradeId, type ActiveTrade } from '../lib/trade-crypto';
import { useAuth } from '../state/AuthContext';
import { useConfig } from '../state/ConfigContext';
import { useTrade } from '../state/TradeContext';
import { useProfile } from '../state/useProfile';
import { Avatar } from './Avatar';
import { AuthorName } from './AuthorName';
import { ChainIcon, TraderBadge } from './TraderBadge';
import {
  formatBtcFromSats,
  formatRailLabel,
  parseXslToGrains,
} from './TradeOrderModal';

interface TradeWorkbenchModalProps {
  open: boolean;
  /** Provided when taking a listing from the Orderbook (starts Step 1). */
  order?: TradeOrder | null;
  /** Provided when opening an existing private trade (Steps 2–4). */
  tradeId?: string | null;
  onClose: () => void;
  onNavigate: (path: string) => void;
  onTradeStarted?: (tradeId: string) => void;
}

function useQrDataUrl(value: string | null): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!value) {
      setUrl(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(value, {
      width: 160,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#17140d',
        light: '#faf7ef',
      },
    })
      .then((dataUrl) => {
        if (!cancelled) setUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [value]);

  return url;
}

function resolveStepIndex(trade: ActiveTrade | null): 1 | 2 | 3 | 4 {
  if (!trade) return 1;
  switch (trade.status) {
    case 'proposed':
    case 'countered':
      return 2;
    case 'accepted':
    case 'leg1_sent':
      return 3;
    case 'both_legs_sent':
    case 'awaiting_receipt':
    case 'completed':
      return 4;
    case 'declined':
    case 'cancelled':
      return 2;
  }
}

export const TradeWorkbenchModal: React.FC<TradeWorkbenchModalProps> = ({
  open,
  order = null,
  tradeId = null,
  onClose,
  onNavigate,
  onTradeStarted,
}) => {
  const { pubkey } = useAuth();
  const { config } = useConfig();
  const {
    activeTradesById,
    nip44Supported,
    sendTradeStep,
    publishTradeReceipt,
    publishTradeReview,
    updateOrderStatus,
    verifyTradeTx,
    attestTradeTx,
    simulateTradeTx,
  } = useTrade();

  const trade: ActiveTrade | null = tradeId ? (activeTradesById.get(tradeId) ?? null) : null;
  const counterpartyPubkey = trade ? trade.counterpartyPubkey : (order?.pubkey ?? null);
  const counterpartyProfile = useProfile(counterpartyPubkey);

  // Step 1 (Take / Counter-Offer) form state
  const [takeXslInput, setTakeXslInput] = useState('');
  const [useCounterRate, setUseCounterRate] = useState(false);
  const [takeRateInput, setTakeRateInput] = useState('');
  const [takeBtcRail, setTakeBtcRail] = useState<BtcRail>('btc-lightning');
  const [takeXslRail, setTakeXslRail] = useState<ScrupleRail>('xsl-l1');
  const [takeReceiveAddr, setTakeReceiveAddr] = useState('');
  const [takeNote, setTakeNote] = useState('');

  // Step 2 (Maker Accept / Counter / Decline) state
  const [makerReceiveAddr, setMakerReceiveAddr] = useState('');
  const [makerNote, setMakerNote] = useState('');
  const [showCounterForm, setShowCounterForm] = useState(false);
  const [counterXslInput, setCounterXslInput] = useState('');
  const [counterRateInput, setCounterRateInput] = useState('');
  const [counterNote, setCounterNote] = useState('');
  const [showDeclineForm, setShowDeclineForm] = useState(false);
  const [declineReason, setDeclineReason] = useState('');

  // Step 3 (Settlement) state
  const [xslTxidInput, setXslTxidInput] = useState('');
  const [xslEcashInput, setXslEcashInput] = useState('');
  const [btcTxidInput, setBtcTxidInput] = useState('');
  const [btcPreimageInput, setBtcPreimageInput] = useState('');
  const [legNoteInput, setLegNoteInput] = useState('');

  const [txVerification, setTxVerification] = useState<TradeVerifyTxResponse | null>(null);
  const [verifyingTx, setVerifyingTx] = useState(false);
  const [attestingTx, setAttestingTx] = useState(false);
  const [attestMessage, setAttestMessage] = useState<string | null>(null);
  const [simulatingTx, setSimulatingTx] = useState(false);

  // Inline quick notes
  const [notesOpen, setNotesOpen] = useState(false);
  const [quickNoteText, setQuickNoteText] = useState('');

  // Step 4 (Completion, Review, Dispute, Post-trade order update)
  const [reviewRating, setReviewRating] = useState<ReviewRating>('positive');
  const [reviewTags, setReviewTags] = useState<string[]>(['fast', 'smooth']);
  const [reviewComment, setReviewComment] = useState('');
  const [showDisputeForm, setShowDisputeForm] = useState(false);
  const [disputeText, setDisputeText] = useState('');
  const [orderUpdateDone, setOrderUpdateDone] = useState<string | null>(null);

  // Generic busy / feedback state
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Initialize Step 1 defaults whenever opening for a new order
  useEffect(() => {
    if (!open || !order || trade) return;
    setTakeXslInput(formatXslFromGrains(order.minGrains));
    setUseCounterRate(false);
    setTakeRateInput(String(order.satsPerXsl));
    setTakeBtcRail(order.btcRails[0] ?? 'btc-lightning');
    setTakeXslRail(order.xslRails[0] ?? 'xsl-l1');
    setTakeReceiveAddr('');
    setTakeNote('');
    setError(null);
  }, [open, order, trade]);

  // Sync Step 2 counter defaults & reset transient state when switching tradeId
  useEffect(() => {
    if (!open || !trade) return;
    setCounterXslInput(formatXslFromGrains(trade.grains));
    setCounterRateInput(String(trade.satsPerXsl));
    setShowCounterForm(false);
    setShowDeclineForm(false);
    setShowDisputeForm(false);
    setOrderUpdateDone(null);
    setAttestMessage(null);
    setError(null);
    if (trade.side === 'buy' && trade.xslRail === 'xsl-ecash' && !makerReceiveAddr) {
      setMakerReceiveAddr('ecash-private-workbench');
    }
  }, [open, trade?.tradeId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busyAction) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busyAction, onClose]);

  // Recipient destinations for each leg during Step 3
  const xslRecipientAddress = useMemo(() => {
    if (!trade) return null;
    return trade.side === 'sell' ? trade.takerReceiveAddress : trade.makerReceiveAddress;
  }, [trade]);

  const btcRecipientAddress = useMemo(() => {
    if (!trade) return null;
    return trade.side === 'sell' ? trade.makerReceiveAddress : trade.takerReceiveAddress;
  }, [trade]);

  const xslQrUrl = useQrDataUrl(
    trade && trade.xslRail === 'xsl-l1' ? xslRecipientAddress : null,
  );
  const btcQrUrl = useQrDataUrl(trade ? btcRecipientAddress : null);

  // Auto-verify submitted Scruple L1 txid live
  const submittedXslTxid = trade?.xslLeg?.rail === 'xsl-l1' ? (trade.xslLeg.txid ?? null) : null;
  const runVerifyXslTx = useCallback(
    async (txid: string) => {
      if (!isValidTxid(txid)) return;
      setVerifyingTx(true);
      try {
        const res = await verifyTradeTx(txid, {
          ...(xslRecipientAddress && trade?.xslRail === 'xsl-l1'
            ? { address: xslRecipientAddress }
            : {}),
          ...(trade ? { minGrains: trade.grains } : {}),
        });
        setTxVerification(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to verify Scruple transaction.');
      } finally {
        setVerifyingTx(false);
      }
    },
    [verifyTradeTx, xslRecipientAddress, trade],
  );

  useEffect(() => {
    if (!open || !submittedXslTxid) {
      setTxVerification(null);
      return;
    }
    void runVerifyXslTx(submittedXslTxid);
  }, [open, submittedXslTxid, runVerifyXslTx]);

  // Live validation for Step 1 taker address
  const takerReceivesXsl = order ? order.side === 'sell' : false;
  const step1Grains = useMemo(() => parseXslToGrains(takeXslInput), [takeXslInput]);
  const step1Rate = useMemo(() => {
    if (!order) return null;
    if (!useCounterRate) return order.satsPerXsl;
    const cleaned = takeRateInput.trim().replace(/,/g, '');
    if (!/^\d+$/.test(cleaned)) return null;
    const parsed = Number(cleaned);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }, [order, useCounterRate, takeRateInput]);

  const step1SatsTotal = useMemo(
    () => (step1Grains && step1Rate ? calcSatsTotal(step1Grains, step1Rate) : 0),
    [step1Grains, step1Rate],
  );

  const step1AddrValidation = useMemo(() => {
    if (!order) return null;
    if (takerReceivesXsl) {
      if (takeXslRail === 'xsl-ecash') return { ok: true as const };
      if (!takeReceiveAddr.trim()) return null;
      return validateScrupleTradeAddress(takeReceiveAddr.trim(), config.network);
    }
    if (!takeReceiveAddr.trim()) return null;
    return validateBtcAddressOrInvoice(takeReceiveAddr.trim(), takeBtcRail);
  }, [order, takerReceivesXsl, takeXslRail, takeBtcRail, takeReceiveAddr, config.network]);

  // Live validation for Step 2 maker receiving address
  const makerReceivesXsl = trade ? trade.side === 'buy' : false;
  const makerAddrValidation = useMemo(() => {
    if (!trade) return null;
    if (makerReceivesXsl) {
      if (trade.xslRail === 'xsl-ecash') return { ok: true as const };
      if (!makerReceiveAddr.trim()) return null;
      return validateScrupleTradeAddress(makerReceiveAddr.trim(), config.network);
    }
    if (!makerReceiveAddr.trim()) return null;
    return validateBtcAddressOrInvoice(makerReceiveAddr.trim(), trade.btcRail);
  }, [trade, makerReceivesXsl, makerReceiveAddr, config.network]);

  if (!open) return null;

  const handleCopy = async (key: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1600);
    }
  };

  // --- Action Handlers ---

  const handleSubmitOfferTake = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!order) return;
    if (!nip44Supported) {
      setError('Your Nostr signer must support NIP-44 encryption to use the private trade workbench.');
      return;
    }
    if (!step1Grains) {
      setError('Enter a valid amount in Scruple.');
      return;
    }
    if (step1Grains < order.minGrains || step1Grains > order.maxGrains) {
      setError(
        `Amount must be between ${formatXslFromGrains(order.minGrains)} and ${formatXslFromGrains(
          order.maxGrains,
        )} ${SCRUPLE_SYMBOL}.`,
      );
      return;
    }
    if (!step1Rate) {
      setError('Enter a valid positive integer rate in sats per 1 ℈.');
      return;
    }

    let receiveAddress: string | undefined;
    if (takerReceivesXsl) {
      if (takeXslRail === 'xsl-l1') {
        const v = validateScrupleTradeAddress(takeReceiveAddr.trim(), config.network);
        if (!v.ok) {
          setError(v.error);
          return;
        }
        receiveAddress = takeReceiveAddr.trim();
      }
    } else {
      const v = validateBtcAddressOrInvoice(takeReceiveAddr.trim(), takeBtcRail);
      if (!v.ok) {
        setError(v.error);
        return;
      }
      receiveAddress = takeReceiveAddr.trim();
    }

    const newTradeId = generateTradeId();
    setBusyAction('offer_take');
    setError(null);
    try {
      await sendTradeStep(order.pubkey, {
        type: 'offer_take',
        tradeId: newTradeId,
        orderId: order.orderId,
        orderAuthorPubkey: order.pubkey,
        side: order.side,
        grains: step1Grains,
        satsPerXsl: step1Rate,
        btcRail: takeBtcRail,
        xslRail: takeXslRail,
        ...(receiveAddress ? { takerReceiveAddress: receiveAddress } : {}),
        ...(takeNote.trim() ? { takerNote: takeNote.trim() } : {}),
      });
      onTradeStarted?.(newTradeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send encrypted trade offer.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleMakerAccept = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trade) return;
    let addr = makerReceiveAddr.trim();
    if (makerReceivesXsl) {
      if (trade.xslRail === 'xsl-ecash') {
        addr = addr || 'ecash-private-workbench';
      } else {
        const v = validateScrupleTradeAddress(addr, config.network);
        if (!v.ok) {
          setError(v.error);
          return;
        }
      }
    } else {
      const v = validateBtcAddressOrInvoice(addr, trade.btcRail);
      if (!v.ok) {
        setError(v.error);
        return;
      }
    }

    setBusyAction('maker_accept');
    setError(null);
    try {
      await sendTradeStep(trade.counterpartyPubkey, {
        type: 'maker_accept',
        tradeId: trade.tradeId,
        makerReceiveAddress: addr,
        ...(makerNote.trim() ? { makerNote: makerNote.trim() } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to accept trade offer.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendCounter = async (overrideGrains?: number, overrideRate?: number, noteOverride?: string) => {
    if (!trade) return;
    const grains = overrideGrains ?? parseXslToGrains(counterXslInput);
    const rateStr = counterRateInput.trim().replace(/,/g, '');
    const rate = overrideRate ?? (/^\d+$/.test(rateStr) ? Number(rateStr) : null);

    if (!grains || grains <= 0) {
      setError('Enter a valid Scruple amount for the counter-offer.');
      return;
    }
    if (!rate || !Number.isSafeInteger(rate) || rate <= 0) {
      setError('Enter a valid integer rate in sats / ℈.');
      return;
    }

    setBusyAction('counter_offer');
    setError(null);
    try {
      await sendTradeStep(trade.counterpartyPubkey, {
        type: 'counter_offer',
        tradeId: trade.tradeId,
        grains,
        satsPerXsl: rate,
        ...((noteOverride ?? counterNote).trim()
          ? { note: (noteOverride ?? counterNote).trim() }
          : {}),
      });
      setShowCounterForm(false);
      setCounterNote('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send counter-offer.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeclineOrCancel = async (mode: 'decline' | 'cancel') => {
    if (!trade) return;
    setBusyAction(mode);
    setError(null);
    try {
      await sendTradeStep(trade.counterpartyPubkey, {
        type: mode === 'decline' ? 'maker_decline' : 'trade_cancel',
        tradeId: trade.tradeId,
        ...(declineReason.trim() ? { reason: declineReason.trim() } : {}),
      });
      setShowDeclineForm(false);
      setDeclineReason('');
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${mode} trade.`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSimulateXslTx = async () => {
    if (!trade || !xslRecipientAddress) return;
    setSimulatingTx(true);
    setError(null);
    try {
      const sim = await simulateTradeTx({
        address: xslRecipientAddress,
        grains: trade.grains,
        confirmations: 0,
      });
      setXslTxidInput(sim.txid);
      await runVerifyXslTx(sim.txid);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to simulate Scruple transaction.');
    } finally {
      setSimulatingTx(false);
    }
  };

  const handleSendXslLeg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trade) return;
    setError(null);
    if (trade.xslRail === 'xsl-l1') {
      const cleanTxid = xslTxidInput.trim().toLowerCase();
      if (!isValidTxid(cleanTxid)) {
        setError('Paste a valid 64-character hex Scruple transaction ID (txid).');
        return;
      }
      setBusyAction('leg_xsl');
      try {
        await sendTradeStep(trade.counterpartyPubkey, {
          type: 'leg_sent',
          tradeId: trade.tradeId,
          leg: 'xsl',
          rail: 'xsl-l1',
          txid: cleanTxid,
          ...(legNoteInput.trim() ? { note: legNoteInput.trim() } : {}),
        });
        setLegNoteInput('');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to submit Scruple txid.');
      } finally {
        setBusyAction(null);
      }
    } else {
      const extracted = extractScashToken(xslEcashInput.trim());
      if (!extracted) {
        setError('Paste a valid scashA… Scruple eCash token.');
        return;
      }
      setBusyAction('leg_xsl');
      try {
        await sendTradeStep(trade.counterpartyPubkey, {
          type: 'leg_sent',
          tradeId: trade.tradeId,
          leg: 'xsl',
          rail: 'xsl-ecash',
          ecashToken: extracted,
          ...(legNoteInput.trim() ? { note: legNoteInput.trim() } : {}),
        });
        setXslEcashInput('');
        setLegNoteInput('');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to send encrypted eCash token.');
      } finally {
        setBusyAction(null);
      }
    }
  };

  const handleSendBtcLeg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trade) return;
    setError(null);

    if (trade.btcRail === 'btc-onchain') {
      const cleanTxid = btcTxidInput.trim().toLowerCase();
      if (!isValidTxid(cleanTxid)) {
        setError('Paste a valid 64-character hex Bitcoin transaction ID (txid).');
        return;
      }
      setBusyAction('leg_btc');
      try {
        await sendTradeStep(trade.counterpartyPubkey, {
          type: 'leg_sent',
          tradeId: trade.tradeId,
          leg: 'btc',
          rail: 'btc-onchain',
          txid: cleanTxid,
          ...(legNoteInput.trim() ? { note: legNoteInput.trim() } : {}),
        });
        setLegNoteInput('');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to submit Bitcoin txid.');
      } finally {
        setBusyAction(null);
      }
    } else {
      const cleanPreimage = btcPreimageInput.trim().toLowerCase();
      if (cleanPreimage && !isHex64(cleanPreimage)) {
        setError('Lightning preimage must be a 64-character hex string (or leave blank).');
        return;
      }
      setBusyAction('leg_btc');
      try {
        await sendTradeStep(trade.counterpartyPubkey, {
          type: 'leg_sent',
          tradeId: trade.tradeId,
          leg: 'btc',
          rail: 'btc-lightning',
          ...(cleanPreimage ? { preimage: cleanPreimage } : {}),
          ...(legNoteInput.trim() ? { note: legNoteInput.trim() } : {}),
        });
        setBtcPreimageInput('');
        setLegNoteInput('');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to record Lightning payment.');
      } finally {
        setBusyAction(null);
      }
    }
  };

  const handleAttestChainProof = async () => {
    if (!trade || !submittedXslTxid) return;
    setAttestingTx(true);
    setAttestMessage(null);
    setError(null);
    try {
      const res = await attestTradeTx({
        tradeId: trade.tradeId,
        txid: submittedXslTxid,
        ...(xslRecipientAddress ? { recipientAddress: xslRecipientAddress } : {}),
        minGrains: trade.grains,
      });
      if (res.verified) {
        setAttestMessage(
          `Chain proof attested (${res.confirmations} ${
            res.confirmations === 1 ? 'confirmation' : 'confirmations'
          }). No amount or txid is published.`,
        );
      } else {
        setError(res.reason || 'Transaction did not pass chain attestation checks.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to attest Scruple chain proof.');
    } finally {
      setAttestingTx(false);
    }
  };

  const handleConfirmReceipt = async () => {
    if (!trade) return;
    setBusyAction('receipt');
    setError(null);
    try {
      await publishTradeReceipt({
        tradeId: trade.tradeId,
        counterpartyPubkey: trade.counterpartyPubkey,
        orderId: trade.orderId,
        satsPerXsl: trade.satsPerXsl,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to publish completion receipt.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSubmitReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trade) return;
    setBusyAction('review');
    setError(null);
    try {
      await publishTradeReview({
        tradeId: trade.tradeId,
        targetPubkey: trade.counterpartyPubkey,
        rating: reviewRating,
        kindType: 'review',
        tags: reviewTags,
        content: reviewComment.trim(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to publish trade review.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSubmitDispute = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trade) return;
    if (!disputeText.trim()) {
      setError('Describe what went wrong before filing a dispute.');
      return;
    }
    setBusyAction('dispute');
    setError(null);
    try {
      await publishTradeReview({
        tradeId: trade.tradeId,
        targetPubkey: trade.counterpartyPubkey,
        rating: 'negative',
        kindType: 'dispute',
        tags: [],
        content: disputeText.trim(),
      });
      setShowDisputeForm(false);
      setDisputeText('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to publish dispute.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleMakerOrderUpdate = async (mode: 'filled' | 'reduce') => {
    if (!trade?.order) return;
    setBusyAction(`order_${mode}`);
    setError(null);
    try {
      if (mode === 'filled') {
        await updateOrderStatus(trade.order, 'filled');
        setOrderUpdateDone('Order marked as FILLED on the orderbook.');
      } else {
        const remaining = trade.order.maxGrains - trade.grains;
        await updateOrderStatus(trade.order, 'open', remaining);
        setOrderUpdateDone(
          `Order max reduced to ${formatXslFromGrains(remaining)} ${SCRUPLE_SYMBOL}.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update order listing.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendQuickNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trade || !quickNoteText.trim()) return;
    setBusyAction('note');
    setError(null);
    try {
      await sendTradeStep(trade.counterpartyPubkey, {
        type: 'trade_note',
        tradeId: trade.tradeId,
        text: quickNoteText.trim(),
      });
      setQuickNoteText('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send encrypted note.');
    } finally {
      setBusyAction(null);
    }
  };

  const toggleReviewTag = (tag: string) => {
    setReviewTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    );
  };

  const stepIndex = resolveStepIndex(trade);
  const steps = [
    { num: 1, label: 'Offer' },
    { num: 2, label: 'Details' },
    { num: 3, label: 'Settlement' },
    { num: 4, label: 'Complete & Review' },
  ] as const;

  const isTerminalCancelled = trade?.status === 'declined' || trade?.status === 'cancelled';
  const showSettlement =
    trade !== null &&
    (trade.status === 'accepted' ||
      trade.status === 'leg1_sent' ||
      trade.status === 'both_legs_sent' ||
      trade.status === 'awaiting_receipt' ||
      trade.status === 'completed');

  const canReduceMakerOrder =
    trade !== null &&
    trade.role === 'maker' &&
    trade.order !== null &&
    trade.order.status === 'open' &&
    trade.order.maxGrains > trade.grains &&
    trade.order.maxGrains - trade.grains >= trade.order.minGrains;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="workbench-title"
      onClick={() => {
        if (!busyAction) onClose();
      }}
    >
      <div
        className="modal-dialog modal-dialog-workbench"
        data-testid="trade-workbench-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <div className="eyebrow" style={{ marginBottom: '0.35rem' }}>
              PRIVATE NIP-44 TRADE WORKBENCH · ZERO-DM SETTLEMENT
            </div>
            <h2 id="workbench-title" className="modal-title">
              {trade
                ? `Trade #${trade.tradeId.slice(0, 12)}`
                : order
                  ? order.side === 'sell'
                    ? `Buy ${SCRUPLE_SYMBOL} Scruple`
                    : `Sell ${SCRUPLE_SYMBOL} Scruple`
                  : 'Trade Workbench'}
            </h2>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            disabled={Boolean(busyAction)}
            aria-label="Close trade workbench"
          >
            ×
          </button>
        </div>

        {/* Visual 4-step progress bar */}
        <div className="workbench-steps" role="list" aria-label="Trade progress">
          {steps.map((s) => {
            const isDone = !isTerminalCancelled && (stepIndex > s.num || trade?.status === 'completed');
            const isActive = !isTerminalCancelled && stepIndex === s.num && trade?.status !== 'completed';
            return (
              <div
                key={s.num}
                role="listitem"
                className={`workbench-step ${isDone ? 'done' : isActive ? 'active' : ''}`}
              >
                <span className="workbench-step-num">{isDone ? '✓' : `0${s.num}`}</span>
                <span>{s.label}</span>
              </div>
            );
          })}
        </div>

        <div className="modal-body">
          {!nip44Supported && (
            <div className="callout" role="alert" style={{ marginBottom: '1rem' }}>
              Your connected Nostr signer does not advertise NIP-44 encryption. Switch to a
              NIP-44-capable extension or bunker signer to send encrypted trade steps.
            </div>
          )}

          {/* Counterparty Bar */}
          {counterpartyPubkey && (
            <div className="workbench-peer-bar">
              <div className="workbench-peer-id">
                <Avatar pubkey={counterpartyPubkey} profile={counterpartyProfile} size={30} />
                <div>
                  <div style={{ fontWeight: 600, fontSize: '0.96rem', color: 'var(--ink)' }}>
                    <AuthorName
                      pubkey={counterpartyPubkey}
                      profile={counterpartyProfile}
                      showCount={false}
                      onNavigate={(p) => {
                        onClose();
                        onNavigate(p);
                      }}
                    />
                  </div>
                  <div style={{ marginTop: '0.18rem' }}>
                    <TraderBadge pubkey={counterpartyPubkey} />
                  </div>
                </div>
              </div>
              {trade && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                  <span className="badge badge-neutral">YOU ARE {trade.role.toUpperCase()}</span>
                  <span
                    className={`badge ${
                      trade.status === 'completed'
                        ? 'badge-olive'
                        : isTerminalCancelled
                          ? 'badge-rust'
                          : trade.needsMyAction
                            ? 'badge-rust'
                            : 'badge-gold'
                    }`}
                  >
                    {trade.status.replace(/_/g, ' ').toUpperCase()}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Private Negotiated Summary Strip (shown whenever trade exists) */}
          {trade && (
            <div className="workbench-summary" data-testid="workbench-private-summary">
              <div className="workbench-summary-cell">
                <div className="workbench-summary-label">SCRUPLE AMOUNT</div>
                <div className="workbench-summary-val">
                  {formatXslFromGrains(trade.grains)}{' '}
                  <span className="glyph">{SCRUPLE_SYMBOL}</span>
                </div>
              </div>
              <div className="workbench-summary-cell">
                <div className="workbench-summary-label">AGREED RATE</div>
                <div className="workbench-summary-val">
                  {formatCount(trade.satsPerXsl)} sats/<span className="glyph">{SCRUPLE_SYMBOL}</span>
                </div>
              </div>
              <div className="workbench-summary-cell">
                <div className="workbench-summary-label">BTC TOTAL</div>
                <div className="workbench-summary-val">
                  {formatCount(trade.satsTotal)} sats
                  <div className="mono-micro muted">{formatBtcFromSats(trade.satsTotal)}</div>
                </div>
              </div>
              <div className="workbench-summary-cell">
                <div className="workbench-summary-label">SETTLEMENT RAILS</div>
                <div className="workbench-summary-val" style={{ fontSize: '0.72rem' }}>
                  {formatRailLabel(trade.xslRail)} ⇄ {formatRailLabel(trade.btcRail)}
                </div>
              </div>
            </div>
          )}

          {/* ==========================================================
              STEP 1: TAKE / COUNTER-OFFER FROM ORDERBOOK
             ========================================================== */}
          {!trade && order && (
            <form onSubmit={(e) => void handleSubmitOfferTake(e)}>
              <div className="callout callout-olive" style={{ marginBottom: '1rem' }}>
                <strong>
                  {order.side === 'sell'
                    ? `You are buying ${SCRUPLE_SYMBOL} Scruple`
                    : `You are selling ${SCRUPLE_SYMBOL} Scruple`}
                </strong>{' '}
                at listed rate{' '}
                <span className="mono">
                  {formatCount(order.satsPerXsl)} sats / {SCRUPLE_SYMBOL}
                </span>{' '}
                (Range: {formatXslFromGrains(order.minGrains)}–{formatXslFromGrains(order.maxGrains)}{' '}
                <span className="glyph">{SCRUPLE_SYMBOL}</span>).
                {order.notes && (
                  <div style={{ marginTop: '0.35rem', fontSize: '0.88rem' }}>
                    Maker notes: {order.notes}
                  </div>
                )}
              </div>

              <div className="trade-form-grid">
                <div>
                  <label htmlFor="take-xsl-amount" className="field-label">
                    EXACT AMOUNT (<span className="glyph">{SCRUPLE_SYMBOL}</span> XSL)
                  </label>
                  <div style={{ display: 'flex', gap: '0.4rem' }}>
                    <input
                      id="take-xsl-amount"
                      type="text"
                      inputMode="decimal"
                      className="input input-mono"
                      value={takeXslInput}
                      onChange={(e) => setTakeXslInput(e.target.value)}
                      disabled={Boolean(busyAction)}
                      required
                    />
                    <button
                      type="button"
                      className="btn btn-xs btn-subtle"
                      onClick={() => setTakeXslInput(formatXslFromGrains(order.minGrains))}
                    >
                      MIN
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-subtle"
                      onClick={() => setTakeXslInput(formatXslFromGrains(order.maxGrains))}
                    >
                      MAX
                    </button>
                  </div>
                  <div className="mono-micro muted" style={{ marginTop: '0.28rem' }}>
                    {step1Grains ? formatGrains(step1Grains) : 'Enter amount within order range'}
                  </div>
                </div>

                <div>
                  <label className="field-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>RATE (SATS / {SCRUPLE_SYMBOL})</span>
                    <label style={{ cursor: 'pointer', color: 'var(--rust)' }}>
                      <input
                        type="checkbox"
                        checked={useCounterRate}
                        onChange={(e) => {
                          setUseCounterRate(e.target.checked);
                          if (!e.target.checked) setTakeRateInput(String(order.satsPerXsl));
                        }}
                        style={{ marginRight: '0.35rem' }}
                      />
                      PROPOSE COUNTER-RATE
                    </label>
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="input input-mono"
                    value={useCounterRate ? takeRateInput : String(order.satsPerXsl)}
                    onChange={(e) => setTakeRateInput(e.target.value)}
                    disabled={!useCounterRate || Boolean(busyAction)}
                  />
                  <div className="mono-micro muted" style={{ marginTop: '0.28rem' }}>
                    Total:{' '}
                    {step1SatsTotal > 0
                      ? `${formatCount(step1SatsTotal)} sats (${formatBtcFromSats(step1SatsTotal)})`
                      : '—'}
                  </div>
                </div>
              </div>

              {/* Rail choices from maker's accepted rails */}
              <div className="trade-form-grid">
                <div>
                  <label className="field-label">BITCOIN RAIL</label>
                  <div className="rail-toggle-grid" style={{ gridTemplateColumns: '1fr', marginBottom: 0 }}>
                    {order.btcRails.map((rail) => (
                      <button
                        key={rail}
                        type="button"
                        className={`rail-toggle-btn ${takeBtcRail === rail ? 'selected' : ''}`}
                        onClick={() => setTakeBtcRail(rail)}
                      >
                        <span>{formatRailLabel(rail)}</span>
                        <span>{takeBtcRail === rail ? '✓' : ''}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="field-label">SCRUPLE RAIL</label>
                  <div className="rail-toggle-grid" style={{ gridTemplateColumns: '1fr', marginBottom: 0 }}>
                    {order.xslRails.map((rail) => (
                      <button
                        key={rail}
                        type="button"
                        className={`rail-toggle-btn ${takeXslRail === rail ? 'selected' : ''}`}
                        onClick={() => setTakeXslRail(rail)}
                      >
                        <span>{formatRailLabel(rail)}</span>
                        <span>{takeXslRail === rail ? '✓' : ''}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Taker receiving destination */}
              <div style={{ marginTop: '1rem' }}>
                {takerReceivesXsl && takeXslRail === 'xsl-ecash' ? (
                  <div className="callout callout-olive">
                    <strong>Scruple eCash selected:</strong> No receiving address required. Once
                    the maker accepts, they will deliver an encrypted{' '}
                    <code className="inline-code">scashA…</code> token privately inside Step 3.
                  </div>
                ) : (
                  <>
                    <label htmlFor="take-receive-addr" className="field-label">
                      {takerReceivesXsl
                        ? 'YOUR SCRUPLE L1 RECEIVING ADDRESS (xsl1p…)'
                        : takeBtcRail === 'btc-onchain'
                          ? 'YOUR BITCOIN ON-CHAIN RECEIVING ADDRESS (bc1…)'
                          : 'YOUR LIGHTNING INVOICE OR LIGHTNING ADDRESS (lnbc… / user@domain)'}
                    </label>
                    <input
                      id="take-receive-addr"
                      type="text"
                      className="input input-mono"
                      placeholder={
                        takerReceivesXsl
                          ? 'xsl1p…'
                          : takeBtcRail === 'btc-onchain'
                            ? 'bc1q…'
                            : 'lnbc… or satoshi@domain.com'
                      }
                      value={takeReceiveAddr}
                      onChange={(e) => setTakeReceiveAddr(e.target.value)}
                      disabled={Boolean(busyAction)}
                      required
                    />
                    {step1AddrValidation && (
                      <div
                        className="mono-micro"
                        style={{
                          marginTop: '0.3rem',
                          color: step1AddrValidation.ok ? 'var(--olive)' : 'var(--rust)',
                        }}
                      >
                        {step1AddrValidation.ok
                          ? '✓ VALID DESTINATION FORMAT'
                          : `✗ ${step1AddrValidation.error}`}
                      </div>
                    )}
                  </>
                )}
              </div>

              <div style={{ marginTop: '0.9rem' }}>
                <label htmlFor="take-note" className="field-label">
                  OPTIONAL NOTE TO MAKER (PRIVATE NIP-44)
                </label>
                <input
                  id="take-note"
                  type="text"
                  className="input"
                  maxLength={240}
                  placeholder="Optional quick message…"
                  value={takeNote}
                  onChange={(e) => setTakeNote(e.target.value)}
                  disabled={Boolean(busyAction)}
                />
              </div>

              {error && (
                <div className="callout" role="alert" style={{ marginTop: '0.9rem' }}>
                  {error}
                </div>
              )}

              <div className="trade-modal-footer">
                <span className="mono-micro muted">
                  ENCRYPTED PRIVATELY · NEVER PUBLISHED TO PUBLIC ORDERBOOK OR DM INBOX
                </span>
                <div style={{ display: 'flex', gap: '0.55rem' }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={onClose}
                    disabled={Boolean(busyAction)}
                  >
                    CANCEL
                  </button>
                  <button
                    type="submit"
                    className="btn btn-sm"
                    disabled={Boolean(busyAction) || !nip44Supported}
                  >
                    {busyAction === 'offer_take'
                      ? 'ENCRYPTING OFFER…'
                      : useCounterRate
                        ? 'SEND COUNTER-OFFER →'
                        : 'SEND TRADE OFFER →'}
                  </button>
                </div>
              </div>
            </form>
          )}

          {/* ==========================================================
              DECLINED / CANCELLED BANNER
             ========================================================== */}
          {trade && isTerminalCancelled && (
            <div className="callout" style={{ marginBottom: '1rem' }}>
              <strong>
                This trade was {trade.status === 'declined' ? 'declined' : 'cancelled'}.
              </strong>
              {(trade.declineReason || trade.cancelReason) && (
                <div style={{ marginTop: '0.3rem' }}>
                  Reason: {trade.declineReason ?? trade.cancelReason}
                </div>
              )}
            </div>
          )}

          {/* ==========================================================
              STEP 2: MAKER REVIEW / COUNTER-OFFER NEGOTIATION
             ========================================================== */}
          {trade && (trade.status === 'proposed' || trade.status === 'countered') && (
            <div>
              {trade.role === 'maker' &&
              (trade.status === 'proposed' || trade.lastOfferBy !== pubkey) ? (
                <div className="panel" style={{ padding: '1rem 1.1rem', marginBottom: '1rem' }}>
                  <div className="eyebrow" style={{ marginBottom: '0.55rem' }}>
                    ACTION REQUIRED · REVIEW &amp; ACCEPT OFFER
                  </div>
                  <p style={{ fontSize: '0.94rem', color: 'var(--ink-2)', marginBottom: '0.9rem' }}>
                    {trade.side === 'sell'
                      ? `Counterparty wants to buy ${formatXslFromGrains(trade.grains)} ${SCRUPLE_SYMBOL} for ${formatCount(trade.satsTotal)} sats.`
                      : `Counterparty wants to sell ${formatXslFromGrains(trade.grains)} ${SCRUPLE_SYMBOL} for ${formatCount(trade.satsTotal)} sats.`}{' '}
                    Provide your receiving destination below to lock terms and proceed to settlement.
                  </p>

                  <form onSubmit={(e) => void handleMakerAccept(e)}>
                    {makerReceivesXsl && trade.xslRail === 'xsl-ecash' ? (
                      <div className="callout callout-olive" style={{ marginBottom: '0.85rem' }}>
                        <strong>Scruple eCash delivery:</strong> Counterparty will send an encrypted{' '}
                        <code className="inline-code">scashA…</code> token inside Step 3 once you accept.
                      </div>
                    ) : (
                      <div style={{ marginBottom: '0.85rem' }}>
                        <label htmlFor="maker-receive-addr" className="field-label">
                          {makerReceivesXsl
                            ? 'YOUR SCRUPLE L1 RECEIVING ADDRESS (xsl1p…)'
                            : trade.btcRail === 'btc-onchain'
                              ? 'YOUR BITCOIN ON-CHAIN RECEIVING ADDRESS (bc1…)'
                              : 'YOUR LIGHTNING INVOICE OR LIGHTNING ADDRESS (lnbc… / user@domain)'}
                        </label>
                        <input
                          id="maker-receive-addr"
                          type="text"
                          className="input input-mono"
                          placeholder={
                            makerReceivesXsl
                              ? 'xsl1p…'
                              : trade.btcRail === 'btc-onchain'
                                ? 'bc1q…'
                                : 'lnbc… or user@domain.com'
                          }
                          value={makerReceiveAddr}
                          onChange={(e) => setMakerReceiveAddr(e.target.value)}
                          disabled={Boolean(busyAction)}
                          required
                        />
                        {makerAddrValidation && (
                          <div
                            className="mono-micro"
                            style={{
                              marginTop: '0.28rem',
                              color: makerAddrValidation.ok ? 'var(--olive)' : 'var(--rust)',
                            }}
                          >
                            {makerAddrValidation.ok
                              ? '✓ VALID DESTINATION FORMAT'
                              : `✗ ${makerAddrValidation.error}`}
                          </div>
                        )}
                      </div>
                    )}

                    <div style={{ marginBottom: '0.9rem' }}>
                      <label htmlFor="maker-accept-note" className="field-label">
                        OPTIONAL NOTE (PRIVATE)
                      </label>
                      <input
                        id="maker-accept-note"
                        type="text"
                        className="input"
                        placeholder="e.g. Ready to settle as soon as BTC hits."
                        value={makerNote}
                        onChange={(e) => setMakerNote(e.target.value)}
                        disabled={Boolean(busyAction)}
                      />
                    </div>

                    <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap' }}>
                      <button
                        type="submit"
                        className="btn btn-olive btn-sm"
                        disabled={Boolean(busyAction)}
                      >
                        {busyAction === 'maker_accept'
                          ? 'ACCEPTING…'
                          : 'ACCEPT & ENTER SETTLEMENT →'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-subtle btn-sm"
                        disabled={Boolean(busyAction)}
                        onClick={() => {
                          setShowCounterForm((v) => !v);
                          setShowDeclineForm(false);
                        }}
                      >
                        COUNTER-OFFER
                      </button>
                      <button
                        type="button"
                        className="btn btn-rust-outline btn-sm"
                        disabled={Boolean(busyAction)}
                        onClick={() => {
                          setShowDeclineForm((v) => !v);
                          setShowCounterForm(false);
                        }}
                      >
                        DECLINE
                      </button>
                    </div>
                  </form>
                </div>
              ) : trade.role === 'taker' &&
                trade.status === 'countered' &&
                trade.lastOfferBy !== pubkey ? (
                <div className="panel" style={{ padding: '1rem 1.1rem', marginBottom: '1rem' }}>
                  <div className="eyebrow" style={{ marginBottom: '0.5rem' }}>
                    MAKER COUNTER-OFFER RECEIVED
                  </div>
                  <p style={{ fontSize: '0.94rem', color: 'var(--ink-2)', marginBottom: '0.9rem' }}>
                    The maker proposed{' '}
                    <strong className="mono">
                      {formatXslFromGrains(trade.grains)} {SCRUPLE_SYMBOL}
                    </strong>{' '}
                    at{' '}
                    <strong className="mono">
                      {formatCount(trade.satsPerXsl)} sats/{SCRUPLE_SYMBOL}
                    </strong>{' '}
                    ({formatCount(trade.satsTotal)} sats). Confirm to let the maker lock their
                    receiving address, send a new counter, or cancel.
                  </p>
                  <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-olive btn-sm"
                      disabled={Boolean(busyAction)}
                      onClick={() =>
                        void handleSendCounter(
                          trade.grains,
                          trade.satsPerXsl,
                          'Confirmed counter terms — ready for your receiving address.',
                        )
                      }
                    >
                      {busyAction === 'counter_offer'
                        ? 'SENDING…'
                        : 'CONFIRM COUNTER TERMS →'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      disabled={Boolean(busyAction)}
                      onClick={() => setShowCounterForm((v) => !v)}
                    >
                      PROPOSE NEW COUNTER
                    </button>
                    <button
                      type="button"
                      className="btn btn-rust-outline btn-sm"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleDeclineOrCancel('cancel')}
                    >
                      CANCEL TRADE
                    </button>
                  </div>
                </div>
              ) : (
                <div className="callout callout-gold" style={{ marginBottom: '1rem' }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.75rem',
                      flexWrap: 'wrap',
                    }}
                  >
                    <span>
                      <strong>Waiting on counterparty.</strong> Your encrypted{' '}
                      {trade.status === 'countered' ? 'counter-offer' : 'trade offer'} has been
                      sent. This view updates automatically when they respond.
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs btn-rust-outline"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleDeclineOrCancel('cancel')}
                    >
                      CANCEL OFFER
                    </button>
                  </div>
                </div>
              )}

              {/* Counter-Offer sub-form */}
              {showCounterForm && (
                <div className="panel" style={{ padding: '0.95rem 1rem', marginBottom: '1rem' }}>
                  <div className="mono-label" style={{ marginBottom: '0.65rem' }}>
                    PROPOSE COUNTER TERMS
                  </div>
                  <div className="trade-form-grid">
                    <div>
                      <label className="field-label">AMOUNT ({SCRUPLE_SYMBOL})</label>
                      <input
                        type="text"
                        inputMode="decimal"
                        className="input input-mono"
                        value={counterXslInput}
                        onChange={(e) => setCounterXslInput(e.target.value)}
                      />
                    </div>
                    <div>
                      <label className="field-label">RATE (SATS / {SCRUPLE_SYMBOL})</label>
                      <input
                        type="text"
                        inputMode="numeric"
                        className="input input-mono"
                        value={counterRateInput}
                        onChange={(e) => setCounterRateInput(e.target.value)}
                      />
                    </div>
                  </div>
                  <div style={{ marginBottom: '0.75rem' }}>
                    <label className="field-label">NOTE (OPTIONAL)</label>
                    <input
                      type="text"
                      className="input"
                      placeholder="Explain counter terms…"
                      value={counterNote}
                      onChange={(e) => setCounterNote(e.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleSendCounter()}
                  >
                    {busyAction === 'counter_offer' ? 'SENDING…' : 'SEND COUNTER-OFFER →'}
                  </button>
                </div>
              )}

              {/* Decline sub-form */}
              {showDeclineForm && (
                <div className="panel" style={{ padding: '0.95rem 1rem', marginBottom: '1rem' }}>
                  <label className="field-label">DECLINE REASON (OPTIONAL)</label>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <input
                      type="text"
                      className="input"
                      placeholder="e.g. Price moved, no longer available"
                      value={declineReason}
                      onChange={(e) => setDeclineReason(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-rust-outline btn-sm"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleDeclineOrCancel('decline')}
                    >
                      CONFIRM DECLINE
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ==========================================================
              STEP 3: GUIDED SETTLEMENT (BOTH LEGS SIDE-BY-SIDE)
             ========================================================== */}
          {trade && showSettlement && (
            <>
              <div className="settlement-grid">
                {/* --- SCRUPLE LEG CARD --- */}
                <div className={`settlement-card ${trade.xslLeg ? 'sent' : ''}`}>
                  <div className="settlement-card-head">
                    <div>
                      <div className="mono-micro" style={{ color: 'var(--olive)' }}>
                        SCRUPLE LEG · {formatRailLabel(trade.xslRail).toUpperCase()}
                      </div>
                      <div className="settlement-card-amount">
                        {formatXslFromGrains(trade.grains)}{' '}
                        <span className="glyph">{SCRUPLE_SYMBOL}</span>
                      </div>
                    </div>
                    <span className={`badge ${trade.xslLeg ? 'badge-olive' : 'badge-gold'}`}>
                      {trade.xslLeg
                        ? 'SENT ✓'
                        : trade.myLeg === 'xsl'
                          ? 'YOU SEND'
                          : 'YOU RECEIVE'}
                    </span>
                  </div>

                  {/* Recipient address & QR for Scruple L1 */}
                  {trade.xslRail === 'xsl-l1' && xslRecipientAddress && (
                    <div className="settlement-dest-box">
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.5rem',
                        }}
                      >
                        <span className="mono-micro muted">
                          {trade.myLeg === 'xsl' ? 'SEND TO COUNTERPARTY' : 'YOUR RECEIVE ADDRESS'}
                        </span>
                        <button
                          type="button"
                          className="btn btn-xs btn-subtle"
                          onClick={() => void handleCopy('xsl-addr', xslRecipientAddress)}
                        >
                          {copiedKey === 'xsl-addr' ? 'COPIED ✓' : 'COPY'}
                        </button>
                      </div>
                      <div className="settlement-dest-addr">{xslRecipientAddress}</div>
                      {xslQrUrl && trade.myLeg === 'xsl' && (
                        <div className="workbench-qr-wrap">
                          <img src={xslQrUrl} alt="Scruple receive address QR code" />
                        </div>
                      )}
                    </div>
                  )}

                  {/* Submitted Scruple proof */}
                  {trade.xslLeg ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                      {trade.xslLeg.rail === 'xsl-l1' && trade.xslLeg.txid && (
                        <>
                          <div className="settlement-dest-box">
                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: '0.4rem',
                              }}
                            >
                              <span className="mono-micro muted">SCRUPLE TXID</span>
                              <div style={{ display: 'flex', gap: '0.35rem' }}>
                                <button
                                  type="button"
                                  className="btn btn-xs btn-subtle"
                                  onClick={() => void handleCopy('xsl-txid', trade.xslLeg!.txid!)}
                                >
                                  {copiedKey === 'xsl-txid' ? 'COPIED ✓' : 'COPY'}
                                </button>
                                <a
                                  href={explorerTxUrl(trade.xslLeg.txid, config.network)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="btn btn-xs btn-subtle"
                                >
                                  EXPLORER ↗
                                </a>
                              </div>
                            </div>
                            <div className="settlement-dest-addr">
                              {truncateMiddle(trade.xslLeg.txid, 18, 12)}
                            </div>
                          </div>

                          {/* Live Scruple L1 Verification Box */}
                          <div
                            className={`tx-verify-box ${
                              txVerification?.doubleSpendDetected
                                ? 'warn'
                                : txVerification?.found
                                  ? 'clean'
                                  : 'pending'
                            }`}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '0.5rem',
                                flexWrap: 'wrap',
                              }}
                            >
                              <strong>
                                {verifyingTx
                                  ? 'CHECKING SCRUPLE NODE…'
                                  : !txVerification
                                    ? 'NOT VERIFIED YET'
                                    : !txVerification.found
                                      ? 'TX NOT YET SEEN ON NODE'
                                      : txVerification.doubleSpendDetected
                                        ? '⚠ DOUBLE-SPEND WARNING'
                                        : txVerification.confirmations > 0
                                          ? `✓ CONFIRMED (${txVerification.confirmations} CONF)`
                                          : '✓ 0-CONF CLEAN · NO DSPROOF'}
                              </strong>
                              <button
                                type="button"
                                className="btn btn-xs btn-subtle"
                                disabled={verifyingTx}
                                onClick={() => void runVerifyXslTx(trade.xslLeg!.txid!)}
                              >
                                {verifyingTx ? '…' : 'RE-CHECK ↻'}
                              </button>
                            </div>
                            {txVerification?.found && (
                              <div style={{ marginTop: '0.35rem' }}>
                                {txVerification.matchedAddress !== undefined && (
                                  <div>
                                    Recipient match:{' '}
                                    {txVerification.matchedAddress ? '✓ MATCHED' : '✗ MISMATCH'}
                                  </div>
                                )}
                                {txVerification.matchedGrains !== undefined && (
                                  <div>
                                    Output amount:{' '}
                                    {formatXslFromGrains(txVerification.matchedGrains)}{' '}
                                    {SCRUPLE_SYMBOL}{' '}
                                    {txVerification.matchedGrains >= trade.grains
                                      ? '✓'
                                      : '(below agreed amount!)'}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>

                          {/* Privacy-safe chain proof attestation button */}
                          {trade.chainVerified ? (
                            <span className="badge badge-olive">
                              <ChainIcon size={11} /> CHAIN-VERIFIED ATTESTATION RECORDED ({trade.chainConfirmations} CONF)
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-xs btn-olive"
                              disabled={attestingTx}
                              onClick={() => void handleAttestChainProof()}
                            >
                              {attestingTx ? (
                                'ATTESTING CHAIN PROOF…'
                              ) : (
                                <>
                                  <ChainIcon size={11} /> VERIFY &amp; ATTEST CHAIN PROOF
                                </>
                              )}
                            </button>
                          )}
                          {attestMessage && (
                            <div className="mono-micro" style={{ color: 'var(--olive)' }}>
                              {attestMessage}
                            </div>
                          )}
                        </>
                      )}

                      {trade.xslLeg.rail === 'xsl-ecash' && trade.xslLeg.ecashToken && (
                        <>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '0.5rem',
                            }}
                          >
                            <span className="mono-micro" style={{ color: 'var(--olive)' }}>
                              ENCRYPTED SCRUPLE ECASH TOKEN
                            </span>
                            <button
                              type="button"
                              className="btn btn-xs btn-olive"
                              onClick={() =>
                                void handleCopy('xsl-ecash', trade.xslLeg!.ecashToken!)
                              }
                            >
                              {copiedKey === 'xsl-ecash' ? 'COPIED TOKEN ✓' : 'COPY scashA…'}
                            </button>
                          </div>
                          <div className="ecash-token-box">{trade.xslLeg.ecashToken}</div>
                          {trade.myLeg !== 'xsl' && (
                            <div className="mono-micro muted">
                              Claim this token in your Scruple eCash wallet before confirming receipt
                              below.
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  ) : trade.myLeg === 'xsl' ? (
                    <form
                      onSubmit={(e) => void handleSendXslLeg(e)}
                      style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}
                    >
                      {trade.xslRail === 'xsl-l1' ? (
                        <>
                          <label htmlFor="xsl-txid-input" className="field-label" style={{ marginBottom: 0 }}>
                            PASTE SCRUPLE TXID AFTER SENDING
                          </label>
                          <input
                            id="xsl-txid-input"
                            type="text"
                            className="input input-mono"
                            placeholder="64-character hex txid…"
                            value={xslTxidInput}
                            onChange={(e) => setXslTxidInput(e.target.value)}
                            disabled={Boolean(busyAction)}
                          />
                          {config.devSimulateEnabled && xslRecipientAddress && (
                            <div className="dev-sim-box" style={{ marginTop: 0 }}>
                              <div className="dev-sim-head">
                                <span className="badge badge-gold">DEV MODE</span>
                                <button
                                  type="button"
                                  className="btn btn-xs btn-subtle"
                                  disabled={simulatingTx}
                                  onClick={() => void handleSimulateXslTx()}
                                >
                                  {simulatingTx ? 'SIMULATING…' : 'SIMULATE SCRUPLE TX'}
                                </button>
                              </div>
                              <div className="mono-micro muted">
                                Registers a mock Scruple L1 tx to counterparty address for local
                                verification testing.
                              </div>
                            </div>
                          )}
                          <button
                            type="submit"
                            className="btn btn-sm"
                            disabled={Boolean(busyAction)}
                          >
                            {busyAction === 'leg_xsl' ? 'RECORDING…' : 'MARK SCRUPLE SENT →'}
                          </button>
                        </>
                      ) : (
                        <>
                          <label htmlFor="xsl-ecash-input" className="field-label" style={{ marginBottom: 0 }}>
                            PASTE SCRUPLE ECASH TOKEN (scashA…)
                          </label>
                          <textarea
                            id="xsl-ecash-input"
                            className="textarea input-mono"
                            style={{ minHeight: '76px' }}
                            placeholder="scashA…"
                            value={xslEcashInput}
                            onChange={(e) => setXslEcashInput(e.target.value)}
                            disabled={Boolean(busyAction)}
                          />
                          <button
                            type="submit"
                            className="btn btn-sm"
                            disabled={Boolean(busyAction)}
                          >
                            {busyAction === 'leg_xsl'
                              ? 'ENCRYPTING…'
                              : 'SEND ENCRYPTED ECASH TOKEN →'}
                          </button>
                        </>
                      )}
                    </form>
                  ) : (
                    <div className="mono-micro muted">
                      Waiting for counterparty to submit Scruple settlement proof…
                    </div>
                  )}
                </div>

                {/* --- BITCOIN LEG CARD --- */}
                <div className={`settlement-card ${trade.btcLeg ? 'sent' : ''}`}>
                  <div className="settlement-card-head">
                    <div>
                      <div className="mono-micro" style={{ color: 'var(--gold)' }}>
                        BITCOIN LEG · {formatRailLabel(trade.btcRail).toUpperCase()}
                      </div>
                      <div className="settlement-card-amount">
                        {formatCount(trade.satsTotal)} sats
                      </div>
                      <div className="mono-micro muted">{formatBtcFromSats(trade.satsTotal)}</div>
                    </div>
                    <span className={`badge ${trade.btcLeg ? 'badge-olive' : 'badge-gold'}`}>
                      {trade.btcLeg
                        ? 'SENT ✓'
                        : trade.myLeg === 'btc'
                          ? 'YOU SEND'
                          : 'YOU RECEIVE'}
                    </span>
                  </div>

                  {/* Recipient BTC address / LN invoice + QR */}
                  {btcRecipientAddress && (
                    <div className="settlement-dest-box">
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.5rem',
                        }}
                      >
                        <span className="mono-micro muted">
                          {trade.myLeg === 'btc' ? 'PAY COUNTERPARTY' : 'YOUR RECEIVE DESTINATION'}
                        </span>
                        <button
                          type="button"
                          className="btn btn-xs btn-subtle"
                          onClick={() => void handleCopy('btc-addr', btcRecipientAddress)}
                        >
                          {copiedKey === 'btc-addr' ? 'COPIED ✓' : 'COPY'}
                        </button>
                      </div>
                      <div className="settlement-dest-addr">{btcRecipientAddress}</div>
                      {btcQrUrl && trade.myLeg === 'btc' && (
                        <div className="workbench-qr-wrap">
                          <img src={btcQrUrl} alt="Bitcoin payment destination QR code" />
                        </div>
                      )}
                    </div>
                  )}

                  {/* Submitted BTC proof */}
                  {trade.btcLeg ? (
                    <div className="settlement-dest-box">
                      {trade.btcLeg.txid ? (
                        <>
                          <div
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: '0.4rem',
                            }}
                          >
                            <span className="mono-micro muted">BTC TXID</span>
                            <div style={{ display: 'flex', gap: '0.35rem' }}>
                              <button
                                type="button"
                                className="btn btn-xs btn-subtle"
                                onClick={() => void handleCopy('btc-txid', trade.btcLeg!.txid!)}
                              >
                                {copiedKey === 'btc-txid' ? 'COPIED ✓' : 'COPY'}
                              </button>
                              <a
                                href={`https://mempool.space/tx/${encodeURIComponent(
                                  trade.btcLeg.txid,
                                )}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="btn btn-xs btn-subtle"
                              >
                                MEMPOOL.SPACE ↗
                              </a>
                            </div>
                          </div>
                          <div className="settlement-dest-addr">
                            {truncateMiddle(trade.btcLeg.txid, 18, 12)}
                          </div>
                        </>
                      ) : (
                        <>
                          <span className="mono-micro" style={{ color: 'var(--olive)' }}>
                            ✓ LIGHTNING PAYMENT MARKED SENT
                          </span>
                          {trade.btcLeg.preimage && (
                            <div className="settlement-dest-addr">
                              Preimage: {truncateMiddle(trade.btcLeg.preimage, 16, 10)}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  ) : trade.myLeg === 'btc' ? (
                    <form
                      onSubmit={(e) => void handleSendBtcLeg(e)}
                      style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}
                    >
                      {trade.btcRail === 'btc-onchain' ? (
                        <>
                          <label htmlFor="btc-txid-input" className="field-label" style={{ marginBottom: 0 }}>
                            PASTE BITCOIN TXID AFTER SENDING
                          </label>
                          <input
                            id="btc-txid-input"
                            type="text"
                            className="input input-mono"
                            placeholder="64-character hex txid…"
                            value={btcTxidInput}
                            onChange={(e) => setBtcTxidInput(e.target.value)}
                            disabled={Boolean(busyAction)}
                          />
                          <button
                            type="submit"
                            className="btn btn-sm"
                            disabled={Boolean(busyAction)}
                          >
                            {busyAction === 'leg_btc' ? 'RECORDING…' : 'MARK BTC SENT →'}
                          </button>
                        </>
                      ) : (
                        <>
                          <label
                            htmlFor="btc-preimage-input"
                            className="field-label"
                            style={{ marginBottom: 0 }}
                          >
                            LIGHTNING PREIMAGE (OPTIONAL 64-HEX)
                          </label>
                          <input
                            id="btc-preimage-input"
                            type="text"
                            className="input input-mono"
                            placeholder="Optional payment preimage…"
                            value={btcPreimageInput}
                            onChange={(e) => setBtcPreimageInput(e.target.value)}
                            disabled={Boolean(busyAction)}
                          />
                          <button
                            type="submit"
                            className="btn btn-sm"
                            disabled={Boolean(busyAction)}
                          >
                            {busyAction === 'leg_btc' ? 'RECORDING…' : 'MARK LIGHTNING PAID →'}
                          </button>
                        </>
                      )}
                    </form>
                  ) : (
                    <div className="mono-micro muted">
                      Waiting for counterparty to submit Bitcoin payment proof…
                    </div>
                  )}
                </div>
              </div>

              {/* ==========================================================
                  STEP 4: MUTUAL COMPLETION & REVIEW
                 ========================================================== */}
              <div className="panel" style={{ padding: '1rem 1.1rem', marginBottom: '1rem' }}>
                <div className="eyebrow" style={{ marginBottom: '0.6rem' }}>
                  STEP 4 · MUTUAL COMPLETION RECEIPT &amp; REVIEW
                </div>

                <div className="receipt-status-grid">
                  <div className={`receipt-status-box ${trade.myReceiptSigned ? 'signed' : ''}`}>
                    <div className="mono-micro muted">YOUR COMPLETION RECEIPT</div>
                    <div
                      className="mono-label"
                      style={{
                        marginTop: '0.25rem',
                        color: trade.myReceiptSigned ? 'var(--olive)' : 'var(--ink)',
                      }}
                    >
                      {trade.myReceiptSigned ? '✓ SIGNED & PUBLISHED' : 'NOT YET CONFIRMED'}
                    </div>
                  </div>
                  <div className={`receipt-status-box ${trade.peerReceiptSigned ? 'signed' : ''}`}>
                    <div className="mono-micro muted">COUNTERPARTY RECEIPT</div>
                    <div
                      className="mono-label"
                      style={{
                        marginTop: '0.25rem',
                        color: trade.peerReceiptSigned ? 'var(--olive)' : 'var(--muted)',
                      }}
                    >
                      {trade.peerReceiptSigned ? '✓ SIGNED & PUBLISHED' : 'AWAITING COUNTERPARTY'}
                    </div>
                  </div>
                </div>

                {!trade.myReceiptSigned && (
                  <div style={{ marginBottom: '0.85rem' }}>
                    <p style={{ fontSize: '0.88rem', color: 'var(--ink-2)', marginBottom: '0.65rem' }}>
                      Confirm only after you have received and verified your incoming funds. The
                      public <code className="inline-code">kind: 38384</code> receipt records ONLY
                      the market rate and mutual completion —{' '}
                      <strong>never trade amounts or txids.</strong>
                    </p>
                    <button
                      type="button"
                      className="btn btn-olive btn-sm"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleConfirmReceipt()}
                    >
                      {busyAction === 'receipt'
                        ? 'SIGNING RECEIPT…'
                        : 'CONFIRM RECEIPT & COMPLETE TRADE ✓'}
                    </button>
                  </div>
                )}

                {/* Unlocked Review Form once mutually completed */}
                {trade.status === 'completed' && !trade.myReviewSubmitted && (
                  <form
                    onSubmit={(e) => void handleSubmitReview(e)}
                    style={{
                      paddingTop: '0.9rem',
                      marginTop: '0.9rem',
                      borderTop: '1px dashed var(--line-strong)',
                    }}
                  >
                    <div className="mono-label" style={{ marginBottom: '0.6rem' }}>
                      LEAVE A VERIFIED REVIEW FOR{' '}
                      {getDisplayName(trade.counterpartyPubkey, counterpartyProfile).toUpperCase()}
                    </div>

                    <div className="review-rating-grid">
                      {(['positive', 'neutral', 'negative'] as const).map((r) => (
                        <button
                          key={r}
                          type="button"
                          className={`review-rating-btn ${
                            reviewRating === r ? `selected-${r}` : ''
                          }`}
                          onClick={() => setReviewRating(r)}
                        >
                          {r === 'positive'
                            ? '✓ POSITIVE'
                            : r === 'neutral'
                              ? '· NEUTRAL'
                              : '✗ NEGATIVE'}
                        </button>
                      ))}
                    </div>

                    <div className="review-tag-row">
                      {SUGGESTED_REVIEW_TAGS.map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          className={`review-tag-chip ${
                            reviewTags.includes(tag) ? 'selected' : ''
                          }`}
                          onClick={() => toggleReviewTag(tag)}
                        >
                          {reviewTags.includes(tag) ? `✓ ${tag}` : `+ ${tag}`}
                        </button>
                      ))}
                    </div>

                    <textarea
                      className="textarea"
                      style={{ minHeight: '72px', marginBottom: '0.7rem' }}
                      placeholder="Optional note on speed, communication, or settlement smoothness…"
                      maxLength={400}
                      value={reviewComment}
                      onChange={(e) => setReviewComment(e.target.value)}
                    />

                    <button
                      type="submit"
                      className="btn btn-sm"
                      disabled={Boolean(busyAction)}
                    >
                      {busyAction === 'review' ? 'PUBLISHING REVIEW…' : 'PUBLISH VERIFIED REVIEW →'}
                    </button>
                  </form>
                )}

                {trade.myReviewSubmitted && (
                  <div className="callout callout-olive" style={{ marginTop: '0.75rem' }}>
                    ✓ You have published a signed review for this trade.
                  </div>
                )}

                {/* Maker 1-click post-trade order update */}
                {trade.status === 'completed' &&
                  trade.role === 'maker' &&
                  trade.order &&
                  trade.order.status === 'open' && (
                    <div
                      style={{
                        marginTop: '0.9rem',
                        paddingTop: '0.9rem',
                        borderTop: '1px dashed var(--line-strong)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '0.75rem',
                        flexWrap: 'wrap',
                      }}
                    >
                      <span className="mono-micro" style={{ color: 'var(--ink-2)' }}>
                        UPDATE YOUR ORDERBOOK LISTING:
                      </span>
                      <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-xs btn-subtle"
                          disabled={Boolean(busyAction)}
                          onClick={() => void handleMakerOrderUpdate('filled')}
                        >
                          {busyAction === 'order_filled' ? 'UPDATING…' : 'MARK ORDER FILLED'}
                        </button>
                        {canReduceMakerOrder && (
                          <button
                            type="button"
                            className="btn btn-xs btn-subtle"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleMakerOrderUpdate('reduce')}
                          >
                            {busyAction === 'order_reduce'
                              ? 'UPDATING…'
                              : `REDUCE MAX TO ${formatXslFromGrains(
                                  trade.order.maxGrains - trade.grains,
                                )} ${SCRUPLE_SYMBOL}`}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                {orderUpdateDone && (
                  <div className="mono-micro" style={{ color: 'var(--olive)', marginTop: '0.55rem' }}>
                    ✓ {orderUpdateDone}
                  </div>
                )}

                {/* Dispute trigger */}
                <div
                  style={{
                    marginTop: '0.9rem',
                    paddingTop: '0.75rem',
                    borderTop: '1px solid var(--line)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.65rem',
                    flexWrap: 'wrap',
                  }}
                >
                  <span className="mono-micro muted">
                    Trade stalled after sending funds?
                  </span>
                  <div style={{ display: 'flex', gap: '0.45rem' }}>
                    {!trade.xslLeg && !trade.btcLeg && trade.status === 'accepted' && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handleDeclineOrCancel('cancel')}
                      >
                        CANCEL TRADE
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-xs btn-rust-outline"
                      disabled={Boolean(busyAction)}
                      onClick={() => setShowDisputeForm((v) => !v)}
                    >
                      {showDisputeForm ? 'HIDE DISPUTE FORM' : 'REPORT DISPUTE'}
                    </button>
                  </div>
                </div>

                {showDisputeForm && (
                  <form
                    onSubmit={(e) => void handleSubmitDispute(e)}
                    style={{ marginTop: '0.75rem' }}
                  >
                    <label htmlFor="dispute-reason" className="field-label">
                      PUBLIC DISPUTE REPORT (DO NOT INCLUDE PRIVATE ADDRESSES OR AMOUNTS)
                    </label>
                    <textarea
                      id="dispute-reason"
                      className="textarea"
                      style={{ minHeight: '72px', marginBottom: '0.6rem' }}
                      placeholder="Describe the issue clearly (e.g. sent leg 1, counterparty unresponsive for 24h)…"
                      value={disputeText}
                      onChange={(e) => setDisputeText(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn btn-rust-outline btn-xs"
                      disabled={Boolean(busyAction)}
                    >
                      {busyAction === 'dispute' ? 'FILING DISPUTE…' : 'PUBLISH SIGNED DISPUTE'}
                    </button>
                  </form>
                )}
              </div>
            </>
          )}

          {/* Error Display */}
          {trade && error && (
            <div className="callout" role="alert" style={{ marginBottom: '0.9rem' }}>
              {error}
            </div>
          )}

          {/* Collapsible Inline Quick Notes (Zero-DM communication inside modal) */}
          {trade && (
            <div className="workbench-notes">
              <button
                type="button"
                className="workbench-notes-toggle"
                aria-expanded={notesOpen}
                onClick={() => setNotesOpen((v) => !v)}
              >
                <span>
                  PRIVATE TRADE NOTES ({trade.notes.length})
                </span>
                <span>{notesOpen ? 'HIDE ▲' : 'ADD A QUICK NOTE ▼'}</span>
              </button>

              {notesOpen && (
                <div className="workbench-notes-body">
                  {trade.notes.length === 0 ? (
                    <div className="mono-micro muted">
                      No notes yet. Send an encrypted note here without switching to DMs.
                    </div>
                  ) : (
                    <div className="workbench-note-list">
                      {trade.notes.map((n) => {
                        const mine = n.senderPubkey === pubkey;
                        return (
                          <div
                            key={n.id}
                            className={`workbench-note-item ${mine ? 'mine' : ''}`}
                          >
                            <div className="workbench-note-meta">
                              <span>
                                {mine
                                  ? 'YOU'
                                  : getDisplayName(
                                      trade.counterpartyPubkey,
                                      counterpartyProfile,
                                    ).toUpperCase()}
                              </span>
                              <span>{formatRelativeTime(n.createdAt)}</span>
                            </div>
                            <div>{n.text}</div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {!isTerminalCancelled && (
                    <form
                      onSubmit={(e) => void handleSendQuickNote(e)}
                      style={{ display: 'flex', gap: '0.45rem' }}
                    >
                      <input
                        type="text"
                        className="input"
                        placeholder="Write a quick private note…"
                        maxLength={400}
                        value={quickNoteText}
                        onChange={(e) => setQuickNoteText(e.target.value)}
                        disabled={Boolean(busyAction)}
                      />
                      <button
                        type="submit"
                        className="btn btn-sm"
                        disabled={Boolean(busyAction) || !quickNoteText.trim()}
                      >
                        {busyAction === 'note' ? '…' : 'SEND'}
                      </button>
                    </form>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
