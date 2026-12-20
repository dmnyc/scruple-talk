import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

export type FontSizePreset = 'sm' | 'md' | 'lg' | 'xl' | 'xxl';
export type BodyFontChoice = 'accessible' | 'serif';

export const FONT_SIZE_STORAGE_KEY = 'scruple-talk-font-size';
export const BODY_FONT_STORAGE_KEY = 'scruple-talk-body-font';

export const DEFAULT_FONT_SIZE: FontSizePreset = 'md';
export const DEFAULT_BODY_FONT: BodyFontChoice = 'accessible';

export interface FontSizeOption {
  id: FontSizePreset;
  label: string;
  shortLabel: string;
  percent: number;
  scale: number;
}

export const FONT_SIZE_ORDER: readonly FontSizePreset[] = ['sm', 'md', 'lg', 'xl', 'xxl'];

export const FONT_SIZE_OPTIONS: Record<FontSizePreset, FontSizeOption> = {
  sm: { id: 'sm', label: 'Small', shortLabel: 'S', percent: 90, scale: 0.9 },
  md: { id: 'md', label: 'Default', shortLabel: 'M', percent: 100, scale: 1 },
  lg: { id: 'lg', label: 'Large', shortLabel: 'L', percent: 115, scale: 1.15 },
  xl: { id: 'xl', label: 'Extra Large', shortLabel: 'XL', percent: 130, scale: 1.3 },
  xxl: { id: 'xxl', label: 'Largest', shortLabel: 'XXL', percent: 145, scale: 1.45 },
};

export interface BodyFontOption {
  id: BodyFontChoice;
  label: string;
  badge: string;
  description: string;
  previewFontVar: string;
}

export const BODY_FONT_OPTIONS: readonly BodyFontOption[] = [
  {
    id: 'accessible',
    label: 'Atkinson Hyperlegible',
    badge: 'WCAG DEFAULT',
    description: 'High-legibility reading sans with distinct Il1 / 0O glyphs for posts & DMs.',
    previewFontVar: 'var(--body-accessible)',
  },
  {
    id: 'serif',
    label: 'Newsreader Serif',
    badge: 'CLASSIC',
    description: 'Traditional editorial serif for long-form prose. Titles always remain Instrument Serif.',
    previewFontVar: 'var(--serif)',
  },
];

export function parseFontSizePreset(raw: string | null | undefined): FontSizePreset | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === 'sm' || value === 'small') return 'sm';
  if (value === 'md' || value === 'default' || value === 'medium' || value === 'normal') return 'md';
  if (value === 'lg' || value === 'large') return 'lg';
  if (value === 'xl' || value === 'xlarge' || value === 'extra-large') return 'xl';
  if (value === 'xxl' || value === '2xl' || value === 'largest') return 'xxl';
  return null;
}

export function parseBodyFontChoice(raw: string | null | undefined): BodyFontChoice | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === 'accessible' || value === 'sans' || value === 'atkinson') return 'accessible';
  if (value === 'serif' || value === 'newsreader') return 'serif';
  return null;
}

export function readInitialFontSize(): FontSizePreset {
  if (typeof window === 'undefined') return DEFAULT_FONT_SIZE;
  try {
    const stored = parseFontSizePreset(window.localStorage.getItem(FONT_SIZE_STORAGE_KEY));
    if (stored) return stored;
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
  return DEFAULT_FONT_SIZE;
}

export function readInitialBodyFont(): BodyFontChoice {
  if (typeof window === 'undefined') return DEFAULT_BODY_FONT;
  try {
    const stored = parseBodyFontChoice(window.localStorage.getItem(BODY_FONT_STORAGE_KEY));
    if (stored) return stored;
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
  return DEFAULT_BODY_FONT;
}

export function applyFontSizeToDocument(preset: FontSizePreset): void {
  if (typeof document === 'undefined') return;
  const option = FONT_SIZE_OPTIONS[preset];
  document.documentElement.dataset.fontSize = preset;
  document.documentElement.style.setProperty('--reading-scale', String(option.scale));
}

export function applyBodyFontToDocument(choice: BodyFontChoice): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.bodyFont = choice;
}

interface PreferencesContextValue {
  fontSize: FontSizePreset;
  fontSizeOption: FontSizeOption;
  setFontSize: (next: FontSizePreset) => void;
  increaseFontSize: () => void;
  decreaseFontSize: () => void;
  canIncreaseFontSize: boolean;
  canDecreaseFontSize: boolean;
  bodyFont: BodyFontChoice;
  setBodyFont: (next: BodyFontChoice) => void;
  resetPreferences: () => void;
  isDefault: boolean;
}

const PreferencesContext = createContext<PreferencesContextValue | null>(null);

export const PreferencesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [fontSize, setFontSizeState] = useState<FontSizePreset>(() => readInitialFontSize());
  const [bodyFont, setBodyFontState] = useState<BodyFontChoice>(() => readInitialBodyFont());

  useEffect(() => {
    applyFontSizeToDocument(fontSize);
  }, [fontSize]);

  useEffect(() => {
    applyBodyFontToDocument(bodyFont);
  }, [bodyFont]);

  const setFontSize = useCallback((next: FontSizePreset) => {
    setFontSizeState(next);
    applyFontSizeToDocument(next);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(FONT_SIZE_STORAGE_KEY, next);
      } catch {
        // Keep choice for this session if storage is unavailable.
      }
    }
  }, []);

  const setBodyFont = useCallback((next: BodyFontChoice) => {
    setBodyFontState(next);
    applyBodyFontToDocument(next);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(BODY_FONT_STORAGE_KEY, next);
      } catch {
        // Keep choice for this session if storage is unavailable.
      }
    }
  }, []);

  const currentIdx = FONT_SIZE_ORDER.indexOf(fontSize);
  const canDecreaseFontSize = currentIdx > 0;
  const canIncreaseFontSize = currentIdx < FONT_SIZE_ORDER.length - 1;

  const decreaseFontSize = useCallback(() => {
    const idx = FONT_SIZE_ORDER.indexOf(fontSize);
    if (idx > 0) {
      setFontSize(FONT_SIZE_ORDER[idx - 1]);
    }
  }, [fontSize, setFontSize]);

  const increaseFontSize = useCallback(() => {
    const idx = FONT_SIZE_ORDER.indexOf(fontSize);
    if (idx >= 0 && idx < FONT_SIZE_ORDER.length - 1) {
      setFontSize(FONT_SIZE_ORDER[idx + 1]);
    }
  }, [fontSize, setFontSize]);

  const resetPreferences = useCallback(() => {
    setFontSize(DEFAULT_FONT_SIZE);
    setBodyFont(DEFAULT_BODY_FONT);
  }, [setFontSize, setBodyFont]);

  const isDefault = fontSize === DEFAULT_FONT_SIZE && bodyFont === DEFAULT_BODY_FONT;

  return (
    <PreferencesContext.Provider
      value={{
        fontSize,
        fontSizeOption: FONT_SIZE_OPTIONS[fontSize],
        setFontSize,
        increaseFontSize,
        decreaseFontSize,
        canIncreaseFontSize,
        canDecreaseFontSize,
        bodyFont,
        setBodyFont,
        resetPreferences,
        isDefault,
      }}
    >
      {children}
    </PreferencesContext.Provider>
  );
};

const FALLBACK_PREFERENCES_CONTEXT: PreferencesContextValue = {
  fontSize: DEFAULT_FONT_SIZE,
  fontSizeOption: FONT_SIZE_OPTIONS[DEFAULT_FONT_SIZE],
  setFontSize: (next) => {
    applyFontSizeToDocument(next);
  },
  increaseFontSize: () => {},
  decreaseFontSize: () => {},
  canIncreaseFontSize: true,
  canDecreaseFontSize: true,
  bodyFont: DEFAULT_BODY_FONT,
  setBodyFont: (next) => {
    applyBodyFontToDocument(next);
  },
  resetPreferences: () => {},
  isDefault: true,
};

export function usePreferences(): PreferencesContextValue {
  return useContext(PreferencesContext) ?? FALLBACK_PREFERENCES_CONTEXT;
}
