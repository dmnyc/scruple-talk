// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  refreshNip07Detection: vi.fn(() => false),
  connectNip07: vi.fn(async () => true),
  connectBunker: vi.fn(async () => true),
  disconnect: vi.fn(async () => {}),
  clearError: vi.fn(),
};

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => authState,
}));

import { AuthModal } from '../src/components/AuthModal';
import { OTHER_NIP07_SIGNERS, REMOTE_NIP46_SIGNERS, SIDECAR_SIGNER } from '../src/components/Nip07SignerGuide';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  authState.nip07Detected = false;
  authState.connecting = false;
  authState.statusMessage = null;
  authState.bunkerAuthUrl = null;
  authState.error = null;
  authState.refreshNip07Detection.mockReset().mockReturnValue(false);
  authState.connectNip07.mockReset().mockResolvedValue(true);
  authState.connectBunker.mockReset().mockResolvedValue(true);
  authState.clearError.mockReset();
});

afterEach(() => {
  container.remove();
});

describe('AuthModal first-time Nostr onboarding & NIP-07 prioritization', () => {
  it('defaults to NIP-07 EXTENSION tab with Sidecar spotlight and extension download links when no extension is detected', () => {
    const root = createRoot(container);
    act(() => {
      root.render(<AuthModal open onClose={vi.fn()} onOpenAccess={vi.fn()} />);
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(2);
    expect(tabs[0].textContent).toContain('NIP-07 EXTENSION');
    expect(tabs[0].textContent).toContain('RECOMMENDED');
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[1].getAttribute('aria-selected')).toBe('false');

    expect(authState.refreshNip07Detection).toHaveBeenCalledTimes(1);

    // Sidecar spotlight & download links
    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('a')).map((a) => ({
      href: a.getAttribute('href'),
      text: a.textContent?.trim(),
      rel: a.getAttribute('rel'),
      target: a.getAttribute('target'),
    }));

    expect(links.some((l) => l.href === SIDECAR_SIGNER.siteUrl && l.text?.includes('sidecar.top'))).toBe(true);
    for (const dl of SIDECAR_SIGNER.downloads) {
      expect(links.some((l) => l.href === dl.url && l.target === '_blank' && l.rel?.includes('noopener'))).toBe(true);
    }

    // Other compatible NIP-07 extensions (Alby + nos2x / nos2x-fox)
    for (const ext of OTHER_NIP07_SIGNERS) {
      expect(container.textContent).toContain(ext.name);
      for (const dl of ext.downloads) {
        expect(links.some((l) => l.href === dl.url)).toBe(true);
      }
    }

    expect(container.textContent).toContain('NOT DETECTED');

    act(() => {
      root.unmount();
    });
  });

  it('re-checks window.nostr and displays reload guidance when still unavailable', () => {
    const root = createRoot(container);
    act(() => {
      root.render(<AuthModal open onClose={vi.fn()} onOpenAccess={vi.fn()} />);
    });

    const recheckBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'RE-CHECK',
    );
    expect(recheckBtn).toBeTruthy();

    act(() => {
      recheckBtn!.click();
    });

    expect(authState.refreshNip07Detection).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('reload this page');

    act(() => {
      root.unmount();
    });
  });

  it('renders a streamlined 1-click connect view with subtle sidecar.top link when NIP-07 is detected', async () => {
    authState.nip07Detected = true;
    const onClose = vi.fn();
    const root = createRoot(container);

    act(() => {
      root.render(<AuthModal open onClose={onClose} onOpenAccess={vi.fn()} />);
    });

    expect(container.textContent).toContain('DETECTED');
    expect(container.querySelector('.signer-spotlight')).toBeNull();

    const sidecarLink = container.querySelector<HTMLAnchorElement>(`a[href="${SIDECAR_SIGNER.siteUrl}"]`);
    expect(sidecarLink).toBeTruthy();
    expect(sidecarLink?.textContent).toContain('sidecar.top');

    const connectBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('CONNECT NIP-07 EXTENSION'),
    );
    expect(connectBtn).toBeTruthy();

    await act(async () => {
      connectBtn!.click();
    });

    expect(authState.connectNip07).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });

  it('shows NIP-07 nudge and remote NIP-46 signer links on the BUNKER:// SIGNER tab', () => {
    const root = createRoot(container);
    act(() => {
      root.render(<AuthModal open onClose={vi.fn()} onOpenAccess={vi.fn()} />);
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    act(() => {
      tabs[1].click();
    });

    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('#modal-bunker-uri')).toBeTruthy();

    // Remote signer links (Amber + Primal; no defunct nsec.app)
    const hrefs = Array.from(container.querySelectorAll<HTMLAnchorElement>('a')).map((a) =>
      a.getAttribute('href'),
    );
    expect(hrefs).toContain(SIDECAR_SIGNER.siteUrl);
    expect(hrefs).not.toContain('https://nsec.app');
    expect(hrefs).toContain('https://primal.net/downloads');
    for (const remote of REMOTE_NIP46_SIGNERS) {
      expect(hrefs).toContain(remote.url);
    }

    // Quick switch back to NIP-07
    const switchBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('USE NIP-07'),
    );
    expect(switchBtn).toBeTruthy();

    act(() => {
      switchBtn!.click();
    });

    expect(tabs[0].getAttribute('aria-selected')).toBe('true');

    act(() => {
      root.unmount();
    });
  });
});
