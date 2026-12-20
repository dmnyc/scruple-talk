import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

export type ThemeMode = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'scruple-talk-theme';

export interface ThemeInfo {
  id: ThemeMode;
  name: string;
  label: string;
  themeColor: string;
  next: ThemeMode;
}

export const THEME_INFO: Record<ThemeMode, ThemeInfo> = {
  light: {
    id: 'light',
    name: 'Light',
    label: 'Light',
    themeColor: '#f3efe4',
    next: 'dark',
  },
  dark: {
    id: 'dark',
    name: 'Dark',
    label: 'Dark',
    themeColor: '#050404',
    next: 'light',
  },
};

export function parseThemeMode(raw: string | null | undefined): ThemeMode | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === 'light' || value === 'vellum') return 'light';
  if (value === 'dark' || value === 'pitch' || value === 'blackout') return 'dark';
  return null;
}

export function readInitialTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'light';
  try {
    const requested = parseThemeMode(new URLSearchParams(window.location.search).get('theme'));
    if (requested) return requested;
  } catch {
    // Ignore malformed search params.
  }
  try {
    const stored = parseThemeMode(window.localStorage.getItem(THEME_STORAGE_KEY));
    if (stored) return stored;
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
  return 'light';
}

export function applyThemeToDocument(theme: ThemeMode): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = THEME_INFO[theme].themeColor;
  }
}

interface ViewTransitionLike {
  ready: Promise<unknown>;
  finished: Promise<unknown>;
  skipTransition: () => void;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => ViewTransitionLike;
};

interface ThemeContextValue {
  theme: ThemeMode;
  nextTheme: ThemeMode;
  setTheme: (next: ThemeMode, triggerEl?: HTMLElement | null) => void;
  cycleTheme: (triggerEl?: HTMLElement | null) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [theme, setThemeState] = useState<ThemeMode>(() => readInitialTheme());
  const requestedThemeRef = useRef<ThemeMode>(theme);
  const activeTransitionRef = useRef<ViewTransitionLike | null>(null);

  useEffect(() => {
    requestedThemeRef.current = theme;
    applyThemeToDocument(theme);
  }, [theme]);

  const setTheme = useCallback((choice: ThemeMode, triggerEl?: HTMLElement | null) => {
    requestedThemeRef.current = choice;
    activeTransitionRef.current?.skipTransition();

    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, choice);
      } catch {
        // Keep the choice for this session if storage is unavailable.
      }
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has('theme')) {
          url.searchParams.delete('theme');
          window.history.replaceState(window.history.state, '', url);
        }
      } catch {
        // Ignore non-standard locations.
      }
    }

    const motionEnabled =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const commitTheme = () => {
      if (requestedThemeRef.current !== choice) return;
      applyThemeToDocument(choice);
      flushSync(() => setThemeState(choice));
      if (motionEnabled && triggerEl) {
        const iconEl = triggerEl.querySelector('.theme-toggle-icon') ?? triggerEl.firstElementChild;
        iconEl?.animate?.(
          [
            { transform: 'translateY(20px)', opacity: 0 },
            { transform: 'translateY(0)', opacity: 1 },
          ],
          { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        );
      }
    };

    const doc = typeof document !== 'undefined' ? (document as DocumentWithViewTransition) : null;
    if (!motionEnabled || !doc || typeof doc.startViewTransition !== 'function' || !triggerEl) {
      commitTheme();
      return;
    }

    const rect = triggerEl.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const radius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );
    const root = doc.documentElement;
    root.style.setProperty('--theme-wipe-origin', `${x}px ${y}px`);
    root.style.setProperty('--theme-wipe-radius', `${Math.ceil(radius)}px`);
    root.dataset.themeWipe = '';

    const transition = doc.startViewTransition(commitTheme);
    activeTransitionRef.current = transition;
    transition.ready.catch(() => {
      // Rapid activations may skip an in-flight snapshot.
    });
    transition.finished
      .catch(() => {
        // Ensure cleanup runs even if the transition was skipped.
      })
      .finally(() => {
        if (activeTransitionRef.current !== transition) return;
        activeTransitionRef.current = null;
        delete root.dataset.themeWipe;
        root.style.removeProperty('--theme-wipe-origin');
        root.style.removeProperty('--theme-wipe-radius');
      });
  }, []);

  const cycleTheme = useCallback(
    (triggerEl?: HTMLElement | null) => {
      const next = THEME_INFO[requestedThemeRef.current].next;
      setTheme(next, triggerEl);
    },
    [setTheme],
  );

  const nextTheme = THEME_INFO[theme].next;

  return (
    <ThemeContext.Provider value={{ theme, nextTheme, setTheme, cycleTheme }}>
      {children}
    </ThemeContext.Provider>
  );
};

const FALLBACK_THEME_CONTEXT: ThemeContextValue = {
  theme: 'light',
  nextTheme: 'dark',
  setTheme: (next) => {
    applyThemeToDocument(next);
  },
  cycleTheme: () => {},
};

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext) ?? FALLBACK_THEME_CONTEXT;
}
