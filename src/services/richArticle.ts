import { articleHtmlToText, attributes, extractArticleContent, htmlTags } from './extract';

type Element = { tag: string; attrs: Map<string, string>; children: Node[] };
type Node = string | Element;

export interface TextUnit {
  id: number;
  text: string;
  glossary?: GlossaryUnit;
}

export interface ArticleTemplate {
  blocks: string[];
  units: TextUnit[];
  references?: ArticleReference[];
  extractionVerified?: boolean;
  correctionUsed?: boolean;
  qualityReviewed?: boolean;
  contextAttempted?: boolean;
}

export interface ArticleReference {
  url: string;
  title: string;
}

export interface RichPart {
  html: string;
  document?: string;
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const BLOCK = /^(blockquote|dd|details|div|dl|dt|figure|h[1-6]|hr|math|ol|p|pre|section|table|ul)$/;
const MEDIA = /^(img|picture|video|audio|iframe|svg|canvas)$/;
const LIMIT = 28_000;
const SLOT = /\u0000(\d+)\u0000/g;
const TERMS = /\b(?:agent harness|prompt caching|structured outputs?|fine.tuning|pretraining loss|hard.coded defaults?|cost per solved task|KV cache|checkpoints?|benchmark(?:s|ing)?|evals?|latency|throughput|rerank(?:ing|er)?|embeddings?|inference|Rust|Python|TypeScript|JavaScript|[A-Z]{2,}[A-Z0-9-]*)\b/g;
const NUMBER = /[+-]?\d+(?:[.,]\d+)*(?:[eE][+-]?\d+)?%?/g;
const GLOSSARY_TERMS = 'multi-agent system|fine[- ]tuning|training data|tool calling|hallucination';
const GLOSSARY = new RegExp(`\\b(?:${GLOSSARY_TERMS})\\b`, 'i');
const URL_PATTERN = 'https?://[^\\s]+';
const LITERALS_PATTERN = `(?:${TERMS.source})|(?:${NUMBER.source})|\\b[Ss]warms?\\b|\\b[A-Za-z][\\w-]*[_][\\w-]+\\b`;
const PROTECTED = new RegExp(`${URL_PATTERN}|${LITERALS_PATTERN}`, 'g');
// Keep the existing acronyms case-sensitive while matching approved terms in any case.
const CASED_GLOSSARY = GLOSSARY_TERMS.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
const PROTECTED_WITH_GLOSSARY = new RegExp(`${URL_PATTERN}|(\\b(?:${CASED_GLOSSARY})\\b)|${LITERALS_PATTERN}`, 'g');

interface GlossaryUnit {
  text: string;
  literals: string[];
  terms: { marker: string; source: string; form: string }[];
}

function escapeRich(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\u0000/g, '');
}

// Decode each entity exactly once, including supplemental Unicode used in code and captions.
function decode(value: string) {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', times: '×', minus: '−', copy: '©' };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z][\da-z]+);/gi, (whole, entity: string) => {
    if (!entity.startsWith('#')) return named[entity] ?? whole;
    const point = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : whole;
  });
}

function parseFragment(html: string): Element {
  const root: Element = { tag: 'root', attrs: new Map(), children: [] };
  const stack = [root];
  let start = 0;
  for (const match of htmlTags(html)) {
    const [token, closing, name, raw] = match;
    const tag = name.toLowerCase();
    const index = match.index ?? 0;
    if (index > start) stack.at(-1)!.children.push(decode(html.slice(start, index)));
    start = index + token.length;
    if (closing) {
      let parent = stack.length - 1;
      while (parent > 0 && stack[parent].tag !== tag) parent--;
      if (parent > 0) stack.length = parent;
      continue;
    }
    if ((tag === 'li' || tag === 'p') && stack.at(-1)?.tag === tag) stack.pop();
    const node: Element = { tag, attrs: attributes(raw), children: [] };
    stack.at(-1)!.children.push(node);
    if (!VOID.has(tag) && !raw.endsWith('/')) stack.push(node);
    if (stack.length > 100) throw new Error('Article HTML exceeds nesting limit');
  }
  if (start < html.length) stack.at(-1)!.children.push(decode(html.slice(start)));
  return root;
}

function content(node: Element): string {
  return node.children.map((child) => typeof child === 'string' ? child : child.tag === 'br' ? '\n' : content(child)).join('');
}

function childElement(node: Element, tag: string): Element | undefined {
  return node.children.find((child): child is Element => typeof child !== 'string' && child.tag === tag);
}

function publicUrl(value: string | undefined, base: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(decode(value), base);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function mediaUrl(node: Element, base: string) {
  const responsive = node.attrs.get('data-srcset') ?? node.attrs.get('srcset');
  const candidates = [node.attrs.get('data-original'), node.attrs.get('data-src'), node.attrs.get('data-lazy-src'),
    node.attrs.get('src'), responsive?.split(',')[0].trim().split(/\s+/)[0]];
  return candidates.map((candidate) => publicUrl(candidate, base)).find(Boolean) ?? null;
}

function staticSvg(node: Node): string {
  if (typeof node === 'string') return escapeRich(node);
  const { tag, attrs, children } = node;
  if (!/^(svg|g|path|line|polyline|polygon|rect|circle|ellipse|text|tspan|title|desc|defs|clippath|lineargradient|radialgradient|stop)$/.test(tag)) return '';
  const names: Record<string, string> = { clippath: 'clipPath', lineargradient: 'linearGradient', radialgradient: 'radialGradient', viewbox: 'viewBox', gradientunits: 'gradientUnits', gradienttransform: 'gradientTransform' };
  const name = names[tag] ?? tag;
  const safe = [...attrs].filter(([key, value]) =>
    /^(id|viewbox|width|height|x|y|x1|x2|y1|y2|cx|cy|r|rx|ry|d|points|fill|fill-opacity|stroke|stroke-width|stroke-dasharray|opacity|transform|font-size|text-anchor|dominant-baseline|clip-path|offset|stop-color|stop-opacity|gradientunits|gradienttransform)$/.test(key)
    && (!/url\s*\(/i.test(value) || /^url\(#[\w.-]+\)$/i.test(value.trim())))
    .map(([key, value]) => ` ${names[key] ?? key}="${escapeRich(decode(value))}"`).join('');
  return `<${name}${safe}>${children.map(staticSvg).join('')}</${name}>`;
}

function findMedia(node: Element): Element | undefined {
  if (MEDIA.test(node.tag)) return node;
  for (const child of node.children) {
    if (typeof child !== 'string' && child.tag !== 'figcaption') {
      const media = findMedia(child);
      if (media) return media;
    }
  }
  return undefined;
}

export function extractRichArticle(html: string, url: string, fallbackTitle = ''): ArticleTemplate {
  const article = extractArticleContent(html, url, true);
  if (!article) throw new Error('Article body could not be identified');
  const units: TextUnit[] = [];
  const references = new Map<string, ArticleReference>();
  const introduced = new Set<string>();
  const appendUnit = (text: string) => {
    const unit: TextUnit = { id: units.length, text };
    if (GLOSSARY.test(text)) {
      const glossary = protectWithGlossary(text, introduced);
      if (glossary.terms.length) unit.glossary = glossary;
    }
    units.push(unit);
  };
  const slot = (value: string): string => {
    const text = value.replace(/[\u0000]/g, '').replace(/\s+/g, ' ');
    let trimmed = text.trim();
    if (!trimmed || !/\p{L}/u.test(trimmed)) return escapeRich(text);
    let rendered = text.startsWith(' ') ? ' ' : '';
    while (trimmed.length > 3_600) {
      let cut = trimmed.lastIndexOf(' ', 3_600);
      if (cut < 1_800) cut = 3_600;
      rendered += `\u0000${units.length}\u0000`;
      appendUnit(trimmed.slice(0, cut));
      if (trimmed[cut] === ' ') rendered += ' ';
      trimmed = trimmed.slice(cut).trimStart();
    }
    rendered += `\u0000${units.length}\u0000`;
    appendUnit(trimmed);
    return rendered + (text.endsWith(' ') ? ' ' : '');
  };
  const renderMedia = (node: Element, caption = ''): string => {
    const native = node.tag === 'picture' ? childElement(node, 'img') ?? childElement(node, 'source') ?? node : node;
    const href = mediaUrl(native, url) ?? (childElement(native, 'source') && mediaUrl(childElement(native, 'source')!, url));
    const alt = native.attrs.get('alt');
    const label = caption || (alt && slot(decode(alt))) || '';
    const note = label ? `<figcaption>${label}</figcaption>` : '';
    if (node.tag === 'svg') {
      const svg = staticSvg(node);
      if (/<(?:path|line|rect|polyline|polygon|circle|ellipse|text)\b/i.test(svg)) {
        return `<figure>${svg}${note}</figure>`;
      }
    }
    if (href && /^(picture|img|video|audio)$/.test(node.tag)) {
      const tag = node.tag === 'picture' ? 'img' : node.tag;
      const media = tag === 'img' ? `<img src="${escapeRich(href)}">` : `<${tag} src="${escapeRich(href)}"></${tag}>`;
      return `<figure>${media}${note}</figure>`;
    }
    const downloadable = href ?? publicUrl(node.attrs.get('data-url'), url) ?? url;
    return `<p><a href="${escapeRich(downloadable)}">نمایش رسانه در منبع</a>${label ? ` · ${label}` : ''}</p>`;
  };
  const render = (node: Node): string => {
    if (typeof node === 'string') return slot(node);
    const { tag, children, attrs } = node;
    if (MEDIA.test(tag)) return renderMedia(node);
    if (tag === 'figure') {
      const figureMedia = findMedia(node);
      const caption = childElement(node, 'figcaption');
      if (figureMedia) return renderMedia(figureMedia, caption?.children.map(render).join(''));
    }
    if (tag === 'pre' || tag === 'code' || tag === 'kbd' || tag === 'samp') {
      const language = /(?:^|\s)language-([\w+.-]+)/.exec((childElement(node, 'code') ?? node).attrs.get('class') ?? '')?.[1];
      const literal = escapeRich(content(node));
      if (tag !== 'pre') return `<code>${literal}</code>`;
      return `<pre><code${language ? ` class="language-${language}"` : ''}>${literal}</code></pre>`;
    }
    if (tag === 'math') {
      const semantics = childElement(node, 'semantics') ?? node;
      const annotation = semantics.children.find((child): child is Element =>
        typeof child !== 'string' && child.tag === 'annotation' && child.attrs.get('encoding') === 'application/x-tex');
      const latex = annotation ? content(annotation) : attrs.get('alttext');
      if (latex) {
        const element = attrs.get('display') === 'block' ? 'tg-math-block' : 'tg-math';
        return `<${element}>${escapeRich(latex)}</${element}>`;
      }
      return `<code>${escapeRich(content(node))}</code>`;
    }
    if (tag === 'br' || tag === 'hr') return `<${tag}>`;
    if (tag === 'a') {
      const sourceHref = attrs.get('href');
      const href = publicUrl(sourceHref, url);
      const title = content(node).replace(/\s+/g, ' ').trim().slice(0, 160);
      if (href?.startsWith('https://') && href.length <= 300 && !sourceHref?.trim().startsWith('#')
        && title && references.size < 40 && !references.has(href)) {
        references.set(href, { url: href, title });
      }
      const label = children.map(render).join('');
      return href ? `<a href="${escapeRich(href)}">${label}</a>` : label;
    }
    const body = children.map(render).join('');
    if (/^(p|h[1-6]|b|strong|i|em|s|del|u|ins|sub|sup|blockquote|cite|ul|ol|li|table|tr|th|td|caption|details|summary)$/.test(tag)) {
      const cell = tag === 'td' || tag === 'th';
      const span = cell ? ['colspan', 'rowspan'].map((key) => {
        const n = attrs.get(key);
        return n && /^\d{1,2}$/.test(n) && Number(n) > 0 ? ` ${key}="${n}"` : '';
      }).join('') : '';
      const alignment = cell ? ['align', 'valign'].map((key) => {
        const value = attrs.get(key);
        const allowed = key === 'align' ? /^(left|center|right)$/ : /^(top|middle|bottom)$/;
        return value && allowed.test(value) ? ` ${key}="${value}"` : '';
      }).join('') : '';
      const cellBody = cell ? body.replace(/<\/p>\s*<p>/gi, '<br>').replace(/<\/?p>/gi, '') : body;
      return `<${tag}${span}${alignment}>${cellBody}</${tag}>`;
    }
    if (tag === 'figcaption' || tag === 'dt' || tag === 'dd') return `<p>${body}</p>`;
    return body;
  };
  const blocks: string[] = [];
  const collect = (nodes: Node[]) => {
    let inline: Node[] = [];
    const flush = () => {
      const html = inline.map(render).join('').trim();
      if (html) blocks.push(`<p>${html}</p>`);
      inline = [];
    };
    for (const node of nodes) {
      if (typeof node === 'string' || (!BLOCK.test(node.tag) && !MEDIA.test(node.tag))) {
        // Linked media in WordPress and lazy-loaded images inside inline wrappers.
        if (typeof node !== 'string' && node.children.some((n) => typeof n !== 'string' && MEDIA.test(n.tag))) {
          flush();
          collect(node.children);
        } else inline.push(node);
        continue;
      }
      flush();
      if (/^(div|section|dl)$/.test(node.tag) || (node.tag === 'p' && node.children.some((child) =>
        typeof child !== 'string' && (MEDIA.test(child.tag) || child.children.some((n) => typeof n !== 'string' && MEDIA.test(n.tag)))))) {
        collect(node.children);
      } else {
        const rendered = render(node).trim();
        if (rendered) blocks.push(rendered);
      }
    }
    flush();
  };
  const title = articleHtmlToText(article.title).trim() || fallbackTitle.trim();
  if (!title) throw new Error('Article headline could not be identified');
  blocks.push(`<h1>${slot(title)}</h1>`);
  collect(parseFragment(article.body).children);
  if (blocks.length < 2) throw new Error('Article body is empty');
  return { blocks, units, ...(references.size ? { references: [...references.values()] } : {}) };
}

export function protectedText(text: string): { text: string; literals: string[] } {
  const literals: string[] = [];
  return {
    text: text.replace(PROTECTED, (match) => {
      const marker = `[[KEEP_${literals.length}]]`;
      literals.push(match);
      return marker;
    }),
    literals,
  };
}

function protectWithGlossary(text: string, introduced: Set<string>): GlossaryUnit {
  const literals: string[] = [];
  const terms: GlossaryUnit['terms'] = [];
  const masked = text.replace(PROTECTED_WITH_GLOSSARY, (match, glossaryTerm: string | undefined) => {
    const marker = `[[KEEP_${literals.length}]]`;
    let form = match;
    if (glossaryTerm) {
      const term = glossaryTerm.toLowerCase().replace(/^fine tuning$/, 'fine-tuning');
      const first = !introduced.has(term);
      introduced.add(term);
      switch (term) {
        case 'multi-agent system': form = first ? `سیستم چندعاملی (${match})` : 'سیستم چندعاملی'; break;
        case 'fine-tuning': form = first ? `${match} (تنظیم دقیق مدل)` : match; break;
        case 'training data': form = 'داده‌های آموزشی'; break;
        case 'tool calling': form = first ? `${match} (فراخوانی ابزار)` : match; break;
        case 'hallucination': form = first ? `توهم مدل (${match})` : 'توهم مدل'; break;
      }
      terms.push({ marker, source: match, form });
    }
    literals.push(form);
    return marker;
  });
  return { text: masked, literals, terms };
}

export function restoreTranslation(text: string, literals: string[]): string {
  const matches = text.match(/\[\[KEEP_\d+\]\]/g) ?? [];
  if (matches.length !== literals.length || matches.some((m, i) => m !== `[[KEEP_${i}]]`)
    || /\[\[(?!KEEP_\d+\]\])/.test(text)) throw new Error('Translation lost or reordered a protected value');
  return text.replace(/\[\[KEEP_(\d+)\]\]/g, (_, i: string) => literals[Number(i)]);
}

const STANDALONE_PROSE = /^<p>\u0000(\d+)\u0000<\/p>$/;
const CHROME_LABEL = /^(?:advertisement|advertising|sponsored content|share this article|subscribe to our newsletter|تبلیغ|تبلیغات)[.!؟:]?$/i;

export function removableChromeUnits(template: ArticleTemplate): number[] {
  return template.blocks.flatMap((block) => {
    const match = STANDALONE_PROSE.exec(block);
    const unit = match && template.units[Number(match[1])];
    return unit && CHROME_LABEL.test(unit.text.trim()) ? [unit.id] : [];
  });
}

export function removeChromeUnits(template: ArticleTemplate, excluded: number[]) {
  const allowed = removableChromeUnits(template);
  const removed = new Set(excluded.filter((id) => allowed.includes(id)));
  if (!removed.size) return;
  const indexed = new Map<number, number>();
  template.units = template.units.filter(({ id }) => !removed.has(id)).map((unit, id) => {
    indexed.set(unit.id, id);
    return { ...unit, id };
  });
  template.blocks = template.blocks.filter((block) => {
    const match = STANDALONE_PROSE.exec(block);
    return !match || !removed.has(Number(match[1]));
  }).map((block) => block.replace(SLOT, (_, id: string) => `\u0000${indexed.get(Number(id))}\u0000`));
}

export function withReadingBrief(parts: RichPart[], summary: string | null): RichPart[] {
  const text = summary?.trim();
  if (!parts.length || !text || text.length > 900) return parts;
  const paragraphs = text.split(/\n+/).map((part) => part.trim()).filter(Boolean).slice(0, 4)
    .map((part) => `<p>${escapeRich(part)}</p>`).join('');
  const header = `<h2>چرا ارزش خوندن داره؟</h2>${paragraphs}`;
  if (header.length + parts[0].html.length > 32_768) return parts;
  return [{ ...parts[0], html: header + parts[0].html }, ...parts.slice(1)];
}

export function richParts(template: ArticleTemplate, translations: string[], url: string, source = new URL(url).hostname): RichPart[] {
  const blocks = template.blocks.map((block) => block.replace(SLOT, (_, id: string) => {
    const translated = translations[Number(id)];
    if (!translated) throw new Error('Translation is missing an article text unit');
    return escapeRich(translated);
  }));
  blocks.push(`<p><a href="${escapeRich(url)}">مقالهٔ اصلی</a> · ${escapeRich(source)}</p>`);
  const parts: RichPart[] = [];
  let html = '';
  let tags = 0;
  let media = 0;
  const flush = () => {
    if (html) parts.push({ html });
    html = '';
    tags = 0;
    media = 0;
  };
  for (const block of blocks) {
    const count = (block.match(/<[a-z]/gi) ?? []).length;
    const assets = (block.match(/<(?:img|video|audio)\b/gi) ?? []).length;
    const wide = [...block.matchAll(/<tr>([\s\S]*?)<\/tr>/gi)].some((row) =>
      [...row[1].matchAll(/<t[dh](\s[^>]*)?>/gi)].reduce((sum, cell) =>
        sum + Number(/colspan="(\d+)"/.exec(cell[1] ?? '')?.[1] ?? 1), 0) > 20);
    const complexCells = [...block.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].some((cell) =>
      /<(?:figure|img|video|audio|table|ul|ol|pre|blockquote|details|tg-math-block)\b/i.test(cell[1]));
    let depth = 0;
    let nested = false;
    for (const match of htmlTags(block)) {
      if (!VOID.has(match[2])) depth += match[1] ? -1 : 1;
      if (depth > 14) nested = true;
    }
    if (block.length > LIMIT || count > 440 || assets > 45 || wide || nested || complexCells || /<svg\b/i.test(block)) {
      flush();
      parts.push({
        html: '<p>این بخش به‌صورت فایل پیوست شده است.</p><tg-document src="tg://document?id=article-part"></tg-document>',
        document: `<!doctype html><meta charset="utf-8"><html lang="fa" dir="rtl"><body>${block}</body></html>`,
      });
      continue;
    }
    if (html.length + block.length > LIMIT || tags + count > 440 || media + assets > 45) flush();
    html += block;
    tags += count;
    media += assets;
  }
  flush();
  return parts.length === 1 ? parts : parts.map((part, i) => ({
    ...part, html: `<p>بخش ${i + 1} از ${parts.length}</p>${part.html}`,
  }));
}
