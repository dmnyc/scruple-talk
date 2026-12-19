import React, { useEffect, useMemo, useRef, useState } from 'react';
import { NOSTR_KINDS, truncateNpub, type NostrEvent } from '@scruple-talk/shared';
import { Avatar } from '../components/Avatar';
import { ProfileLink, profilePath } from '../components/AuthorName';
import { RelayAccessDeclined } from '../components/RelayAccessDeclined';
import { formatCount, formatExactTimestamp } from '../lib/format';
import {
  buildLeaderboardEntries,
  formatMemberAge,
  sortLeaderboardEntries,
  type LeaderboardEntry,
  type LeaderboardSort,
} from '../lib/leaderboard';
import { getDisplayName } from '../lib/profile-pool';
import { useForum } from '../state/ForumContext';
import { useRelay } from '../state/RelayContext';
import { useHydrateProfiles, useProfile } from '../state/useProfile';

interface LeaderboardPageProps {
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
}

const RELAY_PAGE_LIMIT = 500;
const MAX_BACKFILL_PAGES = 10;

function formatLedgerDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

const LeaderboardTableRow: React.FC<{
  entry: LeaderboardEntry;
  rank: number;
  sortBy: LeaderboardSort;
  onNavigate: (path: string) => void;
}> = ({ entry, rank, sortBy, onNavigate }) => {
  const profile = useProfile(entry.pubkey);
  const displayName = getDisplayName(entry.pubkey, profile);
  const rankLabel = String(rank).padStart(2, '0');
  const isTopThree = rank <= 3;

  return (
    <tr
      className="topic-row lb-row"
      data-testid="leaderboard-row"
      data-pubkey={entry.pubkey}
      data-rank={rank}
      onClick={() => onNavigate(profilePath(entry.pubkey))}
    >
      <td className={`mono tabular lb-rank ${isTopThree ? 'lb-rank-top' : ''}`}>
        {rankLabel}
      </td>
      <td>
        <div className="topic-author-cell">
          <ProfileLink
            pubkey={entry.pubkey}
            onNavigate={onNavigate}
            className="avatar-link"
            title={`View ${displayName}'s profile`}
          >
            <Avatar pubkey={entry.pubkey} profile={profile} size={28} />
          </ProfileLink>
          <div className="lb-member-meta">
            <div className="author-name">
              <ProfileLink
                pubkey={entry.pubkey}
                onNavigate={onNavigate}
                className="author-link lb-member-name"
                title={`View ${displayName}'s profile`}
              >
                {displayName}
              </ProfileLink>
            </div>
            <div className="author-sub">
              {profile?.nip05 ? (
                <span style={{ color: 'var(--olive)' }}>✓ {profile.nip05}</span>
              ) : (
                <span>{truncateNpub(entry.pubkey, 10, 6)}</span>
              )}
            </div>
          </div>
        </div>
      </td>
      <td className={`num ${sortBy === 'og' ? 'lb-cell-active' : ''}`}>
        <div
          className="mono tabular lb-stat-primary"
          title={formatExactTimestamp(entry.firstPostAt)}
        >
          {formatLedgerDate(entry.firstPostAt)}
        </div>
        <div className="mono tabular lb-stat-sub">{formatMemberAge(entry.firstPostAt)}</div>
      </td>
      <td className={`num ${sortBy === 'posts' ? 'lb-cell-active' : ''}`}>
        <div
          className="mono tabular lb-stat-primary"
          title={`${entry.topicCount} ${entry.topicCount === 1 ? 'topic' : 'topics'}, ${entry.replyCount} ${entry.replyCount === 1 ? 'reply' : 'replies'}`}
        >
          {formatCount(entry.postCount)}
        </div>
        <div className="mono tabular lb-stat-sub">
          {formatCount(entry.topicCount)}T · {formatCount(entry.replyCount)}R
        </div>
      </td>
      <td className={`num ${sortBy === 'reactions' ? 'lb-cell-active' : ''}`}>
        <div
          className={`mono tabular lb-stat-primary ${
            entry.reactionsReceived === 0 ? 'muted' : ''
          }`}
        >
          {formatCount(entry.reactionsReceived)}
        </div>
        <div className="mono tabular lb-stat-sub">RECEIVED</div>
      </td>
    </tr>
  );
};

const LeaderboardMobileCard: React.FC<{
  entry: LeaderboardEntry;
  rank: number;
  onNavigate: (path: string) => void;
}> = ({ entry, rank, onNavigate }) => {
  const profile = useProfile(entry.pubkey);
  const displayName = getDisplayName(entry.pubkey, profile);
  const rankLabel = String(rank).padStart(2, '0');
  const isTopThree = rank <= 3;

  return (
    <div
      className="mobile-row-card lb-mobile-card"
      data-testid="leaderboard-mobile-card"
      data-pubkey={entry.pubkey}
      style={{ cursor: 'pointer' }}
      onClick={() => onNavigate(profilePath(entry.pubkey))}
    >
      <div className="lb-mobile-head">
        <span className={`mono tabular lb-rank ${isTopThree ? 'lb-rank-top' : ''}`}>
          {rankLabel}
        </span>
        <ProfileLink
          pubkey={entry.pubkey}
          onNavigate={onNavigate}
          className="avatar-link"
          title={`View ${displayName}'s profile`}
        >
          <Avatar pubkey={entry.pubkey} profile={profile} size={28} />
        </ProfileLink>
        <div className="lb-member-meta">
          <div className="author-name">
            <ProfileLink
              pubkey={entry.pubkey}
              onNavigate={onNavigate}
              className="author-link lb-member-name"
              title={`View ${displayName}'s profile`}
            >
              {displayName}
            </ProfileLink>
          </div>
          <div className="author-sub">
            {profile?.nip05 ? (
              <span style={{ color: 'var(--olive)' }}>✓ {profile.nip05}</span>
            ) : (
              <span>{truncateNpub(entry.pubkey, 10, 6)}</span>
            )}
          </div>
        </div>
      </div>
      <div className="mobile-row-stats">
        <span title={formatExactTimestamp(entry.firstPostAt)}>
          FIRST POST {formatLedgerDate(entry.firstPostAt)}
        </span>
        <span>·</span>
        <span>
          {formatCount(entry.postCount)} {entry.postCount === 1 ? 'POST' : 'POSTS'}
        </span>
        <span>·</span>
        <span>
          {formatCount(entry.reactionsReceived)}{' '}
          {entry.reactionsReceived === 1 ? 'REACTION' : 'REACTIONS'}
        </span>
      </div>
    </div>
  );
};

export const LeaderboardPage: React.FC<LeaderboardPageProps> = ({ onNavigate, onOpenAuth }) => {
  const { isWhitelistedConnected, subscribe } = useRelay();
  const { topics, repliesById, reactionsByTargetId, indexLoading, ingestEvent } = useForum();

  const [sortBy, setSortBy] = useState<LeaderboardSort>('og');
  const [backfilling, setBackfilling] = useState(false);

  // Track connection generation, active backfill subs, and completed kinds so
  // ingestEvent re-renders never cancel an in-flight backfill page.
  const mountedRef = useRef(true);
  const connectionGenRef = useRef(0);
  const activeUnsubsRef = useRef<Set<() => void>>(new Set());
  const backfilledKindsRef = useRef<Set<number>>(new Set());
  const activeBackfillCountRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      connectionGenRef.current += 1;
      for (const unsub of activeUnsubsRef.current) unsub();
      activeUnsubsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!isWhitelistedConnected) {
      connectionGenRef.current += 1;
      for (const unsub of activeUnsubsRef.current) unsub();
      activeUnsubsRef.current.clear();
      backfilledKindsRef.current.clear();
      activeBackfillCountRef.current = 0;
      setBackfilling(false);
    }
  }, [isWhitelistedConnected]);

  // Guarded historical backfill when any kind hits the relay's 500-event REQ cap,
  // paginating backwards with `until` so OG first-post dates and totals remain complete.
  useEffect(() => {
    if (!isWhitelistedConnected || indexLoading) return;

    const tasks: Array<{ kind: number; oldestCreatedAt: number; knownIds: Set<string> }> = [];

    if (topics.length >= RELAY_PAGE_LIMIT && !backfilledKindsRef.current.has(NOSTR_KINDS.FORUM_TOPIC)) {
      let oldest = Infinity;
      const knownIds = new Set<string>();
      for (const t of topics) {
        knownIds.add(t.id);
        if (t.createdAt < oldest) oldest = t.createdAt;
      }
      if (Number.isFinite(oldest)) {
        tasks.push({ kind: NOSTR_KINDS.FORUM_TOPIC, oldestCreatedAt: oldest, knownIds });
      }
    }

    if (repliesById.size >= RELAY_PAGE_LIMIT && !backfilledKindsRef.current.has(NOSTR_KINDS.FORUM_REPLY)) {
      let oldest = Infinity;
      const knownIds = new Set<string>();
      for (const r of repliesById.values()) {
        knownIds.add(r.id);
        if (r.createdAt < oldest) oldest = r.createdAt;
      }
      if (Number.isFinite(oldest)) {
        tasks.push({ kind: NOSTR_KINDS.FORUM_REPLY, oldestCreatedAt: oldest, knownIds });
      }
    }

    if (!backfilledKindsRef.current.has(NOSTR_KINDS.REACTION)) {
      let reactionCount = 0;
      let oldestReaction = Infinity;
      for (const list of reactionsByTargetId.values()) {
        reactionCount += list.length;
        for (const rx of list) {
          if (rx.createdAt < oldestReaction) oldestReaction = rx.createdAt;
        }
      }
      if (reactionCount >= RELAY_PAGE_LIMIT && Number.isFinite(oldestReaction)) {
        const knownIds = new Set<string>();
        for (const list of reactionsByTargetId.values()) {
          for (const rx of list) knownIds.add(rx.id);
        }
        tasks.push({ kind: NOSTR_KINDS.REACTION, oldestCreatedAt: oldestReaction, knownIds });
      }
    }

    if (tasks.length === 0) return;

    const gen = connectionGenRef.current;
    const isStale = () => !mountedRef.current || connectionGenRef.current !== gen;

    const fetchPage = (
      kind: number,
      until: number,
      page: number,
    ): Promise<{ events: NostrEvent[]; closed: boolean }> =>
      new Promise((resolve) => {
        if (isStale()) {
          resolve({ events: [], closed: true });
          return;
        }
        const events: NostrEvent[] = [];
        let settled = false;
        let unsub: (() => void) | null = null;
        const finish = (closed: boolean) => {
          if (settled) return;
          settled = true;
          if (unsub) {
            activeUnsubsRef.current.delete(unsub);
            unsub();
          }
          resolve({ events, closed });
        };

        unsub = subscribe(
          `lb-backfill-${kind}-${page}`,
          [{ kinds: [kind], until, limit: RELAY_PAGE_LIMIT }],
          {
            onEvent: (ev) => {
              if (isStale()) return;
              events.push(ev);
              ingestEvent(ev);
            },
            onEose: () => finish(false),
            onClosed: () => finish(true),
          },
        );
        if (settled) {
          unsub();
        } else {
          activeUnsubsRef.current.add(unsub);
        }
      });

    for (const task of tasks) {
      backfilledKindsRef.current.add(task.kind);
      activeBackfillCountRef.current += 1;
      setBackfilling(true);

      void (async () => {
        try {
          let cursorUntil = task.oldestCreatedAt;
          const seenIds = new Set<string>(task.knownIds);

          for (let page = 1; page <= MAX_BACKFILL_PAGES; page += 1) {
            if (isStale()) break;
            const { events, closed } = await fetchPage(task.kind, cursorUntil, page);
            if (isStale() || closed || events.length === 0) break;

            let newCount = 0;
            let minCreatedAt = cursorUntil;
            for (const ev of events) {
              if (!seenIds.has(ev.id)) {
                seenIds.add(ev.id);
                newCount += 1;
              }
              if (ev.created_at < minCreatedAt) {
                minCreatedAt = ev.created_at;
              }
            }

            if (newCount === 0 || events.length < RELAY_PAGE_LIMIT) {
              break;
            }
            cursorUntil = minCreatedAt;
          }
        } finally {
          if (!isStale()) {
            activeBackfillCountRef.current = Math.max(0, activeBackfillCountRef.current - 1);
            setBackfilling(activeBackfillCountRef.current > 0);
          }
        }
      })();
    }
  }, [isWhitelistedConnected, indexLoading, topics, repliesById, reactionsByTargetId, subscribe, ingestEvent]);

  const entries = useMemo(
    () => buildLeaderboardEntries(topics, repliesById.values(), reactionsByTargetId),
    [topics, repliesById, reactionsByTargetId],
  );

  const sortedEntries = useMemo(
    () => sortLeaderboardEntries(entries, sortBy),
    [entries, sortBy],
  );

  const memberPubkeys = useMemo(() => entries.map((e) => e.pubkey), [entries]);
  useHydrateProfiles(memberPubkeys);

  if (!isWhitelistedConnected) {
    return (
      <div className="container page-section">
        <RelayAccessDeclined
          resourceLabel="the leaderboards"
          onOpenAuth={onOpenAuth}
          onNavigate={onNavigate}
        />
      </div>
    );
  }

  return (
    <div className="container page-section">
      <div className="category-head">
        <div>
          <div className="eyebrow" style={{ marginBottom: '0.5rem' }}>
            ALL MEMBERS · ARCHIVAL RANKINGS
          </div>
          <h1 className="category-h1">
            Member <em>leaderboards</em>
          </h1>
          <p className="category-desc">
            Members ranked by earliest post on the ledger, total posts filed, or reactions received
            on their posts.
          </p>
        </div>

        {(indexLoading || backfilling) && (
          <span className="badge badge-gold">
            <span className="status-dot status-dot-gold status-dot-pulse" />
            {backfilling ? 'BACKFILLING ARCHIVE…' : 'SYNCING LEDGER…'}
          </span>
        )}
      </div>

      <div className="panel-elevated">
        <div className="toolbar-bar">
          <div className="seg-tabs" role="tablist" aria-label="Order leaderboard by">
            <button
              type="button"
              role="tab"
              aria-selected={sortBy === 'og'}
              className={`seg-tab ${sortBy === 'og' ? 'active' : ''}`}
              data-testid="leaderboard-sort-og"
              onClick={() => setSortBy('og')}
            >
              OLDEST OG
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sortBy === 'posts'}
              className={`seg-tab ${sortBy === 'posts' ? 'active' : ''}`}
              data-testid="leaderboard-sort-posts"
              onClick={() => setSortBy('posts')}
            >
              MOST POSTS
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sortBy === 'reactions'}
              className={`seg-tab ${sortBy === 'reactions' ? 'active' : ''}`}
              data-testid="leaderboard-sort-reactions"
              onClick={() => setSortBy('reactions')}
            >
              MOST REACTIONS
            </button>
          </div>

          <span className="mono-label lb-count-meta">
            {formatCount(sortedEntries.length)}{' '}
            {sortedEntries.length === 1 ? 'RANKED MEMBER' : 'RANKED MEMBERS'}
          </span>
        </div>

        {indexLoading && sortedEntries.length === 0 ? (
          <div style={{ padding: '2.5rem', textAlign: 'center' }}>
            <span className="mono-label muted">SYNCING LEADERBOARD FROM EXCLUSIVE RELAY…</span>
          </div>
        ) : sortedEntries.length === 0 ? (
          <div style={{ padding: '2.75rem 1.5rem', textAlign: 'center' }}>
            <p style={{ fontSize: '1.05rem', color: 'var(--ink-2)', marginBottom: '1rem' }}>
              No members have filed posts on this ledger yet.
            </p>
            <button type="button" className="btn btn-sm" onClick={() => onNavigate('/')}>
              ← RETURN TO FORUMS
            </button>
          </div>
        ) : (
          <>
            <div className="desktop-table-wrap">
              <table className="ledger-table lb-table">
                <thead>
                  <tr>
                    <th style={{ width: '8%' }}>#</th>
                    <th style={{ width: '40%' }}>MEMBER</th>
                    <th
                      className="num"
                      style={{ width: '20%' }}
                      aria-sort={sortBy === 'og' ? 'ascending' : 'none'}
                    >
                      <button
                        type="button"
                        className={`lb-sort-th-btn ${sortBy === 'og' ? 'active' : ''}`}
                        onClick={() => setSortBy('og')}
                      >
                        FIRST POST {sortBy === 'og' ? '▲' : ''}
                      </button>
                    </th>
                    <th
                      className="num"
                      style={{ width: '16%' }}
                      aria-sort={sortBy === 'posts' ? 'descending' : 'none'}
                    >
                      <button
                        type="button"
                        className={`lb-sort-th-btn ${sortBy === 'posts' ? 'active' : ''}`}
                        onClick={() => setSortBy('posts')}
                      >
                        POSTS {sortBy === 'posts' ? '▼' : ''}
                      </button>
                    </th>
                    <th
                      className="num"
                      style={{ width: '16%' }}
                      aria-sort={sortBy === 'reactions' ? 'descending' : 'none'}
                    >
                      <button
                        type="button"
                        className={`lb-sort-th-btn ${sortBy === 'reactions' ? 'active' : ''}`}
                        onClick={() => setSortBy('reactions')}
                      >
                        REACTIONS {sortBy === 'reactions' ? '▼' : ''}
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {sortedEntries.map((entry, idx) => (
                    <LeaderboardTableRow
                      key={entry.pubkey}
                      entry={entry}
                      rank={idx + 1}
                      sortBy={sortBy}
                      onNavigate={onNavigate}
                    />
                  ))}
                </tbody>
              </table>
            </div>

            <div className="cat-mobile-list">
              {sortedEntries.map((entry, idx) => (
                <LeaderboardMobileCard
                  key={entry.pubkey}
                  entry={entry}
                  rank={idx + 1}
                  onNavigate={onNavigate}
                />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
