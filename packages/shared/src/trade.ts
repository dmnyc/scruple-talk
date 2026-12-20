import { extractScashToken } from './ecash.js';
import {
  NOSTR_KINDS,
  normalizePubkey,
  type NostrEvent,
  type UnsignedEventTemplate,
} from './nostr.js';
import {
  GRAINS_PER_XSL,
  isHex64,
  parseScrupleAddress,
  type ScrupleNetwork,
} from './scruple-address.js';

export const BTC_RAILS = ['btc-onchain', 'btc-lightning'] as const;
export type BtcRail = (typeof BTC_RAILS)[number];

export const SCRUPLE_RAILS = ['xsl-l1', 'xsl-ecash'] as const;
export type ScrupleRail = (typeof SCRUPLE_RAILS)[number];

export type TradeRail = BtcRail | ScrupleRail;
export type TradeLeg = 'xsl' | 'btc';

export const ORDER_SIDES = ['buy', 'sell'] as const;
export type OrderSide = (typeof ORDER_SIDES)[number];

export const ORDER_STATUSES = ['open', 'paused', 'filled', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const TRADE_OUTCOMES = ['completed'] as const;
export type TradeOutcome = (typeof TRADE_OUTCOMES)[number];

export const REVIEW_RATINGS = ['positive', 'neutral', 'negative'] as const;
export type ReviewRating = (typeof REVIEW_RATINGS)[number];

export const REVIEW_KIND_TYPES = ['review', 'dispute'] as const;
export type ReviewKindType = (typeof REVIEW_KIND_TYPES)[number];

export const SUGGESTED_REVIEW_TAGS = [
  'fast',
  'smooth',
  'clear',
  'responsive',
  'delayed',
  'unresponsive',
] as const;

export const TRADE_STEP_TYPES = [
  'offer_take',
  'maker_accept',
  'maker_decline',
  'counter_offer',
  'leg_sent',
  'trade_cancel',
  'trade_note',
] as const;
export type TradeStepType = (typeof TRADE_STEP_TYPES)[number];

export type TradeValidationResult = { ok: true } | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Public Nostr Trade Entities (kinds 38383, 38384, 38385)
// ---------------------------------------------------------------------------

export interface TradeOrder {
  id: string;
  orderId: string;
  pubkey: string;
  createdAt: number;
  side: OrderSide;
  status: OrderStatus;
  minGrains: number;
  maxGrains: number;
  /** Integer satoshis per 1 XSL (10^8 grains). */
  satsPerXsl: number;
  btcRails: BtcRail[];
  xslRails: ScrupleRail[];
  expiresAt: number | null;
  notes: string;
  event: NostrEvent;
}

export interface TradeOrderInput {
  orderId: string;
  side: OrderSide;
  status?: OrderStatus;
  minGrains: number;
  maxGrains: number;
  /** Integer satoshis per 1 XSL (10^8 grains). */
  satsPerXsl: number;
  btcRails: readonly BtcRail[];
  xslRails: readonly ScrupleRail[];
  expiresAt?: number | null;
  notes?: string;
  createdAt?: number;
}

/**
 * Public trade receipt (`kind: 38384`).
 * PRIVACY INVARIANT: Never includes grain amounts, sat amounts, addresses, or txids.
 * `satsPerXsl` (`rate` tag) is published solely for the market last-trade price ticker.
 */
export interface TradeReceipt {
  id: string;
  tradeId: string;
  pubkey: string;
  counterpartyPubkey: string;
  orderId: string;
  /** Integer satoshis per 1 XSL (market last-trade price ticker only). */
  satsPerXsl: number;
  outcome: TradeOutcome;
  createdAt: number;
  event: NostrEvent;
}

export interface TradeReceiptInput {
  tradeId: string;
  counterpartyPubkey: string;
  orderId: string;
  /** Integer satoshis per 1 XSL (market last-trade price ticker only). */
  satsPerXsl: number;
  outcome?: TradeOutcome;
  createdAt?: number;
}

/** Public trade review or dispute (`kind: 38385`). */
export interface TradeReview {
  id: string;
  tradeId: string;
  pubkey: string;
  targetPubkey: string;
  rating: ReviewRating;
  kindType: ReviewKindType;
  tags: string[];
  content: string;
  createdAt: number;
  event: NostrEvent;
}

export interface TradeReviewInput {
  tradeId: string;
  targetPubkey: string;
  rating: ReviewRating;
  kindType?: ReviewKindType;
  tags?: readonly string[];
  content: string;
  createdAt?: number;
}

// ---------------------------------------------------------------------------
// Private NIP-59 Encrypted Trade Steps (inner rumor kind: 1410)
// ---------------------------------------------------------------------------

export interface TradeStepOfferTake {
  type: 'offer_take';
  tradeId: string;
  orderId: string;
  orderAuthorPubkey: string;
  side: OrderSide;
  grains: number;
  satsPerXsl: number;
  btcRail: BtcRail;
  xslRail: ScrupleRail;
  takerReceiveAddress?: string;
  takerNote?: string;
}

export interface TradeStepMakerAccept {
  type: 'maker_accept';
  tradeId: string;
  makerReceiveAddress: string;
  makerNote?: string;
}

export interface TradeStepMakerDecline {
  type: 'maker_decline';
  tradeId: string;
  reason?: string;
}

export interface TradeStepCounterOffer {
  type: 'counter_offer';
  tradeId: string;
  grains: number;
  satsPerXsl: number;
  note?: string;
}

export interface TradeStepLegSent {
  type: 'leg_sent';
  tradeId: string;
  leg: TradeLeg;
  rail: TradeRail;
  txid?: string;
  ecashToken?: string;
  preimage?: string;
  note?: string;
}

export interface TradeStepCancel {
  type: 'trade_cancel';
  tradeId: string;
  reason?: string;
}

export interface TradeStepNote {
  type: 'trade_note';
  tradeId: string;
  text: string;
}

export type TradeStepPayload =
  | TradeStepOfferTake
  | TradeStepMakerAccept
  | TradeStepMakerDecline
  | TradeStepCounterOffer
  | TradeStepLegSent
  | TradeStepCancel
  | TradeStepNote;

// ---------------------------------------------------------------------------
// Pricing & Formatting Helpers
// ---------------------------------------------------------------------------

/**
 * Compute integer satoshis for `grains` at `satsPerXsl` (sats per 1 XSL = 10^8 grains),
 * using exact BigInt arithmetic with round-half-up.
 */
export function calcSatsTotal(grains: bigint | number, satsPerXsl: number): number {
  if (typeof satsPerXsl !== 'number' || !Number.isFinite(satsPerXsl) || satsPerXsl <= 0) {
    return 0;
  }
  const g =
    typeof grains === 'bigint'
      ? grains
      : Number.isFinite(grains)
        ? BigInt(Math.trunc(grains))
        : 0n;
  if (g <= 0n) return 0;

  const r = BigInt(Math.trunc(satsPerXsl));
  if (r <= 0n) return 0;

  const sats = (g * r + GRAINS_PER_XSL / 2n) / GRAINS_PER_XSL;
  if (sats > BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Number(sats);
}

// ---------------------------------------------------------------------------
// Type Guards & Validators
// ---------------------------------------------------------------------------

const TRADE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const REVIEW_TAG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const BTC_ONCHAIN_RE =
  /^(bc1[ac-hj-np-z02-9]{11,71}|tb1[ac-hj-np-z02-9]{11,71}|bcrt1[ac-hj-np-z02-9]{11,71}|[13mn2][a-km-zA-HJ-NP-Z1-9]{25,34})$/i;
const BTC_LIGHTNING_INVOICE_RE = /^(lnbc|lntb|lntbs|lnbcrt|lnurl)[a-z0-9]{10,}$/i;
const LIGHTNING_ADDRESS_RE = /^[a-z0-9._+-]{1,64}@[a-z0-9.-]{3,253}$/i;

export function isBtcRail(value: unknown): value is BtcRail {
  return value === 'btc-onchain' || value === 'btc-lightning';
}

export function isScrupleRail(value: unknown): value is ScrupleRail {
  return value === 'xsl-l1' || value === 'xsl-ecash';
}

export function isTradeRail(value: unknown): value is TradeRail {
  return isBtcRail(value) || isScrupleRail(value);
}

export function isOrderSide(value: unknown): value is OrderSide {
  return value === 'buy' || value === 'sell';
}

export function isOrderStatus(value: unknown): value is OrderStatus {
  return value === 'open' || value === 'paused' || value === 'filled' || value === 'cancelled';
}

export function isReviewRating(value: unknown): value is ReviewRating {
  return value === 'positive' || value === 'neutral' || value === 'negative';
}

export function isReviewKindType(value: unknown): value is ReviewKindType {
  return value === 'review' || value === 'dispute';
}

export function isValidTradeId(value: unknown): value is string {
  return typeof value === 'string' && TRADE_ID_RE.test(value.trim());
}

export function isValidTxid(value: unknown): value is string {
  return isHex64(typeof value === 'string' ? value.trim() : value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parsePositiveSafeIntString(value: string | null): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

/** Validate a Scruple L1 receive address using Scruple's BIP-350 Bech32m / legacy codec. */
export function validateScrupleTradeAddress(
  address: string,
  expectedNetwork?: ScrupleNetwork,
): TradeValidationResult {
  const parsed = parseScrupleAddress(address);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  if (expectedNetwork && parsed.network !== null && parsed.network !== expectedNetwork) {
    return {
      ok: false,
      error: `Scruple address network (${parsed.network}) does not match expected network (${expectedNetwork}).`,
    };
  }
  return { ok: true };
}

/** Validate a Bitcoin on-chain address or Lightning invoice / Lightning Address for a BTC rail. */
export function validateBtcAddressOrInvoice(
  value: string,
  rail: BtcRail,
): TradeValidationResult {
  if (typeof value !== 'string' || !value.trim()) {
    return { ok: false, error: 'Bitcoin address or invoice is required.' };
  }
  const trimmed = value.trim();
  if (/\s/.test(trimmed)) {
    return { ok: false, error: 'Bitcoin address or invoice must not contain whitespace.' };
  }
  if (rail === 'btc-onchain') {
    const stripped = trimmed.replace(/^bitcoin:/i, '').split('?')[0];
    if (!BTC_ONCHAIN_RE.test(stripped)) {
      return {
        ok: false,
        error: 'Enter a valid Bitcoin on-chain address (bc1..., 1..., 3..., tb1..., etc.).',
      };
    }
    return { ok: true };
  }
  const stripped = trimmed.replace(/^lightning:/i, '');
  if (BTC_LIGHTNING_INVOICE_RE.test(stripped) || LIGHTNING_ADDRESS_RE.test(stripped)) {
    return { ok: true };
  }
  return {
    ok: false,
    error: 'Enter a valid Lightning invoice (lnbc...), LNURL, or Lightning Address (user@domain).',
  };
}

export function validateTradeOrderInput(input: TradeOrderInput): TradeValidationResult {
  if (!isValidTradeId(input.orderId)) {
    return { ok: false, error: 'orderId must be 1–128 URL-safe characters.' };
  }
  if (!isOrderSide(input.side)) {
    return { ok: false, error: 'side must be "buy" or "sell".' };
  }
  const status = input.status ?? 'open';
  if (!isOrderStatus(status)) {
    return { ok: false, error: 'status must be "open", "paused", "filled", or "cancelled".' };
  }
  if (!isPositiveSafeInt(input.minGrains)) {
    return { ok: false, error: 'minGrains must be a positive safe integer.' };
  }
  if (!isPositiveSafeInt(input.maxGrains)) {
    return { ok: false, error: 'maxGrains must be a positive safe integer.' };
  }
  if (input.maxGrains < input.minGrains) {
    return { ok: false, error: 'maxGrains must be greater than or equal to minGrains.' };
  }
  if (!isPositiveSafeInt(input.satsPerXsl)) {
    return { ok: false, error: 'satsPerXsl must be a positive integer.' };
  }
  if (!Array.isArray(input.btcRails) || input.btcRails.length === 0) {
    return { ok: false, error: 'At least one BTC rail is required.' };
  }
  for (const r of input.btcRails) {
    if (!isBtcRail(r)) {
      return { ok: false, error: `Invalid BTC rail: ${String(r)}.` };
    }
  }
  if (!Array.isArray(input.xslRails) || input.xslRails.length === 0) {
    return { ok: false, error: 'At least one Scruple rail is required.' };
  }
  for (const r of input.xslRails) {
    if (!isScrupleRail(r)) {
      return { ok: false, error: `Invalid Scruple rail: ${String(r)}.` };
    }
  }
  if (
    input.expiresAt !== undefined &&
    input.expiresAt !== null &&
    !isPositiveSafeInt(input.expiresAt)
  ) {
    return { ok: false, error: 'expiresAt must be a positive unix timestamp in seconds.' };
  }
  return { ok: true };
}

export function validateTradeReceiptInput(input: TradeReceiptInput): TradeValidationResult {
  if (!isValidTradeId(input.tradeId)) {
    return { ok: false, error: 'tradeId must be 1–128 URL-safe characters.' };
  }
  if (!normalizePubkey(input.counterpartyPubkey)) {
    return { ok: false, error: 'counterpartyPubkey must be a valid Nostr pubkey.' };
  }
  if (!isValidTradeId(input.orderId)) {
    return { ok: false, error: 'orderId must be 1–128 URL-safe characters.' };
  }
  if (!isPositiveSafeInt(input.satsPerXsl)) {
    return { ok: false, error: 'satsPerXsl must be a positive integer.' };
  }
  const outcome = input.outcome ?? 'completed';
  if (outcome !== 'completed') {
    return { ok: false, error: 'outcome must be "completed".' };
  }
  return { ok: true };
}

export function validateTradeReviewInput(input: TradeReviewInput): TradeValidationResult {
  if (!isValidTradeId(input.tradeId)) {
    return { ok: false, error: 'tradeId must be 1–128 URL-safe characters.' };
  }
  if (!normalizePubkey(input.targetPubkey)) {
    return { ok: false, error: 'targetPubkey must be a valid Nostr pubkey.' };
  }
  if (!isReviewRating(input.rating)) {
    return { ok: false, error: 'rating must be "positive", "neutral", or "negative".' };
  }
  const kindType = input.kindType ?? 'review';
  if (!isReviewKindType(kindType)) {
    return { ok: false, error: 'kindType must be "review" or "dispute".' };
  }
  if (typeof input.content !== 'string') {
    return { ok: false, error: 'content must be a string.' };
  }
  if (input.tags) {
    for (const tag of input.tags) {
      if (typeof tag !== 'string' || !REVIEW_TAG_RE.test(tag.trim().toLowerCase())) {
        return { ok: false, error: `Invalid review tag: ${String(tag)}.` };
      }
    }
  }
  return { ok: true };
}

export function validateTradeStepPayload(payload: unknown): TradeValidationResult {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'Trade step payload must be an object.' };
  }
  const p = payload as Record<string, unknown>;
  if (!isValidTradeId(p.tradeId)) {
    return { ok: false, error: 'tradeId must be 1–128 URL-safe characters.' };
  }

  switch (p.type) {
    case 'offer_take': {
      if (!isValidTradeId(p.orderId)) {
        return { ok: false, error: 'offer_take requires a valid orderId.' };
      }
      if (!normalizePubkey(p.orderAuthorPubkey)) {
        return { ok: false, error: 'offer_take requires a valid orderAuthorPubkey.' };
      }
      if (!isOrderSide(p.side)) {
        return { ok: false, error: 'offer_take requires side ("buy" or "sell").' };
      }
      if (!isPositiveSafeInt(p.grains)) {
        return { ok: false, error: 'offer_take requires positive integer grains.' };
      }
      if (!isPositiveSafeInt(p.satsPerXsl)) {
        return { ok: false, error: 'offer_take requires positive integer satsPerXsl.' };
      }
      if (!isBtcRail(p.btcRail)) {
        return { ok: false, error: 'offer_take requires a valid btcRail.' };
      }
      if (!isScrupleRail(p.xslRail)) {
        return { ok: false, error: 'offer_take requires a valid xslRail.' };
      }
      if (p.takerReceiveAddress !== undefined && typeof p.takerReceiveAddress !== 'string') {
        return { ok: false, error: 'takerReceiveAddress must be a string.' };
      }
      if (p.takerNote !== undefined && typeof p.takerNote !== 'string') {
        return { ok: false, error: 'takerNote must be a string.' };
      }
      return { ok: true };
    }

    case 'maker_accept': {
      if (typeof p.makerReceiveAddress !== 'string' || !p.makerReceiveAddress.trim()) {
        return { ok: false, error: 'maker_accept requires a non-empty makerReceiveAddress.' };
      }
      if (p.makerNote !== undefined && typeof p.makerNote !== 'string') {
        return { ok: false, error: 'makerNote must be a string.' };
      }
      return { ok: true };
    }

    case 'maker_decline': {
      if (p.reason !== undefined && typeof p.reason !== 'string') {
        return { ok: false, error: 'reason must be a string.' };
      }
      return { ok: true };
    }

    case 'counter_offer': {
      if (!isPositiveSafeInt(p.grains)) {
        return { ok: false, error: 'counter_offer requires positive integer grains.' };
      }
      if (!isPositiveSafeInt(p.satsPerXsl)) {
        return { ok: false, error: 'counter_offer requires positive integer satsPerXsl.' };
      }
      if (p.note !== undefined && typeof p.note !== 'string') {
        return { ok: false, error: 'note must be a string.' };
      }
      return { ok: true };
    }

    case 'leg_sent': {
      if (p.leg !== 'xsl' && p.leg !== 'btc') {
        return { ok: false, error: 'leg_sent requires leg ("xsl" or "btc").' };
      }
      if (p.leg === 'xsl' && !isScrupleRail(p.rail)) {
        return { ok: false, error: 'xsl leg_sent requires a Scruple rail ("xsl-l1" or "xsl-ecash").' };
      }
      if (p.leg === 'btc' && !isBtcRail(p.rail)) {
        return { ok: false, error: 'btc leg_sent requires a BTC rail ("btc-onchain" or "btc-lightning").' };
      }
      if (p.txid !== undefined) {
        if (!isValidTxid(p.txid)) {
          return { ok: false, error: 'txid must be a 64-character hex string.' };
        }
      }
      if (p.ecashToken !== undefined) {
        if (typeof p.ecashToken !== 'string' || !extractScashToken(p.ecashToken)) {
          return { ok: false, error: 'ecashToken must be a valid scashA... token string.' };
        }
      }
      if (p.preimage !== undefined) {
        if (!isHex64(typeof p.preimage === 'string' ? p.preimage.trim() : p.preimage)) {
          return { ok: false, error: 'preimage must be a 64-character hex string.' };
        }
      }
      if (p.note !== undefined && typeof p.note !== 'string') {
        return { ok: false, error: 'note must be a string.' };
      }
      return { ok: true };
    }

    case 'trade_cancel': {
      if (p.reason !== undefined && typeof p.reason !== 'string') {
        return { ok: false, error: 'reason must be a string.' };
      }
      return { ok: true };
    }

    case 'trade_note': {
      if (typeof p.text !== 'string' || !p.text.trim()) {
        return { ok: false, error: 'trade_note requires non-empty text.' };
      }
      return { ok: true };
    }

    default:
      return { ok: false, error: `Unknown trade step type: ${String(p.type)}.` };
  }
}

// ---------------------------------------------------------------------------
// Public Event Builders (all include NIP-70 ["-"] protected tag)
// ---------------------------------------------------------------------------

/** Build a NIP-70-protected addressable `kind: 38383` trade order event template. */
export function buildTradeOrderTemplate(input: TradeOrderInput): UnsignedEventTemplate {
  const valid = validateTradeOrderInput(input);
  if (!valid.ok) {
    throw new Error(valid.error);
  }

  const orderId = input.orderId.trim();
  const status: OrderStatus = input.status ?? 'open';
  const btcRails = Array.from(new Set(input.btcRails));
  const xslRails = Array.from(new Set(input.xslRails));

  const tags: string[][] = [
    ['-'],
    ['d', orderId],
    ['side', input.side],
    ['status', status],
    ['min_grains', String(input.minGrains)],
    ['max_grains', String(input.maxGrains)],
    ['sats_per_xsl', String(input.satsPerXsl)],
  ];

  for (const rail of btcRails) {
    tags.push(['btc_rail', rail]);
  }
  for (const rail of xslRails) {
    tags.push(['xsl_rail', rail]);
  }
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    tags.push(['expires_at', String(input.expiresAt)]);
  }
  tags.push(['client', 'scruple-talk']);

  return {
    kind: NOSTR_KINDS.TRADE_ORDER,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: (input.notes ?? '').trim(),
  };
}

/**
 * Build a NIP-70-protected addressable `kind: 38384` trade receipt event template.
 * PRIVACY INVARIANT: Strictly omits grain amounts, sat totals, addresses, and txids.
 */
export function buildTradeReceiptTemplate(input: TradeReceiptInput): UnsignedEventTemplate {
  const valid = validateTradeReceiptInput(input);
  if (!valid.ok) {
    throw new Error(valid.error);
  }

  const counterparty = normalizePubkey(input.counterpartyPubkey)!;
  const outcome: TradeOutcome = input.outcome ?? 'completed';

  return {
    kind: NOSTR_KINDS.TRADE_RECEIPT,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [
      ['-'],
      ['d', input.tradeId.trim()],
      ['p', counterparty],
      ['order', input.orderId.trim()],
      ['rate', String(input.satsPerXsl)],
      ['outcome', outcome],
      ['client', 'scruple-talk'],
    ],
    content: '',
  };
}

/** Build a NIP-70-protected addressable `kind: 38385` trade review or dispute event template. */
export function buildTradeReviewTemplate(input: TradeReviewInput): UnsignedEventTemplate {
  const valid = validateTradeReviewInput(input);
  if (!valid.ok) {
    throw new Error(valid.error);
  }

  const targetPubkey = normalizePubkey(input.targetPubkey)!;
  const kindType: ReviewKindType = input.kindType ?? 'review';
  const uniqueTags = Array.from(
    new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)),
  );

  const tags: string[][] = [
    ['-'],
    ['d', input.tradeId.trim()],
    ['p', targetPubkey],
    ['rating', input.rating],
    ['kind_type', kindType],
  ];

  for (const tag of uniqueTags) {
    tags.push(['t', tag]);
  }
  tags.push(['client', 'scruple-talk']);

  return {
    kind: NOSTR_KINDS.TRADE_REVIEW,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: input.content.trim(),
  };
}

// ---------------------------------------------------------------------------
// Private Trade Step Helpers (kind: 1410 inner rumor for NIP-59 gift wraps)
// ---------------------------------------------------------------------------

/** Validate and serialize a private `TradeStepPayload` into canonical JSON. */
export function serializeTradeStepPayload(payload: TradeStepPayload): string {
  const valid = validateTradeStepPayload(payload);
  if (!valid.ok) {
    throw new Error(valid.error);
  }
  const normalized = parseTradeStepPayload(payload);
  if (!normalized) {
    throw new Error('Failed to normalize trade step payload.');
  }
  return JSON.stringify(normalized);
}

/** Parse and validate a `TradeStepPayload` from JSON string or raw object. */
export function parseTradeStepPayload(raw: string | unknown): TradeStepPayload | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const valid = validateTradeStepPayload(obj);
  if (!valid.ok) return null;

  const p = obj as Record<string, unknown>;
  const tradeId = (p.tradeId as string).trim();

  switch (p.type as TradeStepType) {
    case 'offer_take': {
      const out: TradeStepOfferTake = {
        type: 'offer_take',
        tradeId,
        orderId: (p.orderId as string).trim(),
        orderAuthorPubkey: normalizePubkey(p.orderAuthorPubkey)!,
        side: p.side as OrderSide,
        grains: p.grains as number,
        satsPerXsl: p.satsPerXsl as number,
        btcRail: p.btcRail as BtcRail,
        xslRail: p.xslRail as ScrupleRail,
      };
      if (typeof p.takerReceiveAddress === 'string' && p.takerReceiveAddress.trim()) {
        out.takerReceiveAddress = p.takerReceiveAddress.trim();
      }
      if (typeof p.takerNote === 'string' && p.takerNote.trim()) {
        out.takerNote = p.takerNote.trim();
      }
      return out;
    }

    case 'maker_accept': {
      const out: TradeStepMakerAccept = {
        type: 'maker_accept',
        tradeId,
        makerReceiveAddress: (p.makerReceiveAddress as string).trim(),
      };
      if (typeof p.makerNote === 'string' && p.makerNote.trim()) {
        out.makerNote = p.makerNote.trim();
      }
      return out;
    }

    case 'maker_decline': {
      const out: TradeStepMakerDecline = {
        type: 'maker_decline',
        tradeId,
      };
      if (typeof p.reason === 'string' && p.reason.trim()) {
        out.reason = p.reason.trim();
      }
      return out;
    }

    case 'counter_offer': {
      const out: TradeStepCounterOffer = {
        type: 'counter_offer',
        tradeId,
        grains: p.grains as number,
        satsPerXsl: p.satsPerXsl as number,
      };
      if (typeof p.note === 'string' && p.note.trim()) {
        out.note = p.note.trim();
      }
      return out;
    }

    case 'leg_sent': {
      const out: TradeStepLegSent = {
        type: 'leg_sent',
        tradeId,
        leg: p.leg as TradeLeg,
        rail: p.rail as TradeRail,
      };
      if (typeof p.txid === 'string' && p.txid.trim()) {
        out.txid = p.txid.trim().toLowerCase();
      }
      if (typeof p.ecashToken === 'string') {
        const extracted = extractScashToken(p.ecashToken);
        if (extracted) out.ecashToken = extracted;
      }
      if (typeof p.preimage === 'string' && p.preimage.trim()) {
        out.preimage = p.preimage.trim().toLowerCase();
      }
      if (typeof p.note === 'string' && p.note.trim()) {
        out.note = p.note.trim();
      }
      return out;
    }

    case 'trade_cancel': {
      const out: TradeStepCancel = {
        type: 'trade_cancel',
        tradeId,
      };
      if (typeof p.reason === 'string' && p.reason.trim()) {
        out.reason = p.reason.trim();
      }
      return out;
    }

    case 'trade_note': {
      return {
        type: 'trade_note',
        tradeId,
        text: (p.text as string).trim(),
      };
    }
  }
}

/**
 * Build an unsigned private `kind: 1410` trade step rumor template for wrapping
 * inside NIP-59 (`kind: 13` seal -> `kind: 1059` gift wrap).
 */
export function buildTradeStepRumorTemplate(input: {
  recipientPubkey: string;
  payload: TradeStepPayload;
  createdAt?: number;
}): UnsignedEventTemplate {
  const recipient = normalizePubkey(input.recipientPubkey);
  if (!recipient) {
    throw new Error('recipientPubkey must be a valid Nostr pubkey.');
  }
  const content = serializeTradeStepPayload(input.payload);
  return {
    kind: NOSTR_KINDS.TRADE_STEP,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [
      ['p', recipient],
      ['d', input.payload.tradeId.trim()],
    ],
    content,
  };
}

// ---------------------------------------------------------------------------
// Public Event Parsers
// ---------------------------------------------------------------------------

function getTagValue(tags: string[][], name: string): string | null {
  if (!Array.isArray(tags)) return null;
  const found = tags.find((t) => Array.isArray(t) && t[0] === name && typeof t[1] === 'string' && t[1].length > 0);
  return found ? found[1] : null;
}

function getAllTagValues(tags: string[][], name: string): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const t of tags) {
    if (Array.isArray(t) && t[0] === name && typeof t[1] === 'string' && t[1].length > 0) {
      out.push(t[1]);
    }
  }
  return out;
}

export function parseTradeOrderEvent(event: NostrEvent): TradeOrder | null {
  if (!event || event.kind !== NOSTR_KINDS.TRADE_ORDER) return null;

  const orderId = getTagValue(event.tags, 'd')?.trim() ?? null;
  if (!orderId || !isValidTradeId(orderId)) return null;

  const side = getTagValue(event.tags, 'side');
  if (!isOrderSide(side)) return null;

  const status = getTagValue(event.tags, 'status');
  if (!isOrderStatus(status)) return null;

  const minGrains = parsePositiveSafeIntString(getTagValue(event.tags, 'min_grains'));
  const maxGrains = parsePositiveSafeIntString(getTagValue(event.tags, 'max_grains'));
  const satsPerXsl = parsePositiveSafeIntString(getTagValue(event.tags, 'sats_per_xsl'));
  if (minGrains === null || maxGrains === null || satsPerXsl === null || maxGrains < minGrains) {
    return null;
  }

  const btcRails = Array.from(new Set(getAllTagValues(event.tags, 'btc_rail').filter(isBtcRail)));
  const xslRails = Array.from(
    new Set(getAllTagValues(event.tags, 'xsl_rail').filter(isScrupleRail)),
  );
  if (btcRails.length === 0 || xslRails.length === 0) return null;

  const expiresRaw = getTagValue(event.tags, 'expires_at');
  let expiresAt: number | null = null;
  if (expiresRaw !== null) {
    expiresAt = parsePositiveSafeIntString(expiresRaw);
    if (expiresAt === null) return null;
  }

  return {
    id: event.id,
    orderId,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    side,
    status,
    minGrains,
    maxGrains,
    satsPerXsl,
    btcRails,
    xslRails,
    expiresAt,
    notes: typeof event.content === 'string' ? event.content : '',
    event,
  };
}

export function parseTradeReceiptEvent(event: NostrEvent): TradeReceipt | null {
  if (!event || event.kind !== NOSTR_KINDS.TRADE_RECEIPT) return null;

  const tradeId = getTagValue(event.tags, 'd')?.trim() ?? null;
  if (!tradeId || !isValidTradeId(tradeId)) return null;

  const counterpartyPubkey = normalizePubkey(getTagValue(event.tags, 'p'));
  if (!counterpartyPubkey) return null;

  const orderId = getTagValue(event.tags, 'order')?.trim() ?? null;
  if (!orderId || !isValidTradeId(orderId)) return null;

  const satsPerXsl = parsePositiveSafeIntString(getTagValue(event.tags, 'rate'));
  if (satsPerXsl === null) return null;

  const outcome = getTagValue(event.tags, 'outcome');
  if (outcome !== 'completed') return null;

  return {
    id: event.id,
    tradeId,
    pubkey: event.pubkey,
    counterpartyPubkey,
    orderId,
    satsPerXsl,
    outcome,
    createdAt: event.created_at,
    event,
  };
}

export function parseTradeReviewEvent(event: NostrEvent): TradeReview | null {
  if (!event || event.kind !== NOSTR_KINDS.TRADE_REVIEW) return null;

  const tradeId = getTagValue(event.tags, 'd')?.trim() ?? null;
  if (!tradeId || !isValidTradeId(tradeId)) return null;

  const targetPubkey = normalizePubkey(getTagValue(event.tags, 'p'));
  if (!targetPubkey) return null;

  const rating = getTagValue(event.tags, 'rating');
  if (!isReviewRating(rating)) return null;

  const kindType = getTagValue(event.tags, 'kind_type') ?? 'review';
  if (!isReviewKindType(kindType)) return null;

  const tags = Array.from(
    new Set(
      getAllTagValues(event.tags, 't')
        .map((t) => t.trim().toLowerCase())
        .filter((t) => REVIEW_TAG_RE.test(t)),
    ),
  );

  return {
    id: event.id,
    tradeId,
    pubkey: event.pubkey,
    targetPubkey,
    rating,
    kindType,
    tags,
    content: typeof event.content === 'string' ? event.content : '',
    createdAt: event.created_at,
    event,
  };
}
