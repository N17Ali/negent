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
    db.query('UPDATE sources SET active = 0 WHERE name = ?').run('Laravel Blog');
    db.exec(seed);
    console.log(JSON.stringify(db.query('SELECT name, active FROM sources WHERE fetch_order >= 10 ORDER BY fetch_order').values()));
  `;
  const rows = JSON.parse(execFileSync('bun', ['-e', script], { encoding: 'utf8' }));
  expect(rows).toHaveLength(10);
  expect(rows).toContainEqual(['Laravel Blog', 0]);
  expect(rows).toContainEqual(['Lobsters', 1]);
  expect(rows).toContainEqual(['React Blog', 0]);
});
