import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LinkPreviewResponse } from '@scruple-talk/shared';
import {
  createScrupleTalkServer,
  extractHtmlLinkMetadata,
  isPublicIpAddress,
  LinkPreviewError,
  LinkPreviewService,
  validatePublicPreviewUrl,
  type ScrupleTalkServerInstance,
} from '../src/index.js';

describe('LinkPreview SSRF & HTML metadata unit tests', () => {
  it('blocks private, loopback, metadata, CGNAT, and non-public IPv4/IPv6 addresses', () => {
    // Public
    expect(isPublicIpAddress('1.1.1.1')).toBe(true);
    expect(isPublicIpAddress('93.184.216.34')).toBe(true);
    expect(isPublicIpAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);

    // Blocked IPv4
    expect(isPublicIpAddress('127.0.0.1')).toBe(false);
    expect(isPublicIpAddress('10.0.0.1')).toBe(false);
    expect(isPublicIpAddress('172.16.0.5')).toBe(false);
    expect(isPublicIpAddress('192.168.1.10')).toBe(false);
    expect(isPublicIpAddress('169.254.169.254')).toBe(false);
    expect(isPublicIpAddress('100.64.0.1')).toBe(false);
    expect(isPublicIpAddress('0.0.0.0')).toBe(false);
    expect(isPublicIpAddress('224.0.0.1')).toBe(false);

    // Blocked IPv6 & IPv4-mapped IPv6
    expect(isPublicIpAddress('::1')).toBe(false);
    expect(isPublicIpAddress('::')).toBe(false);
    expect(isPublicIpAddress('fc00::1')).toBe(false);
    expect(isPublicIpAddress('fd12:3456::1')).toBe(false);
    expect(isPublicIpAddress('fe80::1')).toBe(false);
    expect(isPublicIpAddress('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicIpAddress('::ffff:169.254.169.254')).toBe(false);
  });

  it('validates public URLs and rejects schemes, credentials, localhost, and internal suffixes', () => {
    expect(validatePublicPreviewUrl('https://bitcoin.org/en/').ok).toBe(true);
    expect(validatePublicPreviewUrl('http://localhost:3001/api/health').ok).toBe(false);
    expect(validatePublicPreviewUrl('http://127.0.0.1:8080/').ok).toBe(false);
    expect(validatePublicPreviewUrl('http://169.254.169.254/latest/meta-data/').ok).toBe(false);
    expect(validatePublicPreviewUrl('http://metadata.google.internal/').ok).toBe(false);
    expect(validatePublicPreviewUrl('https://user:pass@example.com/').ok).toBe(false);
    expect(validatePublicPreviewUrl('file:///etc/passwd').ok).toBe(false);
    expect(validatePublicPreviewUrl('javascript:alert(1)').ok).toBe(false);
  });

  it('extracts OpenGraph, Twitter, and fallback HTML metadata with entity decoding and relative URL resolution', () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>Fallback &amp; Title</title>
          <meta property="og:title" content="Bitcoin &mdash; Open Source P2P Money" />
          <meta name="description" content="Fallback description" />
          <meta content="Peer-to-peer electronic cash &amp; settlement." property="og:description" />
          <meta property="og:site_name" content="Bitcoin.org" />
          <meta property="og:image" content="/img/og-card.png" />
          <link rel="shortcut icon" href="/favicon.svg" />
        </head>
        <body>hello</body>
      </html>
    `;

    expect(extractHtmlLinkMetadata(html, 'https://bitcoin.org/en/')).toEqual({
      title: 'Bitcoin — Open Source P2P Money',
      description: 'Peer-to-peer electronic cash & settlement.',
      siteName: 'Bitcoin.org',
      image: 'https://bitcoin.org/img/og-card.png',
      favicon: 'https://bitcoin.org/favicon.svg',
    });
  });

  it('blocks DNS rebinding to private IPs and redirects to internal hosts', async () => {
    const fetchMock = vi.fn();

    const privateDnsService = new LinkPreviewService({
      dnsResolver: async () => [{ address: '127.0.0.1', family: 4 }],
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(privateDnsService.getPreview('https://rebind.example.com/')).rejects.toThrow(
      LinkPreviewError,
    );
    expect(fetchMock).not.toHaveBeenCalled();

    const redirectService = new LinkPreviewService({
      dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: (async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        })) as unknown as typeof fetch,
    });

    await expect(redirectService.getPreview('https://public.example.com/go')).rejects.toThrow(
      LinkPreviewError,
    );
  });

  it('caches successful preview responses and deduplicates fetches', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        '<html><head><title>Example Article</title><meta name="description" content="Short summary."></head></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      ),
    );

    const service = new LinkPreviewService({
      dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const [first, second] = await Promise.all([
      service.getPreview('https://example.com/article'),
      service.getPreview('https://example.com/article'),
    ]);
    const third = await service.getPreview('https://example.com/article');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({
      hostname: 'example.com',
      title: 'Example Article',
      description: 'Short summary.',
    });
    expect(second).toEqual(first);
    expect(third).toEqual(first);
  });
});

describe('GET /api/link-preview endpoint', () => {
  let server: ScrupleTalkServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('serves unfurled metadata for public URLs and rejects private URLs with 400', async () => {
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const target = typeof input === 'string' ? input : input.toString();
      if (target === 'https://example.org/post') {
        return new Response(
          `<html><head>
            <meta property="og:title" content="Public Essay" />
            <meta property="og:description" content="An essay on sound money." />
            <meta property="og:site_name" content="Example Org" />
            <meta property="og:image" content="https://example.org/cover.jpg" />
          </head></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    server = await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      startPoller: false,
      linkPreviewOptions: {
        dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: fakeFetch as unknown as typeof fetch,
        rateLimitMax: 20,
      },
      env: {
        NODE_ENV: 'test',
        SCRUPLE_PAYMENT_BACKEND: 'mock',
        SCRUPLE_NETWORK: 'devnet',
        SCRUPLE_MIN_PAYMENT_GRAINS: '5000',
      },
    });

    const okRes = await fetch(
      `${server.httpUrl}/api/link-preview?url=${encodeURIComponent('https://example.org/post')}`,
    );
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as LinkPreviewResponse;
    expect(body).toMatchObject({
      url: 'https://example.org/post',
      finalUrl: 'https://example.org/post',
      hostname: 'example.org',
      title: 'Public Essay',
      description: 'An essay on sound money.',
      siteName: 'Example Org',
      image: 'https://example.org/cover.jpg',
    });

    const blockedRes = await fetch(
      `${server.httpUrl}/api/link-preview?url=${encodeURIComponent('http://127.0.0.1:3001/api/health')}`,
    );
    expect(blockedRes.status).toBe(400);

    const missingRes = await fetch(`${server.httpUrl}/api/link-preview`);
    expect(missingRes.status).toBe(400);
  });
});
