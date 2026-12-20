import React, { useState } from 'react';
import { formatDisplayUrl, useLinkPreview } from '../lib/link-preview';

export interface UrlPreviewCardProps {
  url: string;
  /**
   * When `true` (raw pasted URLs), falls back to a standard clickable link if
   * metadata cannot be retrieved. When `false` (custom-labeled markdown links),
   * renders `null` on failure since the inline link already appears above.
   */
  fallbackToLink?: boolean;
}

export const UrlPreviewCard: React.FC<UrlPreviewCardProps> = ({
  url,
  fallbackToLink = false,
}) => {
  const state = useLinkPreview(url);
  const [imgFailed, setImgFailed] = useState(false);
  const [faviconFailed, setFaviconFailed] = useState(false);

  const displayUrl = formatDisplayUrl(url);

  if (state.status === 'unavailable') {
    if (!fallbackToLink) return null;
    return (
      <p style={{ whiteSpace: 'pre-wrap' }}>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="content-link"
        >
          {url}
        </a>
      </p>
    );
  }

  if (state.status === 'loading') {
    if (!fallbackToLink) return null;
    let host = displayUrl;
    try {
      host = new URL(url).hostname.replace(/^www\./i, '');
    } catch {
      // keep displayUrl
    }
    return (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className="url-preview url-preview--loading"
        data-testid="url-preview-card"
        data-preview-status="loading"
      >
        <div className="url-preview-body">
          <div className="url-preview-head">
            <span className="url-preview-site">{host.toUpperCase()}</span>
            <span className="url-preview-ext" aria-hidden="true">
              ↗
            </span>
          </div>
          <div className="url-preview-url">{displayUrl}</div>
        </div>
      </a>
    );
  }

  const { data } = state;
  const siteLabel = (data.siteName || data.hostname).toUpperCase();
  const showImage = Boolean(data.image && !imgFailed);
  const showFavicon = Boolean(data.favicon && !faviconFailed);

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className={`url-preview ${showImage ? 'url-preview--with-media' : ''}`}
      data-testid="url-preview-card"
      data-preview-status="ready"
    >
      <div className="url-preview-body">
        <div className="url-preview-head">
          <div className="url-preview-site-row">
            {showFavicon && (
              <img
                src={data.favicon!}
                alt=""
                className="url-preview-favicon"
                loading="lazy"
                referrerPolicy="no-referrer"
                onError={() => setFaviconFailed(true)}
              />
            )}
            <span className="url-preview-site">{siteLabel}</span>
          </div>
          <span className="url-preview-ext" aria-hidden="true">
            ↗
          </span>
        </div>

        {data.title && <div className="url-preview-title">{data.title}</div>}
        {data.description && <div className="url-preview-desc">{data.description}</div>}

        <div className="url-preview-foot">
          <span className="url-preview-url">{formatDisplayUrl(data.finalUrl || url)}</span>
        </div>
      </div>

      {showImage && (
        <div className="url-preview-media">
          <img
            src={data.image!}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
          />
        </div>
      )}
    </a>
  );
};
