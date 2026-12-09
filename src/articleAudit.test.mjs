import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('caps completed translations at 1000 and evicts the oldest on completion', () => {
  const script = `
    import { Database } from 'bun:sqlite';
    const db = new Database(':memory:');
    db.exec("CREATE TABLE article_translations (url TEXT PRIMARY KEY, document TEXT)");
    db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1001) INSERT INTO article_translations SELECT 'legacy-' || i, '<p>text</p>' FROM n");
    db.exec(await Bun.file('migration_007_hosted_translations.sql').text());
    db.exec("INSERT INTO article_translations (url) VALUES ('pending')");
    db.exec("UPDATE article_translations SET document='<p>new</p>', public_id='new-id', completed_at='2026-12-04 09:00:00.000' WHERE url='pending'");
    console.log(JSON.stringify({
      count: db.query("SELECT count(*) n FROM article_translations WHERE document IS NOT NULL").get().n,
      oldest: db.query("SELECT url FROM article_translations ORDER BY completed_at, rowid LIMIT 1").get().url,
      newArticle: db.query("SELECT document FROM article_translations WHERE public_id='new-id'").get().document,
      legacyIds: db.query("SELECT count(DISTINCT public_id) n FROM article_translations").get().n,
    }));
  `;
  expect(JSON.parse(execFileSync('bun', ['-e', script], { encoding: 'utf8' })))
    .toEqual({ count: 1000, oldest: 'legacy-3', newArticle: '<p>new</p>', legacyIds: 1000 });
});

it('adds reply IDs without dropping existing queued translation requests', () => {
  const script = `
    import { Database } from 'bun:sqlite';
    const db = new Database(':memory:');
    db.exec("CREATE TABLE translation_requests (url TEXT NOT NULL, chat_id INTEGER NOT NULL, PRIMARY KEY (url, chat_id)); INSERT INTO translation_requests VALUES ('https://example.com/article', 17);");
    db.exec(await Bun.file('schema.sql').text());
    db.exec(await Bun.file('migration_006_translation_reply.sql').text());
    console.log(JSON.stringify(db.query('SELECT chat_id, message_id FROM translation_requests').values()));
  `;
  expect(JSON.parse(execFileSync('bun', ['-e', script], { encoding: 'utf8' }))).toEqual([[17, null]]);
});

it('retains audit history and bulletin snapshots after article cleanup', () => {
  const script = `
    import { Database } from 'bun:sqlite';
    const db = new Database(':memory:');
    db.exec(await Bun.file('schema.sql').text());
    db.exec(await Bun.file('migration_003_article_audit.sql').text());
    db.exec(await Bun.file('migration_004_bulletin.sql').text());
    db.exec(await Bun.file('migration_005_delivery_jobs.sql').text());
    db.exec(\`
      INSERT INTO sources (id, name, url) VALUES (1, 'Fixture', 'https://example.com/feed');
      INSERT INTO articles (id, source_id, url, url_hash, title)
      VALUES (1, 1, 'https://example.com/story', 'fixture', 'A story');
      UPDATE articles SET status = 'selected' WHERE id = 1;
      UPDATE articles SET status = 'done', summary_fa = 'خبر', relevance_score = 4 WHERE id = 1;
      UPDATE articles SET delivered = 1 WHERE id = 1;
      DELETE FROM articles WHERE id = 1;
    \`);
    console.log(JSON.stringify({
      stages: db.query('SELECT stage FROM article_audit ORDER BY id').values().flat(),
      stories: db.query('SELECT article_id, summary_fa FROM bulletin_stories').values(),
    }));
  `;
  expect(JSON.parse(execFileSync('bun', ['-e', script], { encoding: 'utf8' })))
    .toEqual({ stages: ['raw', 'selected', 'done', 'delivered'], stories: [[1, 'خبر']] });
});

it('seeding preserves operator activation choices', () => {
  const script = `
    import { Database } from 'bun:sqlite';
    const db = new Database(':memory:');
    db.exec(await Bun.file('schema.sql').text());
    const seed = await Bun.file('seed.sql').text();
    db.exec(seed);
    db.query('UPDATE sources SET active = 0 WHERE name = ?').run('Lobsters');
    db.query('UPDATE sources SET active = 1 WHERE name = ?').run('React Blog');
    db.exec(seed);
    console.log(JSON.stringify(db.query('SELECT name, active FROM sources WHERE fetch_order >= 10 ORDER BY fetch_order').values()));
  `;
  const rows = JSON.parse(execFileSync('bun', ['-e', script], { encoding: 'utf8' }));
  expect(rows).toContainEqual(['Laravel Blog', 0]);
  expect(rows).toContainEqual(['Lobsters', 0]);
  expect(rows).toContainEqual(['React Blog', 1]);
  expect(rows).toContainEqual(['Hugging Face Blog', 1]);
});

it('upgrades queued requests to Rich Message without invalidating old article links', () => {
  const script = `
    import { Database } from 'bun:sqlite';
    const db = new Database(':memory:');
    db.exec(await Bun.file('schema.sql').text());
    db.exec("INSERT INTO article_translations (url, public_id, document) VALUES ('https://example.com/a', 'id', '<p>Legacy</p>')");
    db.exec("INSERT INTO translation_requests (url, chat_id, message_id) VALUES ('https://example.com/a', 17, 21), ('https://example.com/b', 18, NULL)");
    const sql = await Bun.file('migration_009_rich_translation_requests.sql').text();
    db.exec(sql);
    db.exec(sql);
    const migrated = db.query('SELECT chat_id, request_id FROM rich_article_deliveries ORDER BY chat_id').values();
    const legacy = db.query('SELECT public_id, document FROM article_translations').values();
    console.log(JSON.stringify({ migrated, legacy }));
  `;
  expect(JSON.parse(execFileSync('bun', ['-e', script], { encoding: 'utf8' })))
    .toEqual({ migrated: [[17, 21], [18, -1]], legacy: [['id', '<p>Legacy</p>']] });
});

it('translates selected articles without a summary and resumes Rich Message at the confirmed boundary', () => {
  const script = `
    import { Database } from 'bun:sqlite';
    import { deliverRichTranslation, processRichTranslation } from './src/services/richTranslation';
    import { deliverCron } from './src/cron/deliver';
    const sqlite = new Database(':memory:');
    sqlite.exec(await Bun.file('schema.sql').text());
    const DB = {
      prepare(sql) {
        const make = (params = []) => ({
          bind: (...values) => make(values),
          first: async () => sqlite.query(sql).get(...params),
          all: async () => ({results: sqlite.query(sql).all(...params)}),
          run: async () => ({meta: sqlite.query(sql).run(...params)}),
        });
        return make();
      },
      batch: (queries) => Promise.all(queries.map((statement) => statement.run())),
    };
    const env = { DB, BOT_TOKEN: 'fixture', GEMINI_API_KEY: 'fixture' };
    sqlite.exec("INSERT INTO sources (id,url,name) VALUES (1,'https://example.com/feed','Fixture')");
    sqlite.exec("INSERT INTO subscribers (chat_id) VALUES (17)");
    sqlite.exec("INSERT INTO articles (id,source_id,url,url_hash,title,status) VALUES (1,1,'https://example.com/a','a','Entry','selected')");
    const calls = [];
    let quota = true;
    let secondPart = false;
    globalThis.fetch = async (target, request) => {
      const url = new URL(target);
      if (url.hostname === 'example.com') return new Response(
        '<article><h1>Title</h1><p>Article body for engineering.</p><pre><code>let n = 2;</code></pre></article>',
        { headers: { 'Content-Type': 'text/html' } }
      );
      if (url.hostname === 'generativelanguage.googleapis.com') {
        calls.push(url.pathname);
        if (quota) {
          quota = false;
          return Response.json({ error: { message: 'upstream timeout' } }, { status: 524 });
        }
        const { text_units } = JSON.parse(JSON.parse(request.body).contents[0].parts[0].text);
        const text = JSON.stringify({ translations: text_units.map(({ id }) => ({ id, text: id ? 'بدنه' : 'تیتر' })) });
        return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
      }
      if (url.pathname.endsWith('/sendRichMessage')) {
        const data = JSON.parse(request.body);
        const label = data.rich_message.html;
        calls.push(label);
        if (label === '<p>بخش دوم</p>' && !secondPart) {
          secondPart = true;
          return Response.json({ parameters: { retry_after: 90 } }, { status: 429 });
        }
        return Response.json({ result: { message_id: 100 + calls.length } });
      }
      throw new Error('Unexpected mocked request');
    };
    await processRichTranslation(env);
    const sent = await deliverCron(env, true);
    await deliverCron(env, true);
    const url = 'https://example.com/a';
    const parts = [{html: '<p>بخش اول</p>'}, {html: '<p>بخش دوم</p>'}];
    await deliverRichTranslation(env, url, 17, 44, parts);
    const pending = sqlite.query('SELECT next_part,status,retry_at IS NOT NULL AS waiting FROM rich_article_deliveries WHERE request_id=44').get();
    sqlite.exec("UPDATE rich_article_deliveries SET retry_at = datetime('now', '-1 second') WHERE request_id=44");
    await deliverRichTranslation(env, url, 17, 44, parts);
    const complete = sqlite.query('SELECT next_part,status FROM rich_article_deliveries WHERE request_id=44').get();
    await deliverRichTranslation(env, url, 17, 44, parts);
    console.log(JSON.stringify({ calls, sent, pending, complete, logs: sqlite.query('SELECT success FROM delivery_log').values() }));
  `;
  const outcome = JSON.parse(execFileSync('bun', ['-e', script], { encoding: 'utf8' }));
  expect(outcome).toMatchObject({
    sent: true,
    pending: { next_part: 1, status: 'pending', waiting: 1 },
    complete: { next_part: 2, status: 'complete' },
    logs: [[1]],
  });
  expect(outcome.calls).toEqual([
    '/v1beta/models/gemini-4-hydrogen:generateContent',
    '/v1beta/models/gemini-3.5-flash-lite:generateContent',
    expect.stringContaining('<pre><code>let n = 2;</code></pre>'),
    '<p>بخش اول</p>', '<p>بخش دوم</p>', '<p>بخش دوم</p>',
  ]);
});
