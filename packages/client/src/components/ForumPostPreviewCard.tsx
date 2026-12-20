import React from 'react';
import type { ParsedReply, ParsedTopic } from '@scruple-talk/shared';
import { Avatar } from './Avatar';
import { summarizePostExcerpt } from '../lib/content';
import { formatExactTimestamp, formatRelativeTime } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { buildTopicPostPath, type ForumPostLinkRef } from '../lib/routes';
import { useProfile } from '../state/useProfile';

export interface CollectMissingDmPreviewIdsInput {
  links: readonly ForumPostLinkRef[];
  topicsById: ReadonlyMap<string, ParsedTopic>;
  repliesById: ReadonlyMap<string, ParsedReply>;
  alreadyRequestedIds?: ReadonlySet<string>;
  maxIds?: number;
}

/**
 * Pure helper selecting missing topic/reply event IDs needed to hydrate
 * forum post preview cards inside private messages, including parent topic IDs
 * for bare `/t/<replyId>` links.
 */
export function collectMissingDmPreviewIds({
  links,
  topicsById,
  repliesById,
  alreadyRequestedIds,
  maxIds = 200,
}: CollectMissingDmPreviewIdsInput): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();

  const addIfMissing = (id: string | undefined | null, isLoaded: boolean): boolean => {
    if (!id || isLoaded || seen.has(id) || alreadyRequestedIds?.has(id)) {
      return false;
    }
    seen.add(id);
    ids.push(id);
    return ids.length >= maxIds;
  };

  for (const link of links) {
    const topicHit = topicsById.get(link.topicId);
    const bareReplyHit = !link.targetPostId ? repliesById.get(link.topicId) : undefined;
    const targetReplyHit = link.targetPostId ? repliesById.get(link.targetPostId) : undefined;

    if (addIfMissing(link.topicId, Boolean(topicHit || bareReplyHit))) break;

    if (link.targetPostId) {
      if (
        addIfMissing(
          link.targetPostId,
          Boolean(targetReplyHit || topicsById.has(link.targetPostId)),
        )
      ) {
        break;
      }
    }

    if (bareReplyHit && addIfMissing(bareReplyHit.topicId, topicsById.has(bareReplyHit.topicId))) {
      break;
    }

    if (
      targetReplyHit &&
      addIfMissing(targetReplyHit.topicId, topicsById.has(targetReplyHit.topicId))
    ) {
      break;
    }
  }

  ids.sort();
  return ids;
}

export interface ForumPostPreviewCardProps {
  link: ForumPostLinkRef;
  topicsById: ReadonlyMap<string, ParsedTopic>;
  repliesById: ReadonlyMap<string, ParsedReply>;
  categoryNameBySlug?: ReadonlyMap<string, string>;
  settledIds?: ReadonlySet<string>;
  onNavigate: (path: string) => void;
}

export const ForumPostPreviewCard: React.FC<ForumPostPreviewCardProps> = ({
  link,
  topicsById,
  repliesById,
  categoryNameBySlug,
  settledIds,
  onNavigate,
}) => {
  // Resolve reply (either explicit `/t/<topicId>/<replyId>` or bare `/t/<replyId>`)
  const explicitReply = link.targetPostId ? repliesById.get(link.targetPostId) : undefined;
  const bareReply =
    !link.targetPostId && !topicsById.has(link.topicId)
      ? repliesById.get(link.topicId)
      : undefined;
  const reply = explicitReply ?? bareReply;

  const topic = reply
    ? topicsById.get(reply.topicId)
    : topicsById.get(link.topicId);

  const authorPubkey = reply ? reply.pubkey : topic?.pubkey;
  const authorProfile = useProfile(authorPubkey);

  const isReplyLink = Boolean(link.targetPostId || bareReply);
  const resolvedPath = reply
    ? buildTopicPostPath(reply.topicId, reply.id)
    : link.path;

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onNavigate(resolvedPath);
  };

  const categorySlug = reply?.categorySlug ?? topic?.categorySlug ?? null;
  const categoryLabel = categorySlug
    ? (categoryNameBySlug?.get(categorySlug) ?? categorySlug).toUpperCase()
    : null;

  const targetId = link.targetPostId ?? link.topicId;
  const isSettled = Boolean(settledIds?.has(targetId) && settledIds?.has(link.topicId));

  // Case 1: Resolved reply preview
  if (reply) {
    const authorName = getDisplayName(reply.pubkey, authorProfile);
    const excerpt = summarizePostExcerpt(reply.content, 180);

    return (
      <a
        href={resolvedPath}
        className="dm-post-preview"
        data-testid="dm-post-preview"
        data-preview-kind="reply"
        onClick={handleClick}
      >
        <div className="dm-post-preview-head">
          <div className="dm-post-preview-badges">
            <span className="badge badge-neutral">REPLY</span>
            {categoryLabel && <span className="dm-post-preview-cat">{categoryLabel}</span>}
          </div>
          <time
            className="dm-post-preview-time"
            title={formatExactTimestamp(reply.createdAt)}
          >
            {formatRelativeTime(reply.createdAt)}
          </time>
        </div>

        <div className="dm-post-preview-title">
          {topic ? topic.title : 'Forum Reply'}
        </div>

        <div className="dm-post-preview-author">
          <Avatar pubkey={reply.pubkey} profile={authorProfile} size={20} />
          <span className="dm-post-preview-author-name">{authorName}</span>
        </div>

        {excerpt && <div className="dm-post-preview-excerpt">{excerpt}</div>}

        <div className="dm-post-preview-foot">
          <span className="dm-post-preview-cta">VIEW REPLY IN THREAD →</span>
        </div>
      </a>
    );
  }

  // Case 2: Resolved topic (OP) preview
  if (topic && !link.targetPostId) {
    const authorName = getDisplayName(topic.pubkey, authorProfile);
    const excerpt = summarizePostExcerpt(topic.content, 180);

    return (
      <a
        href={resolvedPath}
        className="dm-post-preview"
        data-testid="dm-post-preview"
        data-preview-kind="topic"
        onClick={handleClick}
      >
        <div className="dm-post-preview-head">
          <div className="dm-post-preview-badges">
            <span className="badge badge-rust">TOPIC</span>
            {categoryLabel && <span className="dm-post-preview-cat">{categoryLabel}</span>}
          </div>
          <time
            className="dm-post-preview-time"
            title={formatExactTimestamp(topic.createdAt)}
          >
            {formatRelativeTime(topic.createdAt)}
          </time>
        </div>

        <div className="dm-post-preview-title">{topic.title}</div>

        <div className="dm-post-preview-author">
          <Avatar pubkey={topic.pubkey} profile={authorProfile} size={20} />
          <span className="dm-post-preview-author-name">{authorName}</span>
        </div>

        {excerpt && <div className="dm-post-preview-excerpt">{excerpt}</div>}

        <div className="dm-post-preview-foot">
          <span className="dm-post-preview-cta">OPEN TOPIC →</span>
        </div>
      </a>
    );
  }

  // Case 3: Topic loaded, but specific linked reply is still loading or unavailable
  if (topic && link.targetPostId) {
    const replySettled = Boolean(settledIds?.has(link.targetPostId));
    return (
      <a
        href={resolvedPath}
        className="dm-post-preview dm-post-preview--muted"
        data-testid="dm-post-preview"
        data-preview-kind={replySettled ? 'unavailable' : 'loading'}
        onClick={handleClick}
      >
        <div className="dm-post-preview-head">
          <div className="dm-post-preview-badges">
            <span className="badge badge-neutral">REPLY</span>
            {categoryLabel && <span className="dm-post-preview-cat">{categoryLabel}</span>}
          </div>
        </div>
        <div className="dm-post-preview-title">{topic.title}</div>
        <div className="dm-post-preview-excerpt dm-post-preview-status">
          {replySettled
            ? 'Linked reply may have been deleted or is unavailable.'
            : 'Loading linked reply…'}
        </div>
        <div className="dm-post-preview-foot">
          <span className="dm-post-preview-cta">OPEN THREAD →</span>
        </div>
      </a>
    );
  }

  // Case 4: Still loading or unavailable on relay
  return (
    <a
      href={resolvedPath}
      className="dm-post-preview dm-post-preview--muted"
      data-testid="dm-post-preview"
      data-preview-kind={isSettled ? 'unavailable' : 'loading'}
      onClick={handleClick}
    >
      <div className="dm-post-preview-head">
        <div className="dm-post-preview-badges">
          <span className={`badge ${isReplyLink ? 'badge-neutral' : 'badge-rust'}`}>
            {isReplyLink ? 'REPLY' : 'FORUM POST'}
          </span>
        </div>
      </div>
      <div className="dm-post-preview-excerpt dm-post-preview-status">
        {isSettled
          ? 'Linked forum post could not be found on this relay.'
          : 'Loading forum post preview…'}
      </div>
      <div className="dm-post-preview-foot">
        <span className="dm-post-preview-cta">OPEN LINK →</span>
      </div>
    </a>
  );
};
