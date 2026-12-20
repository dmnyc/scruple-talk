import React, { act } from 'react';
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
import { ThemeToggle } from '../src/components/ThemeToggle';
import {
  THEME_INFO,
  THEME_STORAGE_KEY,
  ThemeProvider,
  parseThemeMode,
} from '../src/state/ThemeContext';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockMatchMedia(reducedMotion: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe('Light/Dark theme system and animated radial wipe toggle', () => {
  let container: HTMLDivElement;
  let themeColorMeta: HTMLMetaElement;
  let originalStartViewTransition: unknown;

  beforeEach(() => {
    authState.pubkey = null;
    authState.npub = null;
    authState.mode = null;

    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.themeWipe;
    document.documentElement.style.removeProperty('--theme-wipe-origin');
    document.documentElement.style.removeProperty('--theme-wipe-radius');
    window.history.replaceState(null, '', '/');

    themeColorMeta = document.createElement('meta');
    themeColorMeta.name = 'theme-color';
    themeColorMeta.content = '#f3efe4';
    document.head.appendChild(themeColorMeta);

    container = document.createElement('div');
    document.body.appendChild(container);

    originalStartViewTransition = (document as unknown as Record<string, unknown>)
      .startViewTransition;
    delete (document as unknown as Record<string, unknown>).startViewTransition;
    mockMatchMedia(false);
  });

  afterEach(() => {
    container.remove();
    themeColorMeta.remove();
    if (originalStartViewTransition !== undefined) {
      (document as unknown as Record<string, unknown>).startViewTransition =
        originalStartViewTransition;
    } else {
      delete (document as unknown as Record<string, unknown>).startViewTransition;
    }
    vi.restoreAllMocks();
  });

  it('parses Light and Dark theme names and legacy aliases', () => {
    expect(parseThemeMode('light')).toBe('light');
    expect(parseThemeMode('vellum')).toBe('light');
    expect(parseThemeMode('dark')).toBe('dark');
    expect(parseThemeMode('pitch')).toBe('dark');
    expect(parseThemeMode('blackout')).toBe('dark');
    expect(parseThemeMode('umber')).toBeNull();
    expect(parseThemeMode('unknown')).toBeNull();
    expect(parseThemeMode(null)).toBeNull();
  });

  it('toggles Light <-> Dark and persists choice', () => {
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <ThemeProvider>
            <ThemeToggle />
          </ThemeProvider>,
        );
      });

      const button = container.querySelector('[data-testid="theme-toggle"]') as HTMLButtonElement;
      const tip = container.querySelector('.theme-toggle-tip') as HTMLSpanElement;
      expect(button).not.toBeNull();
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(themeColorMeta.content).toBe(THEME_INFO.light.themeColor);
      expect(button.getAttribute('aria-label')).toBe('Switch to Dark');
      expect(tip.textContent).toBe('Dark');

      // 1st click: light -> dark
      act(() => {
        button.click();
      });
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(themeColorMeta.content).toBe('#050404');
      expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
      expect(button.getAttribute('aria-label')).toBe('Switch to Light');
      expect(tip.textContent).toBe('Light');

      // 2nd click: dark -> light
      act(() => {
        button.click();
      });
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(themeColorMeta.content).toBe('#f3efe4');
      expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
      expect(button.getAttribute('aria-label')).toBe('Switch to Dark');
      expect(tip.textContent).toBe('Dark');
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it('restores stored dark (and legacy pitch) theme on mount', () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'pitch');
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <ThemeProvider>
            <ThemeToggle />
          </ThemeProvider>,
        );
      });

      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(themeColorMeta.content).toBe('#050404');
      const button = container.querySelector('[data-testid="theme-toggle"]') as HTMLButtonElement;
      expect(button.dataset.themeCurrent).toBe('dark');
      expect(button.getAttribute('aria-label')).toBe('Switch to Light');
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it('places ThemeToggle on the right edge of Header and includes theme toggle inside user dropdown', () => {
    const pk = 'a'.repeat(64);
    authState.pubkey = pk;
    authState.npub = pubkeyToNpub(pk);
    authState.mode = 'nip07';

    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <ThemeProvider>
            <Header currentPath="/" onNavigate={() => {}} onOpenAuth={() => {}} />
          </ThemeProvider>,
        );
      });

      const headerActions = container.querySelector('.header-actions') as HTMLDivElement;
      expect(headerActions.lastElementChild?.classList.contains('theme-control')).toBe(true);

      const profilePill = container.querySelector('.profile-pill') as HTMLButtonElement;
      act(() => {
        profilePill.click();
      });

      const dropdownToggle = container.querySelector(
        '[data-testid="dropdown-theme-toggle"]',
      ) as HTMLButtonElement;
      expect(dropdownToggle).not.toBeNull();
      expect(dropdownToggle.textContent).toContain('SWITCH TO DARK');

      act(() => {
        dropdownToggle.click();
      });

      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(dropdownToggle.textContent).toContain('SWITCH TO LIGHT');

      act(() => {
        dropdownToggle.click();
      });

      expect(document.documentElement.dataset.theme).toBe('light');
      expect(dropdownToggle.textContent).toContain('SWITCH TO DARK');
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it('runs feathered radial View Transition from button center, animates rising icon, and cleans up on finish', async () => {
    const transitions: Array<{
      skipTransition: ReturnType<typeof vi.fn>;
      finished: ReturnType<typeof createDeferred<void>>;
    }> = [];

    const startViewTransition = vi.fn((cb: () => void) => {
      const ready = createDeferred<void>();
      const finished = createDeferred<void>();
      const skipTransition = vi.fn();
      transitions.push({ skipTransition, finished });
      cb();
      ready.resolve();
      return { ready: ready.promise, finished: finished.promise, skipTransition };
    });
    (document as unknown as Record<string, unknown>).startViewTransition = startViewTransition;

    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <ThemeProvider>
            <ThemeToggle />
          </ThemeProvider>,
        );
      });

      const button = container.querySelector('[data-testid="theme-toggle"]') as HTMLButtonElement;
      vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({
        left: 900,
        top: 16,
        width: 38,
        height: 38,
        right: 938,
        bottom: 54,
        x: 900,
        y: 16,
        toJSON: () => ({}),
      });

      const icon = button.querySelector('.theme-toggle-icon') as SVGElement;
      const animateSpy = vi.fn();
      (icon as unknown as { animate: typeof animateSpy }).animate = animateSpy;

      act(() => {
        button.click();
      });

      expect(startViewTransition).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(document.documentElement.dataset.themeWipe).toBe('');
      expect(document.documentElement.style.getPropertyValue('--theme-wipe-origin')).toBe(
        '919px 35px',
      );
      expect(document.documentElement.style.getPropertyValue('--theme-wipe-radius')).toMatch(
        /^\d+px$/,
      );
      expect(animateSpy).toHaveBeenCalledWith(
        [
          { transform: 'translateY(20px)', opacity: 0 },
          { transform: 'translateY(0)', opacity: 1 },
        ],
        { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );

      // Rapid second click skips the in-flight transition and returns to light
      act(() => {
        button.click();
      });
      expect(transitions[0].skipTransition).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.theme).toBe('light');

      // Resolving the superseded transition must NOT clear the active wipe attribute
      await act(async () => {
        transitions[0].finished.resolve();
        await Promise.resolve();
      });
      expect(document.documentElement.dataset.themeWipe).toBe('');

      // Resolving the current transition cleans up wipe attributes and CSS custom properties
      await act(async () => {
        transitions[1].finished.resolve();
        await Promise.resolve();
      });
      expect(document.documentElement.dataset.themeWipe).toBeUndefined();
      expect(document.documentElement.style.getPropertyValue('--theme-wipe-origin')).toBe('');
      expect(document.documentElement.style.getPropertyValue('--theme-wipe-radius')).toBe('');
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it('switches immediately without View Transition or icon animation when prefers-reduced-motion is enabled', () => {
    mockMatchMedia(true);
    const startViewTransition = vi.fn();
    (document as unknown as Record<string, unknown>).startViewTransition = startViewTransition;

    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <ThemeProvider>
            <ThemeToggle />
          </ThemeProvider>,
        );
      });

      const button = container.querySelector('[data-testid="theme-toggle"]') as HTMLButtonElement;
      const icon = button.querySelector('.theme-toggle-icon') as SVGElement;
      const animateSpy = vi.fn();
      (icon as unknown as { animate: typeof animateSpy }).animate = animateSpy;

      act(() => {
        button.click();
      });

      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(startViewTransition).not.toHaveBeenCalled();
      expect(animateSpy).not.toHaveBeenCalled();
      expect(document.documentElement.dataset.themeWipe).toBeUndefined();
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });
});
