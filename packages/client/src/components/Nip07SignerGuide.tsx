import React from 'react';

export interface SignerDownloadLink {
  label: string;
  url: string;
}

export interface Nip07SignerOption {
  id: string;
  name: string;
  siteUrl: string;
  siteLabel: string;
  summary: string;
  downloads: SignerDownloadLink[];
}

export interface RemoteSignerOption {
  id: string;
  name: string;
  platform: string;
  linkLabel: string;
  url: string;
}

export const SIDECAR_SIGNER: Nip07SignerOption = {
  id: 'sidecar',
  name: 'Sidecar',
  siteUrl: 'https://sidecar.top',
  siteLabel: 'sidecar.top',
  summary:
    'A Nostr signer that lives in your browser side panel — PIN-encrypted keys with Lightning wallet support. Create a Nostr key in under a minute.',
  downloads: [
    {
      label: 'Chrome / Brave',
      url: 'https://chromewebstore.google.com/detail/sidecar-a-classy-nostr-si/moimlikilhheabdafocpmneehpblhiln',
    },
    {
      label: 'Firefox',
      url: 'https://addons.mozilla.org/firefox/addon/sidecar-a-classy-nostr-signer/',
    },
  ],
};

export const OTHER_NIP07_SIGNERS: Nip07SignerOption[] = [
  {
    id: 'alby',
    name: 'Alby',
    siteUrl: 'https://getalby.com',
    siteLabel: 'getalby.com',
    summary: 'NIP-07 signer + Lightning wallet',
    downloads: [
      {
        label: 'Chrome',
        url: 'https://chrome.google.com/webstore/detail/alby/iokeahhehimjnekafflcihljlcjccdbe',
      },
      {
        label: 'Firefox',
        url: 'https://addons.mozilla.org/en-US/firefox/addon/alby/',
      },
    ],
  },
  {
    id: 'nos2x',
    name: 'nos2x / nos2x-fox',
    siteUrl: 'https://github.com/fiatjaf/nos2x',
    siteLabel: 'github.com/fiatjaf/nos2x',
    summary: 'Minimalist open-source NIP-07 signer',
    downloads: [
      {
        label: 'Chrome',
        url: 'https://chrome.google.com/webstore/detail/nos2x/kpgefcfmnafjgpblomihpgmejjdanjjp',
      },
      {
        label: 'Firefox',
        url: 'https://addons.mozilla.org/en-US/firefox/addon/nos2x-fox/',
      },
    ],
  },
];

export const REMOTE_NIP46_SIGNERS: RemoteSignerOption[] = [
  {
    id: 'amber',
    name: 'Amber',
    platform: 'Android remote signer app',
    linkLabel: 'GitHub',
    url: 'https://github.com/greenart7c3/Amber',
  },
  {
    id: 'primal',
    name: 'Primal',
    platform: 'iOS & Android app with remote signer',
    linkLabel: 'Download',
    url: 'https://primal.net/downloads',
  },
];

interface Nip07SignerGuideProps {
  compact?: boolean;
}

export const Nip07SignerGuide: React.FC<Nip07SignerGuideProps> = ({ compact = false }) => {
  return (
    <div className={`signer-guide ${compact ? 'signer-guide-compact' : ''}`}>
      {/* Featured Sidecar Spotlight */}
      <div className="signer-spotlight">
        <div className="signer-spotlight-head">
          <div className="signer-spotlight-title-group">
            <span className="signer-spotlight-name">{SIDECAR_SIGNER.name}</span>
            <span className="badge badge-rust">RECOMMENDED</span>
          </div>
          <a
            href={SIDECAR_SIGNER.siteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="signer-site-link"
          >
            {SIDECAR_SIGNER.siteLabel} ↗
          </a>
        </div>

        <p className="signer-spotlight-desc">
          {compact
            ? 'Browser side-panel Nostr signer with PIN-encrypted keys and Lightning wallet support. Set up a new Nostr identity in under a minute.'
            : SIDECAR_SIGNER.summary}
        </p>

        <div className="signer-dl-actions">
          {SIDECAR_SIGNER.downloads.map((dl) => (
            <a
              key={dl.label}
              href={dl.url}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-sm btn-rust-outline"
            >
              {dl.label} ↗
            </a>
          ))}
          <a
            href={SIDECAR_SIGNER.siteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-sm btn-subtle"
          >
            LEARN MORE ↗
          </a>
        </div>
      </div>

      {/* Other compatible NIP-07 extensions */}
      <div className="signer-list">
        <div className="signer-list-head">OTHER COMPATIBLE NIP-07 EXTENSIONS</div>
        {OTHER_NIP07_SIGNERS.map((ext) => (
          <div key={ext.id} className="signer-row">
            <div className="signer-row-meta">
              <span className="signer-row-name">{ext.name}</span>
              <span className="signer-row-desc">{ext.summary}</span>
            </div>
            <div className="signer-row-links">
              {ext.downloads.map((dl) => (
                <a
                  key={dl.label}
                  href={dl.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-xs btn-subtle"
                >
                  {dl.label} ↗
                </a>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

export const RemoteSignerLinks: React.FC = () => {
  return (
    <div className="signer-list" style={{ marginTop: '1.1rem' }}>
      <div className="signer-list-head">REMOTE NIP-46 SIGNER APPS</div>
      {REMOTE_NIP46_SIGNERS.map((app) => (
        <div key={app.id} className="signer-row">
          <div className="signer-row-meta">
            <span className="signer-row-name">{app.name}</span>
            <span className="signer-row-desc">{app.platform}</span>
          </div>
          <div className="signer-row-links">
            <a
              href={app.url}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-xs btn-subtle"
            >
              {app.linkLabel} ↗
            </a>
          </div>
        </div>
      ))}
    </div>
  );
};
