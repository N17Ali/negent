import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

const setup = `
  import { Database } from 'bun:sqlite';
  const sqlite = new Database(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  sqlite.exec(await Bun.file('schema.sql').text());
  const prepare = (sql, args = []) => ({
    bind: (...values) => prepare(sql, values),
    first: async () => sqlite.query(sql).get(...args),
    all: async () => ({ results: sqlite.query(sql).all(...args) }),
    run: async () => ({ meta: sqlite.query(sql).run(...args) }),
    batch: () => ({ results: sqlite.query(sql).all(...args) }),
  });
  const db = { prepare, batch: async (statements) => sqlite.transaction(() =>
    statements.map((statement) => statement.batch()))() };
  const env = { DB: db, EDITORIAL_V2: 'true', BOT_TOKEN: 'offline', GEMINI_API_KEY: 'offline' };
  const report = console.log;
  console.log = () => {};
  const answer = (value) => Response.json({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(value) }] } }],
  });
`;

function run(body) {
  return JSON.parse(execFileSync('bun', ['-e', setup + body], { encoding: 'utf8' }));
}

it('drains a large urgent queue across minute ticks, respecting cooldowns and delivery order', () => {
  const result = run(`
    import { deliverNews } from './src/cron/editorial';
    sqlite.exec(\"WITH RECURSIVE recipients(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM recipients WHERE i<101) INSERT INTO subscribers (chat_id) SELECT i FROM recipients\");
    const insert = sqlite.query(\"INSERT INTO editorial_news (event_key,route,title,url,excerpt,discovered_at,summary_fa) VALUES (?, 'urgent_news', ?, 'https://example.com/news', '', datetime('now', ?), ?)\");
    insert.run('old', 'Old', '-80 minutes', 'قدیمی‌تر');
    insert.run('new', 'New', '-5 minutes', 'جدیدتر');
    const deliveries = [];
    globalThis.fetch = async (_, options) => {
      const { chat_id, text } = JSON.parse(options.body);
      deliveries.push([chat_id, text.includes('قدیمی‌تر') ? 'old' : 'new']);
      if (deliveries.length === 1) return Response.json({ parameters: { retry_after: 90 } }, { status: 429 });
      if (chat_id === 2) return Response.json({ description: 'blocked' }, { status: 403 });
      return Response.json({ result: { message_id: deliveries.length } });
    };
    await deliverNews(env, true);
    await deliverNews(env, true);
    const duringCooldown = deliveries.length;
    sqlite.exec(\"UPDATE editorial_news_cooldown SET retry_at = datetime('now', '-1 second'); UPDATE editorial_news_deliveries SET retry_at = datetime('now', '-1 second')\");
    for (let tick = 0; tick < 30; tick++) await deliverNews(env, true);
    report(JSON.stringify({ duringCooldown, total: deliveries.length, firstNew: deliveries.findIndex(([, event]) => event === 'new'),
      active: sqlite.query('SELECT is_active FROM subscribers WHERE chat_id = 2').get().is_active,
      sent: sqlite.query(\"SELECT COUNT(*) AS n FROM editorial_news_deliveries WHERE state = 'sent'\").get().n }));
  `);
  expect(result).toEqual({ duringCooldown: 1, total: 202, firstNew: 102, active: 0, sent: 200 });
});

it('retries transient webhook processing failures and acknowledges a completed update only once', () => {
  const result = run(`
    import worker from './src/index';
    const config = { ...env, TELEGRAM_WEBHOOK_SECRET: 'test-secret' };
    let attempts = 0;
    globalThis.fetch = async () => ++attempts === 1 ? Response.json({}, { status: 503 })
      : Response.json({ result: { message_id: 24 } });
    const call = () => worker.fetch(new Request('https://worker.example/webhook', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'test-secret' },
      body: JSON.stringify({ update_id: 100, message: { text: '/start', chat: { id: 19 }, message_id: 1 } }),
    }), config, {});
    report(JSON.stringify({ statuses: [(await call()).status, (await call()).status, (await call()).status], attempts }));
  `);
  expect(result).toEqual({ statuses: [503, 200, 200], attempts: 2 });
});

it('matches allowed HTTPS hosts with default ports and host-only feed URLs', () => {
  const result = run(`
    import { canPublishFullTranslation, publicationHostFilter } from './src/services/publicationPolicy';
    const query = sqlite.query('WITH a(url) AS (VALUES (?1)) SELECT ' + publicationHostFilter('a.url') + ' AS allowed FROM a');
    const urls = ['https://example.com:443/a', 'https://example.com', 'HTTPS://EXAMPLE.COM?x=1',
      'https://example.com.evil.test/a', 'https://other.example/a', 'http://example.com/a'];
    report(JSON.stringify(urls.map(url => [canPublishFullTranslation(url, ['example.com']), query.get(url, '[\"example.com\"]').allowed === 1])));
  `);
  expect(result).toEqual([[true, true], [true, true], [true, true], [false, false], [false, false], [false, false]]);
});

it('defers a transient article read and falls back when the editorial model is unavailable', () => {
  const result = run(`
    import { selectEditorial } from './src/cron/editorial';
    sqlite.exec(\"INSERT INTO sources (id, name, url) VALUES (1, 'Fixture', 'https://example.com/feed'); INSERT INTO articles (id, source_id, url, url_hash, title) VALUES (1, 1, 'https://example.com/article', 'article', 'Fixture')\");
    const models = [];
    globalThis.fetch = async (target) => {
      const url = new URL(target);
      if (url.hostname === 'example.com') return new Response(null, { status: 503 });
      const model = url.pathname.split('/').at(-1).split(':')[0];
      models.push(model);
      if (models.length === 1) return Response.json({}, { status: 503 });
      return answer({ decisions: [{ id: 1, route: 'inspect', reason: 'needs a full read' }] });
    };
    await selectEditorial(env);
    await selectEditorial(env);
    report(JSON.stringify({ models, status: sqlite.query('SELECT status FROM articles WHERE id = 1').get().status,
      deferred: !!sqlite.query(\"SELECT 1 FROM editorial_inspection_retry WHERE article_id = 1 AND retry_at > datetime('now')\").get() }));
  `);
  expect(result).toEqual({ models: ['gemini-3.5-flash-lite', 'gemma-4-31b-it'], status: 'raw', deferred: true });
});

it('sends and checkpoints a large bulletin as separate MP3 uploads', () => {
  const result = run(`
    import { runBackgroundJobs } from './src/cron/bulletin';
    import { AUDIO_MODEL, AUDIO_VOICE, AUDIO_LANGUAGE_CODE } from './src/utils/constants';
    const day = '2026-12-03';
    sqlite.exec(\"INSERT INTO subscribers (chat_id, is_admin) VALUES (1, 1)\");
    sqlite.query(\"INSERT INTO bulletin_editions (edition_day, cutoff_at, story_ids, script) VALUES (?, ?, '[]', ?)\")
      .run(day, day + ' 04:45:00', 'خبر اول\\n\\nخبر دوم');
    const put = sqlite.query('INSERT INTO bulletin_audio (edition_day, chunk_index, part_index, pcm) VALUES (?, ?, 0, ?)');
    put.run(day, -1, new TextEncoder().encode([AUDIO_MODEL, AUDIO_VOICE, AUDIO_LANGUAGE_CODE, '12k', '330', 'mp3-v1'].join('/')));
    put.run(day, 0, new Uint8Array(600_000));
    put.run(day, 1, new Uint8Array(600_000));
    const uploads = [];
    globalThis.fetch = async (_, options) => {
      const audio = options.body.get('audio');
      uploads.push({ bytes: audio.size, type: audio.type, title: options.body.get('title').split(' · ').at(-1) });
      return Response.json({ result: { message_id: uploads.length } });
    };
    const options = { ...env, EDITORIAL_V2: 'false' };
    for (let minute = 30; minute < 33; minute++) await runBackgroundJobs(options, false, Date.parse(day + 'T05:' + minute + ':00Z'));
    report(JSON.stringify({ uploads, status: sqlite.query('SELECT status FROM bulletin_deliveries').get().status }));
  `);
  expect(result).toEqual({ uploads: [
    { bytes: 600_000, type: 'audio/mpeg', title: '1/2' },
    { bytes: 600_000, type: 'audio/mpeg', title: '2/2' },
  ], status: 'sent' });
});

it('sends bulletin dialogue to speech synthesis with separate voices and no spoken directions', () => {
  const result = run(`
    import { runBackgroundJobs } from './src/cron/bulletin';
    const day = '2026-12-10';
    const script = { model: 'gemini-4-hydrogen', sections: [
      [{ speaker: 'presenter', text: 'Valve چه خبری داده؟' },
       { speaker: 'commentator', text: 'اطلاعیه به Portal 2 مربوط می‌شود.' }],
      [{ speaker: 'presenter', text: 'روزتون بخیر.' }],
    ] };
    sqlite.exec("INSERT INTO subscribers (chat_id, is_admin) VALUES (1, 1)");
    sqlite.query("INSERT INTO bulletin_editions (edition_day, cutoff_at, story_ids, script) VALUES (?, ?, '[]', ?)")
      .run(day, day + ' 04:45:00', JSON.stringify(script));
    const calls = [];
    globalThis.fetch = async (target, options) => {
      if (new URL(target).hostname === 'api.telegram.org') {
        calls.push({ upload: options.body.get('audio').size });
        return Response.json({ result: { message_id: 24 } });
      }
      const request = JSON.parse(options.body);
      calls.push(request);
      return Response.json({ status: 'completed', steps: [{ type: 'model_output',
        content: [{ type: 'audio', data: Buffer.alloc(48000).toString('base64') }] }] });
    };
    for (let minute = 30; minute < 33; minute++) {
      await runBackgroundJobs(env, false, Date.parse(day + 'T05:' + minute + ':00Z'));
    }
    report(JSON.stringify({ calls, status: sqlite.query('SELECT status FROM bulletin_deliveries').get().status }));
  `);
  expect(result.calls).toHaveLength(3);
  const [dialogue, closing, telegram] = result.calls;
  expect(dialogue.model).toBe('gemini-3.8-flash-lite-tts');
  expect(dialogue.response_format).toEqual({ type: 'audio', mime_type: 'audio/l16', sample_rate: 24000 });
  expect(dialogue.generation_config.speech_config.speakers).toEqual([
    { speaker: 'presenter', voice: 'Charon' }, { speaker: 'commentator', voice: 'Kore' },
  ]);
  expect(dialogue.input[0].content.map(({ text }) => text)).toEqual([
    'Valve چه خبری داده؟', 'اطلاعیه به Portal 2 مربوط می‌شود.',
  ]);
  expect(dialogue.input[0].content[0].annotations[0].style).toContain('/vælv/');
  expect(closing.generation_config.speech_config).toEqual([{ voice: 'Charon' }]);
  expect(telegram.upload).toBeGreaterThan(0);
  expect(result.status).toBe('sent');
});

it('reviews the Fluent Bit case study, rejects a narrow tutorial, translates once, and routes both news types into the bulletin', () => {
  const result = run(`
    import { selectEditorial, prepareNews, deliverNews } from './src/cron/editorial';
    import { prepareBulletin } from './src/cron/bulletin';
    sqlite.exec("INSERT INTO sources (id, name, url) VALUES (1, 'Fixture', 'https://example.com/feed'); INSERT INTO subscribers (chat_id) VALUES (7)");
    const insert = sqlite.query('INSERT INTO articles (id, source_id, url, url_hash, title, content_snippet) VALUES (?, 1, ?, ?, ?, ?)');
    const proof = 'A configuration change reduced Fluent Bit CPU usage by 50 percent at OpenAI.';
    const urgent = 'The provider doubled the limits on all existing production inference endpoints today.';
    const regular = 'The new transcription model reduces word error rates and uses substantially less memory.';
    insert.run(1, 'https://example.com/case', 'a', 'How one line freed 30,000 cores', 'A production logging investigation');
    insert.run(2, 'https://example.com/urgent', 'b', 'Inference limits change today', urgent);
    insert.run(3, 'https://example.com/ordinary', 'c', 'Transcription model', regular);
    insert.run(4, 'https://example.com/duplicate', 'd', 'Second report on inference limits', urgent);
    insert.run(5, 'https://example.com/framework', 'e', 'A tiny Next.js trick', 'A new option changes one framework feature');
    const calls = [];
    globalThis.fetch = async (target, options) => {
      const url = new URL(target);
      if (url.hostname === 'example.com') {
        return new Response('<article><h1>Logging</h1><p>' + proof + '</p><p>' +
          ('Profiling showed excessive syscalls during line-by-line logging, a lesson engineers can apply to telemetry. ').repeat(9) + '</p></article>',
          { headers: { 'Content-Type': 'text/html' } });
      }
      if (url.hostname === 'api.telegram.org') {
        const body = JSON.parse(options.body);
        calls.push({ telegram: url.pathname.split('/').at(-1), text: body.text });
        return Response.json({ result: { message_id: 24 } });
      }
      const model = url.pathname.split('/').at(-1).split(':')[0];
      calls.push({ model });
      const requestText = JSON.parse(options.body).contents[0].parts[0].text;
      if (requestText.startsWith('Write a faithful Persian news brief')) return answer({ stories: [
        { eventKey: 'inference-limits-double', summary: 'سقف استفاده از همهٔ نقاط دسترسی استنتاج امروز دو برابر شده است.' },
        { eventKey: 'transcription-model-update', summary: 'مدل جدید تبدیل گفتار به متن خطای کمتری دارد و حافظهٔ کمتری مصرف می‌کند.' },
      ] });
      if (model === 'gemini-4-hydrogen') return answer({
        sections: [[
          { speaker: 'presenter', text: 'سقف استفاده بیشتر شد.' },
          { speaker: 'commentator', text: 'مدل جدید تبدیل گفتار بهتر شد.' },
          { speaker: 'presenter', text: 'روزتون بخیر.' },
        ]],
      });
      const content = JSON.parse(requestText);
      const feature = { id: 1, route: 'feature', reason: 'علت پنهان مصرف زیاد پردازنده', evidence: proof, surprise: 5, mechanism: 5, transfer: 5 };
      return answer({ decisions: content.review ? [feature] : [feature,
        { id: 2, route: 'urgent_news', reason: 'اثر آن از امروز شروع می‌شود', evidence: urgent, eventKey: 'inference-limits-double' },
        { id: 3, route: 'bulletin_news', reason: 'پیشرفت کاربردی است', evidence: regular, eventKey: 'transcription-model-update' },
        { id: 4, route: 'urgent_news', reason: 'پوشش دوبارهٔ همان اتفاق', evidence: urgent, eventKey: 'inference-limits-double' },
        { id: 5, route: 'reject', reason: 'نکته‌ای مختص فریم‌ورک' },
      ] });
    };
    await selectEditorial(env);
    await prepareNews(env);
    await Promise.all([deliverNews(env, true), deliverNews(env, true)]);
    sqlite.exec("UPDATE editorial_news SET ready_at='2026-12-08 20:00:00'");
    await prepareBulletin(env, new Date('2026-12-09T05:00:00Z'));
    report(JSON.stringify({
      routes: sqlite.query('SELECT route FROM editorial_decisions ORDER BY article_id').values().flat(),
      sends: calls.filter((entry) => entry.telegram),
      confirmed: sqlite.query("SELECT COUNT(*) AS n FROM editorial_news_deliveries WHERE state = 'sent' AND sent_at IS NOT NULL").get().n,
      models: calls.filter((entry) => entry.model).map((entry) => entry.model),
      bulletin: sqlite.query('SELECT story_ids, script FROM bulletin_editions').get(),
    }));
  `);
  expect(result.routes).toEqual(['feature', 'urgent_news', 'bulletin_news', 'urgent_news', 'reject']);
  expect(result.models.slice(0, 2)).toEqual(['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
  expect(result.models.slice(2, 4)).toEqual(['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
  expect(result.models.at(-1)).toBe('gemini-4-hydrogen');
  expect(result.sends).toHaveLength(1);
  expect(result.confirmed).toBe(1);
  expect(result.sends[0]).toMatchObject({ telegram: 'sendMessage', text: expect.stringContaining('سقف استفاده') });
  expect(JSON.parse(result.bulletin.story_ids)).toEqual(['inference-limits-double', 'transcription-model-update']);
  expect(JSON.parse(result.bulletin.script).model).toBe('gemini-4-hydrogen');
  expect(result.bulletin.script).toContain('سقف استفاده');
  expect(result.bulletin.script).toContain('مدل جدید تبدیل گفتار');
});

it('reclassifies only unstarted legacy queue entries and disables focused feeds without dropping data', () => {
  const result = run(`
    sqlite.exec(await Bun.file('seed.sql').text());
    sqlite.exec("UPDATE sources SET active = 1 WHERE name = 'Rust Blog'");
    const insert = sqlite.query(` + "`" + `INSERT INTO articles (id, source_id, url, url_hash, title, status)
      SELECT ?, id, ?, ?, 'Story', 'done' FROM sources WHERE name = ?` + "`" + `);
    insert.run(1, 'https://example.com/legacy-1', 'a', 'TechCrunch');
    insert.run(2, 'https://example.com/legacy-2', 'b', 'TechCrunch');
    insert.run(3, 'https://example.com/legacy-3', 'c', 'Rust Blog');
    sqlite.exec("INSERT INTO delivery_log (article_id, chat_id) VALUES (2, 7)");
    const activate = await Bun.file('scripts/activate-editorial.sql').text();
    sqlite.exec(activate);
    sqlite.exec(activate);
    report(JSON.stringify({
      queue: sqlite.query('SELECT status FROM articles ORDER BY id').values().flat(),
      rust: sqlite.query("SELECT active FROM sources WHERE name = 'Rust Blog'").get().active,
      cncf: sqlite.query("SELECT active FROM sources WHERE name = 'CNCF'").get().active,
      sent: sqlite.query('SELECT COUNT(*) AS n FROM delivery_log').get().n,
    }));
  `);
  expect(result).toEqual({ queue: ['raw', 'done', 'done'], rust: 0, cncf: 1, sent: 1 });
});

it('limits distinct articles under concurrent send attempts without limiting continuations or a new Tehran day', () => {
  const result = run(`
    import { deliverRichTranslation } from './src/services/richTranslation';
    import { editorialDay } from './src/utils/time';
    sqlite.exec("INSERT INTO subscribers (chat_id) VALUES (7); INSERT INTO sources (id, name, url) VALUES (1, 'Fixture', 'https://example.com/feed')");
    const urls = Array.from({ length: 4 }, (_, n) => 'https://example.com/article-' + n);
    const insert = sqlite.query('INSERT INTO rich_article_translations (url) VALUES (?)');
    const insertArticle = sqlite.query('INSERT INTO articles (id, source_id, url, url_hash, title) VALUES (?, 1, ?, ?, ?)');
    urls.forEach((url, index) => {
      insert.run(url);
      insertArticle.run(index + 1, url, url, 'qualifying article');
    });
    const delivered = [];
    globalThis.fetch = async (target, init) => {
      const payload = JSON.parse(init.body);
      delivered.push(payload.rich_message.html);
      return Response.json({ result: { message_id: 1 } });
    };
    const parts = Array.from({ length: 7 }, (_, n) => ({ html: '<p>Part ' + n + '</p>' }));
    const send = (url) => deliverRichTranslation(env, url, 7, 0, parts,
      { articleId: urls.indexOf(url) + 1, force: true, deadline: Date.now() + 30000 });
    await Promise.all(urls.map(send));
    const checkpoint = sqlite.query('SELECT next_part FROM rich_article_deliveries ORDER BY next_part').values().flat();
    await send(sqlite.query('SELECT url FROM rich_article_deliveries WHERE next_part = 6 LIMIT 1').get().url);
    const originalCount = sqlite.query('SELECT COUNT(*) AS n FROM editorial_daily_slots').get().n;
    const before = delivered.length;
    sqlite.exec("UPDATE editorial_daily_slots SET edition_day = '2020-01-01'");
    const remaining = sqlite.query('SELECT url FROM rich_article_deliveries WHERE next_part = 0').get().url;
    await send(remaining);
    report(JSON.stringify({ checkpoint, originalCount, before,
      after: sqlite.query('SELECT COUNT(*) AS n FROM editorial_daily_slots WHERE edition_day = ?').get(editorialDay()).n,
      localMidnight: editorialDay(new Date('2026-12-08T20:30:00Z')) }));
  `);
  expect(result).toEqual({ checkpoint: [0, 6, 6, 6], originalCount: 3, before: 19, after: 1, localMidnight: '2026-12-09' });
});
