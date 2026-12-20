import React from 'react';
import { THEME_INFO, type ThemeMode, useTheme } from '../state/ThemeContext';

export const ThemeIcon: React.FC<{ target: ThemeMode; size?: number }> = ({
  target,
  size = 18,
}) => (
  <svg
    className="theme-toggle-icon"
    aria-hidden="true"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {target === 'dark' ? (
      <path d="M20.6 14A8.8 8.8 0 0 1 10 3.4 8.8 8.8 0 1 0 20.6 14Z" />
    ) : (
      <>
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M19 5l-1.5 1.5m-11 11L5 19" />
      </>
    )}
  </svg>
);

export const ThemeToggle: React.FC = () => {
  const { theme, nextTheme, cycleTheme } = useTheme();
  const nextInfo = THEME_INFO[nextTheme];

  return (
    <div className="theme-control">
      <button
        type="button"
        className="theme-toggle-btn"
        data-testid="theme-toggle"
        data-theme-current={theme}
        aria-label={`Switch to ${nextInfo.label}`}
        onClick={(e) => cycleTheme(e.currentTarget)}
      >
        <ThemeIcon target={nextTheme} />
      </button>
      <span className="theme-toggle-tip" aria-hidden="true">
        {nextInfo.name}
      </span>
    </div>
  );
};
