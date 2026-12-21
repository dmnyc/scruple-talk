import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  type CuratedEmojiEntry,
  getEmojiName,
  getUnicodeEmojiGroups,
  isDirectCustomEmojiInput,
  loadRecentEmojis,
  recordRecentEmoji,
  searchEmojiCatalog,
} from '../lib/emoji-catalog';

const CURATED_CATEGORIES: Record<string, readonly CuratedEmojiEntry[]> = {
  Quick: [
    { emoji: '👍', keywords: 'thumbs up like approve yes' },
    { emoji: '🔥', keywords: 'fire lit hot' },
    { emoji: '℈', keywords: 'scruple xsl coin grain apothecary' },
    { emoji: '🪙', keywords: 'coin money gold scruple' },
    { emoji: '⚡', keywords: 'zap lightning fast energy' },
    { emoji: '❤️', keywords: 'heart love' },
    { emoji: '👀', keywords: 'eyes look watch' },
    { emoji: '🎉', keywords: 'party celebrate tada' },
    { emoji: '🫡', keywords: 'salute respect' },
    { emoji: '🧠', keywords: 'brain smart think' },
    { emoji: '⛏️', keywords: 'pickaxe mine mining randomx' },
    { emoji: '🔐', keywords: 'lock key crypto post quantum' },
    { emoji: '✅', keywords: 'check verified ok' },
    { emoji: '🙏', keywords: 'thanks pray please' },
  ],
  Finance: [
    { emoji: '℈', keywords: 'scruple symbol xsl' },
    { emoji: '🪙', keywords: 'coin' },
    { emoji: '⚖️', keywords: 'scales balance weight grain' },
    { emoji: '🏛️', keywords: 'bank vault treasury' },
    { emoji: '📜', keywords: 'scroll ledger spec whitepaper' },
    { emoji: '⛏️', keywords: 'mining pow' },
    { emoji: '💎', keywords: 'gem diamond hold' },
    { emoji: '📈', keywords: 'chart up' },
    { emoji: '📉', keywords: 'chart down' },
    { emoji: '🧮', keywords: 'abacus math count' },
    { emoji: '🔑', keywords: 'key private' },
    { emoji: '🛡️', keywords: 'shield security' },
    { emoji: '⚙️', keywords: 'gear node protocol' },
    { emoji: '🧱', keywords: 'brick block chain' },
  ],
  Faces: [
    { emoji: '😀', keywords: 'smile grin happy' },
    { emoji: '😂', keywords: 'laugh lol tears' },
    { emoji: '😊', keywords: 'blush warm' },
    { emoji: '🤔', keywords: 'thinking hmm' },
    { emoji: '🧐', keywords: 'monocle inspect verify' },
    { emoji: '😎', keywords: 'cool sunglasses' },
    { emoji: '🤯', keywords: 'mind blown' },
    { emoji: '😮', keywords: 'surprised wow' },
    { emoji: '😅', keywords: 'sweat relief' },
    { emoji: '🙌', keywords: 'hands hooray' },
    { emoji: '👏', keywords: 'clap applause' },
    { emoji: '🤝', keywords: 'handshake agree deal' },
    { emoji: '👎', keywords: 'thumbs down no' },
    { emoji: '🤷', keywords: 'shrug dunno' },
  ],
  Symbols: [
    { emoji: '✨', keywords: 'sparkles magic' },
    { emoji: '🚀', keywords: 'rocket launch' },
    { emoji: '🎯', keywords: 'target bullseye exact' },
    { emoji: '📌', keywords: 'pin note' },
    { emoji: '🧭', keywords: 'compass direction' },
    { emoji: '🧪', keywords: 'test lab experiment' },
    { emoji: '🐛', keywords: 'bug issue' },
    { emoji: '🛠️', keywords: 'tools build fix' },
    { emoji: '📡', keywords: 'relay nostr broadcast' },
    { emoji: '🌐', keywords: 'globe network' },
    { emoji: '⏱️', keywords: 'stopwatch fast mempool' },
    { emoji: '🔔', keywords: 'bell alert' },
    { emoji: '💡', keywords: 'idea bulb' },
    { emoji: '☕', keywords: 'coffee break' },
  ],
};

const CURATED_TAB_KEYS = Object.keys(CURATED_CATEGORIES);
const ALL_CURATED_ITEMS: readonly CuratedEmojiEntry[] = Object.values(CURATED_CATEGORIES).flat();
const QUICK_EMOJI_SET = new Set(CURATED_CATEGORIES.Quick.map((item) => item.emoji));
const VIEWPORT_EDGE_MARGIN_PX = 12;

interface EmojiPickerProps {
  onSelect: (emoji: string) => void;
  onClose?: () => void;
}

export const EmojiPicker: React.FC<EmojiPickerProps> = ({ onSelect, onClose }) => {
  const [activeCuratedTab, setActiveCuratedTab] = useState<string>(CURATED_TAB_KEYS[0]);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [activeUnicodeGroupIdx, setActiveUnicodeGroupIdx] = useState(0);
  const [query, setQuery] = useState('');
  const [recentEmojis, setRecentEmojis] = useState<string[]>(() => loadRecentEmojis());
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useLayoutEffect(() => {
    const clampToViewport = () => {
      const el = popoverRef.current;
      if (!el || typeof window === 'undefined') return;
      el.style.setProperty('--emoji-shift-x', '0px');
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || window.innerWidth <= 0) return;

      let shiftX = 0;
      const maxRight = window.innerWidth - VIEWPORT_EDGE_MARGIN_PX;
      if (rect.right > maxRight) {
        shiftX -= rect.right - maxRight;
      }
      if (rect.left + shiftX < VIEWPORT_EDGE_MARGIN_PX) {
        shiftX += VIEWPORT_EDGE_MARGIN_PX - (rect.left + shiftX);
      }
      if (shiftX !== 0) {
        el.style.setProperty('--emoji-shift-x', `${Math.round(shiftX)}px`);
      }
    };

    clampToViewport();
    window.addEventListener('resize', clampToViewport);
    return () => {
      window.removeEventListener('resize', clampToViewport);
    };
  }, [catalogOpen]);

  const unicodeGroups = useMemo(
    () => (catalogOpen ? getUnicodeEmojiGroups() : null),
    [catalogOpen],
  );

  const trimmedQuery = query.trim();

  const searchResults = useMemo(() => {
    if (!trimmedQuery) return [];
    return searchEmojiCatalog(trimmedQuery, ALL_CURATED_ITEMS);
  }, [trimmedQuery]);

  // Custom/recent emojis picked from the full catalog that aren't already in Quick
  const recentCustom = useMemo(
    () => recentEmojis.filter((emoji) => !QUICK_EMOJI_SET.has(emoji)),
    [recentEmojis],
  );

  const handlePick = (emoji: string) => {
    setRecentEmojis(recordRecentEmoji(emoji));
    onSelect(emoji);
    onClose?.();
  };

  const handleToggleCatalog = () => {
    setCatalogOpen((prev) => !prev);
    setQuery('');
    if (gridRef.current) gridRef.current.scrollTop = 0;
    inputRef.current?.focus();
  };

  const handleSelectUnicodeGroup = (idx: number) => {
    setActiveUnicodeGroupIdx(idx);
    setQuery('');
    if (gridRef.current) gridRef.current.scrollTop = 0;
  };

  const activeUnicodeGroup = unicodeGroups?.[activeUnicodeGroupIdx] ?? null;
  const directCustomGlyph =
    trimmedQuery &&
    isDirectCustomEmojiInput(trimmedQuery) &&
    !searchResults.some((item) => item.emoji === trimmedQuery)
      ? trimmedQuery
      : null;

  return (
    <div
      ref={popoverRef}
      className={`emoji-popover ${catalogOpen ? 'emoji-popover--catalog' : ''}`}
      role="dialog"
      aria-label="Emoji picker"
      data-testid="emoji-picker"
      data-catalog-mode={catalogOpen ? 'full' : 'curated'}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose?.();
        }
      }}
    >
      <div className="emoji-popover-search">
        <input
          ref={inputRef}
          type="search"
          className="input input-mono"
          placeholder={
            catalogOpen ? 'Search all 1,900+ emoji…' : 'Search emoji (scruple, fire, flag…)'
          }
          aria-label="Search emoji"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
        <button
          type="button"
          className={`emoji-catalog-toggle-btn ${catalogOpen ? 'active' : ''}`}
          data-testid="emoji-catalog-toggle"
          aria-pressed={catalogOpen}
          aria-label={catalogOpen ? 'Back to curated emoji' : 'Browse full emoji picker'}
          title={catalogOpen ? 'Back to curated emoji' : 'Browse full emoji picker'}
          onClick={handleToggleCatalog}
        >
          +
        </button>
      </div>

      {!trimmedQuery && !catalogOpen && (
        <div className="emoji-cat-tabs" role="tablist" aria-label="Curated emoji categories">
          {CURATED_TAB_KEYS.map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={activeCuratedTab === tab}
              className={`emoji-cat-tab ${activeCuratedTab === tab ? 'active' : ''}`}
              onClick={() => setActiveCuratedTab(tab)}
            >
              {tab}
            </button>
          ))}
        </div>
      )}

      {!trimmedQuery && catalogOpen && unicodeGroups && (
        <>
          <div className="emoji-unicode-tabs" role="tablist" aria-label="Unicode emoji categories">
            {unicodeGroups.map((group, idx) => (
              <button
                key={group.group}
                type="button"
                role="tab"
                aria-selected={activeUnicodeGroupIdx === idx}
                aria-label={group.group}
                title={group.group}
                className={`emoji-unicode-tab ${activeUnicodeGroupIdx === idx ? 'active' : ''}`}
                data-testid={`emoji-unicode-tab-${idx}`}
                onClick={() => handleSelectUnicodeGroup(idx)}
              >
                {group.icon}
              </button>
            ))}
          </div>
          {activeUnicodeGroup && (
            <div className="emoji-group-bar">
              <span>{activeUnicodeGroup.group}</span>
              <span>{activeUnicodeGroup.entries.length}</span>
            </div>
          )}
        </>
      )}

      <div
        ref={gridRef}
        className={`emoji-grid ${catalogOpen || trimmedQuery ? 'emoji-grid--dense' : ''}`}
      >
        {trimmedQuery ? (
          <>
            {directCustomGlyph && (
              <button
                type="button"
                className="emoji-custom-use-btn"
                data-testid="emoji-custom-use"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handlePick(directCustomGlyph)}
              >
                <span>USE CUSTOM EMOJI</span>
                <span className="emoji-custom-use-glyph">{directCustomGlyph}</span>
              </button>
            )}
            {searchResults.length === 0 && !directCustomGlyph ? (
              <div className="emoji-empty-msg">No matching emoji</div>
            ) : (
              searchResults.map((item) => (
                <button
                  key={item.emoji}
                  type="button"
                  className="emoji-cell"
                  title={item.name}
                  aria-label={item.name}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handlePick(item.emoji)}
                >
                  {item.emoji}
                </button>
              ))
            )}
          </>
        ) : catalogOpen && activeUnicodeGroup ? (
          activeUnicodeGroup.entries.map((entry) => (
            <button
              key={entry.emoji}
              type="button"
              className="emoji-cell"
              title={entry.name}
              aria-label={entry.name}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handlePick(entry.emoji)}
            >
              {entry.emoji}
            </button>
          ))
        ) : (
          <>
            {activeCuratedTab === 'Quick' && recentCustom.length > 0 && (
              <>
                <div className="emoji-section-label">RECENT CUSTOM</div>
                {recentCustom.map((emoji) => {
                  const label = getEmojiName(emoji) ?? emoji;
                  return (
                    <button
                      key={`recent-${emoji}`}
                      type="button"
                      className="emoji-cell"
                      title={label}
                      aria-label={label}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handlePick(emoji)}
                    >
                      {emoji}
                    </button>
                  );
                })}
                <div className="emoji-section-label">QUICK PICKS</div>
              </>
            )}
            {(CURATED_CATEGORIES[activeCuratedTab] ?? []).map((item) => (
              <button
                key={item.emoji}
                type="button"
                className="emoji-cell"
                title={item.keywords}
                aria-label={getEmojiName(item.emoji) ?? item.keywords}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handlePick(item.emoji)}
              >
                {item.emoji}
              </button>
            ))}
          </>
        )}
      </div>
    </div>
  );
};
