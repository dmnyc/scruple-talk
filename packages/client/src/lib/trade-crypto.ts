import { finalizeEvent, generateSecretKey, getEventHash, verifyEvent } from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import {
  buildTradeStepRumorTemplate,
  calcSatsTotal,
  NOSTR_KINDS,
  normalizePubkey,
  parseTradeStepPayload,
  type BtcRail,
  type NostrEvent,
  type OrderSide,
  type ScrupleRail,
  type TradeAttestationRecordDTO,
  type TradeLeg,
  type TradeOrder,
  type TradeReceipt,
  type TradeReview,
  type TradeStepPayload,
  type TradeStepType,
} from '@scruple-talk/shared';
import { randomNip59Timestamp } from './nip17';
import type { NostrSigner } from './signer';

/**
 * Thrown by `unwrapTradeStepGiftWrap` when a valid NIP-59 gift wrap contains
 * an inner rumor of a non-trade-step kind (for example, `kind: 14` regular DMs).
 * Allows `TradeContext` to cleanly skip DM wraps without showing decrypt errors.
 */
export class NonTradeStepRumorKindError extends Error {
  readonly rumorKind: unknown;

  constructor(rumorKind: unknown) {
    super(
      `Unexpected rumor kind ${String(rumorKind)}; expected ${NOSTR_KINDS.TRADE_STEP}.`,
    );
    this.name = 'NonTradeStepRumorKindError';
    this.rumorKind = rumorKind;
  }
}

export interface DecryptedTradeStep {
  id: string;
  wrapId: string;
  tradeId: string;
  senderPubkey: string;
  recipientPubkey: string;
  peerPubkey: string;
  createdAt: number;
  outgoing: boolean;
  payload: TradeStepPayload;
}

export interface TradeStepWrapBundle {
  step: DecryptedTradeStep;
  recipientWrap: NostrEvent;
  selfWrap: NostrEvent | null;
  wraps: NostrEvent[];
}

export type ActiveTradeStatus =
  | 'proposed'
  | 'countered'
  | 'accepted'
  | 'leg1_sent'
  | 'both_legs_sent'
  | 'awaiting_receipt'
  | 'completed'
  | 'declined'
  | 'cancelled';

export interface TradeXslLegRecord {
  rail: ScrupleRail;
  txid?: string;
  ecashToken?: string;
  note?: string;
  sentAt: number;
  sentBy: string;
}

export interface TradeBtcLegRecord {
  rail: BtcRail;
  txid?: string;
  preimage?: string;
  note?: string;
  sentAt: number;
  sentBy: string;
}

export interface ActiveTradeNote {
  id: string;
  senderPubkey: string;
  text: string;
  createdAt: number;
  stepType: TradeStepType;
}

export interface ActiveTrade {
  tradeId: string;
  orderId: string;
  order: TradeOrder | null;
  status: ActiveTradeStatus;
  role: 'maker' | 'taker';
  makerPubkey: string;
  takerPubkey: string;
  counterpartyPubkey: string;
  /** Order side from the maker's perspective: `'sell'` = maker sells XSL, `'buy'` = maker buys XSL. */
  side: OrderSide;
  /** Which settlement leg the local user is responsible for sending. */
  myLeg: TradeLeg;
  /** Which settlement leg the counterparty is responsible for sending. */
  counterpartyLeg: TradeLeg;
  /** Private negotiated amount in Scruple grains (never published publicly). */
  grains: number;
  /** Agreed or proposed integer satoshis per 1 XSL (10^8 grains). */
  satsPerXsl: number;
  /** Private total BTC satoshis derived from `grains` and `satsPerXsl`. */
  satsTotal: number;
  btcRail: BtcRail;
  xslRail: ScrupleRail;
  takerReceiveAddress: string | null;
  makerReceiveAddress: string | null;
  xslLeg: TradeXslLegRecord | null;
  btcLeg: TradeBtcLegRecord | null;
  notes: ActiveTradeNote[];
  steps: DecryptedTradeStep[];
  lastOfferBy: string;
  declineReason: string | null;
  cancelReason: string | null;
  needsMyAction: boolean;
  actionReason: string | null;
  myReceiptSigned: boolean;
  peerReceiptSigned: boolean;
  myReviewSubmitted: boolean;
  peerReviewSubmitted: boolean;
  chainVerified: boolean;
  chainConfirmations: number;
  createdAt: number;
  updatedAt: number;
}

interface TradeStepRumor {
  id: string;
  kind: typeof NOSTR_KINDS.TRADE_STEP;
  pubkey: string;
  created_at: number;
  tags: string[][];
  content: string;
}

function randomHexBytes(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteCount; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/** Generate a fresh URL-safe trade ID suitable for `d` tags and `isValidTradeId`. */
export function generateTradeId(): string {
  return `trd_${Date.now().toString(36)}_${randomHexBytes(6)}`;
}

/** Generate a fresh URL-safe order ID suitable for `kind: 38383` `d` tags. */
export function generateOrderId(): string {
  return `ord_${Date.now().toString(36)}_${randomHexBytes(6)}`;
}

function isStringTagMatrix(tags: unknown): tags is string[][] {
  if (!Array.isArray(tags)) return false;
  return tags.every(
    (tag) => Array.isArray(tag) && tag.every((entry) => typeof entry === 'string'),
  );
}

function verifyNostrEventStrict(event: NostrEvent): boolean {
  try {
    const clean: NostrEvent = {
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags.map((t) => [...t]),
      content: event.content,
      sig: event.sig,
    };
    return getEventHash(clean) === clean.id && verifyEvent(clean) === true;
  } catch {
    return false;
  }
}

function isSealCandidate(value: unknown): value is NostrEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ev = value as Record<string, unknown>;
  return (
    ev.kind === NOSTR_KINDS.SEAL &&
    typeof ev.id === 'string' &&
    typeof ev.pubkey === 'string' &&
    typeof ev.sig === 'string' &&
    typeof ev.content === 'string' &&
    typeof ev.created_at === 'number' &&
    Number.isSafeInteger(ev.created_at) &&
    isStringTagMatrix(ev.tags)
  );
}

function wrapSealInGiftWrap(seal: NostrEvent, targetPubkey: string): NostrEvent {
  const ephemeralSk = generateSecretKey();
  const conversationKey = nip44.v2.utils.getConversationKey(ephemeralSk, targetPubkey);
  const encryptedSeal = nip44.v2.encrypt(JSON.stringify(seal), conversationKey);

  return finalizeEvent(
    {
      kind: NOSTR_KINDS.GIFT_WRAP,
      created_at: randomNip59Timestamp(),
      tags: [
        ['-'],
        ['p', targetPubkey],
      ],
      content: encryptedSeal,
    },
    ephemeralSk,
  ) as NostrEvent;
}

/**
 * Build NIP-59 gift wraps for a private `kind: 1410` trade step using an async
 * NostrSigner (NIP-07 or NIP-46):
 * - Constructs one unsigned `kind: 1410` rumor (`tags: [['p', recipientPubkey], ['d', tradeId]]`)
 *   whose JSON content is a validated `TradeStepPayload`.
 * - Creates a recipient `kind: 13` seal + `kind: 1059` gift wrap.
 * - Creates a self-copy `kind: 13` seal + `kind: 1059` gift wrap wrapping the exact same
 *   rumor (unless sending to self), so the sender retains full private trade state across reloads.
 * - Both outer gift wraps include NIP-70 `['-']` for single-relay confinement.
 */
export async function createTradeStepWraps(
  signer: NostrSigner,
  senderPubkey: string,
  recipientPubkey: string,
  payload: TradeStepPayload,
  createdAt?: number,
): Promise<TradeStepWrapBundle> {
  if (!signer.supportsNip44) {
    throw new Error(
      'Active Nostr signer does not support NIP-44 encryption (required for private trade steps).',
    );
  }

  const normSender = normalizePubkey(senderPubkey);
  if (!normSender) {
    throw new Error('Invalid sender public key.');
  }
  const normRecipient = normalizePubkey(recipientPubkey);
  if (!normRecipient) {
    throw new Error('Invalid recipient public key.');
  }

  const rumorCreatedAt = createdAt ?? Math.floor(Date.now() / 1000);
  const template = buildTradeStepRumorTemplate({
    recipientPubkey: normRecipient,
    payload,
    createdAt: rumorCreatedAt,
  });
  const normalizedPayload = parseTradeStepPayload(template.content);
  if (!normalizedPayload) {
    throw new Error('Invalid trade step payload.');
  }

  const rumorBase = {
    kind: NOSTR_KINDS.TRADE_STEP,
    pubkey: normSender,
    created_at: template.created_at,
    tags: template.tags,
    content: template.content,
  };
  const rumorId = getEventHash(rumorBase);
  const rumor: TradeStepRumor = {
    ...rumorBase,
    id: rumorId,
  };
  const serializedRumor = JSON.stringify(rumor);

  // 1. Seal & gift-wrap for the recipient
  const encryptedForRecipient = await signer.nip44Encrypt(normRecipient, serializedRumor);
  const recipientSeal = await signer.signEvent({
    kind: NOSTR_KINDS.SEAL,
    created_at: randomNip59Timestamp(),
    tags: [],
    content: encryptedForRecipient,
  });
  const recipientWrap = wrapSealInGiftWrap(recipientSeal, normRecipient);

  // 2. Self-copy seal & gift-wrap (skip duplicate if addressing self)
  let selfWrap: NostrEvent | null = null;
  if (normRecipient !== normSender) {
    const encryptedForSelf = await signer.nip44Encrypt(normSender, serializedRumor);
    const selfSeal = await signer.signEvent({
      kind: NOSTR_KINDS.SEAL,
      created_at: randomNip59Timestamp(),
      tags: [],
      content: encryptedForSelf,
    });
    selfWrap = wrapSealInGiftWrap(selfSeal, normSender);
  }

  const step: DecryptedTradeStep = {
    id: rumorId,
    wrapId: selfWrap ? selfWrap.id : recipientWrap.id,
    tradeId: normalizedPayload.tradeId,
    senderPubkey: normSender,
    recipientPubkey: normRecipient,
    peerPubkey: normRecipient,
    createdAt: rumorCreatedAt,
    outgoing: true,
    payload: normalizedPayload,
  };

  return {
    step,
    recipientWrap,
    selfWrap,
    wraps: selfWrap ? [recipientWrap, selfWrap] : [recipientWrap],
  };
}

/**
 * Verify and unwrap a NIP-59 `kind: 1059` gift wrap into a `DecryptedTradeStep`.
 * Strictly accepts ONLY `rumor.kind === 1410` (`NOSTR_KINDS.TRADE_STEP`), throwing
 * `NonTradeStepRumorKindError` for any other rumor kind (such as `kind: 14` regular DMs).
 *
 * Performs full cryptographic verification:
 * - Outer `kind: 1059` Schnorr signature (`verifyEvent`)
 * - Inner `kind: 13` seal kind & Schnorr signature (`verifyEvent`)
 * - Inner `kind: 1410` rumor kind, `rumor.pubkey === seal.pubkey` anti-impersonation check,
 *   canonical `rumor.id === getEventHash(...)` check, participant check, and strict
 *   `TradeStepPayload` validation.
 */
export async function unwrapTradeStepGiftWrap(
  signer: NostrSigner,
  myPubkey: string,
  wrapEvent: NostrEvent,
): Promise<DecryptedTradeStep> {
  if (!signer.supportsNip44) {
    throw new Error(
      'Active Nostr signer does not support NIP-44 decryption (required for private trade steps).',
    );
  }

  const normMyPubkey = normalizePubkey(myPubkey);
  if (!normMyPubkey) {
    throw new Error('Invalid local public key.');
  }

  if (wrapEvent.kind !== NOSTR_KINDS.GIFT_WRAP) {
    throw new Error(
      `Unexpected gift wrap kind ${wrapEvent.kind}; expected ${NOSTR_KINDS.GIFT_WRAP}.`,
    );
  }
  if (!verifyNostrEventStrict(wrapEvent)) {
    throw new Error('Gift wrap event has an invalid signature or id.');
  }

  const sealJson = await signer.nip44Decrypt(wrapEvent.pubkey, wrapEvent.content);
  let parsedSeal: unknown;
  try {
    parsedSeal = JSON.parse(sealJson);
  } catch {
    throw new Error('Failed to parse decrypted NIP-59 seal JSON.');
  }
  if (!isSealCandidate(parsedSeal)) {
    throw new Error('Decrypted NIP-59 seal has an invalid event shape or kind.');
  }
  if (!verifyNostrEventStrict(parsedSeal)) {
    throw new Error('Decrypted NIP-59 seal signature is invalid.');
  }

  const sealPubkey = normalizePubkey(parsedSeal.pubkey);
  if (!sealPubkey) {
    throw new Error('Decrypted NIP-59 seal has an invalid pubkey.');
  }

  const rumorJson = await signer.nip44Decrypt(sealPubkey, parsedSeal.content);
  let parsedRumor: unknown;
  try {
    parsedRumor = JSON.parse(rumorJson);
  } catch {
    throw new Error('Failed to parse decrypted trade step rumor JSON.');
  }

  if (!parsedRumor || typeof parsedRumor !== 'object' || Array.isArray(parsedRumor)) {
    throw new Error('Decrypted trade step rumor is not a JSON object.');
  }

  const rawRumor = parsedRumor as Record<string, unknown>;
  if (rawRumor.kind !== NOSTR_KINDS.TRADE_STEP) {
    throw new NonTradeStepRumorKindError(rawRumor.kind);
  }
  if (
    typeof rawRumor.content !== 'string' ||
    typeof rawRumor.created_at !== 'number' ||
    !Number.isSafeInteger(rawRumor.created_at) ||
    !isStringTagMatrix(rawRumor.tags)
  ) {
    throw new Error('Decrypted trade step rumor has an invalid structure.');
  }

  const rumorPubkey = normalizePubkey(rawRumor.pubkey);
  if (!rumorPubkey || rumorPubkey !== sealPubkey) {
    throw new Error('Trade step rumor pubkey does not match seal author pubkey.');
  }

  const computedId = getEventHash({
    kind: NOSTR_KINDS.TRADE_STEP,
    pubkey: rumorPubkey,
    created_at: rawRumor.created_at,
    tags: rawRumor.tags,
    content: rawRumor.content,
  });

  if (typeof rawRumor.id === 'string' && rawRumor.id.length > 0 && rawRumor.id !== computedId) {
    throw new Error('Trade step rumor id does not match canonical event hash.');
  }

  const pTagPubkeys: string[] = [];
  let dTagTradeId: string | null = null;
  for (const tag of rawRumor.tags) {
    if (tag.length >= 2 && tag[0] === 'p') {
      const pk = normalizePubkey(tag[1]);
      if (pk) pTagPubkeys.push(pk);
    } else if (tag.length >= 2 && tag[0] === 'd' && dTagTradeId === null) {
      dTagTradeId = tag[1].trim();
    }
  }

  const isParticipant = rumorPubkey === normMyPubkey || pTagPubkeys.includes(normMyPubkey);
  if (!isParticipant) {
    throw new Error('Decrypted trade step rumor does not involve the local user.');
  }

  const payload = parseTradeStepPayload(rawRumor.content);
  if (!payload) {
    throw new Error('Decrypted trade step rumor contains an invalid TradeStepPayload.');
  }
  if (dTagTradeId && dTagTradeId !== payload.tradeId) {
    throw new Error('Trade step rumor d tag does not match payload tradeId.');
  }

  const outgoing = rumorPubkey === normMyPubkey;
  let recipientPubkey: string;
  let peerPubkey: string;

  if (outgoing) {
    const otherRecipient = pTagPubkeys.find((pk) => pk !== normMyPubkey);
    recipientPubkey = otherRecipient ?? normMyPubkey;
    peerPubkey = recipientPubkey;
  } else {
    recipientPubkey = normMyPubkey;
    peerPubkey = rumorPubkey;
  }

  return {
    id: computedId,
    wrapId: wrapEvent.id,
    tradeId: payload.tradeId,
    senderPubkey: rumorPubkey,
    recipientPubkey,
    peerPubkey,
    createdAt: rawRumor.created_at,
    outgoing,
    payload,
  };
}

// ---------------------------------------------------------------------------
// Pure Trade State Reducer
// ---------------------------------------------------------------------------

type MapOrRecord<V> = ReadonlyMap<string, V> | Readonly<Record<string, V>>;

function lookupMapOrRecord<V>(source: MapOrRecord<V> | undefined, key: string): V | undefined {
  if (!source) return undefined;
  if (source instanceof Map) {
    return source.get(key);
  }
  return (source as Readonly<Record<string, V>>)[key];
}

function lookupOrder(
  ordersById: MapOrRecord<TradeOrder> | undefined,
  orderId: string,
  makerPubkey: string,
): TradeOrder | null {
  if (!ordersById) return null;
  const scoped = lookupMapOrRecord(ordersById, `${makerPubkey}:${orderId}`);
  if (scoped) return scoped;
  const direct = lookupMapOrRecord(ordersById, orderId);
  return direct ?? null;
}

function getLegForRole(side: OrderSide, role: 'maker' | 'taker'): TradeLeg {
  // side === 'sell': maker sells XSL for BTC -> maker sends XSL, taker sends BTC
  // side === 'buy':  maker buys XSL with BTC -> maker sends BTC, taker sends XSL
  if (side === 'sell') {
    return role === 'maker' ? 'xsl' : 'btc';
  }
  return role === 'maker' ? 'btc' : 'xsl';
}

function computeActionState(params: {
  status: ActiveTradeStatus;
  role: 'maker' | 'taker';
  myPubkey: string;
  lastOfferBy: string;
  myLeg: TradeLeg;
  xslLeg: TradeXslLegRecord | null;
  btcLeg: TradeBtcLegRecord | null;
  myReceiptSigned: boolean;
}): { needsMyAction: boolean; actionReason: string | null } {
  const {
    status,
    role,
    myPubkey,
    lastOfferBy,
    myLeg,
    xslLeg,
    btcLeg,
    myReceiptSigned,
  } = params;

  switch (status) {
    case 'proposed':
      if (role === 'maker') {
        return { needsMyAction: true, actionReason: 'Review trade offer' };
      }
      return { needsMyAction: false, actionReason: null };

    case 'countered':
      if (lastOfferBy !== myPubkey) {
        return {
          needsMyAction: true,
          actionReason:
            role === 'maker'
              ? 'Review counter-offer & accept'
              : 'Respond to counter-offer',
        };
      }
      return { needsMyAction: false, actionReason: null };

    case 'accepted':
    case 'leg1_sent': {
      const myLegSent = myLeg === 'xsl' ? xslLeg !== null : btcLeg !== null;
      if (!myLegSent) {
        return {
          needsMyAction: true,
          actionReason: myLeg === 'xsl' ? 'Send Scruple' : 'Send Bitcoin',
        };
      }
      return { needsMyAction: false, actionReason: null };
    }

    case 'both_legs_sent':
    case 'awaiting_receipt':
      if (!myReceiptSigned) {
        return { needsMyAction: true, actionReason: 'Confirm receipt & complete' };
      }
      return { needsMyAction: false, actionReason: null };

    case 'completed':
    case 'declined':
    case 'cancelled':
      return { needsMyAction: false, actionReason: null };
  }
}

/**
 * Pure trade state reducer folding chronological decrypted `kind: 1410` trade steps,
 * public receipts (`kind: 38384`), public reviews (`kind: 38385`), and server chain
 * attestations into structured `ActiveTrade` entries for `myPubkey`.
 *
 * Returns trades sorted newest-updated first (`updatedAt DESC, tradeId ASC`).
 */
export function deriveActiveTrades(
  steps: Iterable<DecryptedTradeStep>,
  myPubkey: string | null | undefined,
  ordersById?: MapOrRecord<TradeOrder>,
  receiptsByTradeId?: MapOrRecord<readonly TradeReceipt[]>,
  reviewsByTradeId?: MapOrRecord<readonly TradeReview[]>,
  attestations?: MapOrRecord<TradeAttestationRecordDTO>,
): ActiveTrade[] {
  const normMyPubkey = normalizePubkey(myPubkey);
  if (!normMyPubkey) return [];

  // Group and deduplicate steps per tradeId
  const stepsByTrade = new Map<string, Map<string, DecryptedTradeStep>>();
  for (const step of steps) {
    let byId = stepsByTrade.get(step.tradeId);
    if (!byId) {
      byId = new Map<string, DecryptedTradeStep>();
      stepsByTrade.set(step.tradeId, byId);
    }
    if (!byId.has(step.id)) {
      byId.set(step.id, step);
    }
  }

  const activeTrades: ActiveTrade[] = [];

  for (const [tradeId, stepMap] of stepsByTrade.entries()) {
    const orderedSteps = Array.from(stepMap.values()).sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );

    const takeStep = orderedSteps.find((s) => s.payload.type === 'offer_take');
    if (!takeStep || takeStep.payload.type !== 'offer_take') {
      continue;
    }

    const takePayload = takeStep.payload;
    const makerPubkey = normalizePubkey(takePayload.orderAuthorPubkey);
    const takerPubkey = normalizePubkey(takeStep.senderPubkey);
    if (!makerPubkey || !takerPubkey) continue;
    if (normMyPubkey !== makerPubkey && normMyPubkey !== takerPubkey) continue;

    const role: 'maker' | 'taker' = normMyPubkey === makerPubkey ? 'maker' : 'taker';
    const counterpartyPubkey = role === 'maker' ? takerPubkey : makerPubkey;
    const myLeg = getLegForRole(takePayload.side, role);
    const counterpartyLeg: TradeLeg = myLeg === 'xsl' ? 'btc' : 'xsl';

    let status: ActiveTradeStatus = 'proposed';
    let grains = takePayload.grains;
    let satsPerXsl = takePayload.satsPerXsl;
    const btcRail: BtcRail = takePayload.btcRail;
    const xslRail: ScrupleRail = takePayload.xslRail;
    const takerReceiveAddress: string | null = takePayload.takerReceiveAddress ?? null;
    let makerReceiveAddress: string | null = null;
    let xslLeg: TradeXslLegRecord | null = null;
    let btcLeg: TradeBtcLegRecord | null = null;
    let lastOfferBy = takerPubkey;
    let declineReason: string | null = null;
    let cancelReason: string | null = null;
    const notes: ActiveTradeNote[] = [];

    if (takePayload.takerNote) {
      notes.push({
        id: takeStep.id,
        senderPubkey: takerPubkey,
        text: takePayload.takerNote,
        createdAt: takeStep.createdAt,
        stepType: 'offer_take',
      });
    }

    const createdAt = takeStep.createdAt;
    let updatedAt = takeStep.createdAt;

    for (const step of orderedSteps) {
      if (step.id === takeStep.id) continue;
      if (step.senderPubkey !== makerPubkey && step.senderPubkey !== takerPubkey) {
        continue;
      }

      if (step.createdAt > updatedAt) {
        updatedAt = step.createdAt;
      }

      const p = step.payload;
      switch (p.type) {
        case 'offer_take':
          // Ignore duplicate offer_take after initial offer
          break;

        case 'counter_offer': {
          if (status === 'proposed' || status === 'countered') {
            grains = p.grains;
            satsPerXsl = p.satsPerXsl;
            status = 'countered';
            lastOfferBy = step.senderPubkey;
          }
          if (p.note) {
            notes.push({
              id: step.id,
              senderPubkey: step.senderPubkey,
              text: p.note,
              createdAt: step.createdAt,
              stepType: 'counter_offer',
            });
          }
          break;
        }

        case 'maker_accept': {
          if (step.senderPubkey === makerPubkey) {
            if (status === 'proposed' || status === 'countered' || status === 'accepted') {
              makerReceiveAddress = p.makerReceiveAddress;
              status = 'accepted';
            }
          }
          if (p.makerNote) {
            notes.push({
              id: step.id,
              senderPubkey: step.senderPubkey,
              text: p.makerNote,
              createdAt: step.createdAt,
              stepType: 'maker_accept',
            });
          }
          break;
        }

        case 'maker_decline': {
          if (status === 'proposed' || status === 'countered') {
            status = 'declined';
            declineReason = p.reason ?? null;
          }
          if (p.reason) {
            notes.push({
              id: step.id,
              senderPubkey: step.senderPubkey,
              text: p.reason,
              createdAt: step.createdAt,
              stepType: 'maker_decline',
            });
          }
          break;
        }

        case 'trade_cancel': {
          if (status !== 'declined' && status !== 'cancelled') {
            status = 'cancelled';
            cancelReason = p.reason ?? null;
          }
          if (p.reason) {
            notes.push({
              id: step.id,
              senderPubkey: step.senderPubkey,
              text: p.reason,
              createdAt: step.createdAt,
              stepType: 'trade_cancel',
            });
          }
          break;
        }

        case 'leg_sent': {
          if (status !== 'declined' && status !== 'cancelled') {
            if (p.leg === 'xsl') {
              xslLeg = {
                rail: p.rail as ScrupleRail,
                txid: p.txid,
                ecashToken: p.ecashToken,
                note: p.note,
                sentAt: step.createdAt,
                sentBy: step.senderPubkey,
              };
            } else {
              btcLeg = {
                rail: p.rail as BtcRail,
                txid: p.txid,
                preimage: p.preimage,
                note: p.note,
                sentAt: step.createdAt,
                sentBy: step.senderPubkey,
              };
            }

            status = xslLeg && btcLeg ? 'both_legs_sent' : 'leg1_sent';
          }
          if (p.note) {
            notes.push({
              id: step.id,
              senderPubkey: step.senderPubkey,
              text: p.note,
              createdAt: step.createdAt,
              stepType: 'leg_sent',
            });
          }
          break;
        }

        case 'trade_note': {
          notes.push({
            id: step.id,
            senderPubkey: step.senderPubkey,
            text: p.text,
            createdAt: step.createdAt,
            stepType: 'trade_note',
          });
          break;
        }
      }
    }

    // Fold in public receipts (kind: 38384)
    const tradeReceipts = lookupMapOrRecord(receiptsByTradeId, tradeId) ?? [];
    let myReceiptSigned = false;
    let peerReceiptSigned = false;
    for (const receipt of tradeReceipts) {
      if (receipt.outcome !== 'completed') continue;
      if (receipt.pubkey === normMyPubkey && receipt.counterpartyPubkey === counterpartyPubkey) {
        myReceiptSigned = true;
        if (receipt.createdAt > updatedAt) updatedAt = receipt.createdAt;
      } else if (
        receipt.pubkey === counterpartyPubkey &&
        receipt.counterpartyPubkey === normMyPubkey
      ) {
        peerReceiptSigned = true;
        if (receipt.createdAt > updatedAt) updatedAt = receipt.createdAt;
      }
    }

    if (status !== 'declined' && status !== 'cancelled') {
      if (myReceiptSigned && peerReceiptSigned) {
        status = 'completed';
      } else if (myReceiptSigned || peerReceiptSigned) {
        status = 'awaiting_receipt';
      }
    }

    // Fold in public reviews (kind: 38385)
    const tradeReviews = lookupMapOrRecord(reviewsByTradeId, tradeId) ?? [];
    let myReviewSubmitted = false;
    let peerReviewSubmitted = false;
    for (const review of tradeReviews) {
      if (review.pubkey === normMyPubkey && review.targetPubkey === counterpartyPubkey) {
        myReviewSubmitted = true;
      } else if (review.pubkey === counterpartyPubkey && review.targetPubkey === normMyPubkey) {
        peerReviewSubmitted = true;
      }
    }

    // Fold in server chain attestation
    const att = lookupMapOrRecord(attestations, tradeId);
    const chainVerified = Boolean(att?.verified);
    const chainConfirmations = att?.confirmations ?? 0;

    const { needsMyAction, actionReason } = computeActionState({
      status,
      role,
      myPubkey: normMyPubkey,
      lastOfferBy,
      myLeg,
      xslLeg,
      btcLeg,
      myReceiptSigned,
    });

    activeTrades.push({
      tradeId,
      orderId: takePayload.orderId,
      order: lookupOrder(ordersById, takePayload.orderId, makerPubkey),
      status,
      role,
      makerPubkey,
      takerPubkey,
      counterpartyPubkey,
      side: takePayload.side,
      myLeg,
      counterpartyLeg,
      grains,
      satsPerXsl,
      satsTotal: calcSatsTotal(grains, satsPerXsl),
      btcRail,
      xslRail,
      takerReceiveAddress,
      makerReceiveAddress,
      xslLeg,
      btcLeg,
      notes,
      steps: orderedSteps,
      lastOfferBy,
      declineReason,
      cancelReason,
      needsMyAction,
      actionReason,
      myReceiptSigned,
      peerReceiptSigned,
      myReviewSubmitted,
      peerReviewSubmitted,
      chainVerified,
      chainConfirmations,
      createdAt,
      updatedAt,
    });
  }

  activeTrades.sort((a, b) => b.updatedAt - a.updatedAt || a.tradeId.localeCompare(b.tradeId));
  return activeTrades;
}
