import type { ParsedReaction, ParsedReply, ParsedTopic } from '@scruple-talk/shared';

export type LeaderboardSort = 'og' | 'posts' | 'reactions';

export interface LeaderboardEntry {
  pubkey: string;
  firstPostAt: number;
  topicCount: number;
  replyCount: number;
  postCount: number;
  reactionsReceived: number;
}

/**
 * Aggregates active forum topics (`kind: 11`), active replies (`kind: 1111`),
 * and active reactions (`kind: 7`) into per-member leaderboard statistics.
 *
 * - Only authors with at least 1 active post (topic or reply) are included.
 * - `firstPostAt` is the earliest `createdAt` across all active topics and replies by that author.
 * - `reactionsReceived` counts reactions on the author's active topics and replies,
 *   ignoring reactions targeting missing/deleted posts and deduplicating by
 *   `(targetId, reactorPubkey, emoji)` to match `ReactionBar`.
 */
export function buildLeaderboardEntries(
  topics: Iterable<ParsedTopic>,
  replies: Iterable<ParsedReply>,
  reactionsByTargetId: ReadonlyMap<string, readonly ParsedReaction[]>,
): LeaderboardEntry[] {
  const byAuthor = new Map<string, LeaderboardEntry>();
  const postAuthorById = new Map<string, string>();

  const recordPost = (id: string, pubkey: string, createdAt: number, isTopic: boolean): void => {
    if (postAuthorById.has(id)) return;
    postAuthorById.set(id, pubkey);

    const existing = byAuthor.get(pubkey);
    if (existing) {
      if (createdAt < existing.firstPostAt) {
        existing.firstPostAt = createdAt;
      }
      if (isTopic) {
        existing.topicCount += 1;
      } else {
        existing.replyCount += 1;
      }
      existing.postCount += 1;
    } else {
      byAuthor.set(pubkey, {
        pubkey,
        firstPostAt: createdAt,
        topicCount: isTopic ? 1 : 0,
        replyCount: isTopic ? 0 : 1,
        postCount: 1,
        reactionsReceived: 0,
      });
    }
  };

  for (const topic of topics) {
    recordPost(topic.id, topic.pubkey, topic.createdAt, true);
  }

  for (const reply of replies) {
    recordPost(reply.id, reply.pubkey, reply.createdAt, false);
  }

  for (const [targetId, reactions] of reactionsByTargetId.entries()) {
    const postAuthor = postAuthorById.get(targetId);
    if (!postAuthor) continue;

    const authorEntry = byAuthor.get(postAuthor);
    if (!authorEntry) continue;

    const seenForTarget = new Set<string>();
    for (const reaction of reactions) {
      const dedupKey = `${reaction.pubkey}\u0000${reaction.emoji}`;
      if (seenForTarget.has(dedupKey)) continue;
      seenForTarget.add(dedupKey);
      authorEntry.reactionsReceived += 1;
    }
  }

  return Array.from(byAuthor.values());
}

/**
 * Formats an always-relative age string (never falling back to an absolute date)
 * so the leaderboard's `FIRST POST` column never duplicates the primary date.
 */
export function formatMemberAge(unixSeconds: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor(nowMs / 1000) - unixSeconds);
  if (diffSec < 45) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  if (diffDays < 365) {
    const months = Math.floor(diffDays / 30);
    return `${months}mo ago`;
  }
  const years = Math.floor(diffDays / 365);
  const remMonths = Math.floor((diffDays % 365) / 30);
  return remMonths > 0 ? `${years}y ${remMonths}mo ago` : `${years}y ago`;
}

/**
 * Returns a new deterministically sorted array of leaderboard entries.
 *
 * - `'og'`: oldest `firstPostAt` first -> `postCount DESC` -> `reactionsReceived DESC` -> `pubkey ASC`
 * - `'posts'`: `postCount DESC` -> `reactionsReceived DESC` -> `firstPostAt ASC` -> `pubkey ASC`
 * - `'reactions'`: `reactionsReceived DESC` -> `postCount DESC` -> `firstPostAt ASC` -> `pubkey ASC`
 */
export function sortLeaderboardEntries(
  entries: readonly LeaderboardEntry[],
  sortBy: LeaderboardSort,
): LeaderboardEntry[] {
  return [...entries].sort((a, b) => {
    if (sortBy === 'og') {
      return (
        a.firstPostAt - b.firstPostAt ||
        b.postCount - a.postCount ||
        b.reactionsReceived - a.reactionsReceived ||
        a.pubkey.localeCompare(b.pubkey)
      );
    }
    if (sortBy === 'posts') {
      return (
        b.postCount - a.postCount ||
        b.reactionsReceived - a.reactionsReceived ||
        a.firstPostAt - b.firstPostAt ||
        a.pubkey.localeCompare(b.pubkey)
      );
    }
    return (
      b.reactionsReceived - a.reactionsReceived ||
      b.postCount - a.postCount ||
      a.firstPostAt - b.firstPostAt ||
      a.pubkey.localeCompare(b.pubkey)
    );
  });
}
