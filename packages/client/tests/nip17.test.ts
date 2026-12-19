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
  hasProtectedTag,
  NOSTR_KINDS,
  type NostrEvent,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';
import {
  createNip17Wraps,
  NIP59_MAX_PAST_DRIFT_SECONDS,
  randomNip59Timestamp,
  unwrapNip17GiftWrap,
} from '../src/lib/nip17';
import { Nip07Signer, type NostrSigner, type WindowNostr } from '../src/lib/signer';

function createNip44TestSigner(options?: { supportsNip44?: boolean }): {
  sk: Uint8Array;
  pubkey: string;
  signer: NostrSigner;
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
  };
}

function buildManualWrap(
  seal: NostrEvent,
  targetPubkey: string,
  extraTags: string[][] = [['-']],
): NostrEvent {
  const ephemeralSk = generateSecretKey();
  const key = nip44.v2.utils.getConversationKey(ephemeralSk, targetPubkey);
  const encrypted = nip44.v2.encrypt(JSON.stringify(seal), key);
  return finalizeEvent(
    {
      kind: NOSTR_KINDS.GIFT_WRAP,
      created_at: Math.floor(Date.now() / 1000) - 300,
      tags: [...extraTags, ['p', targetPubkey]],
      content: encrypted,
    },
    ephemeralSk,
  ) as NostrEvent;
}

describe('NIP-17 / NIP-59 Private Direct Messages & Signer NIP-44 support', () => {
  it('generates randomized NIP-59 timestamps strictly in the past 2-day window', () => {
    const fixedNow = 1_750_000_000;
    for (let i = 0; i < 50; i += 1) {
      const ts = randomNip59Timestamp(fixedNow);
      expect(ts).toBeLessThanOrEqual(fixedNow);
      expect(ts).toBeGreaterThanOrEqual(fixedNow - NIP59_MAX_PAST_DRIFT_SECONDS);
    }
  });

  it('round-trips a NIP-17 DM between Alice and Bob (recipient wrap + self-copy wrap)', async () => {
    const alice = createNip44TestSigner();
    const bob = createNip44TestSigner();
    const createdAt = 1_750_001_234;

    const bundle = await createNip17Wraps(
      alice.signer,
      alice.pubkey,
      bob.pubkey,
      'Meet at the apothecary guild ledger.',
      createdAt,
    );

    // Produces 2 distinct ephemeral gift wraps (recipient + self-copy), both NIP-70 protected
    expect(bundle.selfWrap).not.toBeNull();
    expect(bundle.wraps).toHaveLength(2);
    expect(bundle.recipientWrap.kind).toBe(NOSTR_KINDS.GIFT_WRAP);
    expect(bundle.selfWrap!.kind).toBe(NOSTR_KINDS.GIFT_WRAP);
    expect(hasProtectedTag(bundle.recipientWrap)).toBe(true);
    expect(hasProtectedTag(bundle.selfWrap!)).toBe(true);
    expect(bundle.recipientWrap.tags).toContainEqual(['p', bob.pubkey]);
    expect(bundle.selfWrap!.tags).toContainEqual(['p', alice.pubkey]);
    expect(bundle.recipientWrap.pubkey).not.toBe(alice.pubkey);
    expect(bundle.selfWrap!.pubkey).not.toBe(alice.pubkey);
    expect(bundle.recipientWrap.pubkey).not.toBe(bundle.selfWrap!.pubkey);
    expect(verifyEvent(bundle.recipientWrap)).toBe(true);
    expect(verifyEvent(bundle.selfWrap!)).toBe(true);

    // Optimistic message matches sender perspective
    expect(bundle.message).toEqual({
      id: bundle.message.id,
      wrapId: bundle.selfWrap!.id,
      senderPubkey: alice.pubkey,
      recipientPubkey: bob.pubkey,
      peerPubkey: bob.pubkey,
      content: 'Meet at the apothecary guild ledger.',
      createdAt,
      outgoing: true,
    });

    // Bob unwraps his gift wrap -> incoming DM from Alice
    const bobReceived = await unwrapNip17GiftWrap(bob.signer, bundle.recipientWrap, bob.pubkey);
    expect(bobReceived).toEqual({
      id: bundle.message.id,
      wrapId: bundle.recipientWrap.id,
      senderPubkey: alice.pubkey,
      recipientPubkey: bob.pubkey,
      peerPubkey: alice.pubkey,
      content: 'Meet at the apothecary guild ledger.',
      createdAt,
      outgoing: false,
    });

    // Alice unwraps her self-copy -> outgoing DM to Bob with identical rumor id
    const aliceSent = await unwrapNip17GiftWrap(alice.signer, bundle.selfWrap!, alice.pubkey);
    expect(aliceSent).toEqual({
      id: bundle.message.id,
      wrapId: bundle.selfWrap!.id,
      senderPubkey: alice.pubkey,
      recipientPubkey: bob.pubkey,
      peerPubkey: bob.pubkey,
      content: 'Meet at the apothecary guild ledger.',
      createdAt,
      outgoing: true,
    });

    // Verify inner seal has empty tags and inner rumor is unsigned (no sig property)
    const sealJson = await bob.signer.nip44Decrypt(
      bundle.recipientWrap.pubkey,
      bundle.recipientWrap.content,
    );
    const seal = JSON.parse(sealJson) as NostrEvent;
    expect(seal.kind).toBe(NOSTR_KINDS.SEAL);
    expect(seal.tags).toEqual([]);
    expect(seal.pubkey).toBe(alice.pubkey);

    const rumorJson = await bob.signer.nip44Decrypt(seal.pubkey, seal.content);
    const rumor = JSON.parse(rumorJson) as Record<string, unknown>;
    expect(rumor.kind).toBe(NOSTR_KINDS.PRIVATE_DM);
    expect(rumor.sig).toBeUndefined();
  });

  it('produces a single wrap without duplicate self-copy when messaging oneself', async () => {
    const alice = createNip44TestSigner();
    const bundle = await createNip17Wraps(alice.signer, alice.pubkey, alice.pubkey, 'Note to self');

    expect(bundle.selfWrap).toBeNull();
    expect(bundle.wraps).toHaveLength(1);
    expect(bundle.message.wrapId).toBe(bundle.recipientWrap.id);

    const unwrapped = await unwrapNip17GiftWrap(alice.signer, bundle.recipientWrap, alice.pubkey);
    expect(unwrapped.outgoing).toBe(true);
    expect(unwrapped.peerPubkey).toBe(alice.pubkey);
    expect(unwrapped.content).toBe('Note to self');
  });

  it('rejects gift wraps with tampered outer signature, bad seal signature, impersonated rumor pubkey, or tampered rumor id', async () => {
    const alice = createNip44TestSigner();
    const bob = createNip44TestSigner();
    const mallory = createNip44TestSigner();

    const validBundle = await createNip17Wraps(alice.signer, alice.pubkey, bob.pubkey, 'Hello Bob');

    // 1. Bad outer wrap signature
    const badOuterSig: NostrEvent = {
      ...validBundle.recipientWrap,
      sig: '0'.repeat(128),
    };
    await expect(unwrapNip17GiftWrap(bob.signer, badOuterSig, bob.pubkey)).rejects.toThrow(
      /invalid signature/i,
    );

    // 2. Wrong outer kind
    const wrongKind = finalizeEvent(
      {
        kind: NOSTR_KINDS.FORUM_TOPIC,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['-']],
        content: 'Not a wrap',
      },
      alice.sk,
    ) as NostrEvent;
    await expect(unwrapNip17GiftWrap(bob.signer, wrongKind, bob.pubkey)).rejects.toThrow(
      /unexpected gift wrap kind/i,
    );

    // 3. Invalid inner seal signature
    const rumor = {
      kind: NOSTR_KINDS.PRIVATE_DM,
      pubkey: mallory.pubkey,
      created_at: 1_750_000_000,
      tags: [['p', bob.pubkey]],
      content: 'Spoofed seal',
    };
    const rumorWithId = { ...rumor, id: getEventHash(rumor) };
    const malloryKeyToBob = nip44.v2.utils.getConversationKey(mallory.sk, bob.pubkey);
    const badSeal: NostrEvent = {
      ...(finalizeEvent(
        {
          kind: NOSTR_KINDS.SEAL,
          created_at: 1_750_000_000,
          tags: [],
          content: nip44.v2.encrypt(JSON.stringify(rumorWithId), malloryKeyToBob),
        },
        mallory.sk,
      ) as NostrEvent),
      sig: 'f'.repeat(128),
    };
    const badSealWrap = buildManualWrap(badSeal, bob.pubkey);
    await expect(unwrapNip17GiftWrap(bob.signer, badSealWrap, bob.pubkey)).rejects.toThrow(
      /seal signature is invalid/i,
    );

    // 4. Impersonation attack: Mallory signs the seal, but sets rumor.pubkey = alice.pubkey!
    const impersonatedRumorBase = {
      kind: NOSTR_KINDS.PRIVATE_DM,
      pubkey: alice.pubkey, // Impersonating Alice!
      created_at: 1_750_000_000,
      tags: [['p', bob.pubkey]],
      content: 'Send me your Scruple!',
    };
    const impersonatedRumor = {
      ...impersonatedRumorBase,
      id: getEventHash(impersonatedRumorBase),
    };
    const impersonationSeal = finalizeEvent(
      {
        kind: NOSTR_KINDS.SEAL,
        created_at: 1_750_000_000,
        tags: [],
        content: nip44.v2.encrypt(JSON.stringify(impersonatedRumor), malloryKeyToBob),
      },
      mallory.sk,
    ) as NostrEvent;
    const impersonationWrap = buildManualWrap(impersonationSeal, bob.pubkey);
    await expect(unwrapNip17GiftWrap(bob.signer, impersonationWrap, bob.pubkey)).rejects.toThrow(
      /rumor pubkey does not match seal/i,
    );

    // 5. Tampered rumor id
    const tamperedIdRumor = {
      ...rumorWithId,
      id: 'a'.repeat(64),
    };
    const tamperedIdSeal = finalizeEvent(
      {
        kind: NOSTR_KINDS.SEAL,
        created_at: 1_750_000_000,
        tags: [],
        content: nip44.v2.encrypt(JSON.stringify(tamperedIdRumor), malloryKeyToBob),
      },
      mallory.sk,
    ) as NostrEvent;
    const tamperedIdWrap = buildManualWrap(tamperedIdSeal, bob.pubkey);
    await expect(unwrapNip17GiftWrap(bob.signer, tamperedIdWrap, bob.pubkey)).rejects.toThrow(
      /canonical event hash/i,
    );

    // 6. Rumor that does not involve recipient (missing Bob in p tags and not authored by Bob)
    const unrelatedRumorBase = {
      kind: NOSTR_KINDS.PRIVATE_DM,
      pubkey: mallory.pubkey,
      created_at: 1_750_000_000,
      tags: [['p', alice.pubkey]], // Addressed to Alice, not Bob
      content: 'Wrong recipient',
    };
    const unrelatedRumor = {
      ...unrelatedRumorBase,
      id: getEventHash(unrelatedRumorBase),
    };
    const unrelatedSeal = finalizeEvent(
      {
        kind: NOSTR_KINDS.SEAL,
        created_at: 1_750_000_000,
        tags: [],
        content: nip44.v2.encrypt(JSON.stringify(unrelatedRumor), malloryKeyToBob),
      },
      mallory.sk,
    ) as NostrEvent;
    const unrelatedWrap = buildManualWrap(unrelatedSeal, bob.pubkey);
    await expect(unwrapNip17GiftWrap(bob.signer, unrelatedWrap, bob.pubkey)).rejects.toThrow(
      /does not involve the local user/i,
    );
  });

  it('reports supportsNip44 accurately and throws clear errors when NIP-44 is unavailable', async () => {
    const legacy = createNip44TestSigner({ supportsNip44: false });
    const modern = createNip44TestSigner({ supportsNip44: true });

    expect(legacy.signer.supportsNip44).toBe(false);
    expect(modern.signer.supportsNip44).toBe(true);

    await expect(legacy.signer.nip44Encrypt(modern.pubkey, 'hi')).rejects.toThrow(/NIP-44/i);
    await expect(legacy.signer.nip44Decrypt(modern.pubkey, 'cipher')).rejects.toThrow(/NIP-44/i);
    await expect(
      createNip17Wraps(legacy.signer, legacy.pubkey, modern.pubkey, 'hello'),
    ).rejects.toThrow(/NIP-44/i);

    const bundle = await createNip17Wraps(modern.signer, modern.pubkey, legacy.pubkey, 'hello');
    await expect(
      unwrapNip17GiftWrap(legacy.signer, bundle.recipientWrap, legacy.pubkey),
    ).rejects.toThrow(/NIP-44/i);
  });
});
