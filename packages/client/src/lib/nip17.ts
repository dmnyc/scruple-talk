import { finalizeEvent, generateSecretKey, getEventHash, verifyEvent } from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import {
  NOSTR_KINDS,
  normalizePubkey,
  type NostrEvent,
} from '@scruple-talk/shared';
import type { NostrSigner } from './signer';

export const NIP59_MAX_PAST_DRIFT_SECONDS = 2 * 24 * 60 * 60; // 2 days

/**
 * Thrown by `unwrapNip17GiftWrap` when a valid NIP-59 gift wrap contains an
 * inner rumor of a non-DM kind (for example, `kind: 1410` private trade steps).
 * Allows DM inboxes to cleanly ignore non-DM wraps without surfacing a decrypt error.
 */
export class NonDmRumorKindError extends Error {
  readonly rumorKind: unknown;

  constructor(rumorKind: unknown) {
    super(
      `Unexpected rumor kind ${String(rumorKind)}; expected ${NOSTR_KINDS.PRIVATE_DM}.`,
    );
    this.name = 'NonDmRumorKindError';
    this.rumorKind = rumorKind;
  }
}

export interface DirectMessage {
  id: string;
  wrapId: string;
  senderPubkey: string;
  recipientPubkey: string;
  peerPubkey: string;
  content: string;
  createdAt: number;
  outgoing: boolean;
}

export interface Nip17WrapBundle {
  message: DirectMessage;
  recipientWrap: NostrEvent;
  selfWrap: NostrEvent | null;
  wraps: NostrEvent[];
}

interface DmRumor {
  id: string;
  kind: typeof NOSTR_KINDS.PRIVATE_DM;
  pubkey: string;
  created_at: number;
  tags: string[][];
  content: string;
}

/**
 * NIP-59 timestamp fuzzing: returns a randomized Unix timestamp strictly in the
 * past within `[nowSec - 2 days, nowSec]` so relay future-drift checks pass.
 */
export function randomNip59Timestamp(nowSec = Math.floor(Date.now() / 1000)): number {
  const offset = Math.floor(Math.random() * (NIP59_MAX_PAST_DRIFT_SECONDS + 1));
  return Math.max(1577836800, nowSec - offset);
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
 * Build NIP-17 / NIP-59 gift wraps for a private direct message using an async
 * NostrSigner (NIP-07 or NIP-46):
 * - Constructs one unsigned `kind: 14` rumor (`tags: [['p', recipientPubkey]]`).
 * - Creates a recipient `kind: 13` seal + `kind: 1059` gift wrap.
 * - Creates a self-copy `kind: 13` seal + `kind: 1059` gift wrap wrapping the
 *   exact same rumor (unless sending to self), so the sender retains sent history.
 * - Both outer gift wraps include NIP-70 `['-']` for single-relay confinement.
 */
export async function createNip17Wraps(
  signer: NostrSigner,
  senderPubkey: string,
  recipientPubkey: string,
  content: string,
  createdAt?: number,
): Promise<Nip17WrapBundle> {
  if (!signer.supportsNip44) {
    throw new Error(
      'Active Nostr signer does not support NIP-44 encryption (required for NIP-17 private messages).',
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
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new Error('Message content cannot be empty.');
  }

  const rumorCreatedAt = createdAt ?? Math.floor(Date.now() / 1000);
  const rumorBase = {
    kind: NOSTR_KINDS.PRIVATE_DM,
    pubkey: normSender,
    created_at: rumorCreatedAt,
    tags: [['p', normRecipient]],
    content,
  };
  const rumorId = getEventHash(rumorBase);
  const rumor: DmRumor = {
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

  // 2. Self-copy seal & gift-wrap (skip duplicate if messaging self)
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

  const message: DirectMessage = {
    id: rumorId,
    wrapId: selfWrap ? selfWrap.id : recipientWrap.id,
    senderPubkey: normSender,
    recipientPubkey: normRecipient,
    peerPubkey: normRecipient,
    content,
    createdAt: rumorCreatedAt,
    outgoing: true,
  };

  return {
    message,
    recipientWrap,
    selfWrap,
    wraps: selfWrap ? [recipientWrap, selfWrap] : [recipientWrap],
  };
}

/**
 * Verify and unwrap a NIP-17 / NIP-59 `kind: 1059` gift wrap into a `DirectMessage`.
 * Performs full cryptographic verification:
 * - Outer `kind: 1059` Schnorr signature (`verifyEvent`)
 * - Inner `kind: 13` seal kind & Schnorr signature (`verifyEvent`)
 * - Inner `kind: 14` rumor kind, `rumor.pubkey === seal.pubkey` anti-impersonation check,
 *   canonical `rumor.id === getEventHash(...)` verification, and participant check.
 */
export async function unwrapNip17GiftWrap(
  signer: NostrSigner,
  wrap: NostrEvent,
  myPubkey: string,
): Promise<DirectMessage> {
  if (!signer.supportsNip44) {
    throw new Error(
      'Active Nostr signer does not support NIP-44 decryption (required for NIP-17 private messages).',
    );
  }

  const normMyPubkey = normalizePubkey(myPubkey);
  if (!normMyPubkey) {
    throw new Error('Invalid local public key.');
  }

  if (wrap.kind !== NOSTR_KINDS.GIFT_WRAP) {
    throw new Error(`Unexpected gift wrap kind ${wrap.kind}; expected ${NOSTR_KINDS.GIFT_WRAP}.`);
  }
  if (!verifyNostrEventStrict(wrap)) {
    throw new Error('Gift wrap event has an invalid signature or id.');
  }

  const sealJson = await signer.nip44Decrypt(wrap.pubkey, wrap.content);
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
    throw new Error('Failed to parse decrypted NIP-17 rumor JSON.');
  }

  if (!parsedRumor || typeof parsedRumor !== 'object' || Array.isArray(parsedRumor)) {
    throw new Error('Decrypted NIP-17 rumor is not a JSON object.');
  }

  const rawRumor = parsedRumor as Record<string, unknown>;
  if (rawRumor.kind !== NOSTR_KINDS.PRIVATE_DM) {
    throw new NonDmRumorKindError(rawRumor.kind);
  }
  if (
    typeof rawRumor.content !== 'string' ||
    typeof rawRumor.created_at !== 'number' ||
    !Number.isSafeInteger(rawRumor.created_at) ||
    !isStringTagMatrix(rawRumor.tags)
  ) {
    throw new Error('Decrypted NIP-17 rumor has an invalid structure.');
  }

  const rumorPubkey = normalizePubkey(rawRumor.pubkey);
  if (!rumorPubkey || rumorPubkey !== sealPubkey) {
    throw new Error('NIP-17 rumor pubkey does not match seal author pubkey.');
  }

  const computedId = getEventHash({
    kind: NOSTR_KINDS.PRIVATE_DM,
    pubkey: rumorPubkey,
    created_at: rawRumor.created_at,
    tags: rawRumor.tags,
    content: rawRumor.content,
  });

  if (typeof rawRumor.id === 'string' && rawRumor.id.length > 0 && rawRumor.id !== computedId) {
    throw new Error('NIP-17 rumor id does not match canonical event hash.');
  }

  const pTagPubkeys: string[] = [];
  for (const tag of rawRumor.tags) {
    if (tag.length >= 2 && tag[0] === 'p') {
      const pk = normalizePubkey(tag[1]);
      if (pk) pTagPubkeys.push(pk);
    }
  }

  const isParticipant = rumorPubkey === normMyPubkey || pTagPubkeys.includes(normMyPubkey);
  if (!isParticipant) {
    throw new Error('Decrypted NIP-17 rumor does not involve the local user.');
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
    wrapId: wrap.id,
    senderPubkey: rumorPubkey,
    recipientPubkey,
    peerPubkey,
    content: rawRumor.content,
    createdAt: rawRumor.created_at,
    outgoing,
  };
}
