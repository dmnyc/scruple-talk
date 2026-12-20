import fs from 'node:fs';
import path from 'node:path';
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pubkeyToNpub } from '@scruple-talk/shared';

const authState = {
  signer: null as unknown,
  mode: null as 'nip07' | 'nip46' | null,
  pubkey: null as string | null,
  npub: null as string | null,
  connecting: false,
  restoring: false,
  statusMessage: null as string | null,
  bunkerAuthUrl: null as string | null,
  error: null as string | null,
  nip07Detected: false,
  connectNip07: vi.fn(async () => false),
  connectBunker: vi.fn(async () => false),
  disconnect: vi.fn(async () => {}),
  clearError: vi.fn(),
};

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => authState,
}));

vi.mock('../src/state/RelayContext', () => ({
  useRelay: () => ({
    connectionState: 'connected' as const,
    relayUrl: 'ws://localhost:3001',
    restrictedReason: null,
    lastError: null,
    lastNotice: null,
    isWhitelistedConnected: true,
    isRestricted: false,
    retryAccess: vi.fn(),
    reconnect: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    publishEvent: vi.fn(),
    publishSignedEvent: vi.fn(),
  }),
}));

vi.mock('../src/state/MessagesContext', () => ({
  useMessages: () => ({
    conversations: [],
    messagesByPeer: new Map(),
    loading: false,
    decrypting: false,
    nip44Supported: true,
    decryptError: null,
    unreadDmCountByPeer: new Map(),
    totalUnreadDms: 0,
    sendDirectMessage: vi.fn(),
    markConversationRead: vi.fn(),
    setActivePeerPubkey: vi.fn(),
    retryDecrypt: vi.fn(),
  }),
}));

vi.mock('../src/state/NotificationsContext', () => ({
  useNotifications: () => ({
    notifications: [],
    unreadCount: 0,
    hasUnread: false,
    markRead: vi.fn(),
    markAllRead: vi.fn(),
  }),
}));

vi.mock('../src/state/useProfile', () => ({
  useProfile: () => null,
  useHydrateProfiles: () => {},
}));

import { Header } from '../src/components/Header';
import { PreferencesModal } from '../src/components/PreferencesModal';
import {
  BODY_FONT_STORAGE_KEY,
  FONT_SIZE_STORAGE_KEY,
  PreferencesProvider,
  parseBodyFontChoice,
  parseFontSizePreset,
} from '../src/state/PreferencesContext';
import { ThemeProvider } from '../src/state/ThemeContext';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Rgb = [number, number, number];

function parseColor(value: string, backdrop?: Rgb): Rgb {
  const trimmed = value.trim();
  const hexMatch = trimmed.match(/^#([0-9a-f]{6})$/i);
  if (hexMatch) {
    const hex = hexMatch[1];
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  const rgbaMatch = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i,
  );
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1]);
    const g = Number(rgbaMatch[2]);
    const b = Number(rgbaMatch[3]);
    const a = rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1;
    if (a >= 1) return [r, g, b];
    if (!backdrop) throw new Error(`Backdrop required to blend ${trimmed}`);
    return [
      r * a + backdrop[0] * (1 - a),
      g * a + backdrop[1] * (1 - a),
      b * a + backdrop[2] * (1 - a),
    ];
  }
  throw new Error(`Unsupported color token value: ${value}`);
}

function relativeLuminance([r, g, b]: Rgb): number {
  const toLinear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCssVars(block: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[match[1]] = match[2].trim();
  }
  return vars;
}

const TestHarness: React.FC = () => {
  const [open, setOpen] = useState(false);
  return (
    <ThemeProvider>
      <PreferencesProvider>
        <Header
          currentPath="/"
          onNavigate={() => {}}
          onOpenAuth={() => {}}
          onOpenPreferences={() => setOpen(true)}
        />
        <PreferencesModal open={open} onClose={() => setOpen(false)} />
      </PreferencesProvider>
    </ThemeProvider>
  );
};

describe('Reading preferences & font size controls', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    authState.pubkey = null;
    authState.npub = null;
    authState.mode = null;

    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.fontSize;
    delete document.documentElement.dataset.bodyFont;
    document.documentElement.style.removeProperty('--reading-scale');

    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  it('parses font size presets and body font choices safely', () => {
    expect(parseFontSizePreset('sm')).toBe('sm');
    expect(parseFontSizePreset('default')).toBe('md');
    expect(parseFontSizePreset('lg')).toBe('lg');
    expect(parseFontSizePreset('XL')).toBe('xl');
    expect(parseFontSizePreset('2xl')).toBe('xxl');
    expect(parseFontSizePreset('giant')).toBeNull();

    expect(parseBodyFontChoice('accessible')).toBe('accessible');
    expect(parseBodyFontChoice('atkinson')).toBe('accessible');
    expect(parseBodyFontChoice('serif')).toBe('serif');
    expect(parseBodyFontChoice('comic')).toBeNull();
  });

  it('adjusts reading font size via presets and A-/A+ buttons, persists to localStorage, and resets cleanly', () => {
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<TestHarness />);
      });

      // Defaults applied on mount
      expect(document.documentElement.dataset.fontSize).toBe('md');
      expect(document.documentElement.style.getPropertyValue('--reading-scale')).toBe('1');
      expect(document.documentElement.dataset.bodyFont).toBe('accessible');

      // Open preferences from the header button (available even while signed out)
      const headerTrigger = container.querySelector(
        '[data-testid="prefs-toggle"]',
      ) as HTMLButtonElement;
      expect(headerTrigger).not.toBeNull();

      act(() => {
        headerTrigger.click();
      });

      const modal = container.querySelector('[data-testid="preferences-modal"]');
      expect(modal).not.toBeNull();

      const increaseBtn = container.querySelector(
        '[data-testid="prefs-font-increase"]',
      ) as HTMLButtonElement;
      const decreaseBtn = container.querySelector(
        '[data-testid="prefs-font-decrease"]',
      ) as HTMLButtonElement;
      const readout = container.querySelector('[data-testid="prefs-size-readout"]') as HTMLElement;

      expect(readout.textContent).toContain('100%');

      // Increase from md (100%) -> lg (115%)
      act(() => {
        increaseBtn.click();
      });
      expect(document.documentElement.dataset.fontSize).toBe('lg');
      expect(document.documentElement.style.getPropertyValue('--reading-scale')).toBe('1.15');
      expect(window.localStorage.getItem(FONT_SIZE_STORAGE_KEY)).toBe('lg');
      expect(readout.textContent).toContain('115%');

      // Jump directly to xxl (145%) and verify A+ disables at upper bound
      const xxlBtn = container.querySelector('[data-testid="prefs-size-xxl"]') as HTMLButtonElement;
      act(() => {
        xxlBtn.click();
      });
      expect(document.documentElement.dataset.fontSize).toBe('xxl');
      expect(document.documentElement.style.getPropertyValue('--reading-scale')).toBe('1.45');
      expect(increaseBtn.disabled).toBe(true);
      expect(decreaseBtn.disabled).toBe(false);

      // Switch reading typeface to serif and persist
      const serifBtn = container.querySelector(
        '[data-testid="prefs-font-serif"]',
      ) as HTMLButtonElement;
      act(() => {
        serifBtn.click();
      });
      expect(document.documentElement.dataset.bodyFont).toBe('serif');
      expect(window.localStorage.getItem(BODY_FONT_STORAGE_KEY)).toBe('serif');

      // Reset restores accessible default & 100% scale
      const resetBtn = container.querySelector('[data-testid="prefs-reset"]') as HTMLButtonElement;
      expect(resetBtn.disabled).toBe(false);
      act(() => {
        resetBtn.click();
      });
      expect(document.documentElement.dataset.fontSize).toBe('md');
      expect(document.documentElement.style.getPropertyValue('--reading-scale')).toBe('1');
      expect(document.documentElement.dataset.bodyFont).toBe('accessible');
      expect(resetBtn.disabled).toBe(true);

      // Escape closes modal
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      expect(container.querySelector('[data-testid="preferences-modal"]')).toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it('restores saved font size and typeface on mount and exposes Preferences inside signed-in profile dropdown', () => {
    window.localStorage.setItem(FONT_SIZE_STORAGE_KEY, 'xl');
    window.localStorage.setItem(BODY_FONT_STORAGE_KEY, 'accessible');

    const pk = 'b'.repeat(64);
    authState.pubkey = pk;
    authState.npub = pubkeyToNpub(pk);
    authState.mode = 'nip07';

    const root = createRoot(container);
    try {
      act(() => {
        root.render(<TestHarness />);
      });

      expect(document.documentElement.dataset.fontSize).toBe('xl');
      expect(document.documentElement.style.getPropertyValue('--reading-scale')).toBe('1.3');

      const profilePill = container.querySelector('.profile-pill') as HTMLButtonElement;
      act(() => {
        profilePill.click();
      });

      const dropdownPrefs = container.querySelector(
        '[data-testid="dropdown-prefs-open"]',
      ) as HTMLButtonElement;
      expect(dropdownPrefs).not.toBeNull();
      expect(dropdownPrefs.textContent).toContain('130%');

      act(() => {
        dropdownPrefs.click();
      });

      expect(container.querySelector('[data-testid="preferences-modal"]')).not.toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });
});

describe('WCAG 2.1 contrast & readable body typography tokens', () => {
  const stylesDir = path.resolve(__dirname, '../src/styles');
  const tokensCss = fs.readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8');
  const forumCss = fs.readFileSync(path.join(stylesDir, 'forum.css'), 'utf8');
  const messagesCss = fs.readFileSync(path.join(stylesDir, 'messages.css'), 'utf8');

  const lightMatch = tokensCss.match(/:root,\s*\[data-theme='light'\]\s*\{([\s\S]*?)\n\}/);
  const darkMatch = tokensCss.match(/\[data-theme='dark'\]\s*\{([\s\S]*?)\n\}/);

  it('passes WCAG AAA (>= 7:1) for post/DM body inks and WCAG AA (>= 4.5:1) for all muted, badge, and accent inks in Light and Dark themes', () => {
    expect(lightMatch).not.toBeNull();
    expect(darkMatch).not.toBeNull();

    const light = extractCssVars(lightMatch![1]);
    const dark = extractCssVars(darkMatch![1]);

    for (const [label, palette] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      const paper = parseColor(palette['--paper']);
      const paperHi = parseColor(palette['--paper-hi']);
      const paperLo = parseColor(palette['--paper-lo']);
      const hover = parseColor(palette['--surface-hover']);
      const dmOut = parseColor(palette['--rust-soft'], paper);
      const rustBadge = parseColor(palette['--rust-badge'], paperHi);
      const oliveSoft = parseColor(palette['--olive-soft'], paperHi);
      const goldSoft = parseColor(palette['--gold-soft'], paperHi);

      const ink = parseColor(palette['--ink']);
      const ink2 = parseColor(palette['--ink-2']);
      const muted = parseColor(palette['--muted']);
      const rust = parseColor(palette['--rust']);
      const rustDeep = parseColor(palette['--rust-deep']);
      const olive = parseColor(palette['--olive']);
      const gold = parseColor(palette['--gold']);
      const onAccent = parseColor(palette['--on-accent']);
      const btnBg = parseColor(palette['--btn-bg']);
      const btnFg = parseColor(palette['--btn-fg']);
      const footerBg = parseColor(palette['--footer-bg']);
      const footerMuted = parseColor(palette['--footer-muted'], footerBg);

      // WCAG AAA (>= 7:1) for primary and secondary reading copy (posts & DMs)
      expect(contrastRatio(ink, paperHi), `${label} --ink on --paper-hi`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(ink, dmOut), `${label} --ink on .dm-bubble--out`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(ink2, paperHi), `${label} --ink-2 on --paper-hi`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(ink2, paper), `${label} --ink-2 on --paper`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(ink2, paperLo), `${label} --ink-2 on --paper-lo`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(ink2, hover), `${label} --ink-2 on --surface-hover`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(ink2, dmOut), `${label} --ink-2 on .dm-bubble--out`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(rustDeep, dmOut), `${label} --rust-deep on .dm-bubble--out`).toBeGreaterThanOrEqual(7);

      // WCAG AA (>= 4.5:1) for muted metadata, accents, badges, and buttons
      expect(contrastRatio(muted, paperHi), `${label} --muted on --paper-hi`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(muted, paper), `${label} --muted on --paper`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(muted, paperLo), `${label} --muted on --paper-lo`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(muted, dmOut), `${label} --muted on .dm-bubble--out`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(rust, paperHi), `${label} --rust on --paper-hi`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(rust, rustBadge), `${label} --rust on --rust-badge`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(onAccent, rust), `${label} --on-accent on --rust`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(olive, paperHi), `${label} --olive on --paper-hi`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(olive, oliveSoft), `${label} --olive on --olive-soft`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(onAccent, olive), `${label} --on-accent on --olive`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(gold, paperHi), `${label} --gold on --paper-hi`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(gold, paperLo), `${label} --gold on --paper-lo`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(gold, goldSoft), `${label} --gold on --gold-soft`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(btnFg, btnBg), `${label} --btn-fg on --btn-bg`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(footerMuted, footerBg), `${label} --footer-muted on --footer-bg`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps Instrument Serif for titles while routing post body and DM reading text through Atkinson Hyperlegible and --reading-scale', () => {
    const light = extractCssVars(lightMatch![1]);
    expect(light['--display']).toContain("'Instrument Serif'");
    expect(light['--body-accessible']).toContain("'Atkinson Hyperlegible Next Variable'");
    expect(light['--body']).toBe('var(--body-accessible)');

    expect(forumCss).toMatch(/\.doc\s*\{[^}]*font-family:\s*var\(--body\);/s);
    expect(forumCss).toMatch(/\.doc\s*\{[^}]*var\(--reading-scale,\s*1\)/s);
    expect(messagesCss).toMatch(/\.dm-bubble-content\s+\.doc\s*\{[^}]*font-family:\s*var\(--body\);/s);
    expect(messagesCss).toMatch(/\.dm-bubble-content\s+\.doc\s*\{[^}]*var\(--reading-scale,\s*1\)/s);
    expect(messagesCss).toMatch(/\.dm-composer-textarea\s*\{[^}]*font-family:\s*var\(--body\);/s);
    expect(messagesCss).toMatch(/\.dm-composer-textarea\s*\{[^}]*var\(--reading-scale,\s*1\)/s);
  });
});
