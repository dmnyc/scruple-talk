import { UNICODE_EMOJI_DATA } from './emoji-data';

export interface IndexedEmojiEntry {
  emoji: string;
  name: string;
  haystack: string;
}

export interface IndexedEmojiGroup {
  group: string;
  icon: string;
  entries: readonly IndexedEmojiEntry[];
}

export interface CuratedEmojiEntry {
  emoji: string;
  keywords: string;
}

export const EMOJI_SEARCH_MAX = 120;
export const RECENT_EMOJIS_STORAGE_KEY = 'scruple-talk-recent-emojis';
export const MAX_RECENT_EMOJIS = 14;

/**
 * Curated search associations beyond CLDR annotations (e.g., pop-culture terms
 * and cultural associations that standard Unicode datasets do not carry).
 */
const EMOJI_ALIASES: Record<string, readonly string[]> = {
  spock: ['🖖'],
  llap: ['🖖'],
  italian: ['🇮🇹', '🍕', '🍝', '🤌'],
  scruple: ['℈', '🪙', '⚖️'],
  xsl: ['℈', '🪙'],
  randomx: ['⛏️'],
  nostr: ['📡', '🟣', '⚡'],
};

/**
 * Normalize an emoji search query: trim, lowercase, and flatten punctuation to
 * single spaces in a Unicode-aware way (preserving letters like å / ô).
 */
export function normalizeEmojiQuery(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function buildHaystack(text: string): string {
  return ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
}

/**
 * Word-start matcher: matches each query token at a word boundary in the
 * pre-normalized haystack (e.g., "ital" matches " flag italy ", "eyes" matches
 * " smiling face with heart eyes ", without false mid-word hits).
 */
export function matchesEmojiQuery(haystack: string, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const tokens = normalizedQuery.split(' ');
  for (const token of tokens) {
    if (token && !haystack.includes(` ${token}`)) {
      return false;
    }
  }
  return true;
}

let cachedGroups: readonly IndexedEmojiGroup[] | null = null;
let cachedNameByEmoji: ReadonlyMap<string, string> | null = null;

/**
 * Build and cache the full 9-group Unicode emoji index (1,914 entries).
 * All names, CLDR keywords, and curated aliases are lowercased and normalized
 * once so search is instant and case-insensitive across all groups (including Flags).
 */
export function getUnicodeEmojiGroups(): readonly IndexedEmojiGroup[] {
  if (cachedGroups) return cachedGroups;

  const extraByEmoji = new Map<string, string>();
  for (const [term, glyphs] of Object.entries(EMOJI_ALIASES)) {
    for (const glyph of glyphs) {
      const prev = extraByEmoji.get(glyph) ?? '';
      extraByEmoji.set(glyph, prev ? `${prev} ${term}` : term);
    }
  }

  const nameMap = new Map<string, string>();
  cachedGroups = UNICODE_EMOJI_DATA.map(([group, rows]) => {
    const entries: IndexedEmojiEntry[] = rows.map(([emoji, name, keywords]) => {
      if (!nameMap.has(emoji)) nameMap.set(emoji, name);
      const extra = extraByEmoji.get(emoji) ?? '';
      const combined = `${name} ${keywords ?? ''} ${extra}`;
      return {
        emoji,
        name,
        haystack: buildHaystack(combined),
      };
    });
    return {
      group,
      icon: entries[0]?.emoji ?? '•',
      entries,
    };
  });
  cachedNameByEmoji = nameMap;
  return cachedGroups;
}

export function getEmojiName(emoji: string): string | undefined {
  if (!cachedNameByEmoji) getUnicodeEmojiGroups();
  return cachedNameByEmoji?.get(emoji);
}

/**
 * Search curated Scruple Talk entries first, followed by the full 1,914-emoji
 * Unicode catalog. Deduplicates by glyph and caps results at `maxResults`.
 */
export function searchEmojiCatalog(
  rawQuery: string,
  curatedEntries: readonly CuratedEmojiEntry[],
  maxResults = EMOJI_SEARCH_MAX,
): IndexedEmojiEntry[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];

  const normalized = normalizeEmojiQuery(trimmed);
  const seen = new Set<string>();
  const results: IndexedEmojiEntry[] = [];

  // 1. Curated entries (e.g., ℈ scruple)
  for (const item of curatedEntries) {
    if (seen.has(item.emoji)) continue;
    const haystack = buildHaystack(item.keywords);
    const matches =
      item.emoji.includes(trimmed) ||
      (normalized.length > 0 && matchesEmojiQuery(haystack, normalized));
    if (matches) {
      seen.add(item.emoji);
      results.push({
        emoji: item.emoji,
        name: getEmojiName(item.emoji) ?? item.keywords,
        haystack,
      });
      if (results.length >= maxResults) return results;
    }
  }

  // 2. Full 9-group Unicode emoji catalog
  for (const group of getUnicodeEmojiGroups()) {
    for (const entry of group.entries) {
      if (seen.has(entry.emoji)) continue;
      const matches =
        entry.emoji.includes(trimmed) ||
        (normalized.length > 0 && matchesEmojiQuery(entry.haystack, normalized));
      if (matches) {
        seen.add(entry.emoji);
        results.push(entry);
        if (results.length >= maxResults) return results;
      }
    }
  }

  return results;
}

/**
 * True when the user pasted or typed a non-ASCII symbol / emoji sequence directly
 * into the search box so they can still select it even if it isn't in the catalog.
 */
export function isDirectCustomEmojiInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (trimmed.length > 24) return false;
  return /\p{Extended_Pictographic}|[\u2100-\u27BF]/u.test(trimmed);
}

export function loadRecentEmojis(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, MAX_RECENT_EMOJIS);
  } catch {
    return [];
  }
}

export function recordRecentEmoji(emoji: string): string[] {
  const clean = emoji.trim();
  if (!clean) return loadRecentEmojis();
  const next = [clean, ...loadRecentEmojis().filter((e) => e !== clean)].slice(
    0,
    MAX_RECENT_EMOJIS,
  );
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(RECENT_EMOJIS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore restricted storage errors.
    }
  }
  return next;
}
