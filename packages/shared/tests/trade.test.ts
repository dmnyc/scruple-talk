import { describe, expect, it } from 'vitest';
import {
  BTC_RAILS,
  NOSTR_KINDS,
  ORDER_SIDES,
  ORDER_STATUSES,
  REVIEW_KIND_TYPES,
  REVIEW_RATINGS,
  SCRUPLE_RAILS,
  buildTradeOrderTemplate,
  buildTradeReceiptTemplate,
  buildTradeReviewTemplate,
  buildTradeStepRumorTemplate,
  calcSatsTotal,
  encodeScashToken,
  formatAddressBech32m,
  hasProtectedTag,
  parseTradeOrderEvent,
  parseTradeReceiptEvent,
  parseTradeReviewEvent,
  parseTradeStepPayload,
  pubkeyToNpub,
  serializeTradeStepPayload,
  validateBtcAddressOrInvoice,
  validateScrupleTradeAddress,
  validateTradeStepPayload,
  type NostrEvent,
  type TradeStepPayload,
} from '../src/index.js';
import { openDatabase, runMigrations } from '../src/db.js';

const PK_MAKER = 'a'.repeat(64);
const PK_TAKER = 'b'.repeat(64);
const TXID_SAMPLE = '1'.repeat(64);
const PREIMAGE_SAMPLE = '2'.repeat(64);
const ADDR_HASH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function mockSignedEvent(
  template: { kind: number; created_at: number; tags: string[][]; content: string },
  pubkey = PK_MAKER,
  id = 'f'.repeat(64),
): NostrEvent {
  return {
    id,
    pubkey,
    created_at: template.created_at,
    kind: template.kind,
    tags: template.tags,
    content: template.content,
    sig: '0'.repeat(128),
  };
}

function makeSampleScashToken(): string {
  return encodeScashToken({
    fedId: '3'.repeat(64),
    gatewayUrl: 'https://mint.scruple.money',
    memo: 'p2p',
    notes: [
      {
        treeId: 0,
        leafIndex: 1,
        amount: 50_000n,
        secret: new Uint8Array(32).fill(7),
        lockDesc: null,
      },
    ],
  });
}

describe('P2P Trade Protocol Contracts (@scruple-talk/shared)', () => {
  it('exposes the expected Nostr trade kinds and rail constants', () => {
    expect(NOSTR_KINDS.TRADE_ORDER).toBe(38383);
    expect(NOSTR_KINDS.TRADE_RECEIPT).toBe(38384);
    expect(NOSTR_KINDS.TRADE_REVIEW).toBe(38385);
    expect(NOSTR_KINDS.TRADE_STEP).toBe(1410);
    expect(NOSTR_KINDS.TRADE_STEP).not.toBe(NOSTR_KINDS.PRIVATE_DM);

    expect(BTC_RAILS).toEqual(['btc-onchain', 'btc-lightning']);
    expect(SCRUPLE_RAILS).toEqual(['xsl-l1', 'xsl-ecash']);
    expect(ORDER_SIDES).toEqual(['buy', 'sell']);
    expect(ORDER_STATUSES).toEqual(['open', 'paused', 'filled', 'cancelled']);
    expect(REVIEW_RATINGS).toEqual(['positive', 'neutral', 'negative']);
    expect(REVIEW_KIND_TYPES).toEqual(['review', 'dispute']);
  });

  it('calculates integer sats totals accurately with BigInt math', () => {
    expect(calcSatsTotal(100_000_000, 12_500)).toBe(12_500);
    expect(calcSatsTotal(100_000_000n, 12_500)).toBe(12_500);
    expect(calcSatsTotal(50_000_000, 1_001)).toBe(501); // 500.5 -> rounds half up to 501
    expect(calcSatsTotal(10_000_000, 333)).toBe(33); // 33.3 -> 33
    expect(calcSatsTotal(0, 10_000)).toBe(0);
    expect(calcSatsTotal(-5_000, 10_000)).toBe(0);
    expect(calcSatsTotal(100_000_000, 0)).toBe(0);
    expect(calcSatsTotal(100_000_000, Number.NaN)).toBe(0);
  });

  it('builds and parses NIP-70 protected kind:38383 TradeOrder events', () => {
    const tpl = buildTradeOrderTemplate({
      orderId: 'ord-001',
      side: 'sell',
      status: 'open',
      minGrains: 100_000,
      maxGrains: 50_000_000,
      satsPerXsl: 4_200,
      btcRails: ['btc-lightning', 'btc-onchain', 'btc-lightning'],
      xslRails: ['xsl-l1', 'xsl-ecash'],
      expiresAt: 1_900_000_000,
      notes: 'Fast settlement, 0-conf welcome.',
      createdAt: 1_800_000_000,
    });

    expect(tpl.kind).toBe(NOSTR_KINDS.TRADE_ORDER);
    expect(hasProtectedTag(tpl)).toBe(true);
    expect(tpl.tags).toContainEqual(['d', 'ord-001']);
    expect(tpl.tags).toContainEqual(['side', 'sell']);
    expect(tpl.tags).toContainEqual(['status', 'open']);
    expect(tpl.tags).toContainEqual(['min_grains', '100000']);
    expect(tpl.tags).toContainEqual(['max_grains', '50000000']);
    expect(tpl.tags).toContainEqual(['sats_per_xsl', '4200']);
    expect(tpl.tags).toContainEqual(['expires_at', '1900000000']);
    expect(tpl.tags.filter((t) => t[0] === 'btc_rail')).toEqual([
      ['btc_rail', 'btc-lightning'],
      ['btc_rail', 'btc-onchain'],
    ]);
    expect(tpl.tags.filter((t) => t[0] === 'xsl_rail')).toEqual([
      ['xsl_rail', 'xsl-l1'],
      ['xsl_rail', 'xsl-ecash'],
    ]);

    const parsed = parseTradeOrderEvent(mockSignedEvent(tpl));
    expect(parsed).not.toBeNull();
    expect(parsed!.orderId).toBe('ord-001');
    expect(parsed!.side).toBe('sell');
    expect(parsed!.status).toBe('open');
    expect(parsed!.minGrains).toBe(100_000);
    expect(parsed!.maxGrains).toBe(50_000_000);
    expect(parsed!.satsPerXsl).toBe(4_200);
    expect(parsed!.btcRails).toEqual(['btc-lightning', 'btc-onchain']);
    expect(parsed!.xslRails).toEqual(['xsl-l1', 'xsl-ecash']);
    expect(parsed!.expiresAt).toBe(1_900_000_000);
    expect(parsed!.notes).toBe('Fast settlement, 0-conf welcome.');

    // Reject invalid order bounds
    expect(() =>
      buildTradeOrderTemplate({
        orderId: 'ord-bad',
        side: 'buy',
        minGrains: 500_000,
        maxGrains: 100_000,
        satsPerXsl: 1000,
        btcRails: ['btc-lightning'],
        xslRails: ['xsl-l1'],
      }),
    ).toThrow(/maxGrains/);

    // Reject malformed event on parse
    expect(
      parseTradeOrderEvent(
        mockSignedEvent({ kind: NOSTR_KINDS.TRADE_ORDER, created_at: 1, tags: [['d', 'x']], content: '' }),
      ),
    ).toBeNull();
  });

  it('builds and parses privacy-safe NIP-70 kind:38384 TradeReceipt without leaking amounts or txids', () => {
    const tpl = buildTradeReceiptTemplate({
      tradeId: 'trade-xyz-1',
      counterpartyPubkey: pubkeyToNpub(PK_TAKER),
      orderId: 'ord-001',
      satsPerXsl: 4_250,
      createdAt: 1_800_000_123,
    });

    expect(tpl.kind).toBe(NOSTR_KINDS.TRADE_RECEIPT);
    expect(hasProtectedTag(tpl)).toBe(true);
    expect(tpl.content).toBe('');

    const tagNames = tpl.tags.map((t) => t[0]);
    expect(tagNames).toEqual(['-', 'd', 'p', 'order', 'rate', 'outcome', 'client']);
    expect(tagNames).not.toContain('grains');
    expect(tagNames).not.toContain('amount');
    expect(tagNames).not.toContain('sats');
    expect(tagNames).not.toContain('txid');
    expect(tagNames).not.toContain('address');

    const parsed = parseTradeReceiptEvent(mockSignedEvent(tpl));
    expect(parsed).not.toBeNull();
    expect(parsed!.tradeId).toBe('trade-xyz-1');
    expect(parsed!.counterpartyPubkey).toBe(PK_TAKER);
    expect(parsed!.orderId).toBe('ord-001');
    expect(parsed!.satsPerXsl).toBe(4_250);
    expect(parsed!.outcome).toBe('completed');
    expect('grains' in parsed!).toBe(false);
    expect('txid' in parsed!).toBe(false);
  });

  it('builds and parses NIP-70 protected kind:38385 TradeReview and dispute events', () => {
    const tpl = buildTradeReviewTemplate({
      tradeId: 'trade-xyz-1',
      targetPubkey: PK_TAKER,
      rating: 'positive',
      kindType: 'review',
      tags: ['Fast', 'smooth', 'fast', 'CLEAR'],
      content: 'Quick lightning payment, great counterparty.',
      createdAt: 1_800_000_500,
    });

    expect(tpl.kind).toBe(NOSTR_KINDS.TRADE_REVIEW);
    expect(hasProtectedTag(tpl)).toBe(true);

    const parsed = parseTradeReviewEvent(mockSignedEvent(tpl));
    expect(parsed).not.toBeNull();
    expect(parsed!.tradeId).toBe('trade-xyz-1');
    expect(parsed!.targetPubkey).toBe(PK_TAKER);
    expect(parsed!.rating).toBe('positive');
    expect(parsed!.kindType).toBe('review');
    expect(parsed!.tags).toEqual(['fast', 'smooth', 'clear']);
    expect(parsed!.content).toBe('Quick lightning payment, great counterparty.');

    const disputeTpl = buildTradeReviewTemplate({
      tradeId: 'trade-bad-2',
      targetPubkey: PK_TAKER,
      rating: 'negative',
      kindType: 'dispute',
      tags: ['unresponsive'],
      content: 'Never settled after accepting.',
    });
    const parsedDispute = parseTradeReviewEvent(mockSignedEvent(disputeTpl));
    expect(parsedDispute?.kindType).toBe('dispute');
    expect(parsedDispute?.rating).toBe('negative');
  });

  it('validates, serializes, parses, and builds kind:1410 rumors for all 7 TradeStepPayload variants', () => {
    const scashToken = makeSampleScashToken();
    const xslAddress = formatAddressBech32m('mainnet', 1, ADDR_HASH)!;

    const steps: TradeStepPayload[] = [
      {
        type: 'offer_take',
        tradeId: 'tr-100',
        orderId: 'ord-001',
        orderAuthorPubkey: PK_MAKER,
        side: 'sell',
        grains: 5_000_000,
        satsPerXsl: 4_100,
        btcRail: 'btc-lightning',
        xslRail: 'xsl-l1',
        takerReceiveAddress: xslAddress,
        takerNote: 'Offering 4100 sats/XSL',
      },
      {
        type: 'maker_accept',
        tradeId: 'tr-100',
        makerReceiveAddress: 'alice@getalby.com',
        makerNote: 'Deal, sending XSL right after LN payment',
      },
      {
        type: 'maker_decline',
        tradeId: 'tr-101',
        reason: 'Rate too low',
      },
      {
        type: 'counter_offer',
        tradeId: 'tr-100',
        grains: 5_000_000,
        satsPerXsl: 4_200,
        note: 'Meet in the middle?',
      },
      {
        type: 'leg_sent',
        tradeId: 'tr-100',
        leg: 'xsl',
        rail: 'xsl-l1',
        txid: TXID_SAMPLE.toUpperCase(),
      },
      {
        type: 'leg_sent',
        tradeId: 'tr-100',
        leg: 'xsl',
        rail: 'xsl-ecash',
        ecashToken: scashToken,
      },
      {
        type: 'leg_sent',
        tradeId: 'tr-100',
        leg: 'btc',
        rail: 'btc-lightning',
        preimage: PREIMAGE_SAMPLE,
      },
      {
        type: 'trade_cancel',
        tradeId: 'tr-102',
        reason: 'Changed mind',
      },
      {
        type: 'trade_note',
        tradeId: 'tr-100',
        text: 'Confirmed on mempool!',
      },
    ];

    for (const step of steps) {
      expect(validateTradeStepPayload(step).ok).toBe(true);
      const json = serializeTradeStepPayload(step);
      const parsed = parseTradeStepPayload(json);
      expect(parsed).not.toBeNull();
      expect(parsed!.type).toBe(step.type);
      expect(parsed!.tradeId).toBe(step.tradeId);

      const rumor = buildTradeStepRumorTemplate({
        recipientPubkey: PK_TAKER,
        payload: step,
        createdAt: 1_800_000_200,
      });
      expect(rumor.kind).toBe(NOSTR_KINDS.TRADE_STEP);
      expect(rumor.tags).toContainEqual(['p', PK_TAKER]);
      expect(rumor.tags).toContainEqual(['d', step.tradeId]);
      expect(parseTradeStepPayload(rumor.content)).toEqual(parsed);
    }

    // Mismatched leg & rail rejected
    expect(
      validateTradeStepPayload({
        type: 'leg_sent',
        tradeId: 'tr-100',
        leg: 'xsl',
        rail: 'btc-lightning',
      }).ok,
    ).toBe(false);

    // Invalid txid rejected
    expect(
      validateTradeStepPayload({
        type: 'leg_sent',
        tradeId: 'tr-100',
        leg: 'xsl',
        rail: 'xsl-l1',
        txid: 'not-a-hex-txid',
      }).ok,
    ).toBe(false);

    // Invalid ecash token rejected
    expect(
      validateTradeStepPayload({
        type: 'leg_sent',
        tradeId: 'tr-100',
        leg: 'xsl',
        rail: 'xsl-ecash',
        ecashToken: 'not-scash-token',
      }).ok,
    ).toBe(false);
  });

  it('validates Scruple Bech32m addresses and BTC on-chain / Lightning destinations', () => {
    const mainnetAddr = formatAddressBech32m('mainnet', 1, ADDR_HASH)!;
    const testnetAddr = formatAddressBech32m('testnet', 1, ADDR_HASH)!;

    expect(validateScrupleTradeAddress(mainnetAddr, 'mainnet').ok).toBe(true);
    expect(validateScrupleTradeAddress(mainnetAddr, 'testnet').ok).toBe(false);
    expect(validateScrupleTradeAddress(testnetAddr, 'testnet').ok).toBe(true);
    expect(validateScrupleTradeAddress(mainnetAddr.slice(0, -1) + 'q').ok).toBe(false);

    expect(
      validateBtcAddressOrInvoice('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'btc-onchain').ok,
    ).toBe(true);
    expect(validateBtcAddressOrInvoice('not a btc addr', 'btc-onchain').ok).toBe(false);
    expect(validateBtcAddressOrInvoice('alice@getalby.com', 'btc-lightning').ok).toBe(true);
    expect(
      validateBtcAddressOrInvoice('lnbc500n1p3xyzabcdef0123456789', 'btc-lightning').ok,
    ).toBe(true);
    expect(validateBtcAddressOrInvoice('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'btc-lightning').ok).toBe(
      false,
    );
  });

  it('runs idempotent SQLite migration for trade_attestations enforcing UNIQUE(txid_hash)', () => {
    const db = openDatabase(':memory:');
    try {
      // Idempotent second run
      runMigrations(db);

      const cols = db.prepare('PRAGMA table_info(trade_attestations)').all() as Array<{
        name: string;
      }>;
      expect(cols.map((c) => c.name)).toEqual([
        'trade_id',
        'txid_hash',
        'confirmations',
        'verified_at',
      ]);

      const hash = '9'.repeat(64);
      db.prepare(
        'INSERT INTO trade_attestations (trade_id, txid_hash, confirmations, verified_at) VALUES (?, ?, ?, ?)',
      ).run('trade-1', hash, 0, 1_800_000_000);

      // Reusing same txid_hash on a second trade fails UNIQUE constraint
      expect(() =>
        db
          .prepare(
            'INSERT INTO trade_attestations (trade_id, txid_hash, confirmations, verified_at) VALUES (?, ?, ?, ?)',
          )
          .run('trade-2', hash, 1, 1_800_000_010),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});
