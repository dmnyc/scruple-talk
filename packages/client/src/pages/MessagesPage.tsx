import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import { nip19 } from 'nostr-tools';
import {
  DEFAULT_FORUM_CATEGORIES,
  NOSTR_KINDS,
  normalizePubkey,
  pubkeyToNpub,
  truncateNpub,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import { AuthorName } from '../components/AuthorName';
import { Avatar } from '../components/Avatar';
import { ContentRenderer } from '../components/ContentRenderer';
import { EmojiPicker } from '../components/EmojiPicker';
import {
  collectMissingDmPreviewIds,
  ForumPostPreviewCard,
} from '../components/ForumPostPreviewCard';
import { RelayAccessDeclined } from '../components/RelayAccessDeclined';
import { extractForumPostLinks } from '../lib/content';
import { formatExactTimestamp, formatRelativeTime } from '../lib/format';
import { getDisplayName, profilePool } from '../lib/profile-pool';
import type { ForumLinkParseOptions, ForumPostLinkRef } from '../lib/routes';
import { useAuth } from '../state/AuthContext';
import { useOptionalConfig } from '../state/ConfigContext';
import { useForum } from '../state/ForumContext';
import { useMessages, type DmConversation } from '../state/MessagesContext';
import { useRelay } from '../state/RelayContext';
import { useHydrateProfiles, useProfile } from '../state/useProfile';

export interface MessagesPageProps {
  peerPubkeyParam?: string;
  onNavigate?: (path: string) => void;
  onOpenAuth?: () => void;
}

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Decode a peer route parameter or user input supporting 64-char hex, `npub1...`,
 * or `nprofile1...` (with optional `nostr:` prefix).
 */
export function decodePeerPubkey(raw?: string | null): string | null {
  if (!raw) return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith('nostr:')) {
    trimmed = trimmed.slice(6).trim();
  }
  if (HEX_64_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (
    trimmed.toLowerCase().startsWith('npub1') ||
    trimmed.toLowerCase().startsWith('nprofile1')
  ) {
    try {
      const decoded = nip19.decode(trimmed);
      if (decoded.type === 'npub' && HEX_64_RE.test(decoded.data)) {
        return decoded.data.toLowerCase();
      }
      if (decoded.type === 'nprofile' && HEX_64_RE.test(decoded.data.pubkey)) {
        return decoded.data.pubkey.toLowerCase();
      }
    } catch {
      return null;
    }
  }
  return normalizePubkey(trimmed);
}

interface ConversationRowProps {
  conversation: DmConversation;
  selected: boolean;
  onSelect: (peerPubkey: string) => void;
}

const ConversationRow: React.FC<ConversationRowProps> = ({
  conversation,
  selected,
  onSelect,
}) => {
  const profile = useProfile(conversation.peerPubkey);
  const name = getDisplayName(conversation.peerPubkey, profile);
  const previewRaw = conversation.lastMessage.content.replace(/\s+/g, ' ').trim();
  const preview = conversation.lastMessage.outgoing ? `You: ${previewRaw}` : previewRaw;

  return (
    <button
      type="button"
      className={`dm-conv-row ${selected ? 'active' : ''} ${
        conversation.unreadCount > 0 ? 'unread' : ''
      }`}
      onClick={() => onSelect(conversation.peerPubkey)}
    >
      <Avatar pubkey={conversation.peerPubkey} profile={profile} size={36} />
      <div className="dm-conv-body">
        <div className="dm-conv-top">
          <span className="dm-conv-name">{name}</span>
          <time
            className="dm-conv-time"
            title={formatExactTimestamp(conversation.lastMessage.createdAt)}
          >
            {formatRelativeTime(conversation.lastMessage.createdAt)}
          </time>
        </div>
        <div className="dm-conv-bottom">
          <span className="dm-conv-preview">{preview || '(empty message)'}</span>
          {conversation.unreadCount > 0 && (
            <span
              className="dm-unread-badge"
              aria-label={`${conversation.unreadCount} unread messages`}
            >
              {conversation.unreadCount}
            </span>
          )}
        </div>
      </div>
    </button>
  );
};

interface DraftConversationRowProps {
  peerPubkey: string;
  selected: boolean;
  onSelect: (peerPubkey: string) => void;
}

const DraftConversationRow: React.FC<DraftConversationRowProps> = ({
  peerPubkey,
  selected,
  onSelect,
}) => {
  const profile = useProfile(peerPubkey);
  const name = getDisplayName(peerPubkey, profile);

  return (
    <button
      type="button"
      className={`dm-conv-row dm-conv-row-draft ${selected ? 'active' : ''}`}
      onClick={() => onSelect(peerPubkey)}
    >
      <Avatar pubkey={peerPubkey} profile={profile} size={36} />
      <div className="dm-conv-body">
        <div className="dm-conv-top">
          <span className="dm-conv-name">{name}</span>
          <span className="badge badge-gold">NEW</span>
        </div>
        <div className="dm-conv-bottom">
          <span className="dm-conv-preview">Start a private conversation…</span>
        </div>
      </div>
    </button>
  );
};

interface MemberSuggestionRowProps {
  memberPubkey: string;
  postCount: number;
  onPick: (peerPubkey: string) => void;
}

const MemberSuggestionRow: React.FC<MemberSuggestionRowProps> = ({
  memberPubkey,
  postCount,
  onPick,
}) => {
  const profile = useProfile(memberPubkey);
  const name = getDisplayName(memberPubkey, profile);

  return (
    <button
      type="button"
      className="dm-member-pick"
      onClick={() => onPick(memberPubkey)}
    >
      <Avatar pubkey={memberPubkey} profile={profile} size={24} />
      <span className="dm-member-pick-name">{name}</span>
      <span className="dm-member-pick-meta">
        {postCount} {postCount === 1 ? 'post' : 'posts'}
      </span>
    </button>
  );
};

const EMPTY_TOPICS_MAP: ReadonlyMap<string, ParsedTopic> = new Map();
const EMPTY_REPLIES_MAP: ReadonlyMap<string, ParsedReply> = new Map();
const DM_PREVIEW_DEBOUNCE_MS = 40;

export function MessagesPage({
  peerPubkeyParam,
  onNavigate,
  onOpenAuth,
}: MessagesPageProps): ReactElement {
  const { pubkey } = useAuth();
  const optionalConfig = useOptionalConfig();
  const { isWhitelistedConnected, relayUrl, subscribe } = useRelay();
  const forum = useForum();
  const postCountByAuthor = forum.postCountByAuthor;
  const topicsById = forum.topicsById ?? EMPTY_TOPICS_MAP;
  const repliesById = forum.repliesById ?? EMPTY_REPLIES_MAP;
  const ingestEvent = forum.ingestEvent;
  const {
    conversations,
    messagesByPeer,
    loading,
    decrypting,
    nip44Supported,
    decryptError,
    sendDirectMessage,
    markConversationRead,
    setActivePeerPubkey,
    retryDecrypt,
  } = useMessages();

  const navigateTo = useCallback(
    (nextPath: string) => {
      if (onNavigate) {
        onNavigate(nextPath);
        return;
      }
      const normalized = nextPath.startsWith('/') ? nextPath : `/${nextPath}`;
      if (typeof window !== 'undefined') {
        if (window.location.pathname !== normalized) {
          window.history.pushState(null, '', normalized);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      }
    },
    [onNavigate],
  );

  const handleOpenAuth = useCallback(() => {
    if (onOpenAuth) {
      onOpenAuth();
      return;
    }
    navigateTo('/access');
  }, [onOpenAuth, navigateTo]);

  const routePeerPubkey = useMemo(
    () => decodePeerPubkey(peerPubkeyParam),
    [peerPubkeyParam],
  );
  const invalidRoutePeer = Boolean(peerPubkeyParam && !routePeerPubkey);

  const [selectedPeer, setSelectedPeer] = useState<string | null>(routePeerPubkey);
  const [newDmOpen, setNewDmOpen] = useState(false);
  const [newRecipientInput, setNewRecipientInput] = useState('');
  const [newRecipientError, setNewRecipientError] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [settledPreviewIds, setSettledPreviewIds] = useState<ReadonlySet<string>>(() => new Set());

  const messagesListRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const emojiWrapRef = useRef<HTMLDivElement | null>(null);
  const selectionRef = useRef<{ start: number; end: number } | null>(null);
  const topicsByIdRef = useRef(topicsById);
  topicsByIdRef.current = topicsById;
  const repliesByIdRef = useRef(repliesById);
  repliesByIdRef.current = repliesById;
  const requestedPreviewIdsRef = useRef<Set<string>>(new Set());
  const activePreviewUnsubsRef = useRef<Set<() => void>>(new Set());
  const previewReqSeqRef = useRef(0);

  // Sync URL param changes into active peer state
  useEffect(() => {
    if (routePeerPubkey) {
      setSelectedPeer(routePeerPubkey);
      setNewDmOpen(false);
      setNewRecipientError(null);
      setEmojiOpen(false);
    } else if (peerPubkeyParam === undefined) {
      setSelectedPeer(null);
      setEmojiOpen(false);
    }
  }, [routePeerPubkey, peerPubkeyParam]);

  // Close the DM emoji picker on outside click or Escape
  useEffect(() => {
    if (!emojiOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (emojiWrapRef.current && !emojiWrapRef.current.contains(e.target as Node)) {
        setEmojiOpen(false);
      }
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setEmojiOpen(false);
        composerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [emojiOpen]);

  // Keep MessagesContext informed of the active conversation & auto-mark read
  useEffect(() => {
    if (!pubkey || !isWhitelistedConnected) {
      setActivePeerPubkey(null);
      return;
    }
    setActivePeerPubkey(selectedPeer);
    if (selectedPeer) {
      markConversationRead(selectedPeer);
    }
  }, [
    pubkey,
    isWhitelistedConnected,
    selectedPeer,
    setActivePeerPubkey,
    markConversationRead,
  ]);

  // Clear active peer on unmount
  useEffect(() => {
    return () => {
      setActivePeerPubkey(null);
    };
  }, [setActivePeerPubkey]);

  // Reset preview fetch tracking on relay connection changes or unmount
  useEffect(() => {
    requestedPreviewIdsRef.current.clear();
    setSettledPreviewIds(new Set());
    return () => {
      for (const unsub of activePreviewUnsubsRef.current) {
        unsub();
      }
      activePreviewUnsubsRef.current.clear();
      requestedPreviewIdsRef.current.clear();
    };
  }, [isWhitelistedConnected]);

  const activeMessages = useMemo(
    () => (selectedPeer ? (messagesByPeer.get(selectedPeer) ?? []) : []),
    [messagesByPeer, selectedPeer],
  );

  const forumLinkOptions = useMemo<ForumLinkParseOptions>(
    () => ({ relayUrl }),
    [relayUrl],
  );

  const categoryNameBySlug = useMemo(() => {
    const categories = optionalConfig?.config.categories ?? DEFAULT_FORUM_CATEGORIES;
    const map = new Map<string, string>();
    for (const c of categories) map.set(c.slug, c.name);
    return map;
  }, [optionalConfig]);

  const activeForumLinks = useMemo(() => {
    const seen = new Set<string>();
    const links: ForumPostLinkRef[] = [];
    for (const msg of activeMessages) {
      for (const ref of extractForumPostLinks(msg.content, forumLinkOptions)) {
        if (!seen.has(ref.path)) {
          seen.add(ref.path);
          links.push(ref);
        }
      }
    }
    return links;
  }, [activeMessages, forumLinkOptions]);

  // Fetch any linked forum topics/replies not already cached in ForumContext
  useEffect(() => {
    if (!isWhitelistedConnected || !ingestEvent || activeForumLinks.length === 0) return;

    const toRequest = collectMissingDmPreviewIds({
      links: activeForumLinks,
      topicsById,
      repliesById,
      alreadyRequestedIds: requestedPreviewIdsRef.current,
    });
    if (toRequest.length === 0) return;

    const timer = setTimeout(() => {
      const freshIds = toRequest.filter(
        (id) =>
          !requestedPreviewIdsRef.current.has(id) &&
          !topicsByIdRef.current.has(id) &&
          !repliesByIdRef.current.has(id),
      );
      if (freshIds.length === 0) return;

      for (const id of freshIds) {
        requestedPreviewIdsRef.current.add(id);
      }

      const subId = `dm-preview-${++previewReqSeqRef.current}`;
      let finished = false;
      let unsub: (() => void) | null = null;
      const closeSub = () => {
        if (finished) return;
        finished = true;
        if (unsub) {
          activePreviewUnsubsRef.current.delete(unsub);
          const fn = unsub;
          unsub = null;
          fn();
        }
        setSettledPreviewIds((prev) => {
          const next = new Set(prev);
          for (const id of freshIds) next.add(id);
          return next;
        });
      };

      unsub = subscribe(
        subId,
        [{ ids: freshIds, kinds: [NOSTR_KINDS.FORUM_TOPIC, NOSTR_KINDS.FORUM_REPLY] }],
        {
          onEvent: (ev) => ingestEvent(ev),
          onEose: closeSub,
          onClosed: closeSub,
        },
      );

      if (finished) {
        unsub();
        unsub = null;
      } else {
        activePreviewUnsubsRef.current.add(unsub);
      }
    }, DM_PREVIEW_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [
    isWhitelistedConnected,
    activeForumLinks,
    topicsById,
    repliesById,
    subscribe,
    ingestEvent,
  ]);

  const renderForumPostPreview = useCallback(
    (link: ForumPostLinkRef, key: string) => (
      <ForumPostPreviewCard
        key={key}
        link={link}
        topicsById={topicsById}
        repliesById={repliesById}
        categoryNameBySlug={categoryNameBySlug}
        settledIds={settledPreviewIds}
        onNavigate={navigateTo}
      />
    ),
    [topicsById, repliesById, categoryNameBySlug, settledPreviewIds, navigateTo],
  );

  const activePeerProfile = useProfile(selectedPeer);

  // Hydrate known forum members for the "+ New Message" picker
  const knownMembers = useMemo(() => {
    const entries: Array<{ pubkey: string; postCount: number }> = [];
    for (const [pk, count] of postCountByAuthor.entries()) {
      if (pubkey && pk === pubkey) continue;
      entries.push({ pubkey: pk, postCount: count });
    }
    entries.sort((a, b) => b.postCount - a.postCount || a.pubkey.localeCompare(b.pubkey));
    return entries;
  }, [postCountByAuthor, pubkey]);

  const knownMemberPubkeys = useMemo(
    () => knownMembers.slice(0, 40).map((m) => m.pubkey),
    [knownMembers],
  );
  useHydrateProfiles(knownMemberPubkeys);

  const filteredMembers = useMemo(() => {
    const q = newRecipientInput.trim().toLowerCase();
    if (!q) return knownMembers.slice(0, 8);
    return knownMembers
      .filter((m) => {
        const prof = profilePool.getCached(m.pubkey);
        const name = (prof?.displayName ?? prof?.name ?? '').toLowerCase();
        const nip05 = (prof?.nip05 ?? '').toLowerCase();
        const npub = (() => {
          try {
            return pubkeyToNpub(m.pubkey).toLowerCase();
          } catch {
            return '';
          }
        })();
        return (
          m.pubkey.includes(q) ||
          npub.includes(q) ||
          name.includes(q) ||
          nip05.includes(q)
        );
      })
      .slice(0, 8);
  }, [knownMembers, newRecipientInput]);

  // Auto-scroll the message log to the bottom without shifting outer page scroll
  useEffect(() => {
    if (!selectedPeer) return;
    const list = messagesListRef.current;
    if (list) {
      list.scrollTop = list.scrollHeight;
    }
  }, [selectedPeer, activeMessages.length]);

  const handleSelectPeer = useCallback(
    (peerPubkey: string) => {
      setSelectedPeer(peerPubkey);
      setNewDmOpen(false);
      setNewRecipientError(null);
      setSendError(null);
      setEmojiOpen(false);
      markConversationRead(peerPubkey);
      navigateTo(`/messages/${peerPubkey}`);
    },
    [markConversationRead, navigateTo],
  );

  const handleBackToList = useCallback(() => {
    setSelectedPeer(null);
    setSendError(null);
    setEmojiOpen(false);
    navigateTo('/messages');
  }, [navigateTo]);

  const handleStartNewConversation = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      const decoded = decodePeerPubkey(newRecipientInput);
      if (!decoded) {
        setNewRecipientError('Enter a valid npub1…, nprofile1…, or 64-character hex pubkey.');
        return;
      }
      setNewRecipientInput('');
      setNewRecipientError(null);
      handleSelectPeer(decoded);
    },
    [newRecipientInput, handleSelectPeer],
  );

  const syncSelection = useCallback(() => {
    const el = composerRef.current;
    if (!el) return;
    selectionRef.current = {
      start: el.selectionStart ?? el.value.length,
      end: el.selectionEnd ?? el.value.length,
    };
  }, []);

  const handleInsertEmoji = useCallback((emoji: string) => {
    const el = composerRef.current;
    let nextCursor = 0;
    setDraftText((prev) => {
      const start = Math.min(
        selectionRef.current?.start ?? el?.selectionStart ?? prev.length,
        prev.length,
      );
      const end = Math.min(
        Math.max(selectionRef.current?.end ?? el?.selectionEnd ?? start, start),
        prev.length,
      );
      nextCursor = start + emoji.length;
      selectionRef.current = { start: nextCursor, end: nextCursor };
      return `${prev.slice(0, start)}${emoji}${prev.slice(end)}`;
    });
    if (el) {
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      });
    }
  }, []);

  const handleSend = useCallback(async () => {
    if (!selectedPeer || !draftText.trim() || sending || !nip44Supported) return;
    setSending(true);
    setSendError(null);
    setEmojiOpen(false);
    try {
      await sendDirectMessage(selectedPeer, draftText.trim());
      setDraftText('');
      selectionRef.current = { start: 0, end: 0 };
      composerRef.current?.focus();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to send private message.');
    } finally {
      setSending(false);
    }
  }, [selectedPeer, draftText, sending, nip44Supported, sendDirectMessage]);

  const handleFormSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      void handleSend();
    },
    [handleSend],
  );

  const handleComposerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void handleSend();
      }
    },
    [handleSend],
  );

  if (!pubkey || !isWhitelistedConnected) {
    return (
      <div className="container page-section">
        <RelayAccessDeclined
          resourceLabel="private messages"
          onOpenAuth={handleOpenAuth}
          onNavigate={navigateTo}
        />
      </div>
    );
  }

  const hasExistingConversation = Boolean(
    selectedPeer && conversations.some((c) => c.peerPubkey === selectedPeer),
  );

  const activePeerDisplayName = selectedPeer
    ? getDisplayName(selectedPeer, activePeerProfile)
    : '';
  const activePeerNpub = selectedPeer
    ? (() => {
        try {
          return pubkeyToNpub(selectedPeer);
        } catch {
          return selectedPeer;
        }
      })()
    : '';

  return (
    <div className="container page-section dm-page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            navigateTo('/');
          }}
        >
          FORUMS
        </a>
        <span className="sep">/</span>
        <span>PRIVATE MESSAGES</span>
      </nav>

      <header className="dm-masthead">
        <div>
          <div className="eyebrow">NIP-17 ENCRYPTED · SINGLE RELAY ONLY</div>
          <h1 className="dm-h1">
            Private <em>Messages</em>
          </h1>
        </div>
        <div className="dm-masthead-meta">
          <span className="badge badge-olive">NIP-44 GIFT WRAP</span>
          <span className="badge badge-neutral">
            {conversations.length} {conversations.length === 1 ? 'THREAD' : 'THREADS'}
          </span>
        </div>
      </header>

      {!nip44Supported && (
        <div className="callout dm-banner" role="alert">
          <div className="mono-label" style={{ color: 'var(--rust)', marginBottom: '0.25rem' }}>
            NIP-44 ENCRYPTION UNAVAILABLE
          </div>
          Your active Nostr signer does not support <code className="inline-code">nip44</code>{' '}
          encryption, which is required for NIP-17 private messages. Upgrade your NIP-07 browser
          extension (e.g. Alby or nos2x-fox) or sign in with a NIP-46 bunker signer.
        </div>
      )}

      {decryptError && nip44Supported && (
        <div className="callout callout-gold dm-banner dm-banner-row" role="alert">
          <div>
            <div className="mono-label" style={{ color: 'var(--gold)', marginBottom: '0.2rem' }}>
              DECRYPTION NOTICE
            </div>
            <span>{decryptError}</span>
          </div>
          <button
            type="button"
            className="btn btn-xs btn-subtle"
            onClick={retryDecrypt}
            disabled={decrypting}
          >
            {decrypting ? 'DECRYPTING…' : 'RETRY DECRYPT ↻'}
          </button>
        </div>
      )}

      {invalidRoutePeer && (
        <div className="callout dm-banner" role="alert">
          <code className="inline-code">{peerPubkeyParam?.slice(0, 64)}</code> is not a valid Nostr
          public key. Select a conversation or enter a valid <code className="inline-code">npub</code>.
        </div>
      )}

      <div className={`dm-shell panel-elevated ${selectedPeer ? 'dm-shell--thread-open' : ''}`}>
        {/* Left pane: Conversation list + New Message picker */}
        <aside className="dm-sidebar" aria-label="Conversations">
          <div className="dm-sidebar-head">
            <span className="mono-label">
              CONVERSATIONS {loading || decrypting ? '· SYNCING…' : `(${conversations.length})`}
            </span>
            <button
              type="button"
              className={`btn btn-xs ${newDmOpen ? 'btn-rust-outline' : 'btn-subtle'}`}
              onClick={() => {
                setNewDmOpen((open) => !open);
                setNewRecipientError(null);
              }}
            >
              {newDmOpen ? 'CLOSE ×' : '+ NEW'}
            </button>
          </div>

          {newDmOpen && (
            <div className="dm-new-box">
              <form onSubmit={handleStartNewConversation} className="dm-new-form">
                <label htmlFor="dm-new-recipient" className="field-label">
                  RECIPIENT NPUB / HEX OR SEARCH MEMBER
                </label>
                <div className="dm-new-input-row">
                  <input
                    id="dm-new-recipient"
                    type="text"
                    className="input input-mono"
                    placeholder="npub1… / nprofile1… / hex / name"
                    value={newRecipientInput}
                    onChange={(e) => {
                      setNewRecipientInput(e.target.value);
                      if (newRecipientError) setNewRecipientError(null);
                    }}
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="btn btn-sm"
                    disabled={!newRecipientInput.trim()}
                  >
                    OPEN →
                  </button>
                </div>
                {newRecipientError && (
                  <div className="dm-inline-error" role="alert">
                    {newRecipientError}
                  </div>
                )}
              </form>

              {filteredMembers.length > 0 && (
                <div className="dm-member-suggestions">
                  <div className="mono-micro muted" style={{ marginBottom: '0.35rem' }}>
                    FORUM MEMBERS
                  </div>
                  <div className="dm-member-list">
                    {filteredMembers.map((m) => (
                      <MemberSuggestionRow
                        key={m.pubkey}
                        memberPubkey={m.pubkey}
                        postCount={m.postCount}
                        onPick={handleSelectPeer}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="dm-conv-list">
            {selectedPeer && !hasExistingConversation && (
              <DraftConversationRow
                peerPubkey={selectedPeer}
                selected
                onSelect={handleSelectPeer}
              />
            )}

            {conversations.map((conv) => (
              <ConversationRow
                key={conv.peerPubkey}
                conversation={conv}
                selected={selectedPeer === conv.peerPubkey}
                onSelect={handleSelectPeer}
              />
            ))}

            {conversations.length === 0 && !selectedPeer && (
              <div className="dm-sidebar-empty">
                {loading || decrypting ? (
                  <span className="mono-label muted">SYNCING ENCRYPTED MESSAGES…</span>
                ) : (
                  <>
                    <p>No private messages yet.</p>
                    <p className="muted" style={{ fontSize: '0.88rem', marginTop: '0.35rem' }}>
                      Click <strong>+ NEW</strong> above or visit any member&apos;s profile to send
                      an encrypted NIP-17 message.
                    </p>
                  </>
                )}
              </div>
            )}
          </div>
        </aside>

        {/* Right pane: Active conversation thread & composer */}
        <section className="dm-thread" aria-label="Message thread">
          {!selectedPeer ? (
            <div className="dm-thread-empty">
              <div className="eyebrow" style={{ marginBottom: '0.6rem' }}>
                END-TO-END ENCRYPTED
              </div>
              <h2 className="display" style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>
                Select a <em>conversation</em>
              </h2>
              <p className="muted" style={{ maxWidth: '42ch', marginBottom: '1.25rem' }}>
                All private messages use NIP-17 gift wraps encrypted with NIP-44 and stay confined
                exclusively to this Scruple Talk relay.
              </p>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setNewDmOpen(true)}
              >
                + NEW PRIVATE MESSAGE
              </button>
            </div>
          ) : (
            <>
              <header className="dm-thread-head">
                <div className="dm-thread-head-bar">
                  <button
                    type="button"
                    className="btn btn-xs btn-subtle dm-mobile-back"
                    onClick={handleBackToList}
                  >
                    ← INBOX
                  </button>
                  <div className="dm-thread-head-actions">
                    <span className="badge badge-olive dm-relay-badge">NIP-17 · RELAY ONLY</span>
                    <a
                      href={`/u/${selectedPeer}`}
                      className="btn btn-xs btn-subtle"
                      onClick={(e) => {
                        e.preventDefault();
                        navigateTo(`/u/${selectedPeer}`);
                      }}
                    >
                      PROFILE →
                    </a>
                  </div>
                </div>

                <div className="dm-thread-peer">
                  <Avatar pubkey={selectedPeer} profile={activePeerProfile} size={38} />
                  <div className="dm-thread-peer-meta">
                    <div className="dm-thread-peer-name">
                      <AuthorName
                        pubkey={selectedPeer}
                        profile={activePeerProfile}
                        showCount={false}
                        onNavigate={navigateTo}
                      />
                    </div>
                    <div className="dm-thread-peer-handle">
                      {activePeerProfile?.nip05 ? (
                        <span className="post-author-nip05">✓ {activePeerProfile.nip05}</span>
                      ) : (
                        <span>{truncateNpub(activePeerNpub, 12, 8)}</span>
                      )}
                    </div>
                  </div>
                </div>
              </header>

              <div
                ref={messagesListRef}
                className="dm-messages"
                role="log"
                aria-live="polite"
              >
                {activeMessages.length === 0 ? (
                  <div className="dm-messages-empty">
                    {loading || decrypting ? (
                      <span className="mono-label muted">CHECKING ENCRYPTED HISTORY…</span>
                    ) : (
                      <>
                        <p>
                          No messages with <strong>{activePeerDisplayName}</strong> yet.
                        </p>
                        <p className="muted" style={{ fontSize: '0.88rem', marginTop: '0.35rem' }}>
                          Send the first NIP-17 encrypted message below.
                        </p>
                      </>
                    )}
                  </div>
                ) : (
                  activeMessages.map((msg) => (
                    <article
                      key={msg.id}
                      className={`dm-bubble ${msg.outgoing ? 'dm-bubble--out' : 'dm-bubble--in'}`}
                    >
                      <div className="dm-bubble-meta">
                        <span className="mono-micro">
                          {msg.outgoing ? 'YOU' : activePeerDisplayName}
                        </span>
                        <time
                          className="dm-bubble-time"
                          title={formatExactTimestamp(msg.createdAt)}
                        >
                          {formatRelativeTime(msg.createdAt)}
                        </time>
                      </div>
                      <div className="dm-bubble-content">
                        <ContentRenderer
                          content={msg.content}
                          onOpenTopic={(id) => navigateTo(`/t/${id}`)}
                          onNavigate={navigateTo}
                          forumLinkOptions={forumLinkOptions}
                          renderForumPostPreview={renderForumPostPreview}
                          enableUrlPreviews
                        />
                      </div>
                    </article>
                  ))
                )}
              </div>

              <form className="dm-composer" onSubmit={handleFormSubmit}>
                {sendError && (
                  <div className="callout dm-composer-error" role="alert">
                    {sendError}
                  </div>
                )}
                <label htmlFor="dm-composer-input" className="field-label dm-composer-label">
                  ENCRYPTED MESSAGE TO {activePeerDisplayName.toUpperCase()}
                </label>
                <div className="dm-composer-row">
                  <div className="dm-composer-field">
                    <textarea
                      ref={composerRef}
                      id="dm-composer-input"
                      className="textarea dm-composer-textarea"
                      rows={1}
                      placeholder={
                        nip44Supported
                          ? `Write a private message to ${activePeerDisplayName}…`
                          : 'NIP-44 encryption is required to send messages.'
                      }
                      value={draftText}
                      onChange={(e) => {
                        setDraftText(e.target.value);
                        selectionRef.current = {
                          start: e.target.selectionStart,
                          end: e.target.selectionEnd,
                        };
                      }}
                      onSelect={syncSelection}
                      onKeyUp={syncSelection}
                      onClick={syncSelection}
                      onKeyDown={handleComposerKeyDown}
                      disabled={sending || !nip44Supported}
                    />
                    <div className="dm-emoji-anchor" ref={emojiWrapRef}>
                      <button
                        type="button"
                        className={`dm-emoji-btn ${emojiOpen ? 'active' : ''}`}
                        data-testid="dm-emoji-toggle"
                        aria-label="Insert emoji"
                        aria-expanded={emojiOpen}
                        aria-haspopup="dialog"
                        title="Insert emoji"
                        disabled={sending || !nip44Supported}
                        onClick={() => {
                          syncSelection();
                          setEmojiOpen((open) => !open);
                        }}
                      >
                        <svg
                          width="18"
                          height="18"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <circle cx="12" cy="12" r="9.5" />
                          <path d="M8.5 14.5c.9 1.35 2.1 2 3.5 2s2.6-.65 3.5-2" />
                          <circle cx="9" cy="10" r="0.9" fill="currentColor" stroke="none" />
                          <circle cx="15" cy="10" r="0.9" fill="currentColor" stroke="none" />
                        </svg>
                      </button>
                      {emojiOpen && (
                        <EmojiPicker
                          onSelect={handleInsertEmoji}
                          onClose={() => {
                            setEmojiOpen(false);
                            composerRef.current?.focus();
                          }}
                        />
                      )}
                    </div>
                  </div>
                  <button
                    type="submit"
                    className="btn dm-send-btn"
                    disabled={sending || !draftText.trim() || !nip44Supported}
                  >
                    {sending ? 'ENCRYPTING…' : 'SEND →'}
                  </button>
                </div>
                <div className="dm-composer-hint">
                  <span className="dm-composer-hint-left">
                    <span className="status-dot status-dot-olive" />
                    <span>
                      NIP-17 gift wrap · NIP-70 protected · exclusive relay
                    </span>
                  </span>
                  <span className="dm-composer-kbd">Enter to send · Shift+Enter newline</span>
                </div>
              </form>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

export default MessagesPage;
