import { decodeEntities } from './rss';
import { MAX_ARTICLE_HTML_BYTES, MAX_ARTICLE_TEXT_LENGTH } from '../utils/constants';
import { readResponseText } from '../utils/responseText';

const FETCH_TIMEOUT_MS = 8000;

export async function recentlyDeniedArticle(db: D1Database, url: string): Promise<boolean> {
  return Boolean(await db.prepare(`
    SELECT 1 FROM article_audit
    WHERE url = ? AND stage = 'publisher_access_denied' AND observed_at >= datetime('now', '-24 hours')
    LIMIT 1
  `).bind(url).first());
}

export async function recordArticleDenial(db: D1Database, url: string): Promise<void> {
  await db.prepare(`
    INSERT INTO article_audit (url, title, stage)
    SELECT ?1, COALESCE((SELECT title FROM articles WHERE url = ?1 LIMIT 1), ?1), 'publisher_access_denied'
    WHERE NOT EXISTS (
      SELECT 1 FROM article_audit
      WHERE url = ?1 AND stage = 'publisher_access_denied' AND observed_at >= datetime('now', '-24 hours')
    )
  `).bind(url).run();
}

export function publisherAccessBlocked(html: string): boolean {
  return /"isAccessibleForFree"\s*:\s*(?:false|"false")|Behind the paywall we will discuss|<(?:section|div)\b[^>]*class=["'][^"']*(?:paywall-container|paywall-content|paywall-gate|subscriber-only-content)/i.test(html);
}

const RAW_BLOCKS = /<!--[^]*?(?:-->|$)|<(script|style|noscript|template|svg|iframe)\b[^>]*>[^]*?<\/\1\s*>/gi;
const ARTICLE_RAW_BLOCKS = /<!--[^]*?(?:-->|$)|<(script|style|noscript|template)\b[^>]*>[^]*?<\/\1\s*>/gi;
const BLOCK_BREAKS = /<\/(p|div|li|h[1-6]|section|article|header|figcaption|blockquote|tr)\s*>/gi;
const NOISE_TAG = /^(nav|aside|footer|form|address|time|button|dialog|input|img|audio|video)$/;
const NOISE_ROLE = /^(navigation|banner|contentinfo|complementary|search|dialog|menu|toolbar)$/i;
const NOISE_CLASS = /(?:^|\s)(?:byline|author(?:-info|-bio|-links)?|breadcrumbs?|share(?:-buttons|-links)?|social(?:-links|-share)?|newsletter(?:-box|-signup|-form)?|related(?:-articles|-posts|-content)?|recommended|recommendations?|recommendation-card|cookies?(?:-banner|-notice)?|consent(?:-banner)?|sidebar|comments?(?:-section|-list)?|advertisement(?:-label)?|ads?|promo|sponsor|paywall|pagination|site-header|site-footer|prevnext|post-tags|article-tags|sr-only|author-sign-off|article-end-engagement|button-wrapper|mobile-date-eyebrow|entryFooter)(?=\s|$)/i;
const BODY_CLASS = /(?:^|\s)(?:entry-content|post-content|article-body|article-content|article_body_content|blog-entry-body|post__content|dt-post-body|article-prose|article-container__content|c-content|e-content)(?=\s|$)/i;
const SITE_BODY_CLASS: Record<string, RegExp> = {
  'nextjs.org': /(?:^|\s)max-w-\(--article-max-width\)(?=\s|$)/,
  'huggingface.co': /(?:^|\s)\[overflow-clip-margin:3rem\](?=\s|$)/,
  'blog.rust-lang.org': /(?:^|\s)post(?=\s|$)/,
  'go.dev': /(?:^|\s)Article(?=\s|$)/,
  'simonwillison.net': /(?:^|\s)entryPage(?=\s|$)/,
  'www.filfre.net': /(?:^|\s)entry(?=\s|$)/,
};
const VOID_TAG = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;

export function htmlTags(html: string) {
  return html.matchAll(/<(\/?)([a-z][\w:-]*)(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi);
}

export function attributes(raw: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const [, name, double, single, unquoted] of raw.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    values.set(name.toLowerCase(), double ?? single ?? unquoted ?? '');
  }
  return values;
}

function isPublisherChrome(host: string, tag: string, classes: string): boolean {
  if (host === 'go.dev') return tag === 'h1' && classes === 'small';
  if (host === 'nodejs.org') return /(?:^|\s)\w+_(?:alertBox|avatarGroup|crossLink)(?=\s|$)/.test(classes);
  if (host === 'react.dev') return classes.includes('md:grid-cols-2 md:py-12');
  if (host === 'www.theverge.com') return /related|recommendation/i.test(classes);
  if (/(^|\.)latent\.space$/.test(host)) return /sponsor|advertisement|subscribe-widget/i.test(classes);
  return false;
}

function removePageChrome(html: string, host = '', preserveMedia = false): string {
  const cleaned = html.replace(preserveMedia ? ARTICLE_RAW_BLOCKS : RAW_BLOCKS, '');
  const parts: string[] = [];
  let start = 0;
  let hiddenTag = '';
  let depth = 0;
  for (const match of htmlTags(cleaned)) {
    const [tag, closing, name, raw] = match;
    const element = name.toLowerCase();
    const end = match.index + tag.length;
    if (hiddenTag) {
      if (element === hiddenTag) {
        depth += closing ? -1 : 1;
        if (!depth) {
          hiddenTag = '';
          start = end;
        }
      }
      continue;
    }
    if (closing) continue;
    const attrs = attributes(raw);
    const media = preserveMedia && /^(img|video|audio|iframe|svg)$/.test(element);
    if ((!NOISE_TAG.test(element) || media) && !attrs.has('hidden') && attrs.get('aria-hidden')?.toLowerCase() !== 'true'
      && !NOISE_ROLE.test(attrs.get('role') ?? '')
      && !isPublisherChrome(host, element, attrs.get('class') ?? '')
      && !NOISE_CLASS.test(`${attrs.get('class') ?? ''} ${attrs.get('id') ?? ''}`)
      && !(!preserveMedia && element === 'a' && attrs.get('href')?.startsWith('#'))) continue;
    parts.push(cleaned.slice(start, match.index));
    start = end;
    if (!VOID_TAG.test(element)) {
      hiddenTag = element;
      depth = 1;
    }
  }
  if (!hiddenTag) parts.push(cleaned.slice(start));
  return parts.join('');
}

function firstElement(html: string, element: string | RegExp, matches = (_raw: string) => true, accepts = (_inner: string) => true) {
  let opening: RegExpMatchArray | undefined;
  let depth = 0;
  for (const match of htmlTags(html)) {
    const name = match[2].toLowerCase();
    if (opening ? name !== opening[2].toLowerCase()
      : typeof element === 'string' ? name !== element : !element.test(name)) continue;
    if (!match[1]) {
      if (!opening && !matches(match[3])) continue;
      opening ??= match;
      depth++;
    } else if (opening && --depth === 0) {
      const start = opening.index!;
      const inner = html.slice(start + opening[0].length, match.index);
      if (accepts(inner)) return { start, end: match.index + match[0].length, inner };
      opening = undefined;
    }
  }
  return null;
}

function documentHeadline(html: string): string {
  const head = firstElement(html, 'head')?.inner ?? '';
  return articleHtmlToText(articleMetadata(head, 'og:title') || firstElement(head, 'title')?.inner || '');
}

function articleMetadata(head: string, key: string): string {
  for (const [, closing, tag, raw] of htmlTags(head)) {
    if (closing || tag.toLowerCase() !== 'meta') continue;
    const attrs = attributes(raw);
    if ((attrs.get('property') ?? attrs.get('name')) === key) return attrs.get('content') ?? '';
  }
  return '';
}

function attributeValue(value: string) {
  return decodeEntities(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function cleanLatentSpace(body: string): string {
  return body.replace(
    /<p\b[^>]*>\s*<(?:b|strong)\b[^>]*>\s*Sponsored by\s+[^<]+<\/(?:b|strong)>\s*<\/p>\s*(?:<p\b[^>]*>\s*<a\b[^>]*>[^<]*<\/a>\s*<\/p>)?/gi,
    ''
  ).replace(/\b\d{1,2}:\d{2}\s+Deepgram\s*<br\s*\/?>/gi, '');
}

function matchingHeadline(html: string, headline: string) {
  if (!headline) return undefined;
  return [...html.matchAll(/<h([1-6])\b(?:[^"'<>]|"[^"]*"|'[^']*')*>([^]*?)<\/h\1\s*>/gi)]
    .find((match) => {
      const title = articleHtmlToText(match[2]);
      return title && (headline === title || /^\s*[|\u2013\u2014-]\s/.test(headline.slice(title.length))
        && headline.startsWith(title));
    });
}

function arsArticleBody(html: string): string | undefined {
  const blocks: string[] = [];
  const isPostContent = (raw: string) =>
    /(?:^|\s)post-content(?=\s|$)/.test(attributes(raw).get('class') ?? '');
  for (let block = firstElement(html, 'div', isPostContent); block;
    block = firstElement(html, 'div', isPostContent)) {
    blocks.push(block.inner);
    html = html.slice(block.end);
  }
  return blocks.length ? blocks.join('\n') : undefined;
}

export function extractArticleContent(html: string, sourceUrl?: string, preserveMedia = false): { title: string; body: string } | null {
  const host = sourceUrl ? new URL(sourceUrl).hostname : '';
  const cleaned = removePageChrome(html, host, preserveMedia);
  const page = firstElement(cleaned, 'body')?.inner ?? cleaned;
  const main = firstElement(page, 'main')?.inner;
  const article = firstElement(main ?? page, 'article')?.inner;
  const bauerHeadline = sourceUrl && host === 'bauer.codes' && /^\/post\/\d{4}\/\d{2}\/[^/]+\/?$/.test(new URL(sourceUrl).pathname)
    ? firstElement(page, 'h1') : null;
  const bauerBody = bauerHeadline && page.slice(bauerHeadline.end).split(
    /<p\b[^>]*>\s*<strong>\s*Related tags:\s*<\/strong>|<i\b[^>]*>\s*email comments to\b|<h2\b[^>]*>\s*<a\b[^>]*\b(?:id|name)=["']nav-menu["']/i,
    1
  )[0];
  const blog = host === 'huggingface.co' ? huggingFaceBlogBody(page) : null;
  const scope = blog ?? article ?? main ?? page;
  const openAiBody = host === 'openai.com' ? firstElement(scope, 'div',
    (raw) => attributes(raw).get('class') === 'contents',
    (inner) => inner.includes('--prose-body-margin-bottom'))?.inner : undefined;
  const arsBody = host === 'arstechnica.com' && article ? arsArticleBody(article) : undefined;
  const explicitBody = openAiBody ?? arsBody ?? (bauerBody || undefined) ?? firstElement(scope, /^(div|section)$/, (raw) => {
    const attrs = attributes(raw);
    const classes = attrs.get('class') ?? '';
    return /(?:^|\s)articleBody(?=\s|$)/i.test(attrs.get('itemprop') ?? '')
      || BODY_CLASS.test(`${classes} ${attrs.get('id') ?? ''}`) || SITE_BODY_CLASS[host]?.test(classes) === true;
  })?.inner;
  if (!blog && !article && !main && !explicitBody) return null;

  const metadataTitle = documentHeadline(html);
  const headline = matchingHeadline(scope, metadataTitle)
    ?? (scope === page ? undefined : matchingHeadline(main ?? page, metadataTitle));
  const localTitle = firstElement(scope, 'h1');
  const vergeBody = host === 'www.theverge.com' ? vergeArticleBody(scope) : '';
  const content = explicitBody ?? (vergeBody || scope);
  const title = headline?.[2] ?? localTitle?.inner ?? firstElement(page, 'h1')?.inner ?? '';
  const bodyHeading = headline ? matchingHeadline(content, metadataTitle)
    : content === scope && localTitle ? content.slice(localTitle.start, localTitle.end) : null;
  let body = bodyHeading ? content.replace(typeof bodyHeading === 'string' ? bodyHeading : bodyHeading[0], '') : content;
  if (host === 'react.dev' && headline?.index !== undefined && content === scope) {
    body = scope.slice(headline.index + headline[0].length);
    const firstParagraph = firstElement(body, 'p');
    if (firstParagraph && /^\w+ \d{1,2}, \d{4} by /i.test(articleHtmlToText(firstParagraph.inner))) {
      body = body.slice(0, firstParagraph.start) + body.slice(firstParagraph.end);
    }
  }
  if (host === 'nodejs.org') body = body.replace(/^\s*<section>\s*<p>The Node\.js Project<\/p>\s*<\/section>/i, '');
  if (/(^|\.)latent\.space$/.test(host)) body = cleanLatentSpace(body);
  if (preserveMedia && vergeBody && !explicitBody) {
    const head = firstElement(html, 'head')?.inner ?? '';
    const cover = articleMetadata(head, 'og:image');
    if (cover && !body.includes(cover.split('?')[0])) {
      body = `<figure><img src="${attributeValue(cover)}" alt="${attributeValue(articleMetadata(head, 'og:image:alt'))}"></figure>${body}`;
    }
  }
  if (!articleHtmlToText(body, 1)) return null;
  return { title: (host === 'simonwillison.net' && !headline ? metadataTitle : title) || metadataTitle, body };
}

const TEXT_ENTITIES: Record<string, string> = {
  nbsp: ' ', ndash: '\u2013', mdash: '\u2014', lsquo: '\u2018', rsquo: '\u2019',
  ldquo: '\u201c', rdquo: '\u201d', hellip: '\u2026', pound: '\u00a3', euro: '\u20ac', apos: "'",
};

export function articleHtmlToText(html: string, maxLen = MAX_ARTICLE_TEXT_LENGTH): string {
  return decodeEntities(html
    .replace(/<br\b[^>]*>/gi, '\n')
    .replace(BLOCK_BREAKS, '\n')
    .replace(/<(?:[^"'<>]|"[^"]*"|'[^']*')+>/g, ' '))
    .replace(/&([a-z]+);/gi, (entity, name: string) => TEXT_ENTITIES[name.toLowerCase()] ?? entity)
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxLen);
}

function huggingFaceBlogBody(html: string): string | null {
  const opening = /<div\b[^>]*class=["'][^"']*\bblog-content\b[^"']*["'][^>]*>/i.exec(html);
  if (!opening) return null;
  const start = opening.index + opening[0].length;
  const divs = /<\/?div\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  divs.lastIndex = start;
  let depth = 1;
  for (let tag = divs.exec(html); tag; tag = divs.exec(html)) {
    depth += tag[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(start, tag.index)
      .replace(/<article\b[^>]*>[\s\S]*?<\/article>/gi, '');
  }
  return null;
}

// The Verge wraps each article paragraph in a separate body component. The
// outer article also contains topic cards, author controls, and other UI.
function vergeArticleBody(region: string): string {
  const components: string[] = [];
  const divs = /<\/?div\b[^>]*>/gi;
  let start = -1;
  let depth = 0;
  for (const match of region.matchAll(divs)) {
    const tag = match[0];
    if (tag.startsWith('</')) {
      if (depth && --depth === 0) components.push(region.slice(start, match.index));
    } else if (depth) {
      depth++;
    } else if (/\bclass=["'][^"']*\bduet--article--article-body-component\b/i.test(tag)) {
      start = match.index + tag.length;
      depth = 1;
    }
  }
  return components.join('\n');
}

/**
 * Fetch a URL and return its readable article text, or null on any failure
 * (network error, timeout, non-OK, non-HTML response). Callers fall back to the
 * RSS teaser when this returns null.
 */
export async function fetchArticleText(url: string, db?: D1Database): Promise<string | null> {
  try {
    if (db && await recentlyDeniedArticle(db, url)) return null;
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'negent/1.0 (article reader)' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const contentType = resp.headers.get('content-type') || '';
    if (!resp.ok || !contentType.includes('text/html')) {
      await resp.body?.cancel();
      if (db && (resp.status === 401 || resp.status === 403)) await recordArticleDenial(db, url);
      return null;
    }

    const html = await readResponseText(resp, MAX_ARTICLE_HTML_BYTES);
    if (publisherAccessBlocked(html)) {
      if (db) await recordArticleDenial(db, url);
      return null;
    }
    const article = extractArticleContent(html, url);
    const text = article ? articleHtmlToText(article.body) : '';
    return text.length ? text : null;
  } catch {
    return null;
  }
}
