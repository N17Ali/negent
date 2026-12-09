import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchTranslationPage, serveTranslation, translationUrl } from './translation';
import { extractRichArticle, protectedText, restoreTranslation, richParts, withReadingBrief, removableChromeUnits, removeChromeUnits } from './richArticle';
import { sendRichArticlePart } from './telegram';

const source = 'https://news.example.com/story';
const render = (html: string, url = source, title = '') => {
  const article = extractRichArticle(html, url, title);
  return richParts(article, article.units.map(({ text }) => text), url);
};

afterEach(() => vi.unstubAllGlobals());

describe('article extraction and Telegram Rich Message', () => {
  it('only exposes standalone chrome for removal and preserves editorial slot order', () => {
    const article = extractRichArticle(
      '<article><h1>Title</h1><p>First paragraph.</p><p>Advertisement</p><p>Final paragraph.</p></article>', source,
    );
    expect(removableChromeUnits(article)).toEqual([2]);
    removeChromeUnits(article, [1, 2]);
    expect(article.units.map(({ id, text }) => [id, text])).toEqual([[0, 'Title'], [1, 'First paragraph.'], [2, 'Final paragraph.']]);
    expect(richParts(article, article.units.map(({ text }) => text), source)[0].html).not.toContain('Advertisement');
  });
  it('adds an escaped reading brief without changing stored delivery part indexes', () => {
    const parts = [{ html: '<h1>Article</h1>' }, { html: '<p>Part two</p>' }];
    const shown = withReadingBrief(parts, 'کاربرد <API>\n\nنمونهٔ عملی');
    expect(shown).toHaveLength(2);
    expect(shown[0].html).toBe('<h2>چرا ارزش خوندن داره؟</h2><p>کاربرد &lt;API&gt;</p><p>نمونهٔ عملی</p><h1>Article</h1>');
    expect(shown[1]).toBe(parts[1]);
    expect(parts[0].html).toBe('<h1>Article</h1>');
    expect(withReadingBrief([{ html: '<p>Attachment</p>', document: '<html></html>' }], 'خلاصه')[0].document).toBe('<html></html>');
  });
  it('keeps the article headline, order, table, list, links, code, image and caption outside the model', () => {
    const article = extractRichArticle(
      '<nav>Menu</nav><article><h1>Read this</h1><div class="newsletter-box">Sign up</div>'
      + '<p>First paragraph with <a href="/reference">a reference</a>.</p><h2>Results</h2>'
      + '<pre><code class="language-python">if a &lt; b:\n  print(a)</code></pre>'
      + '<figure><img data-src="/figure.png" src="data:image/gif;base64,aa"><figcaption>Chart caption</figcaption></figure>'
      + '<table><tbody><tr><th>Model</th><td>32 ms</td></tr></tbody></table><ul><li>Result</li></ul></article>',
      source,
    );
    expect(article.units.map(({ text }) => text)).toEqual([
      'Read this', 'First paragraph with', 'a reference', 'Results', 'Chart caption', 'Model', '32 ms', 'Result',
    ]);
    const translations = article.units.map(({ text }) => text === 'Read this' ? '<عنوان>' : text);
    const [part] = richParts(article, translations, source);
    expect(part.html).toContain('<h1>&lt;عنوان&gt;</h1>');
    expect(part.html).toContain('<a href="https://news.example.com/reference">a reference</a>');
    expect(part.html).toContain('<pre><code class="language-python">if a &lt; b:\n  print(a)</code></pre>');
    expect(part.html).toContain('<figure><img src="https://news.example.com/figure.png"><figcaption>Chart caption</figcaption></figure>');
    expect(part.html).toContain('<table><tr><th>Model</th><td>32 ms</td></tr></table><ul><li>Result</li></ul>');
    expect(part.html.indexOf('<pre>')).toBeLessThan(part.html.indexOf('<figure>'));
    expect(part.html).not.toContain('Sign up');
  });

  it('uses The Verge body components without related articles', () => {
    const [part] = render('<article><h1>Iron Man</h1><div>Subscribe</div>'
      + '<div class="duet--article--article-body-component"><p>First paragraph.</p></div>'
      + '<div class="related"><p>Related article.</p></div>'
      + '<div class="duet--article--article-body-component"><p>Last paragraph.</p></div></article>',
    'https://www.theverge.com/games/example');
    expect(part.html).toContain('<h1>Iron Man</h1><p>First paragraph.</p><p>Last paragraph.</p>');
    expect(part.html).not.toMatch(/Related article|Subscribe/);
  });

  it('keeps the original Verge cover and removes the Latent Space sponsor block', () => {
    const [verge] = render('<head><meta property="og:image" content="https://images.example.com/cover.jpg?x=1&amp;y=2"></head>'
      + '<article><h1>Headline</h1><div class="duet--article--article-body-component"><p>Body</p></div></article>',
    'https://www.theverge.com/fixture');
    expect(verge.html).toContain('<img src="https://images.example.com/cover.jpg?x=1&amp;y=2">');
    const [latent] = render('<article><h1>Podcast</h1><p>First paragraph.</p><p><b>Sponsored by Deepgram</b></p>'
      + '<p><a href="https://deepgram.com">Sponsor copy</a></p><p><b>Chapters</b></p>'
      + '<p>0:00 Introduction<br>1:48 Deepgram<br>3:33 Cold open</p></article>', 'https://latent.space/p/fixture');
    expect(latent.html).toContain('3:33 Cold open');
    expect(latent.html).not.toMatch(/Deepgram|Sponsor copy/);
  });

  it('keeps static SVG charts in a sanitized attachment and links interactive media to the source', () => {
    const parts = render('<article><h1>Chart article</h1><figure>'
      + '<svg viewBox="0 0 100 100" onload="bad()"><path d="M 0 0 L 10 10"></path>'
      + '<foreignObject><iframe src="https://example.com"></iframe></foreignObject></svg>'
      + '<figcaption>Chart stages</figcaption></figure><iframe src="https://example.com/chart"></iframe></article>');
    const document = parts.find((part) => part.document)?.document;
    expect(document).toContain('<svg viewBox="0 0 100 100"><path d="M 0 0 L 10 10"></path></svg>');
    expect(document).toContain('<figcaption>Chart stages</figcaption>');
    expect(document).not.toMatch(/onload|foreignObject|iframe/);
    expect(parts.map(({ html }) => html).join('')).toContain('href="https://example.com/chart"');
  });

  it('uses an explicit article body and keeps a separate headline', () => {
    const [part] = render('<body><h1>Headline</h1><p>Subscribe for updates</p>'
      + '<div itemprop="articleBody"><p>First paragraph.</p><p>Second paragraph.</p></div></body>');
    expect(part.html).toContain('<h1>Headline</h1><p>First paragraph.</p><p>Second paragraph.</p>');
    expect(part.html).not.toContain('Subscribe for updates');
  });

  it('uses the RSS title when the body has no headline', () => {
    expect(render('<article><h2>Results</h2><p>Paragraph.</p></article>', source, 'Feed title')[0].html)
      .toContain('<h1>Feed title</h1><h2>Results</h2>');
    expect(() => render('<body>Only a landing page</body>')).toThrow(/article body/i);
  });

  it('protects technical terms and numeric values with strict ordered placeholders', () => {
    const { text, literals } = protectedText('Rust inference at 18.2 ms with a KV cache.');
    expect(literals).toEqual(['Rust', 'inference', '18.2', 'KV cache']);
    expect(restoreTranslation(text, literals)).toBe('Rust inference at 18.2 ms with a KV cache.');
    expect(() => restoreTranslation('[[KEEP_1]] [[KEEP_0]] [[KEEP_2]] [[KEEP_3]]', literals)).toThrow('protected value');
    expect(() => restoreTranslation('[[KEEP_typo]]', [])).toThrow('protected value');
  });

  it('preserves swarm terminology across casing and plural forms', () => {
    const source = 'Swarm design and agent swarms.';
    const { text, literals } = protectedText(source);
    expect(literals).toEqual(['Swarm', 'swarms']);
    expect(restoreTranslation(text, literals)).toBe(source);
  });

  it('pins bilingual introductions and recurring terms across saved article units', () => {
    const article = extractRichArticle(
      '<article><h1>Tool Calling and Swarms</h1><p>tool calling with Training Data.</p>'
      + '<p>Tool Calling in a Multi-Agent System uses Fine-tuning.</p><p>Fine-tuning and hallucination.</p>'
      + '<pre><code>Tool Calling</code></pre></article>', source,
    );
    const saved: typeof article = JSON.parse(JSON.stringify(article));
    const restored = saved.units.map((unit) => {
      const { text, literals } = unit.glossary ?? protectedText(unit.text);
      return restoreTranslation(text, literals);
    });
    expect(restored).toEqual([
      'Tool Calling (فراخوانی ابزار) and Swarms',
      'tool calling with داده‌های آموزشی.',
      'Tool Calling in a سیستم چندعاملی (Multi-Agent System) uses Fine-tuning (تنظیم دقیق مدل).',
      'Fine-tuning and توهم مدل (hallucination).',
    ]);
    expect(richParts(saved, restored, source)[0].html).toContain('<code>Tool Calling</code>');
  });

  it('splits at block boundaries and retains oversized code as a document part', () => {
    const paragraph = 'Some measured engineering result. '.repeat(450);
    const code = 'const a = 1;\n'.repeat(2500);
    const parts = render(`<article><h1>Long article</h1><p>${paragraph}</p><p>${paragraph}</p><pre><code>${code}</code></pre></article>`);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.filter(({ html }) => html.includes(paragraph.trim()))).toHaveLength(2);
    expect(parts.find(({ document }) => document)?.document).toContain(code);
    expect(parts.every(({ html }) => html.length <= 32_768)).toBe(true);
    expect(parts.every(({ html }) => !html.includes('t.me/iv'))).toBe(true);
  });

  it('sends Rich HTML and attaches oversized blocks to their own message', async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ result: { message_id: 7 } })));
    vi.stubGlobal('fetch', fetch);
    await expect(sendRichArticlePart(1, { html: '<h1>عنوان</h1>' }, 'test', 6))
      .resolves.toEqual({ status: 'sent', messageId: 7 });
    expect(fetch.mock.calls[0][0]).toMatch(/\/sendRichMessage$/);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
      chat_id: 1, rich_message: { html: '<h1>عنوان</h1>' }, reply_parameters: { message_id: 6 },
    });
    await sendRichArticlePart(1, { html: '<tg-document src="tg://document?id=article-part"></tg-document>', document: '<pre>code</pre>' }, 'test', null);
    const form = fetch.mock.calls[1][1].body as FormData;
    expect(JSON.parse(String(form.get('rich_message'))).media[0].media).toEqual({ type: 'document', media: 'attach://part' });
    expect(await (form.get('part') as unknown as Blob).text()).toBe('<pre>code</pre>');
  });
});

describe('legacy reader and public fetching', () => {
  it('serves existing hosted translations', async () => {
    const first = vi.fn().mockResolvedValueOnce({ document: '<h1>عنوان</h1>' }).mockResolvedValueOnce(null);
    const db = { prepare: vi.fn().mockReturnValue({ bind: vi.fn().mockReturnValue({ first }) }) } as unknown as D1Database;
    expect(await (await serveTranslation('id', db)).text()).toBe('<h1>عنوان</h1>');
    expect((await serveTranslation('gone', db)).status).toBe(404);
  });

  it('distinguishes an HTTP denial and disallows private destinations in redirects', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response('Forbidden', { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/' } }));
    vi.stubGlobal('fetch', fetch);
    await expect(fetchTranslationPage(source)).rejects.toThrow('Publisher denied article access (HTTP 403)');
    await expect(fetchTranslationPage(source)).rejects.toThrow('Unsupported article origin');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(translationUrl(`${source}#code`).href).toBe(source);
  });

  it('stops before fetching a redirected publisher outside the approved release list', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, {
      status: 302, headers: { Location: 'https://other.example/article' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchTranslationPage('https://approved.example/article', (url) =>
      url.hostname === 'approved.example',
    )).rejects.toThrow('Publisher denied');
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
