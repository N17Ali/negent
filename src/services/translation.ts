import { readResponseText } from '../utils/responseText';
import { MAX_ARTICLE_HTML_BYTES } from '../utils/constants';

export async function serveTranslation(id: string, db: D1Database, head = false): Promise<Response> {
  const translation = await db.prepare(
    'SELECT document FROM article_translations WHERE public_id = ? AND document IS NOT NULL'
  ).bind(id).first<{ document: string }>();
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; base-uri 'none'; form-action 'none'",
    'Referrer-Policy': 'no-referrer',
  };
  const document = translation?.document.replace(
    /<main>\s*<p>#<\/p>\s*<p>([\s\S]*?)<\/p>/,
    '<main><h1>$1</h1>'
  );
  return new Response(head ? null : document ?? '<p dir="rtl">این ترجمه در دسترس نیست.</p>', {
    status: translation ? 200 : 404,
    headers,
  });
}

export function translationUrl(input: string): URL {
  const url = new URL(input);
  const host = url.hostname.replace(/\.$/, '');
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port
    || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(host)
    || /\.(?:localhost|local|internal|test|invalid|onion)$/i.test(host)) {
    throw new Error('Unsupported article origin');
  }
  url.hash = '';
  return url;
}

export class TranslationSourceDenied extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export async function fetchTranslationPage(input: string, allowed?: (url: URL) => boolean): Promise<{ html: string; url: string }> {
  let url = translationUrl(input);
  const signal = AbortSignal.timeout(10_000);
  for (let redirects = 0; redirects < 4; redirects++) {
    if (allowed && !allowed(url)) throw new TranslationSourceDenied('Publisher denied by the full translation release policy');
    const response = await fetch(url.href, { redirect: 'manual', signal, headers: { Accept: 'text/html' } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) break;
      url = translationUrl(new URL(location, url).href);
      continue;
    }
    if (!response.ok || !response.headers.get('content-type')?.includes('text/html') || !response.body) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        throw new TranslationSourceDenied(`Publisher denied article access (HTTP ${response.status})`, response.status);
      }
      throw new Error(`Article page returned HTTP ${response.status} or no HTML`);
    }
    return { html: await readResponseText(response, MAX_ARTICLE_HTML_BYTES), url: url.href };
  }
  throw new Error('Article page could not be retrieved');
}
