import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

function runQuotaScenario(scenario) {
  const script = `
    import { Database } from 'bun:sqlite';
    import { createModelCooldownGuard, createModelQuotaGuard, reserveModelCall } from './src/services/modelQuota.ts';
    import { buildGeminiUrl, callAndParse } from './src/services/geminiClient.ts';
    import { fetchArticleText } from './src/services/extract.ts';
    import { processRichTranslation } from './src/services/richTranslation.ts';
    import { extractRichArticle } from './src/services/richArticle.ts';
    import { ARTICLE_TRANSLATION_MODEL } from './src/utils/constants.ts';
    import { handleUpdate } from './src/bot/commands.ts';
    import { deliverCron } from './src/cron/deliver.ts';
    const sqlite = new Database(':memory:');
    sqlite.exec(await Bun.file('schema.sql').text());
    const db = {
      prepare(sql) {
        const prepare = (args = []) => ({
          bind: (...values) => prepare(values),
          first: async () => sqlite.query(sql).get(...args),
          all: async () => ({ results: sqlite.query(sql).all(...args) }),
          run: async () => ({ meta: sqlite.query(sql).run(...args) }),
        });
        return prepare();
      },
      batch: (queries) => Promise.all(queries.map((statement) => statement.run())),
    };
    const base = Date.parse('2026-07-07T06:59:50Z');
    const limits = { rpm: 2, inputTpm: 10, rpd: 3 };
    const reserve = (id, offset, inputTokens = 4, pool = 'shared') =>
      reserveModelCall(db, { id, pool, now: base + offset, inputTokens }, limits);
    ${scenario}
  `;
  return JSON.parse(execFileSync('bun', ['-e', script], { encoding: 'utf8' }));
}

it('honors provider cooldowns across calls, including Retry-After on overload', () => {
  expect(runQuotaScenario(`
    Date.now = () => base;
    let requests = 0;
    globalThis.fetch = async () => {
      requests++;
      return Response.json({ error: { message: 'busy' } }, { status: 503, headers: { 'Retry-After': '300' } });
    };
    const model = 'fixture';
    const call = (guard) => callAndParse(buildGeminiUrl(model), 'fixture', '{}', (text) => text, 'fixture', {
      maxAttempts: 3, retryDelaysMs: [0, 0], label: model, quota: { model, guard },
    }).catch((error) => error.status ?? error.message);
    const first = await call(createModelCooldownGuard(db));
    Date.now = () => base + 299_000;
    const deferred = await call(createModelCooldownGuard(db));
    Date.now = () => base + 300_000;
    const retried = await call(createModelCooldownGuard(db));
    console.log(JSON.stringify({ first, deferred, retried, requests }));
  `)).toEqual({ first: 503, deferred: 'MODEL_QUOTA_UNAVAILABLE', retried: 503, requests: 2 });
});

it('remembers a publisher denial per URL across extraction calls', () => {
  expect(runQuotaScenario(`
    const url = 'https://example.com/denied';
    const requests = [];
    globalThis.fetch = async (target) => {
      requests.push(target);
      return new Response(null, { status: target === url ? 403 : 404 });
    };
    await fetchArticleText(url, db);
    await fetchArticleText(url, db);
    await fetchArticleText('https://example.com/other', db);
    console.log(JSON.stringify({ requests, denials: sqlite.query("SELECT url FROM article_audit WHERE stage = 'publisher_access_denied'").values() }));
  `)).toEqual({
    requests: ['https://example.com/denied', 'https://example.com/other'],
    denials: [['https://example.com/denied']],
  });
});

it('reserves atomically against shared minute, token and Pacific day limits', () => {
  expect(runQuotaScenario(`
    const burst = await Promise.all([reserve('a', 0), reserve('b', 0), reserve('c', 0)]);
    const nextDayWithinMinute = await reserve('d', 10_000);
    const tokenBurst = await reserve('e', 60_000, 11);
    const nextMinute = await reserve('f', 60_000, 10);
    const nextDayMore = await reserve('g', 120_000);
    const lastToday = await reserve('h', 120_000);
    const dailyCap = await reserve('i', 180_000);
    const separatePool = await reserve('j', 180_000, 4, 'other');
    console.log(JSON.stringify({ burst, nextDayWithinMinute, tokenBurst, nextMinute, nextDayMore, lastToday, dailyCap, separatePool }));
  `)).toEqual({
    burst: [true, true, false], nextDayWithinMinute: false, tokenBurst: false,
    nextMinute: true, nextDayMore: true, lastToday: true, dailyCap: false, separatePool: true,
  });
});

it('shows only matching approved notes after the reader receives the complete translation', () => {
  expect(runQuotaScenario(`
    const url = 'https://example.com/article';
    const note = (id, text) => ({ id, evidence: 'source', text });
    const approved = note(3, 'یادداشت <تأییدشده>');
    const rejected = note(3, 'ردشده');
    const stale = note(3, 'نسخهٔ جدید');
    const next = note(12, 'یادداشت بعدی');
    sqlite.query('INSERT INTO rich_article_translations (url) VALUES (?)').run(url);
    sqlite.exec("INSERT INTO subscribers (chat_id) VALUES (17), (18)");
    sqlite.query("INSERT INTO rich_article_deliveries (url, chat_id, request_id, status) VALUES (?, 17, 1, 'complete'), (?, 18, 1, 'pending')").run(url, url);
    const metadata = sqlite.query('INSERT INTO rich_translation_metadata VALUES (?, ?, ?)');
    metadata.run(url, 3, JSON.stringify({ editorialNotes: [approved, rejected, stale] }));
    metadata.run(url, 12, JSON.stringify({ editorialNotes: [next] }));
    const review = sqlite.query('INSERT INTO rich_translation_note_reviews (url, first_unit_id, note_index, decision, reviewed_by, note) VALUES (?, ?, ?, ?, 9, ?)');
    review.run(url, 3, 1, 'approve', JSON.stringify(approved));
    review.run(url, 3, 2, 'reject', JSON.stringify(rejected));
    review.run(url, 3, 3, 'approve', JSON.stringify(note(3, 'نسخهٔ قدیمی')));
    review.run(url, 12, 1, 'approve', JSON.stringify(next));
    const replies = [];
    globalThis.fetch = async (_, request) => {
      replies.push(JSON.parse(request.body));
      return Response.json({ result: { message_id: 1 } });
    };
    const env = { DB: db, BOT_TOKEN: 'fixture' };
    const command = (chat, sender, suffix = '') => handleUpdate({
      message: { chat: { id: chat }, from: { id: sender }, message_id: 1, text: '/translation_notes ' + url + suffix },
    }, env);
    await command(17, 17);
    await command(17, 17, ' 12');
    await command(18, 18);
    await command(-20, 17);
    const [page, nextPage, pending] = replies.map(({ text }) => text);
    console.log(JSON.stringify({
      count: replies.length,
      approved: page?.includes('&lt;تأییدشده&gt;'),
      nextCursor: page?.includes('/translation_notes ' + url + ' 12'),
      hidden: page && !['ردشده', 'نسخهٔ جدید', 'نسخهٔ قدیمی', 'یادداشت بعدی'].some((text) => page.includes(text)),
      next: nextPage?.includes('یادداشت بعدی'),
      pending: pending?.includes('پیدا نکردم') && !pending.includes('&lt;تأییدشده&gt;'),
    }));
  `)).toEqual({ count: 3, approved: true, nextCursor: true, hidden: true, next: true, pending: true });
});

it('holds new translation requests and already prepared articles from unapproved publication hosts', () => {
  expect(runQuotaScenario(`
    const url = 'https://unapproved.example/article';
    sqlite.exec("INSERT INTO subscribers (chat_id) VALUES (17)");
    sqlite.query("INSERT INTO sources (id, name, url) VALUES (1, 'Fixture', ?)").run('https://unapproved.example/feed');
    sqlite.query("INSERT INTO articles (id, source_id, url, url_hash, title, status) VALUES (1, 1, ?, 'a', 'Entry', 'done')").run(url);
    sqlite.query('INSERT INTO rich_article_translations (url, parts) VALUES (?, ?)').run(url, JSON.stringify([{html:'<p>Ready</p>'}]));
    sqlite.query('INSERT INTO rich_article_links VALUES (1, ?)').run(url);
    const calls = [];
    globalThis.fetch = async (target, request) => {
      calls.push({ method: new URL(target).pathname.split('/').at(-1), body: JSON.parse(request.body) });
      return Response.json({ result: { message_id: 1 } });
    };
    const env = { DB: db, BOT_TOKEN: 'fixture', GEMINI_API_KEY: 'fixture', AGENTIC_PUBLICATION_HOSTS: '["approved.example"]' };
    await handleUpdate({ message: { chat: { id: 17 }, from: { id: 17 }, message_id: 1, text: '/translate ' + url } }, env);
    const sent = await deliverCron(env, true);
    const requests = sqlite.query('SELECT COUNT(*) AS count FROM rich_article_deliveries').get().count;
    console.log(JSON.stringify({ sent, requests, calls: calls.map(({ method }) => method), held: calls[0]?.body?.text?.includes('مجوز') }));
  `)).toEqual({ sent: false, requests: 0, calls: ['sendMessage'], held: true });
});

it('uses full RSS content for translation without treating a long description as a full article', () => {
  expect(runQuotaScenario(`
    const feed = 'https://go.dev/blog/feed';
    const description = 'A detailed but incomplete excerpt. '.repeat(40);
    const content = 'The complete body from RSS. '.repeat(40);
    const articles = ['https://go.dev/blog/excerpt', 'https://go.dev/blog/full', 'https://go.dev/blog/locked'];
    const xml = '<rss><channel><item><title>Excerpt</title><link>' + articles[0] + '</link>'
      + '<description><![CDATA[<p>' + description + '</p>]]></description></item>'
      + '<item><title>Complete</title><link>' + articles[1] + '</link>'
      + '<content:encoded><![CDATA[<p>' + content + '</p>]]></content:encoded></item>'
      + '<item><title>Restricted</title><link>' + articles[2] + '</link>'
      + '<content:encoded><![CDATA[<p>' + content + '</p>]]></content:encoded></item></channel></rss>';
    const env = { DB: db, BOT_TOKEN: 'fixture', GEMINI_API_KEY: 'fixture' };
    const calls = [];
    globalThis.fetch = async (target, request) => {
      if (String(target) === feed) return new Response(xml);
      if (new URL(target).hostname === 'go.dev') return new Response(null, { status: String(target) === articles[2] ? 403 : 404 });
      const { context, text_units } = JSON.parse(JSON.parse(request.body).contents[0].parts[0].text);
      calls.push(context);
      const text = JSON.stringify({ translations: text_units });
      return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
    };
    for (const url of articles) {
      sqlite.query('INSERT INTO rich_article_translations (url, feed_url) VALUES (?, ?)').run(url, feed);
      sqlite.query('INSERT INTO rich_article_deliveries (url, chat_id, request_id) VALUES (?, 1, 1)').run(url);
      await processRichTranslation(env);
    }
    console.log(JSON.stringify({ calls, parts: sqlite.query('SELECT parts IS NOT NULL AS ready FROM rich_article_translations ORDER BY url').all().map(({ ready }) => ready) }));
  `)).toEqual({ calls: ['Complete'], parts: [0, 1, 0] });
});

it('corrects only units flagged for source checks and holds unresolved corrections', () => {
  expect(runQuotaScenario(`
    const calls = [];
    let unresolved = false;
    globalThis.fetch = async (_, request) => {
      const { text_units, correction } = JSON.parse(JSON.parse(request.body).contents[0].parts[0].text);
      calls.push(text_units.map(({ id }) => id));
      const text = JSON.stringify({
        translations: text_units.map(({ id }) => ({ id, text: correction ? 'اصلاح دقیق' : 'ترجمه اولیه' })),
        warnings: !correction || unresolved ? [{ id: 1, code: 'CHECK_SOURCE' }] : [],
      });
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] });
    };
    const env = {
      DB: db, BOT_TOKEN: 'fixture', GEMINI_API_KEY: 'fixture', AGENTIC_TRANSLATION_QA: 'true',
      GEMINI_TRANSLATION_QUOTAS: JSON.stringify({
        [ARTICLE_TRANSLATION_MODEL]: { pool: 'qa', verifiedFree: true, rpm: 10, rpd: 16, inputTpm: 200000 },
      }),
    };
    for (const slug of ['corrected', 'held']) {
      const url = 'https://example.com/' + slug;
      const template = extractRichArticle('<article><h1>Title</h1><p>Body</p></article>', url);
      sqlite.query('INSERT INTO rich_article_translations (url, template) VALUES (?, ?)').run(url, JSON.stringify(template));
      sqlite.query('INSERT INTO rich_article_deliveries (url, chat_id, request_id) VALUES (?, 1, 1)').run(url);
      await processRichTranslation(env);
      unresolved = true;
    }
    const [corrected, held] = sqlite.query('SELECT parts, failure FROM rich_article_translations ORDER BY url').all();
    console.log(JSON.stringify({ calls, corrected: corrected.parts?.includes('اصلاح دقیق'), held: held.parts === null && Boolean(held.failure) }));
  `)).toEqual({ calls: [[0, 1], [1], [0, 1], [1]], corrected: true, held: true });
});

it.each([
  { autoApprove: true, manualRejection: false },
  { autoApprove: false, manualRejection: false },
  { autoApprove: true, manualRejection: true },
])('stores a sourced note without overriding a review (%j)', ({ autoApprove, manualRejection }) => {
  expect(runQuotaScenario(`
    const url = 'https://huggingface.co/blog/fixture';
    const reference = 'https://docs.github.com/example-reference';
    const skipped = 'https://github.com/example/unneeded';
    const template = extractRichArticle(
      '<article><h1>Title</h1><p>Body <a href="' + skipped + '">unneeded</a> and <a href="' + reference + '">docs</a>.</p></article>',
      url,
    );
    sqlite.query('INSERT INTO rich_article_translations (url, template) VALUES (?, ?)').run(url, JSON.stringify(template));
    sqlite.query('INSERT INTO rich_article_deliveries (url, chat_id, request_id) VALUES (?, 1, 1)').run(url);
    if (${manualRejection}) {
      sqlite.query('INSERT INTO rich_translation_metadata VALUES (?, 0, ?)').run(url, '{}');
      const rejected = {
        id: 1, evidence: template.units[1].text.slice(0, 240), text: 'توضیح تکمیلی',
        references: [{ url: reference, evidence: 'Official reference.' }],
      };
      sqlite.query("INSERT INTO rich_translation_note_reviews (url, first_unit_id, note_index, reviewed_by, decision, note) VALUES (?, 0, 1, 17, 'reject', ?)").run(url, JSON.stringify(rejected));
    }
    const calls = [];
    globalThis.fetch = async (target, request) => {
      if (String(target) === reference) {
        calls.push('selected reference');
        return new Response('<article><p>Official reference.</p></article>', { headers: { 'Content-Type': 'text/html' } });
      }
      if (String(target) === skipped) throw new Error('Unselected reference fetched');
      const { contents } = JSON.parse(request.body);
      const input = JSON.parse(contents[0].parts[0].text);
      let output;
      if (input.text_units) {
        calls.push('translation');
        output = {
          translations: input.text_units, warnings: [{ id: 1, code: 'CONTEXT_MISSING', question: 'What is the feature?' }],
          editorialNotes: [{ id: 1, evidence: 'Body', text: 'پیشنهاد مدل' }],
        };
      } else if (input.candidates) {
        calls.push(input.question);
        output = { sourceIds: [2] };
      } else {
        calls.push('synthesis');
        output = { sourceId: 2, evidence: 'Official reference.', text: 'توضیح تکمیلی' };
      }
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(output) }] } }] });
    };
    const env = {
      DB: db, BOT_TOKEN: 'fixture', GEMINI_API_KEY: 'fixture',
      AGENTIC_CONTEXT_AUTO_APPROVE: '${autoApprove}',
      GEMINI_ARTICLE_LINK_QUOTAS: '{"gemma-4-31b-it":{"verifiedFree":true,"pool":"gemma-4","rpm":2,"inputTpm":12000,"rpd":6}}',
    };
    await processRichTranslation(env);
    const parts = sqlite.query('SELECT parts FROM rich_article_translations').get().parts;
    const metadata = JSON.parse(sqlite.query('SELECT metadata FROM rich_translation_metadata').get().metadata);
    const reviews = sqlite.query('SELECT note_index, reviewed_by, decision, note FROM rich_translation_note_reviews').all();
    console.log(JSON.stringify({
      calls, sources: metadata.editorialNotes[0].references, outsideTranslation: !parts.includes('توضیح تکمیلی'),
      approvals: reviews.map(({ note_index, reviewed_by, decision, note }) =>
        [note_index, reviewed_by, decision, note === JSON.stringify(metadata.editorialNotes[0])]),
      notes: metadata.editorialNotes.length,
    }));
  `)).toEqual({
    calls: ['translation', 'What is the feature?', 'selected reference', 'synthesis'],
    sources: [{ url: 'https://docs.github.com/example-reference', evidence: 'Official reference.' }],
    outsideTranslation: true,
    approvals: manualRejection ? [[1, 17, 'reject', true]] : autoApprove ? [[1, 0, 'approve', true]] : [],
    notes: 2,
  });
});

it('rejects repeated reservation IDs and missing limits', () => {
  expect(runQuotaScenario(`
    const first = await reserve('a', 0);
    const duplicate = await reserve('a', 120_000);
    const unknown = await reserveModelCall(db, { id: 'b', pool: 'shared', now: base, inputTokens: 1 }, undefined);
    console.log(JSON.stringify([first, duplicate, unknown]));
  `)).toEqual([true, false, false]);
});

it('resets the daily limit at 08:00 UTC in Pacific standard time', () => {
  expect(runQuotaScenario(`
    const beforeMidnight = Date.parse('2026-12-07T07:59:59Z');
    const reserveDaily = (id, offset) => reserveModelCall(
      db, { id, pool: 'winter', now: beforeMidnight + offset, inputTokens: 1 },
      { rpm: 3, inputTpm: 10, rpd: 1 },
    );
    console.log(JSON.stringify([
      await reserveDaily('a', 0),
      await reserveDaily('b', 500),
      await reserveDaily('c', 1_000),
    ]));
  `)).toEqual([true, false, true]);
});

it('allows only configured free models and meters UTF-8 bytes against their shared pool', () => {
  expect(runQuotaScenario(`
    const config = { rpm: 10, inputTpm: 3, rpd: 10, pool: 'one', verifiedFree: true };
    const guard = createModelQuotaGuard(db, JSON.stringify({
      primary: config, alias: config, unverified: { ...config, verifiedFree: false },
    }));
    console.log(JSON.stringify([
      await guard('unverified', 'x'),
      await guard('unknown', 'x'),
      await guard('primary', 'آب'),
      await guard('primary', 'آ'),
      await guard('alias', 'آ'),
      createModelQuotaGuard(db, undefined) === undefined,
    ]));
  `)).toEqual([false, false, false, true, false, true]);
});

it('persists shared-pool cooldowns across guards, including midnight after a DST change', () => {
  expect(runQuotaScenario(`
    let now = Date.parse('2026-03-08T09:30:00Z');
    Date.now = () => now;
    const model = { rpm: 10, inputTpm: 100, rpd: 10, pool: 'one', verifiedFree: true };
    const config = JSON.stringify({ primary: model, alias: model, separate: { ...model, pool: 'two' } });
    const primary = createModelQuotaGuard(db, config);
    await primary.recordRateLimit('primary', null, [{
      violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
    }]);
    const afterRestart = createModelQuotaGuard(db, config);
    now = Date.parse('2026-03-09T06:59:59Z');
    const before = await afterRestart('alias', 'test');
    const unrelated = await afterRestart('separate', 'test');
    now = Date.parse('2026-03-09T07:01:00Z');
    const after = await afterRestart('alias', 'test');
    await primary.recordRateLimit('alias', '600', []);
    await primary.recordRateLimit('primary', '60', []);
    now += 90_000;
    const retryAfter = await afterRestart('alias', 'test');
    now += 510_000;
    const afterRetry = await afterRestart('alias', 'test');
    console.log(JSON.stringify({ before, unrelated, after, retryAfter, afterRetry }));
  `)).toEqual({ before: false, unrelated: true, after: true, retryAfter: false, afterRetry: true });
});

it('reports remaining daily capacity for an approved model pool', () => {
  expect(runQuotaScenario(`
    const model = { rpm: 10, inputTpm: 100, rpd: 3, pool: 'one', verifiedFree: true };
    const guard = createModelQuotaGuard(db, JSON.stringify({ primary: model, alias: model }));
    const before = await guard.remainingDaily('primary');
    await guard('alias', 'test');
    const after = await guard.remainingDaily('primary');
    await guard.recordRateLimit('alias', '120', []);
    console.log(JSON.stringify([before, after, await guard.remainingDaily('primary'), await guard.remainingDaily('unknown')]));
  `)).toEqual([3, 2, 0, 0]);
});

it('defers a translation without spending a failure attempt, then resumes from its saved units', () => {
  expect(runQuotaScenario(`
    const url = 'https://example.com/article';
    const template = extractRichArticle('<article><h1>Tool Calling</h1><p>Tool Calling workflow</p></article>', url);
    sqlite.query('INSERT INTO rich_article_translations (url, template, translated) VALUES (?, ?, ?)')
      .run(url, JSON.stringify(template), JSON.stringify(['Tool Calling (فراخوانی ابزار)']));
    sqlite.query('INSERT INTO rich_article_deliveries (url, chat_id, request_id) VALUES (?, 1, 1)').run(url);
    const env = { DB: db, BOT_TOKEN: 'fixture', GEMINI_API_KEY: 'fixture', GEMINI_TRANSLATION_QUOTAS: '{}' };
    const calls = [];
    globalThis.fetch = async (target, request) => {
      const { text_units } = JSON.parse(JSON.parse(request.body).contents[0].parts[0].text);
      calls.push({
        path: new URL(target).pathname,
        ids: text_units.map(({ id }) => id),
        form: text_units[0].approved_terms[0].form,
      });
      if (calls.length === 1) return Response.json({ error: { message: 'rate limited' } }, { status: 429 });
      const text = JSON.stringify({
        translations: [{ id: 1, text: 'گردش کار [[KEEP_0]]' }],
        editorialNotes: [
          { id: 1, evidence: 'Tool Calling workflow', text: 'یادداشت جداگانه' },
          { id: 1, evidence: 'invented evidence', text: 'یادداشت نامعتبر' },
          { id: 0, evidence: 'Tool Calling', text: 'یادداشت بخش قبلی' },
        ],
        glossarySuggestions: [
          { id: 1, sourceTerm: 'workflow', preferredForm: 'گردش کار' },
          { id: 1, sourceTerm: 'benchmark', preferredForm: 'آزمون' },
        ],
        warnings: [{ id: 1, code: 'AMBIGUOUS_TERM' }, { id: 1, code: 'PUBLISH' }],
      });
      return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
    };
    await processRichTranslation(env);
    const deferred = sqlite.query('SELECT translated, attempts, failure, lease_id, retry_at IS NOT NULL AS deferred FROM rich_article_translations').get();
    const deferredCalls = calls.length;
    sqlite.exec('UPDATE rich_article_translations SET retry_at = NULL');
    env.GEMINI_TRANSLATION_QUOTAS = JSON.stringify({
      [ARTICLE_TRANSLATION_MODEL]: { pool: 'translation', verifiedFree: true, rpm: 4, rpd: 16, inputTpm: 200000 },
    });
    await processRichTranslation(env);
    const providerDeferred = sqlite.query('SELECT translated, attempts, failure, lease_id, retry_at IS NOT NULL AS deferred FROM rich_article_translations').get();
    sqlite.exec('UPDATE rich_article_translations SET retry_at = NULL');
    const resumedAt = Date.now() + 120_000;
    Date.now = () => resumedAt;
    await processRichTranslation(env);
    const html = JSON.parse(sqlite.query('SELECT parts FROM rich_article_translations').get().parts)[0].html;
    const metadata = JSON.parse(sqlite.query('SELECT metadata FROM rich_translation_metadata WHERE url = ? AND first_unit_id = 1').get(url).metadata);
    console.log(JSON.stringify({
      deferred, deferredCalls, calls, providerDeferred, metadata,
      restored: html.includes('<h1>Tool Calling (فراخوانی ابزار)</h1><p>گردش کار Tool Calling</p>'),
      editorialContentPublished: html.includes('یادداشت جداگانه'),
    }));
  `)).toEqual({
    deferred: { translated: JSON.stringify(['Tool Calling (فراخوانی ابزار)']), attempts: 0, failure: null, lease_id: null, deferred: 1 },
    deferredCalls: 0,
    providerDeferred: { translated: JSON.stringify(['Tool Calling (فراخوانی ابزار)']), attempts: 0, failure: null, lease_id: null, deferred: 1 },
    calls: Array(2).fill({ path: '/v1beta/models/gemini-4-hydrogen:generateContent', ids: [1], form: 'Tool Calling' }),
    restored: true,
    editorialContentPublished: false,
    metadata: {
      editorialNotes: [{ id: 1, evidence: 'Tool Calling workflow', text: 'یادداشت جداگانه' }],
      glossarySuggestions: [{ id: 1, sourceTerm: 'workflow', preferredForm: 'گردش کار' }],
      warnings: [{ id: 1, code: 'AMBIGUOUS_TERM' }],
    },
  });
});
