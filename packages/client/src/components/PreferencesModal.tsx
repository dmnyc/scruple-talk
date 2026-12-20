import React, { useEffect } from 'react';
import {
  BODY_FONT_OPTIONS,
  FONT_SIZE_OPTIONS,
  FONT_SIZE_ORDER,
  usePreferences,
} from '../state/PreferencesContext';
import { THEME_INFO, type ThemeMode, useTheme } from '../state/ThemeContext';
import { ThemeIcon } from './ThemeToggle';

interface PreferencesModalProps {
  open: boolean;
  onClose: () => void;
}

const THEME_MODES: readonly ThemeMode[] = ['light', 'dark'];

export const PreferencesModal: React.FC<PreferencesModalProps> = ({ open, onClose }) => {
  const {
    fontSize,
    fontSizeOption,
    setFontSize,
    increaseFontSize,
    decreaseFontSize,
    canIncreaseFontSize,
    canDecreaseFontSize,
    bodyFont,
    setBodyFont,
    resetPreferences,
    isDefault,
  } = usePreferences();
  const { theme, setTheme } = useTheme();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="prefs-modal-title"
      data-testid="preferences-modal"
      onClick={onClose}
    >
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div className="eyebrow" style={{ marginBottom: '0.35rem' }}>
              DISPLAY &amp; READING PREFERENCES
            </div>
            <h2 id="prefs-modal-title" className="modal-title">
              Typography &amp; Contrast
            </h2>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            aria-label="Close preferences"
          >
            ×
          </button>
        </div>

        <div className="modal-body">
          {/* Reading Text Size */}
          <section className="prefs-section" aria-labelledby="prefs-font-size-heading">
            <div className="prefs-section-head">
              <span id="prefs-font-size-heading" className="mono-label">
                READING TEXT SIZE
              </span>
              <span className="badge badge-neutral" data-testid="prefs-size-readout">
                {fontSizeOption.percent}% · {fontSizeOption.label.toUpperCase()}
              </span>
            </div>
            <p className="prefs-section-note">
              Adjusts post body, replies, direct messages, excerpts, and composers. Saved locally in
              this browser.
            </p>

            <div className="prefs-size-bar">
              <button
                type="button"
                className="prefs-step-btn"
                data-testid="prefs-font-decrease"
                aria-label="Decrease reading text size"
                disabled={!canDecreaseFontSize}
                onClick={decreaseFontSize}
              >
                A−
              </button>

              <div
                className="prefs-preset-group"
                role="group"
                aria-label="Reading text size presets"
              >
                {FONT_SIZE_ORDER.map((preset) => {
                  const opt = FONT_SIZE_OPTIONS[preset];
                  const active = fontSize === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      className={`prefs-preset-btn ${active ? 'active' : ''}`}
                      data-testid={`prefs-size-${preset}`}
                      aria-pressed={active}
                      aria-label={`${opt.label} (${opt.percent}%)`}
                      onClick={() => setFontSize(preset)}
                    >
                      <span className="prefs-preset-short">{opt.shortLabel}</span>
                      <span className="prefs-preset-pct">{opt.percent}%</span>
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                className="prefs-step-btn"
                data-testid="prefs-font-increase"
                aria-label="Increase reading text size"
                disabled={!canIncreaseFontSize}
                onClick={increaseFontSize}
              >
                A+
              </button>
            </div>
          </section>

          {/* Body & DM Typeface */}
          <section className="prefs-section" aria-labelledby="prefs-body-font-heading">
            <div className="prefs-section-head">
              <span id="prefs-body-font-heading" className="mono-label">
                POST &amp; DM READING FONT
              </span>
              <span className="badge badge-olive">WCAG AAA CONTRAST</span>
            </div>

            <div className="prefs-choice-grid" role="group" aria-label="Reading typeface">
              {BODY_FONT_OPTIONS.map((opt) => {
                const active = bodyFont === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`prefs-choice-card ${active ? 'active' : ''}`}
                    data-testid={`prefs-font-${opt.id}`}
                    aria-pressed={active}
                    onClick={() => setBodyFont(opt.id)}
                  >
                    <div className="prefs-choice-head">
                      <span
                        className="prefs-choice-title"
                        style={{ fontFamily: opt.previewFontVar }}
                      >
                        {opt.label}
                      </span>
                      <span className={`badge ${active ? 'badge-rust' : 'badge-neutral'}`}>
                        {opt.badge}
                      </span>
                    </div>
                    <span className="prefs-choice-desc">{opt.description}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Appearance */}
          <section className="prefs-section" aria-labelledby="prefs-theme-heading">
            <div className="prefs-section-head">
              <span id="prefs-theme-heading" className="mono-label">
                APPEARANCE
              </span>
            </div>

            <div className="prefs-choice-grid" role="group" aria-label="Color theme">
              {THEME_MODES.map((mode) => {
                const info = THEME_INFO[mode];
                const active = theme === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    className={`prefs-choice-card ${active ? 'active' : ''}`}
                    data-testid={`prefs-theme-${mode}`}
                    aria-pressed={active}
                    onClick={(e) => setTheme(mode, e.currentTarget)}
                  >
                    <div className="prefs-choice-head">
                      <span className="prefs-choice-title">{info.name}</span>
                      <ThemeIcon target={mode} size={16} />
                    </div>
                    <span className="prefs-choice-desc">
                      {mode === 'light'
                        ? 'Warm archival rag-paper with high-contrast dark ink.'
                        : 'Low-glare blackout ledger with AAA warm ivory reading ink.'}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Live Preview */}
          <section className="prefs-section" aria-labelledby="prefs-preview-heading">
            <div className="prefs-section-head">
              <span id="prefs-preview-heading" className="mono-label">
                LIVE PREVIEW
              </span>
              <span className="mono-micro muted">TITLES STAY INSTRUMENT SERIF</span>
            </div>

            <div className="prefs-preview-box" data-testid="prefs-live-preview">
              <div className="prefs-preview-post">
                <div className="prefs-preview-title">Relay Settlement Notes</div>
                <div className="doc">
                  <p>
                    Admission clears at <strong>5,000 grains</strong> (0.00005 ℈) with distinct
                    character forms (Il1 / 0O) so long forum posts stay comfortable to read.
                  </p>
                </div>
              </div>

              <div className="prefs-preview-dm-row">
                <div className="dm-bubble dm-bubble--out">
                  <div className="dm-bubble-meta">
                    <span className="mono-micro">DIRECT MESSAGE · NIP-17</span>
                    <span className="dm-bubble-time">JUST NOW</span>
                  </div>
                  <div className="dm-bubble-content">
                    <div className="doc">
                      <p>Encrypted DMs scale with the same reading size and high-contrast ink.</p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <div className="prefs-footer">
            <button
              type="button"
              className="btn btn-subtle btn-sm"
              data-testid="prefs-reset"
              disabled={isDefault}
              onClick={resetPreferences}
            >
              RESET READING DEFAULTS
            </button>
            <button type="button" className="btn btn-sm" onClick={onClose}>
              DONE
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
