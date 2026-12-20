// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pubkeyToNpub } from '@scruple-talk/shared';

const ALICE_PK = 'a'.repeat(64);

const authState = {
  signer: null as unknown,
  mode: 'nip07' as 'nip07' | 'nip46' | null,
  pubkey: ALICE_PK as string | null,
  npub: pubkeyToNpub(ALICE_PK) as string | null,
  connecting: false,
  restoring: false,
  statusMessage: null as string | null,
  bunkerAuthUrl: null as string | null,
  error: null as string | null,
  nip07Detected: true,
  connectNip07: vi.fn(async () => false),
  connectBunker: vi.fn(async () => false),
  disconnect: vi.fn(async () => {}),
  clearError: vi.fn(),
};

const messagesState = {
  conversations: [],
  messagesByPeer: new Map(),
  loading: false,
  decrypting: false,
  nip44Supported: true,
  decryptError: null as string | null,
  unreadDmCountByPeer: new Map<string, number>(),
  totalUnreadDms: 2,
  sendDirectMessage: vi.fn(),
  markConversationRead: vi.fn(),
  setActivePeerPubkey: vi.fn(),
  retryDecrypt: vi.fn(),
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
  useMessages: () => messagesState,
}));

vi.mock('../src/state/NotificationsContext', () => ({
  useNotifications: () => ({
    notifications: [],
    unreadCount: 1,
    hasUnread: true,
    markRead: vi.fn(),
    markAllRead: vi.fn(),
  }),
}));

vi.mock('../src/state/useProfile', () => ({
  useProfile: () => ({ name: 'Alice Longdisplayname' }),
  useHydrateProfiles: () => {},
}));

import { Header } from '../src/components/Header';
import { PreferencesProvider } from '../src/state/PreferencesContext';
import { ThemeProvider } from '../src/state/ThemeContext';

describe('Mobile header responsiveness & horizontal overflow prevention', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    messagesState.totalUnreadDms = 2;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('prevents horizontal overflow on html/body and collapses header controls cleanly on mobile viewports', () => {
    const globalCss = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/global.css'),
      'utf8',
    );
    const forumCss = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/forum.css'),
      'utf8',
    );

    const htmlBlock = globalCss.match(/html\s*\{[^}]*\}/)?.[0] ?? '';
    expect(htmlBlock).toContain('overflow-x: clip');
    expect(htmlBlock).toContain('scroll-padding-top: calc(var(--header-h) + 1rem)');

    const appShellBlock = globalCss.match(/\.app-shell\s*\{[^}]*\}/)?.[0] ?? '';
    expect(appShellBlock).toContain('padding-top: var(--header-h)');

    const siteHeaderBlock = forumCss.match(/\.site-header\s*\{[^}]*\}/)?.[0] ?? '';
    expect(siteHeaderBlock).toContain('position: fixed;');
    expect(siteHeaderBlock).toContain('top: 0;');
    expect(siteHeaderBlock).toContain('left: 0;');
    expect(siteHeaderBlock).toContain('right: 0;');

    // Top-right header actions are frameless (no border or card box)
    for (const selector of [
      '.header-actions .btn-sm',
      '.profile-pill',
      '.profile-pill-unpaid',
      '.menu-toggle',
    ]) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const block = forumCss.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`))?.[0] ?? '';
      expect(block).toContain('border: none;');
      expect(block).toContain('background: transparent;');
    }

    // Mobile <= 680px collapses profile pill to 34px avatar-only, hides Aa toggle, compacts menu toggle
    expect(forumCss).toContain('@media (max-width: 680px)');
    expect(forumCss).toContain('.header-actions .prefs-control');
    expect(forumCss).toContain('.profile-pill-name,\n  .profile-pill-status-text');
    expect(forumCss).toContain('.menu-toggle-label');

    // Mobile <= 460px scales down "Scruple" wordmark to fit comfortably alongside compact actions
    expect(forumCss).toContain('@media (max-width: 460px)');
    expect(forumCss).toContain('font-size: 1.15rem;');

    // Ultra-narrow <= 340px falls back to medallion + TALK only when "Scruple" won't fit
    expect(forumCss).toContain('@media (max-width: 340px)');
    expect(forumCss).toContain('.brand-wordmark,\n  .brand-divider');

    // Mobile dropdowns stay inside viewport instead of using negative right offsets
    expect(forumCss).not.toContain('right: -48px');

    // Mobile post headers stack into two rows and profile headings wrap without squashing
    expect(forumCss).toContain('.post-header {\n    flex-direction: column;');
    expect(forumCss).toContain('.post-author-info {\n    width: 100%;');
    const profileH1 = forumCss.match(/\.profile-h1\s*\{[^}]*\}/)?.[0] ?? '';
    expect(profileH1).toContain('overflow-wrap: anywhere;');
  });

  it('renders accessible avatar trigger, menu badge indicator, and mutually exclusive drawer/profile dropdown', () => {
    act(() => {
      root.render(
        <ThemeProvider>
          <PreferencesProvider>
            <Header
              currentPath="/"
              onNavigate={() => {}}
              onOpenAuth={() => {}}
              onOpenPreferences={() => {}}
            />
          </PreferencesProvider>
        </ThemeProvider>,
      );
    });

    const profileBtn = container.querySelector('.profile-pill') as HTMLButtonElement;
    const menuBtn = container.querySelector('.menu-toggle') as HTMLButtonElement;

    expect(profileBtn).not.toBeNull();
    expect(profileBtn.getAttribute('aria-label')).toContain('Alice Longdisplayname');
    expect(menuBtn.querySelector('.menu-toggle-dot')).not.toBeNull();

    // Open mobile drawer -> unread dot hides while open
    act(() => {
      menuBtn.click();
    });
    expect(container.querySelector('.mobile-drawer')).not.toBeNull();
    expect(menuBtn.querySelector('.menu-toggle-dot')).toBeNull();

    // Opening profile dropdown closes mobile drawer
    act(() => {
      profileBtn.click();
    });
    expect(container.querySelector('.profile-dropdown')).not.toBeNull();
    expect(container.querySelector('.mobile-drawer')).toBeNull();

    // Opening mobile drawer closes profile dropdown, and Escape closes mobile drawer
    act(() => {
      menuBtn.click();
    });
    expect(container.querySelector('.mobile-drawer')).not.toBeNull();
    expect(container.querySelector('.profile-dropdown')).toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(container.querySelector('.mobile-drawer')).toBeNull();
  });
});
