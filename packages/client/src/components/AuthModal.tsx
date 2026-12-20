import React, { useEffect, useState } from 'react';
import { useAuth } from '../state/AuthContext';
import { Nip07SignerGuide, RemoteSignerLinks, SIDECAR_SIGNER } from './Nip07SignerGuide';

interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  onOpenAccess: () => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({ open, onClose, onOpenAccess }) => {
  const {
    nip07Detected,
    refreshNip07Detection,
    connecting,
    statusMessage,
    bunkerAuthUrl,
    error,
    connectNip07,
    connectBunker,
    clearError,
  } = useAuth();

  // Always prioritize NIP-07 browser extensions, especially for first-time Nostr users
  const [tab, setTab] = useState<'nip07' | 'bunker'>('nip07');
  const [bunkerUri, setBunkerUri] = useState('');
  const [remember, setRemember] = useState(true);
  const [recheckHint, setRecheckHint] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab('nip07');
    setRecheckHint(false);
    clearError();
    refreshNip07Detection?.();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, clearError, refreshNip07Detection]);

  useEffect(() => {
    if (nip07Detected) {
      setRecheckHint(false);
    }
  }, [nip07Detected]);

  if (!open) return null;

  const handleNip07 = async () => {
    const ok = await connectNip07();
    if (ok) onClose();
  };

  const handleRecheck = () => {
    clearError();
    const found = refreshNip07Detection?.() ?? false;
    setRecheckHint(!found);
  };

  const handleBunker = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await connectBunker(bunkerUri, remember);
    if (ok) onClose();
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
      onClick={onClose}
    >
      <div className="modal-dialog modal-dialog-auth" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div className="eyebrow" style={{ marginBottom: '0.35rem' }}>
              NIP-42 IDENTITY SIGN-IN
            </div>
            <h2 id="auth-modal-title" className="modal-title">
              Authenticate with Nostr
            </h2>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close modal">
            ×
          </button>
        </div>

        <div className="seg-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'nip07'}
            className={`seg-tab seg-tab-with-badge ${tab === 'nip07' ? 'active' : ''}`}
            onClick={() => {
              setTab('nip07');
              clearError();
            }}
          >
            <span>NIP-07 EXTENSION</span>
            <span className="auth-tab-badge">RECOMMENDED</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'bunker'}
            className={`seg-tab ${tab === 'bunker' ? 'active' : ''}`}
            onClick={() => {
              setTab('bunker');
              clearError();
            }}
          >
            BUNKER:// SIGNER
          </button>
        </div>

        <div className="modal-body">
          {tab === 'nip07' ? (
            <div>
              {nip07Detected ? (
                <>
                  <p className="auth-lede">
                    Connect your browser Nostr extension to sign the NIP-42 relay challenge and
                    NIP-70 protected posts. Your private key never leaves your extension.
                  </p>

                  <div className="panel signer-status-bar">
                    <span className="mono-label">WINDOW.NOSTR STATUS</span>
                    <span className="badge badge-olive">
                      <span className="status-dot status-dot-olive" /> DETECTED
                    </span>
                  </div>

                  <button
                    type="button"
                    className="btn"
                    style={{ width: '100%' }}
                    disabled={connecting}
                    onClick={() => void handleNip07()}
                  >
                    {connecting ? 'CONNECTING EXTENSION…' : 'CONNECT NIP-07 EXTENSION →'}
                  </button>

                  <p className="auth-footnote">
                    Want a side-panel Nostr signer with PIN-encrypted keys? Try{' '}
                    <a
                      href={SIDECAR_SIGNER.siteUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="auth-inline-link"
                    >
                      Sidecar ({SIDECAR_SIGNER.siteLabel}) ↗
                    </a>
                    .
                  </p>
                </>
              ) : (
                <>
                  <p className="auth-lede">
                    <strong>New to Nostr?</strong> Sign in with a browser extension — it creates
                    your Nostr identity and signs posts locally so your private key never leaves
                    your device.
                  </p>

                  <Nip07SignerGuide />

                  <div className="panel signer-status-bar">
                    <div className="signer-status-left">
                      <span className="mono-label">WINDOW.NOSTR STATUS</span>
                      <span className="badge badge-rust">NOT DETECTED</span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-xs btn-subtle"
                      onClick={handleRecheck}
                      disabled={connecting}
                    >
                      RE-CHECK
                    </button>
                  </div>

                  {recheckHint && (
                    <p className="auth-recheck-hint" role="status">
                      Still not detected. After installing an extension, reload this page so your
                      browser injects <code className="inline-code">window.nostr</code>.
                    </p>
                  )}

                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ width: '100%' }}
                    disabled={connecting}
                    onClick={() => void handleNip07()}
                  >
                    {connecting ? 'CONNECTING EXTENSION…' : 'CONNECT NIP-07 EXTENSION →'}
                  </button>
                </>
              )}
            </div>
          ) : (
            <form onSubmit={(e) => void handleBunker(e)}>
              <div className="auth-nudge-bar">
                <span>
                  On desktop or new to Nostr? A <strong>NIP-07 extension</strong> like{' '}
                  <a
                    href={SIDECAR_SIGNER.siteUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="auth-inline-link"
                  >
                    Sidecar
                  </a>{' '}
                  is faster to set up.
                </span>
                <button
                  type="button"
                  className="btn btn-xs btn-rust-outline"
                  onClick={() => {
                    setTab('nip07');
                    clearError();
                  }}
                >
                  USE NIP-07 →
                </button>
              </div>

              <p className="auth-lede">
                For mobile or multi-device setups, connect a remote NIP-46 signer using a{' '}
                <code className="inline-code">bunker://</code> connection string or NIP-05 bunker
                address.
              </p>

              <label htmlFor="modal-bunker-uri" className="field-label">
                BUNKER CONNECTION URI
              </label>
              <input
                id="modal-bunker-uri"
                type="text"
                className="input input-mono"
                placeholder="bunker://<64-hex-pubkey>?relay=wss://...&secret=..."
                value={bunkerUri}
                onChange={(e) => setBunkerUri(e.target.value)}
                disabled={connecting}
                required
              />

              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.55rem',
                  marginTop: '0.85rem',
                  marginBottom: '1.1rem',
                  fontSize: '0.9rem',
                  color: 'var(--ink-2)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                  disabled={connecting}
                />
                <span>Remember ephemeral client key on this device (cleared on sign-out)</span>
              </label>

              <button
                type="submit"
                className="btn"
                style={{ width: '100%' }}
                disabled={connecting || !bunkerUri.trim()}
              >
                {connecting ? 'CONNECTING BUNKER…' : 'CONNECT REMOTE SIGNER →'}
              </button>

              <RemoteSignerLinks />
            </form>
          )}

          {statusMessage && (
            <div className="callout callout-gold" style={{ marginTop: '1rem' }} aria-live="polite">
              <div className="mono-label" style={{ color: 'var(--gold)' }}>
                {statusMessage}
              </div>
              {bunkerAuthUrl && (
                <div style={{ marginTop: '0.5rem' }}>
                  <a
                    href={bunkerAuthUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm btn-ghost"
                  >
                    OPEN REMOTE SIGNER APPROVAL ↗
                  </a>
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="callout" style={{ marginTop: '1rem' }} role="alert">
              {error}
            </div>
          )}

          <div className="auth-modal-footer">
            <span style={{ fontSize: '0.88rem', color: 'var(--muted)' }}>
              Need to whitelist your npub first?
            </span>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => {
                onClose();
                onOpenAccess();
              }}
            >
              ADMISSION GATE · 5,000 GRAINS →
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
