import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmojiPicker } from '../src/components/EmojiPicker';
import {
  RECENT_EMOJIS_STORAGE_KEY,
  getUnicodeEmojiGroups,
  isDirectCustomEmojiInput,
  searchEmojiCatalog,
} from '../src/lib/emoji-catalog';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Full Unicode emoji catalog & EmojiPicker + toggle', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  it('indexes all 9 Unicode emoji groups (1,900+ emojis) with case-insensitive flag and alias search', () => {
    const groups = getUnicodeEmojiGroups();
    expect(groups.length).toBe(9);
    const total = groups.reduce((acc, g) => acc + g.entries.length, 0);
    expect(total).toBeGreaterThan(1900);

    // Case-insensitive search finds capitalized Flag names
    const italyHits = searchEmojiCatalog('ital', []);
    expect(italyHits.some((e) => e.emoji === '🇮🇹')).toBe(true);

    // Curated aliases work
    const spockHits = searchEmojiCatalog('spock', []);
    expect(spockHits.some((e) => e.emoji === '🖖')).toBe(true);
    const llapHits = searchEmojiCatalog('llap', []);
    expect(llapHits.some((e) => e.emoji === '🖖')).toBe(true);
    const italianHits = searchEmojiCatalog('italian', []);
    expect(italianHits.some((e) => e.emoji === '🤌')).toBe(true);
    expect(italianHits.some((e) => e.emoji === '🍝')).toBe(true);

    // Word-start matching avoids false mid-word matches while finding hyphenated words
    const eyesHits = searchEmojiCatalog('eyes', []);
    expect(eyesHits.some((e) => e.emoji === '😍')).toBe(true);

    // Direct custom emoji detection
    expect(isDirectCustomEmojiInput('🧑‍🚀')).toBe(true);
    expect(isDirectCustomEmojiInput('℈')).toBe(true);
    expect(isDirectCustomEmojiInput('plain text')).toBe(false);
  });

  it('places a + button at the right end of the search box that toggles the full 9-category Unicode picker', () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<EmojiPicker onSelect={onSelect} onClose={onClose} />);
      });

      const picker = container.querySelector('[data-testid="emoji-picker"]') as HTMLElement;
      expect(picker.dataset.catalogMode).toBe('curated');

      const searchRow = container.querySelector('.emoji-popover-search') as HTMLElement;
      const toggleBtn = container.querySelector(
        '[data-testid="emoji-catalog-toggle"]',
      ) as HTMLButtonElement;
      expect(toggleBtn).not.toBeNull();
      expect(searchRow.lastElementChild).toBe(toggleBtn);
      expect(toggleBtn.textContent?.trim()).toBe('+');
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');

      // Click + to open the full 9-category Unicode catalog
      act(() => {
        toggleBtn.click();
      });

      expect(picker.dataset.catalogMode).toBe('full');
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');

      const unicodeTabs = container.querySelectorAll('.emoji-unicode-tab');
      expect(unicodeTabs.length).toBe(9);

      // Switch to Flags tab (index 8) and pick Italy flag
      const flagsTab = container.querySelector(
        '[data-testid="emoji-unicode-tab-8"]',
      ) as HTMLButtonElement;
      act(() => {
        flagsTab.click();
      });

      const groupBar = container.querySelector('.emoji-group-bar');
      expect(groupBar?.textContent).toContain('Flags');

      const italyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.emoji-cell')).find(
        (btn) => btn.textContent === '🇮🇹',
      );
      expect(italyBtn).toBeDefined();

      act(() => {
        italyBtn!.click();
      });

      expect(onSelect).toHaveBeenCalledWith('🇮🇹');
      expect(onClose).toHaveBeenCalledTimes(1);

      // Persisted to recent custom emojis
      const saved = JSON.parse(window.localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY) ?? '[]');
      expect(saved).toContain('🇮🇹');
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it('searches across curated Scruple emojis and the full Unicode catalog and surfaces recent custom picks in Quick', () => {
    window.localStorage.setItem(RECENT_EMOJIS_STORAGE_KEY, JSON.stringify(['🖖', '👍']));
    const onSelect = vi.fn();
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<EmojiPicker onSelect={onSelect} />);
      });

      // Custom emoji 🖖 appears under RECENT CUSTOM in Quick tab (👍 is already in Quick)
      expect(container.textContent).toContain('RECENT CUSTOM');
      const quickCells = Array.from(container.querySelectorAll<HTMLButtonElement>('.emoji-cell'));
      expect(quickCells.some((btn) => btn.textContent === '🖖')).toBe(true);

      // Searching finds both curated ℈ and full-catalog entries like 🥑 without needing to click + first
      const searchInput = container.querySelector(
        '.emoji-popover-search input',
      ) as HTMLInputElement;

      act(() => {
        setInputValue(searchInput, 'avocado');
      });

      const avocadoBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.emoji-cell'),
      ).find((btn) => btn.textContent === '🥑');
      expect(avocadoBtn).toBeDefined();

      act(() => {
        setInputValue(searchInput, 'scruple');
      });

      const scrupleBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.emoji-cell'),
      ).find((btn) => btn.textContent === '℈');
      expect(scrupleBtn).toBeDefined();
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it('offers a direct Use Custom Emoji action when a raw emoji sequence is pasted that is not in the catalog', () => {
    const onSelect = vi.fn();
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<EmojiPicker onSelect={onSelect} />);
      });

      const searchInput = container.querySelector(
        '.emoji-popover-search input',
      ) as HTMLInputElement;

      // Skin-tone modified emoji not listed verbatim in the base Unicode catalog
      act(() => {
        setInputValue(searchInput, '👍🏽');
      });

      const customUseBtn = container.querySelector(
        '[data-testid="emoji-custom-use"]',
      ) as HTMLButtonElement;
      expect(customUseBtn).not.toBeNull();

      act(() => {
        customUseBtn.click();
      });

      expect(onSelect).toHaveBeenCalledWith('👍🏽');
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });
});
