import React, { useEffect, useRef, useState } from 'react';
import { ContentRenderer } from './ContentRenderer';
import { EmojiPicker } from './EmojiPicker';
import { MediaUploader, type MediaUploaderHandle } from './MediaUploader';
import { pastedImages } from '../lib/clipboard';

interface PostComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => Promise<void>;
  submitLabel: string;
  submitting?: boolean;
  placeholder?: string;
  error?: string | null;
  replyBanner?: {
    authorName: string;
    postIndex: number;
    onClear: () => void;
  } | null;
  disabled?: boolean;
}

export const PostComposer: React.FC<PostComposerProps> = ({
  value,
  onChange,
  onSubmit,
  submitLabel,
  submitting = false,
  placeholder = 'Write your post… Markdown, code blocks, image URLs, and nostr:npub1… mentions are supported.',
  error,
  replyBanner,
  disabled = false,
}) => {
  const [tab, setTab] = useState<'write' | 'preview'>('write');
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [mediaUploading, setMediaUploading] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const uploaderRef = useRef<MediaUploaderHandle | null>(null);
  const emojiWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!emojiOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (emojiWrapRef.current && !emojiWrapRef.current.contains(e.target as Node)) {
        setEmojiOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEmojiOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [emojiOpen]);

  const insertAround = (before: string, after: string, fallback: string) => {
    const el = textareaRef.current;
    if (!el) {
      onChange(`${value}${before}${fallback}${after}`);
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const selected = value.slice(start, end) || fallback;
    const next = `${value.slice(0, start)}${before}${selected}${after}${value.slice(end)}`;
    onChange(next);
    setTab('write');
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + before.length, start + before.length + selected.length);
    });
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const images = pastedImages(e.clipboardData);
    if (images.length === 0) return;
    e.preventDefault();
    uploaderRef.current?.uploadFiles(images);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim() || submitting || disabled || mediaUploading) return;
    void onSubmit();
  };

  return (
    <form className="composer-panel" onSubmit={handleSubmit}>
      <div className="composer-top">
        <div className="seg-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'write'}
            className={`seg-tab ${tab === 'write' ? 'active' : ''}`}
            onClick={() => setTab('write')}
          >
            WRITE
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'preview'}
            className={`seg-tab ${tab === 'preview' ? 'active' : ''}`}
            onClick={() => setTab('preview')}
          >
            PREVIEW
          </button>
        </div>

        <div className="composer-tools">
          <button
            type="button"
            className="composer-tool-btn"
            title="Bold"
            onClick={() => insertAround('**', '**', 'bold text')}
          >
            B
          </button>
          <button
            type="button"
            className="composer-tool-btn"
            title="Italic"
            onClick={() => insertAround('*', '*', 'italic text')}
          >
            <em>I</em>
          </button>
          <button
            type="button"
            className="composer-tool-btn"
            title="Code block"
            onClick={() => insertAround('\n```\n', '\n```\n', 'code')}
          >
            {'</>'}
          </button>
          <button
            type="button"
            className="composer-tool-btn"
            title="Blockquote"
            onClick={() => insertAround('\n> ', '\n', 'quoted text')}
          >
            ""
          </button>
          <button
            type="button"
            className="composer-tool-btn"
            title="Insert image URL"
            onClick={() => insertAround('https://', '.png', 'example.com/image')}
          >
            IMG
          </button>
          <div ref={emojiWrapRef} style={{ position: 'relative', display: 'inline-flex' }}>
            <button
              type="button"
              className="composer-tool-btn"
              title="Insert emoji"
              aria-expanded={emojiOpen}
              onClick={() => setEmojiOpen((o) => !o)}
            >
              ☺
            </button>
            {emojiOpen && (
              <div style={{ position: 'absolute', right: 0, bottom: '100%' }}>
                <EmojiPicker
                  onSelect={(emoji) => insertAround(emoji, '', '')}
                  onClose={() => setEmojiOpen(false)}
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {replyBanner && (
        <div className="composer-reply-banner">
          <span>
            REPLYING TO @{replyBanner.authorName} (#{replyBanner.postIndex})
          </span>
          <button
            type="button"
            className="btn btn-xs btn-subtle"
            onClick={replyBanner.onClear}
            aria-label="Cancel reply target"
          >
            CLEAR ×
          </button>
        </div>
      )}

      <div className="composer-body">
        {tab === 'write' ? (
          <textarea
            ref={textareaRef}
            className="textarea"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onPaste={handlePaste}
            placeholder={placeholder}
            disabled={submitting || disabled}
            rows={6}
          />
        ) : (
          <div className="composer-preview">
            {value.trim() ? (
              <ContentRenderer content={value} />
            ) : (
              <p className="muted" style={{ fontStyle: 'italic' }}>
                Nothing to preview yet.
              </p>
            )}
          </div>
        )}

        <MediaUploader
          ref={uploaderRef}
          value={value}
          onChange={onChange}
          disabled={submitting}
          onUploadingChange={setMediaUploading}
        />

        {error && (
          <div className="callout" style={{ marginTop: '0.85rem' }} role="alert">
            {error}
          </div>
        )}
      </div>

      <div className="composer-footer">
        <div className="composer-hint">
          <span className="badge badge-olive">NIP-70 [&quot;-&quot;]</span>
          <span>Signed as a NIP-70 protected event · Stays inside this relay.</span>
        </div>
        <button
          type="submit"
          className="btn"
          disabled={!value.trim() || submitting || disabled || mediaUploading}
        >
          {submitting
            ? 'AWAITING SIGNATURE…'
            : mediaUploading
              ? 'UPLOADING MEDIA…'
              : submitLabel}{' '}
          {!submitting && !mediaUploading && <span className="arrow">→</span>}
        </button>
      </div>
    </form>
  );
};
