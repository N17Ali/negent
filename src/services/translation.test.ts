import { describe, expect, it, vi } from 'vitest';
import { extractTranslationSections, fetchTranslationSource, processTranslation, renderTranslationSection, serveTranslation, translationUrl } from './translation';
import type { Env } from '../types';
import { sendTranslationDocument } from './telegram';

describe('full article translation', () => {
  it('serves stored HTML and returns 404 for an evicted link', async () => {
    const first = vi.fn().mockResolvedValueOnce({ document: '<h1>عنوان</h1>' }).mockResolvedValueOnce(null);
    const bind = vi.fn().mockReturnValue({ first });
    const db = { prepare: vi.fn().mockReturnValue({ bind }) } as unknown as D1Database;
    const page = await serveTranslation('id', db);
    expect(await page.text()).toBe('<h1>عنوان</h1>');
    expect(page.headers.get('Cache-Control')).toContain('no-store');
    expect(bind).toHaveBeenCalledWith('id');
    expect((await serveTranslation('gone', db)).status).toBe(404);
  });

  it('replies with the hosted Instant View link when a Telegram template is configured', async () => {
    const id = '1'.repeat(32);
    const first = vi.fn().mockResolvedValue({
      url: 'https://example.com/news', chat_id: 17, message_id: 31,
      document: '<h1>عنوان</h1>', failed: 0, public_id: id,
    });
    const statement = { first, run: vi.fn(), bind: vi.fn() };
    statement.bind.mockReturnValue(statement);
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ result: { message_id: 42 } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await processTranslation({
        DB: { prepare: vi.fn().mockReturnValue(statement) } as unknown as D1Database,
        BOT_TOKEN: 'test', GEMINI_API_KEY: 'test', TRANSLATION_PUBLIC_ORIGIN: 'https://negent.example.com',
        TRANSLATION_INSTANT_VIEW_HASH: 'template',
      });
      expect(fetchMock.mock.calls[0][0]).toMatch(/\/sendMessage$/);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
        reply_parameters: { message_id: 31 },
        text: expect.stringContaining(`https://t.me/iv?url=https%3A%2F%2Fnegent.example.com%2Ftranslations%2F${id}&amp;rhash=template`),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('replies in the same tick when the publisher refuses a queued request', async () => {
    const url = 'https://www.bleepingcomputer.com/news/example/';
    const first = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ url, sections: null, next_section: 0, translated: '' })
      .mockResolvedValueOnce({ failed: 2 })
      .mockResolvedValueOnce({ url, chat_id: 17, message_id: 31, document: null, failed: 2 });
    const run = vi.fn();
    const statement = { first, run, bind: vi.fn() };
    statement.bind.mockReturnValue(statement);
    const prepare = vi.fn().mockReturnValue(statement);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('Forbidden', { status: 403 }))
      .mockResolvedValueOnce(Response.json({ result: { message_id: 42 } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await processTranslation({ DB: { prepare }, BOT_TOKEN: 'test' } as unknown as Env);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [endpoint, request] = fetchMock.mock.calls[1];
      expect(endpoint).toMatch(/\/sendMessage$/);
      expect(JSON.parse(request.body).reply_parameters).toEqual({ message_id: 31, allow_sending_without_reply: true });
      expect(JSON.parse(request.body)).toMatchObject({ chat_id: 17, text: expect.stringContaining('اجازه دسترسی') });
      expect(prepare).toHaveBeenLastCalledWith(expect.stringContaining('DELETE FROM translation_requests'));
      expect(run).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sends only an HTML document and replies to the original message', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(sendTranslationDocument(17, '<main><h1>عنوان</h1></main>', 'test', 31)).resolves.toBe(true);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][0]).toMatch(/\/sendDocument$/);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body.get('reply_parameters'))).toMatchObject({ message_id: 31 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses The Verge body components while excluding surrounding topic cards and related items', () => {
    const [section] = extractTranslationSections(
      '<article><div>Follow Gaming</div><h1>Iron Man</h1><div>By Reporter</div>'
      + '<div class="duet--article--article-body-component"><div><p>First paragraph.</p></div></div>'
      + '<div>Subscribe</div><div class="duet--article--article-body-component"><p>'
      + '<a href="https://youtu.be/example">https://youtu.be/example</a> Last paragraph.</p></div>'
      + '<div>Related articles</div></article>',
      'https://www.theverge.com/games/example'
    );
    expect(section.text).toContain('# Iron Man');
    expect(section.text).toContain('First paragraph.');
    expect(section.text).toContain('Last paragraph.');
    for (const noise of ['Follow Gaming', 'By Reporter', 'Subscribe', 'Related articles', 'https://youtu.be/example']) {
      expect(section.text).not.toContain(noise);
    }
    expect(renderTranslationSection(section.text, section)).toContain('>ویدیو در یوتیوب</a>');
  });

  it('extracts the headline and article body and renders Markdown and YouTube links', () => {
    const [section] = extractTranslationSections(
      '<h1>Outside headline</h1><article><p class="byline">By Writer</p>'
      + '<nav>Menu</nav><p>Article body</p><footer>Copyright</footer></article>'
    );
    expect(section.text).toContain('# Outside headline');
    expect(section.text).toContain('Article body');
    for (const noise of ['By Writer', 'Menu', 'Copyright']) expect(section.text).not.toContain(noise);
    const result = renderTranslationSection('# عنوان\n**متن** [منبع](https://example.com) https://www.youtube.com/watch?v=abc', section);
    expect(result).toContain('<h1>عنوان</h1>');
    expect(result).toContain('<strong>متن</strong>');
    expect(result).toContain('>منبع</a>');
    expect(result).toContain('>ویدیو در یوتیوب</a>');
  });
  it('distinguishes a publisher denial from a parsing or model failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 })));
    try {
      await expect(fetchTranslationSource('https://www.bleepingcomputer.com/news/example/'))
        .rejects.toThrow('Publisher denied article access (HTTP 403)');
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('accepts public web origins and strips URL fragments', () => {
    expect(translationUrl('https://laravel.com/blog/example#code').href)
      .toBe('https://laravel.com/blog/example');
    expect(translationUrl('https://www.bleepingcomputer.com/news/example/').hostname)
      .toBe('www.bleepingcomputer.com');
    for (const url of [
      'https://127.0.0.1/', 'https://foo.internal/', 'file:///etc/hosts',
      'https://laravel.com@127.0.0.1/', 'https://laravel.com:444/',
    ]) {
      expect(() => translationUrl(url)).toThrow('Unsupported article origin');
    }
  });

  it('validates interleaved code and links in document order', () => {
    const [section] = extractTranslationSections(
      '<article><a href="/reference">Reference</a><pre><code>let a = 1</code></pre></article>',
      'https://example.com/article'
    );
    expect(section.text).toContain('[[SOURCE_1]]');
    expect(renderTranslationSection('منبع [[SOURCE_1]]\n[[SOURCE_0]]', section)).toContain('let a = 1');
  });

  it('splits a long paragraph without discarding its words', () => {
    const paragraph = 'A technical point and a measured result. '.repeat(130).trim();
    const sections = extractTranslationSections(`<article><p>${paragraph}</p></article>`);
    expect(sections.length).toBeGreaterThan(1);
    expect(sections.map(({ text }) => text.trim()).join(' ')).toBe(paragraph);
  });

  it('preserves code and links in an escaped Persian document section', () => {
    const [section] = extractTranslationSections(
      '<nav>Menu</nav><article><h2>Benchmark</h2><p>Measured 18 requests.</p>'
      + '<pre><code>if a &lt; b:\n  print(a)</code></pre>'
      + '<p><a href="https://example.com/data?x=1&amp;y=2">Data</a></p></article>'
    );
    expect(section.text).not.toContain('Menu');
    expect(section.text).toContain('Measured 18 requests.');
    const rendered = renderTranslationSection('نتیجه ۱۸ درخواست\n[[SOURCE_0]]\n<script>\n[[SOURCE_1]]', section);
    expect(rendered).toContain('<pre><code>if a &lt; b:\n  print(a)</code></pre>');
    expect(rendered).toContain('https://example.com/data?x=1&amp;y=2');
    expect(rendered).not.toContain('<script>');
    expect(() => renderTranslationSection('[[SOURCE_1]]', section)).toThrow('source markers');
  });

  it('rejects pages without an identified article body', () => {
    expect(() => extractTranslationSections('<body>Only a landing page</body>')).toThrow(/article body/i);
  });
});
