import { describe, expect, it } from 'vitest';
import {
  finalizeEvent,
  generateSecretKey,
  getEventHash,
  getPublicKey,
  verifyEvent,
} from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import {
  buildTradeOrderTemplate,
  buildTradeReceiptTemplate,
  buildTradeReviewTemplate,
  calcSatsTotal,
  hasProtectedTag,
  NOSTR_KINDS,
  parseTradeOrderEvent,
  parseTradeReceiptEvent,
  parseTradeReviewEvent,
  type NostrEvent,
  type TradeAttestationRecordDTO,
  type TradeOrder,
  type TradeReceipt,
  type TradeReview,
  type TradeStepPayload,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';
import {
  createNip17Wraps,
  NonDmRumorKindError,
  unwrapNip17GiftWrap,
} from '../src/lib/nip17';
import { Nip07Signer, type NostrSigner, type WindowNostr } from '../src/lib/signer';
import {
  createTradeStepWraps,
  deriveActiveTrades,
  NonTradeStepRumorKindError,
  unwrapTradeStepGiftWrap,
  type DecryptedTradeStep,
} from '../src/lib/trade-crypto';
import {
  buildTraderLeaderboard,
  buildVerifiedTradesTape,
  computeMarketSummary,
  computeTraderStats,
} from '../src/lib/trade-reputation';

function createTestUser(options?: { supportsNip44?: boolean }): {
  sk: Uint8Array;
  pubkey: string;
  signer: NostrSigner;
  sign: (template: UnsignedEventTemplate) => NostrEvent;
} {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const supportsNip44 = options?.supportsNip44 ?? true;

  const provider: WindowNostr = {
    async getPublicKey() {
      return pubkey;
    },
    async signEvent(template: UnsignedEventTemplate) {
      return finalizeEvent(template, sk) as NostrEvent;
    },
    ...(supportsNip44
      ? {
          nip44: {
            async encrypt(peerPubkey: string, plaintext: string) {
              const key = nip44.v2.utils.getConversationKey(sk, peerPubkey);
              return nip44.v2.encrypt(plaintext, key);
            },
            async decrypt(peerPubkey: string, ciphertext: string) {
              const key = nip44.v2.utils.getConversationKey(sk, peerPubkey);
              return nip44.v2.decrypt(ciphertext, key);
            },
          },
        }
      : {}),
  };

  return {
    sk,
    pubkey,
    signer: new Nip07Signer(provider),
    sign: (template: UnsignedEventTemplate) => finalizeEvent(template, sk) as NostrEvent,
  };
}

function buildManualWrap(seal: NostrEvent, targetPubkey: string): NostrEvent {
  const ephemeralSk = generateSecretKey();
  const key = nip44.v2.utils.getConversationKey(ephemeralSk, targetPubkey);
  const encrypted = nip44.v2.encrypt(JSON.stringify(seal), key);
  return finalizeEvent(
    {
      kind: NOSTR_KINDS.GIFT_WRAP,
      created_at: Math.floor(Date.now() / 1000) - 120,
      tags: [['-'], ['p', targetPubkey]],
      content: encrypted,
    },
    ephemeralSk,
  ) as NostrEvent;
}

function makeOrder(
  user: ReturnType<typeof createTestUser>,
  overrides: Partial<Parameters<typeof buildTradeOrderTemplate>[0]> & { orderId: string },
): TradeOrder {
  const ev = user.sign(
    buildTradeOrderTemplate({
      side: 'sell',
      status: 'open',
      minGrains: 100_000_000,
      maxGrains: 1_000_000_000,
      satsPerXsl: 5_000,
      btcRails: ['btc-lightning', 'btc-onchain'],
      xslRails: ['xsl-l1', 'xsl-ecash'],
      ...overrides,
    }),
  );
  const parsed = parseTradeOrderEvent(ev);
  if (!parsed) throw new Error('Failed to parse test order');
  return parsed;
}

function makeReceipt(
  user: ReturnType<typeof createTestUser>,
  input: Parameters<typeof buildTradeReceiptTemplate>[0],
): TradeReceipt {
  const ev = user.sign(buildTradeReceiptTemplate(input));
  const parsed = parseTradeReceiptEvent(ev);
  if (!parsed) throw new Error('Failed to parse test receipt');
  return parsed;
}

function makeReview(
  user: ReturnType<typeof createTestUser>,
  input: Parameters<typeof buildTradeReviewTemplate>[0],
): TradeReview {
  const ev = user.sign(buildTradeReviewTemplate(input));
  const parsed = parseTradeReviewEvent(ev);
  if (!parsed) throw new Error('Failed to parse test review');
  return parsed;
}

function makeStep(
  id: string,
  senderPubkey: string,
  recipientPubkey: string,
  myPubkey: string,
  createdAt: number,
  payload: TradeStepPayload,
): DecryptedTradeStep {
  const outgoing = senderPubkey === myPubkey;
  return {
    id,
    wrapId: `wrap_${id}`,
    tradeId: payload.tradeId,
    senderPubkey,
    recipientPubkey,
    peerPubkey: outgoing ? recipientPubkey : senderPubkey,
    createdAt,
    outgoing,
    payload,
  };
}

describe('trade-crypto: NIP-59 kind:1410 gift wraps & DM isolation', () => {
  it('round-trips a kind:1410 trade step between taker and maker with NIP-70 tags and self-copy', async () => {
    const maker = createTestUser();
    const taker = createTestUser();
    const createdAt = 1_760_000_100;

    const payload: TradeStepPayload = {
      type: 'offer_take',
      tradeId: 'trd_roundtrip_1',
      orderId: 'ord_1',
      orderAuthorPubkey: maker.pubkey,
      side: 'sell',
      grains: 250_000_000,
      satsPerXsl: 5_200,
      btcRail: 'btc-lightning',
      xslRail: 'xsl-l1',
      takerReceiveAddress: 'xsl1pqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqs0k795',
      takerNote: 'Ready to pay LN invoice immediately',
    };

    const bundle = await createTradeStepWraps(
      taker.signer,
      taker.pubkey,
      maker.pubkey,
      payload,
      createdAt,
    );

    expect(bundle.selfWrap).not.toBeNull();
    expect(bundle.wraps).toHaveLength(2);
    expect(bundle.recipientWrap.kind).toBe(NOSTR_KINDS.GIFT_WRAP);
    expect(bundle.selfWrap!.kind).toBe(NOSTR_KINDS.GIFT_WRAP);
    expect(hasProtectedTag(bundle.recipientWrap)).toBe(true);
    expect(hasProtectedTag(bundle.selfWrap!)).toBe(true);
    expect(bundle.recipientWrap.tags).toContainEqual(['p', maker.pubkey]);
    expect(bundle.selfWrap!.tags).toContainEqual(['p', taker.pubkey]);
    expect(verifyEvent(bundle.recipientWrap)).toBe(true);
    expect(verifyEvent(bundle.selfWrap!)).toBe(true);

    // Maker unwraps recipient wrap -> incoming trade step
    const makerStep = await unwrapTradeStepGiftWrap(
      maker.signer,
      maker.pubkey,
      bundle.recipientWrap,
    );
    expect(makerStep).toEqual({
      id: bundle.step.id,
      wrapId: bundle.recipientWrap.id,
      tradeId: 'trd_roundtrip_1',
      senderPubkey: taker.pubkey,
      recipientPubkey: maker.pubkey,
      peerPubkey: taker.pubkey,
      createdAt,
      outgoing: false,
      payload,
    });

    // Taker unwraps self-copy -> outgoing trade step with identical rumor id
    const takerStep = await unwrapTradeStepGiftWrap(
      taker.signer,
      taker.pubkey,
      bundle.selfWrap!,
    );
    expect(takerStep).toEqual({
      id: bundle.step.id,
      wrapId: bundle.selfWrap!.id,
      tradeId: 'trd_roundtrip_1',
      senderPubkey: taker.pubkey,
      recipientPubkey: maker.pubkey,
      peerPubkey: maker.pubkey,
      createdAt,
      outgoing: true,
      payload,
    });

    // Verify inner rumor is unsigned kind:1410 with p and d tags
    const sealJson = await maker.signer.nip44Decrypt(
      bundle.recipientWrap.pubkey,
      bundle.recipientWrap.content,
    );
    const seal = JSON.parse(sealJson) as NostrEvent;
    expect(seal.kind).toBe(NOSTR_KINDS.SEAL);
    expect(seal.pubkey).toBe(taker.pubkey);

    const rumorJson = await maker.signer.nip44Decrypt(seal.pubkey, seal.content);
    const rumor = JSON.parse(rumorJson) as Record<string, unknown>;
    expect(rumor.kind).toBe(NOSTR_KINDS.TRADE_STEP);
    expect(rumor.sig).toBeUndefined();
    expect(rumor.tags).toEqual([
      ['p', maker.pubkey],
      ['d', 'trd_roundtrip_1'],
    ]);
  });

  it('strictly isolates kind:1410 trade steps from kind:14 regular DMs in both directions', async () => {
    const alice = createTestUser();
    const bob = createTestUser();

    // 1. Trade step gift wrap MUST be rejected by regular NIP-17 DM unwrapper with NonDmRumorKindError
    const tradeBundle = await createTradeStepWraps(alice.signer, alice.pubkey, bob.pubkey, {
      type: 'trade_note',
      tradeId: 'trd_iso_1',
      text: 'Private trade note should never enter DM inbox',
    });

    await expect(
      unwrapNip17GiftWrap(bob.signer, tradeBundle.recipientWrap, bob.pubkey),
    ).rejects.toThrow(NonDmRumorKindError);

    // 2. Regular kind:14 DM gift wrap MUST be rejected by trade step unwrapper with NonTradeStepRumorKindError
    const dmBundle = await createNip17Wraps(
      alice.signer,
      alice.pubkey,
      bob.pubkey,
      'Regular chat message',
    );

    await expect(
      unwrapTradeStepGiftWrap(bob.signer, bob.pubkey, dmBundle.recipientWrap),
    ).rejects.toThrow(NonTradeStepRumorKindError);
  });

  it('rejects tampered signatures, impersonated rumors, invalid payloads, and signers without NIP-44', async () => {
    const alice = createTestUser();
    const bob = createTestUser();
    const mallory = createTestUser();
    const legacy = createTestUser({ supportsNip44: false });

    const validBundle = await createTradeStepWraps(alice.signer, alice.pubkey, bob.pubkey, {
      type: 'trade_cancel',
      tradeId: 'trd_sec_1',
      reason: 'Changed mind',
    });

    // Bad outer signature
    await expect(
      unwrapTradeStepGiftWrap(bob.signer, bob.pubkey, {
        ...validBundle.recipientWrap,
        sig: '0'.repeat(128),
      }),
    ).rejects.toThrow(/invalid signature/i);

    // Impersonation: Mallory signs seal, claims rumor.pubkey = alice.pubkey
    const malloryToBob = nip44.v2.utils.getConversationKey(mallory.sk, bob.pubkey);
    const spoofedBase = {
      kind: NOSTR_KINDS.TRADE_STEP,
      pubkey: alice.pubkey,
      created_at: 1_760_000_200,
      tags: [
        ['p', bob.pubkey],
        ['d', 'trd_spoof'],
      ],
      content: JSON.stringify({
        type: 'maker_accept',
        tradeId: 'trd_spoof',
        makerReceiveAddress: 'bc1qmalloryaddress0000000000000000000000',
      }),
    };
    const spoofedSeal = finalizeEvent(
      {
        kind: NOSTR_KINDS.SEAL,
        created_at: 1_760_000_200,
        tags: [],
        content: nip44.v2.encrypt(
          JSON.stringify({ ...spoofedBase, id: getEventHash(spoofedBase) }),
          malloryToBob,
        ),
      },
      mallory.sk,
    ) as NostrEvent;
    await expect(
      unwrapTradeStepGiftWrap(bob.signer, bob.pubkey, buildManualWrap(spoofedSeal, bob.pubkey)),
    ).rejects.toThrow(/rumor pubkey does not match seal/i);

    // Mismatched d tag vs payload tradeId
    const mismatchBase = {
      kind: NOSTR_KINDS.TRADE_STEP,
      pubkey: mallory.pubkey,
      created_at: 1_760_000_210,
      tags: [
        ['p', bob.pubkey],
        ['d', 'trd_other'],
      ],
      content: JSON.stringify({
        type: 'trade_note',
        tradeId: 'trd_real',
        text: 'mismatch',
      }),
    };
    const mismatchSeal = finalizeEvent(
      {
        kind: NOSTR_KINDS.SEAL,
        created_at: 1_760_000_210,
        tags: [],
        content: nip44.v2.encrypt(
          JSON.stringify({ ...mismatchBase, id: getEventHash(mismatchBase) }),
          malloryToBob,
        ),
      },
      mallory.sk,
    ) as NostrEvent;
    await expect(
      unwrapTradeStepGiftWrap(bob.signer, bob.pubkey, buildManualWrap(mismatchSeal, bob.pubkey)),
    ).rejects.toThrow(/d tag does not match/i);

    // Legacy signer without NIP-44
    await expect(
      createTradeStepWraps(legacy.signer, legacy.pubkey, bob.pubkey, {
        type: 'trade_note',
        tradeId: 'trd_legacy',
        text: 'hello',
      }),
    ).rejects.toThrow(/NIP-44/i);
  });
});

describe('trade-crypto: deriveActiveTrades state machine', () => {
  it('folds full lifecycle: take -> accept -> leg1 -> leg2 -> awaiting_receipt -> completed', () => {
    const maker = createTestUser();
    const taker = createTestUser();
    const order = makeOrder(maker, {
      orderId: 'ord_sell_1',
      side: 'sell',
      satsPerXsl: 5_000,
    });
    const ordersById = new Map<string, TradeOrder>([[order.orderId, order]]);
    const tradeId = 'trd_happy_1';
    const xslTxid = 'a'.repeat(64);
    const btcTxid = 'b'.repeat(64);

    const step1 = makeStep('s1', taker.pubkey, maker.pubkey, maker.pubkey, 1000, {
      type: 'offer_take',
      tradeId,
      orderId: order.orderId,
      orderAuthorPubkey: maker.pubkey,
      side: 'sell',
      grains: 200_000_000, // 2 XSL
      satsPerXsl: 5_000,
      btcRail: 'btc-onchain',
      xslRail: 'xsl-l1',
      takerReceiveAddress: 'xsl1ptakeraddress',
      takerNote: 'Taking 2 XSL',
    });

    // Stage 1: proposed
    const [makerAt1] = deriveActiveTrades([step1], maker.pubkey, ordersById);
    const [takerAt1] = deriveActiveTrades([step1], taker.pubkey, ordersById);
    expect(makerAt1.status).toBe('proposed');
    expect(makerAt1.role).toBe('maker');
    expect(makerAt1.myLeg).toBe('xsl');
    expect(makerAt1.counterpartyLeg).toBe('btc');
    expect(makerAt1.satsTotal).toBe(calcSatsTotal(200_000_000, 5_000));
    expect(makerAt1.satsTotal).toBe(10_000);
    expect(makerAt1.needsMyAction).toBe(true);
    expect(takerAt1.role).toBe('taker');
    expect(takerAt1.myLeg).toBe('btc');
    expect(takerAt1.needsMyAction).toBe(false);

    // Stage 2: maker_accept -> accepted
    const step2 = makeStep('s2', maker.pubkey, taker.pubkey, maker.pubkey, 1010, {
      type: 'maker_accept',
      tradeId,
      makerReceiveAddress: 'bc1qmakerbtcaddress',
      makerNote: 'Accepted, send BTC here',
    });
    const [makerAt2] = deriveActiveTrades([step1, step2], maker.pubkey, ordersById);
    const [takerAt2] = deriveActiveTrades([step1, step2], taker.pubkey, ordersById);
    expect(makerAt2.status).toBe('accepted');
    expect(makerAt2.makerReceiveAddress).toBe('bc1qmakerbtcaddress');
    expect(makerAt2.takerReceiveAddress).toBe('xsl1ptakeraddress');
    expect(makerAt2.needsMyAction).toBe(true); // maker hasn't sent XSL yet
    expect(takerAt2.needsMyAction).toBe(true); // taker hasn't sent BTC yet

    // Stage 3: leg1_sent (maker sends XSL)
    const step3 = makeStep('s3', maker.pubkey, taker.pubkey, maker.pubkey, 1020, {
      type: 'leg_sent',
      tradeId,
      leg: 'xsl',
      rail: 'xsl-l1',
      txid: xslTxid,
    });
    const [makerAt3] = deriveActiveTrades([step1, step2, step3], maker.pubkey, ordersById);
    const [takerAt3] = deriveActiveTrades([step1, step2, step3], taker.pubkey, ordersById);
    expect(makerAt3.status).toBe('leg1_sent');
    expect(makerAt3.xslLeg).toEqual({
      rail: 'xsl-l1',
      txid: xslTxid,
      ecashToken: undefined,
      note: undefined,
      sentAt: 1020,
      sentBy: maker.pubkey,
    });
    expect(makerAt3.btcLeg).toBeNull();
    expect(makerAt3.needsMyAction).toBe(false); // maker sent their leg, waiting for BTC
    expect(takerAt3.needsMyAction).toBe(true); // taker still needs to send BTC

    // Stage 4: both_legs_sent (taker sends BTC)
    const step4 = makeStep('s4', taker.pubkey, maker.pubkey, maker.pubkey, 1030, {
      type: 'leg_sent',
      tradeId,
      leg: 'btc',
      rail: 'btc-onchain',
      txid: btcTxid,
    });
    const [makerAt4] = deriveActiveTrades([step1, step2, step3, step4], maker.pubkey, ordersById);
    const [takerAt4] = deriveActiveTrades([step1, step2, step3, step4], taker.pubkey, ordersById);
    expect(makerAt4.status).toBe('both_legs_sent');
    expect(makerAt4.btcLeg?.txid).toBe(btcTxid);
    expect(makerAt4.needsMyAction).toBe(true); // confirm receipt
    expect(takerAt4.needsMyAction).toBe(true); // confirm receipt

    // Stage 5: awaiting_receipt (only maker signed receipt)
    const makerReceipt = makeReceipt(maker, {
      tradeId,
      counterpartyPubkey: taker.pubkey,
      orderId: order.orderId,
      satsPerXsl: 5_000,
      createdAt: 1040,
    });
    const receiptsOne = new Map<string, TradeReceipt[]>([[tradeId, [makerReceipt]]]);
    const [makerAt5] = deriveActiveTrades(
      [step1, step2, step3, step4],
      maker.pubkey,
      ordersById,
      receiptsOne,
    );
    const [takerAt5] = deriveActiveTrades(
      [step1, step2, step3, step4],
      taker.pubkey,
      ordersById,
      receiptsOne,
    );
    expect(makerAt5.status).toBe('awaiting_receipt');
    expect(makerAt5.myReceiptSigned).toBe(true);
    expect(makerAt5.peerReceiptSigned).toBe(false);
    expect(makerAt5.needsMyAction).toBe(false);
    expect(takerAt5.status).toBe('awaiting_receipt');
    expect(takerAt5.myReceiptSigned).toBe(false);
    expect(takerAt5.peerReceiptSigned).toBe(true);
    expect(takerAt5.needsMyAction).toBe(true);

    // Stage 6: completed (mutual receipts + review + chain attestation)
    const takerReceipt = makeReceipt(taker, {
      tradeId,
      counterpartyPubkey: maker.pubkey,
      orderId: order.orderId,
      satsPerXsl: 5_000,
      createdAt: 1050,
    });
    const takerReview = makeReview(taker, {
      tradeId,
      targetPubkey: maker.pubkey,
      rating: 'positive',
      tags: ['fast', 'smooth'],
      content: 'Instant Scruple delivery!',
      createdAt: 1060,
    });
    const attestations: Record<string, TradeAttestationRecordDTO> = {
      [tradeId]: { verified: true, confirmations: 3, verifiedAt: 1045 },
    };

    const [takerAt6] = deriveActiveTrades(
      [step1, step2, step3, step4],
      taker.pubkey,
      ordersById,
      new Map([[tradeId, [makerReceipt, takerReceipt]]]),
      new Map([[tradeId, [takerReview]]]),
      attestations,
    );
    expect(takerAt6.status).toBe('completed');
    expect(takerAt6.myReceiptSigned).toBe(true);
    expect(takerAt6.peerReceiptSigned).toBe(true);
    expect(takerAt6.myReviewSubmitted).toBe(true);
    expect(takerAt6.peerReviewSubmitted).toBe(false);
    expect(takerAt6.chainVerified).toBe(true);
    expect(takerAt6.chainConfirmations).toBe(3);
    expect(takerAt6.needsMyAction).toBe(false);
    expect(takerAt6.notes).toHaveLength(2);
  });

  it('handles counter-offer negotiation, decline, cancel, and buy-side leg assignment', () => {
    const maker = createTestUser();
    const taker = createTestUser();

    // Counter-offer flow on a BUY order (maker buys XSL with BTC -> maker sends BTC, taker sends XSL)
    const c1 = makeStep('c1', taker.pubkey, maker.pubkey, taker.pubkey, 2000, {
      type: 'offer_take',
      tradeId: 'trd_counter',
      orderId: 'ord_buy_1',
      orderAuthorPubkey: maker.pubkey,
      side: 'buy',
      grains: 100_000_000,
      satsPerXsl: 6_000,
      btcRail: 'btc-lightning',
      xslRail: 'xsl-ecash',
      takerReceiveAddress: 'taker@ln.example',
    });
    const c2 = makeStep('c2', maker.pubkey, taker.pubkey, taker.pubkey, 2010, {
      type: 'counter_offer',
      tradeId: 'trd_counter',
      grains: 150_000_000,
      satsPerXsl: 5_800,
      note: 'Can do 5800 for 1.5 XSL',
    });
    const [takerCounter] = deriveActiveTrades([c1, c2], taker.pubkey);
    const [makerCounter] = deriveActiveTrades([c1, c2], maker.pubkey);
    expect(takerCounter.status).toBe('countered');
    expect(takerCounter.grains).toBe(150_000_000);
    expect(takerCounter.satsPerXsl).toBe(5_800);
    expect(takerCounter.myLeg).toBe('xsl');
    expect(makerCounter.myLeg).toBe('btc');
    expect(takerCounter.needsMyAction).toBe(true);
    expect(makerCounter.needsMyAction).toBe(false);

    // Decline flow
    const d1 = makeStep('d1', taker.pubkey, maker.pubkey, maker.pubkey, 3000, {
      type: 'offer_take',
      tradeId: 'trd_decline',
      orderId: 'ord_2',
      orderAuthorPubkey: maker.pubkey,
      side: 'sell',
      grains: 100_000_000,
      satsPerXsl: 4_000,
      btcRail: 'btc-lightning',
      xslRail: 'xsl-l1',
    });
    const d2 = makeStep('d2', maker.pubkey, taker.pubkey, maker.pubkey, 3010, {
      type: 'maker_decline',
      tradeId: 'trd_decline',
      reason: 'Rate too low',
    });
    const [declined] = deriveActiveTrades([d1, d2], maker.pubkey);
    expect(declined.status).toBe('declined');
    expect(declined.declineReason).toBe('Rate too low');
    expect(declined.needsMyAction).toBe(false);

    // Cancel flow after accept + inline trade_note
    const x1 = makeStep('x1', taker.pubkey, maker.pubkey, taker.pubkey, 4000, {
      type: 'offer_take',
      tradeId: 'trd_cancel',
      orderId: 'ord_3',
      orderAuthorPubkey: maker.pubkey,
      side: 'sell',
      grains: 100_000_000,
      satsPerXsl: 5_000,
      btcRail: 'btc-onchain',
      xslRail: 'xsl-l1',
    });
    const x2 = makeStep('x2', maker.pubkey, taker.pubkey, taker.pubkey, 4010, {
      type: 'maker_accept',
      tradeId: 'trd_cancel',
      makerReceiveAddress: 'bc1qexample',
    });
    const x3 = makeStep('x3', taker.pubkey, maker.pubkey, taker.pubkey, 4015, {
      type: 'trade_note',
      tradeId: 'trd_cancel',
      text: 'Mempool fees spiked, cancelling',
    });
    const x4 = makeStep('x4', taker.pubkey, maker.pubkey, taker.pubkey, 4020, {
      type: 'trade_cancel',
      tradeId: 'trd_cancel',
      reason: 'High BTC fees',
    });
    const [cancelled] = deriveActiveTrades([x1, x2, x3, x4], taker.pubkey);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelReason).toBe('High BTC fees');
    expect(cancelled.needsMyAction).toBe(false);
    expect(cancelled.notes.map((n) => n.text)).toEqual([
      'Mempool fees spiked, cancelling',
      'High BTC fees',
    ]);
  });
});

describe('trade-reputation: mutual verification, disputes & strict privacy invariants', () => {
  it('requires mutual kind:38384 receipts, counts chain attestations, handles disputes, and exposes ZERO volume fields', () => {
    const alice = createTestUser();
    const bob = createTestUser();
    const carol = createTestUser();

    // Trade 1: mutually verified (Alice <-> Bob) AND chain-verified
    const r1a = makeReceipt(alice, {
      tradeId: 'trd_1',
      counterpartyPubkey: bob.pubkey,
      orderId: 'ord_1',
      satsPerXsl: 5_100,
      createdAt: 10_000,
    });
    const r1b = makeReceipt(bob, {
      tradeId: 'trd_1',
      counterpartyPubkey: alice.pubkey,
      orderId: 'ord_1',
      satsPerXsl: 5_100,
      createdAt: 10_010,
    });

    // Trade 2: mutually verified (Alice <-> Carol), NOT chain-verified (e.g., eCash)
    const r2a = makeReceipt(alice, {
      tradeId: 'trd_2',
      counterpartyPubkey: carol.pubkey,
      orderId: 'ord_2',
      satsPerXsl: 5_300,
      createdAt: 20_000,
    });
    const r2c = makeReceipt(carol, {
      tradeId: 'trd_2',
      counterpartyPubkey: alice.pubkey,
      orderId: 'ord_2',
      satsPerXsl: 5_300,
      createdAt: 20_020,
    });

    // Trade 3: one-sided receipt ONLY (Carol signed, Alice did NOT) -> MUST NOT count!
    const r3c = makeReceipt(carol, {
      tradeId: 'trd_one_sided',
      counterpartyPubkey: alice.pubkey,
      orderId: 'ord_3',
      satsPerXsl: 9_999,
      createdAt: 30_000,
    });

    // Trade 4: self-receipt (Alice -> Alice) -> MUST NOT count!
    const rSelf = makeReceipt(alice, {
      tradeId: 'trd_self',
      counterpartyPubkey: alice.pubkey,
      orderId: 'ord_self',
      satsPerXsl: 5_000,
      createdAt: 35_000,
    });

    const receipts = [r1a, r1b, r2a, r2c, r3c, rSelf];
    const attestations: Record<string, TradeAttestationRecordDTO> = {
      trd_1: { verified: true, confirmations: 6, verifiedAt: 10_005 },
    };

    // Reviews targeting Alice:
    // 1. Bob leaves positive review on verified + chain-verified trd_1
    const rev1 = makeReview(bob, {
      tradeId: 'trd_1',
      targetPubkey: alice.pubkey,
      rating: 'positive',
      tags: ['fast'],
      content: 'Great trade',
      createdAt: 10_020,
    });
    // 2. Carol leaves neutral review on verified trd_2
    const rev2 = makeReview(carol, {
      tradeId: 'trd_2',
      targetPubkey: alice.pubkey,
      rating: 'neutral',
      content: 'A bit slow but completed',
      createdAt: 20_050,
    });
    // 3. Carol leaves fake positive review on unverified trd_one_sided -> MUST NOT inflate positiveCount!
    const fakePositive = makeReview(carol, {
      tradeId: 'trd_one_sided',
      targetPubkey: alice.pubkey,
      rating: 'positive',
      content: 'Sybil attempt',
      createdAt: 30_050,
    });
    // 4. Bob opens a dispute on a stalled unverified trade -> MUST count in openDisputesCount!
    const openDispute = makeReview(bob, {
      tradeId: 'trd_stalled',
      targetPubkey: alice.pubkey,
      rating: 'negative',
      kindType: 'dispute',
      content: 'Did not release after BTC sent',
      createdAt: 40_000,
    });

    const reviews = [rev1, rev2, fakePositive, openDispute];

    const tape = buildVerifiedTradesTape(receipts, attestations);
    expect(tape).toHaveLength(2);
    expect(tape[0].tradeId).toBe('trd_2');
    expect(tape[0].chainVerified).toBe(false);
    expect(tape[1].tradeId).toBe('trd_1');
    expect(tape[1].chainVerified).toBe(true);
    expect(tape[1].chainConfirmations).toBe(6);

    const aliceStats = computeTraderStats(alice.pubkey, receipts, reviews, attestations);
    expect(aliceStats.verifiedTradesCount).toBe(2);
    expect(aliceStats.chainVerifiedCount).toBe(1);
    expect(aliceStats.positiveCount).toBe(1); // fakePositive excluded
    expect(aliceStats.neutralCount).toBe(1);
    expect(aliceStats.negativeCount).toBe(0);
    expect(aliceStats.positivePercent).toBe(50);
    expect(aliceStats.openDisputesCount).toBe(1);
    expect(aliceStats.reviewsReceived).toHaveLength(4);
    expect(aliceStats.reviewsReceived.find((e) => e.review.tradeId === 'trd_1')?.chainVerified).toBe(
      true,
    );
    expect(
      aliceStats.reviewsReceived.find((e) => e.review.tradeId === 'trd_one_sided')?.verifiedTrade,
    ).toBe(false);

    // Resolving a dispute via newer addressable kind:38385 clears openDisputesCount
    const resolvedDispute = makeReview(bob, {
      tradeId: 'trd_stalled',
      targetPubkey: alice.pubkey,
      rating: 'neutral',
      kindType: 'review',
      content: 'Resolved after delay',
      createdAt: 40_100,
    });
    const afterResolve = computeTraderStats(
      alice.pubkey,
      receipts,
      [...reviews, resolvedDispute],
      attestations,
    );
    expect(afterResolve.openDisputesCount).toBe(0);

    // Leaderboard ranks Alice (2 verified) above Bob (1 verified, 1 chain-verified) above Carol (1 verified, 0 chain-verified)
    const leaderboard = buildTraderLeaderboard(receipts, reviews, attestations);
    expect(leaderboard.map((e) => e.pubkey)).toEqual([alice.pubkey, bob.pubkey, carol.pubkey]);

    // CRITICAL PRIVACY INVARIANT: Verify zero volume/amount/grains/txid fields anywhere in public outputs
    const forbiddenKeys = [
      'volume',
      'totalVolume',
      'boughtVolume',
      'soldVolume',
      'grains',
      'amount',
      'satsTotal',
      'txid',
      'txidHash',
    ];
    for (const obj of [aliceStats, ...tape, ...leaderboard]) {
      const keys = Object.keys(obj);
      for (const forbidden of forbiddenKeys) {
        expect(keys).not.toContain(forbidden);
      }
    }
    // Also double-check public TradeReceipt event tags contain zero amount/txid tags
    const receiptTagNames = r1a.event.tags.map((t) => t[0]);
    expect(receiptTagNames).not.toContain('grains');
    expect(receiptTagNames).not.toContain('amount');
    expect(receiptTagNames).not.toContain('txid');
  });

  it('computes privacy-safe market summary (best bid, best ask, last verified rate, open counts, 7d verified trades)', () => {
    const alice = createTestUser();
    const bob = createTestUser();
    const nowSec = 1_760_000_000;

    const orders: TradeOrder[] = [
      makeOrder(alice, { orderId: 'b1', side: 'buy', status: 'open', satsPerXsl: 4_800 }),
      makeOrder(alice, { orderId: 'b2', side: 'buy', status: 'open', satsPerXsl: 4_950 }),
      // Expired buy order with higher bid should be ignored
      makeOrder(alice, {
        orderId: 'b_exp',
        side: 'buy',
        status: 'open',
        satsPerXsl: 9_000,
        expiresAt: nowSec - 10,
      }),
      // Paused sell order with lower ask should be ignored
      makeOrder(bob, { orderId: 's_paused', side: 'sell', status: 'paused', satsPerXsl: 4_500 }),
      makeOrder(bob, { orderId: 's1', side: 'sell', status: 'open', satsPerXsl: 5_200 }),
      makeOrder(bob, { orderId: 's2', side: 'sell', status: 'open', satsPerXsl: 5_050 }),
      makeOrder(bob, { orderId: 's_filled', side: 'sell', status: 'filled', satsPerXsl: 4_900 }),
    ];

    const receipts: TradeReceipt[] = [
      // Old verified trade (10 days ago) -> excluded from 7d count
      makeReceipt(alice, {
        tradeId: 'trd_old',
        counterpartyPubkey: bob.pubkey,
        orderId: 'old',
        satsPerXsl: 4_700,
        createdAt: nowSec - 10 * 86_400,
      }),
      makeReceipt(bob, {
        tradeId: 'trd_old',
        counterpartyPubkey: alice.pubkey,
        orderId: 'old',
        satsPerXsl: 4_700,
        createdAt: nowSec - 10 * 86_400 + 5,
      }),
      // Recent verified trade (2 days ago) -> counted in 7d AND drives lastTradeSatsPerXsl
      makeReceipt(alice, {
        tradeId: 'trd_recent',
        counterpartyPubkey: bob.pubkey,
        orderId: 'recent',
        satsPerXsl: 5_000,
        createdAt: nowSec - 2 * 86_400,
      }),
      makeReceipt(bob, {
        tradeId: 'trd_recent',
        counterpartyPubkey: alice.pubkey,
        orderId: 'recent',
        satsPerXsl: 5_000,
        createdAt: nowSec - 2 * 86_400 + 5,
      }),
      // Newer one-sided receipt -> MUST NOT affect lastTradeSatsPerXsl or 7d count
      makeReceipt(alice, {
        tradeId: 'trd_unverified',
        counterpartyPubkey: bob.pubkey,
        orderId: 'unv',
        satsPerXsl: 99_999,
        createdAt: nowSec - 60,
      }),
    ];

    const summary = computeMarketSummary(orders, receipts, nowSec);
    expect(summary).toEqual({
      bestBidSatsPerXsl: 4_950,
      bestAskSatsPerXsl: 5_050,
      lastTradeSatsPerXsl: 5_000,
      openOrdersCount: 4,
      openBuyCount: 2,
      openSellCount: 2,
      verifiedTrades7dCount: 1,
    });
    // Zero volume keys
    expect(Object.keys(summary).join(',')).not.toMatch(/volume|grains|amount/i);
  });
});
