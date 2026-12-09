import { Source, RawArticle, SelectedArticle } from './types';
import { MAX_ARTICLE_AGE_HOURS } from './utils/constants';
import { publicationHostFilter } from './services/publicationPolicy';

export const PRIORITY_FEEDS = [
  'https://eugeneyan.com/feed.xml', 'https://www.sh-reya.com/rss.xml', 'https://hamel.dev/index.xml',
  'https://vllm.ai/blog/rss.xml', 'https://arize.com/blog/feed/', 'https://simonwillison.net/atom/everything/',
  'https://www.digitalfoundry.net/feeds/latest', 'https://blog.playstation.com/feed/',
  'https://news.xbox.com/en-us/feed/', 'https://www.gematsu.com/feed',
];

export const FAST_NEWS_FEEDS = [
  'https://techcrunch.com/feed/', 'https://www.theverge.com/rss/index.xml',
  'https://feeds.arstechnica.com/arstechnica/index', 'https://openai.com/blog/rss.xml',
  'https://deepmind.google/blog/rss.xml', 'https://the-decoder.com/feed/',
];

export function getDueNewsSources(db: D1Database) {
  return db.prepare(
    `SELECT s.* FROM sources s LEFT JOIN source_poll_state p ON p.source_id = s.id
     WHERE s.active = 1 AND s.url IN (SELECT value FROM json_each(?))
       AND (p.next_at IS NULL OR p.next_at <= datetime('now') OR
         (p.failures = 0 AND COALESCE(s.last_fetched_at, '') <= datetime('now', '-19 minutes')))
     ORDER BY COALESCE(s.last_fetched_at, ''), s.fetch_order LIMIT 3`
  ).bind(JSON.stringify(FAST_NEWS_FEEDS)).all<Source>();
}

export function getNextSource(db: D1Database, editorial = false) {
  return db
    .prepare(
      `SELECT s.* FROM sources s LEFT JOIN source_poll_state p ON p.source_id = s.id
       WHERE s.active = 1 AND (p.next_at IS NULL OR p.next_at <= datetime('now'))
         AND s.url NOT IN (SELECT value FROM json_each(?))
       ORDER BY CASE WHEN p.next_at IS NOT NULL AND p.next_at < datetime('now', '-3 hours') THEN 0
         WHEN s.url IN (${PRIORITY_FEEDS.map(() => '?').join(',')}) THEN 1 ELSE 2 END,
         COALESCE(p.next_at, s.last_fetched_at, ''), s.fetch_order LIMIT 1`
    ).bind(JSON.stringify(editorial ? FAST_NEWS_FEEDS : []), ...PRIORITY_FEEDS)
    .first<Source>();
}

export function advanceSourceOrder(db: D1Database, sourceId: number, success = true, fast = false) {
  const statements = [db.prepare(
    `INSERT INTO source_poll_state (source_id, next_at, failures)
     SELECT id, datetime('now', CASE WHEN ? = 0 THEN '+30 minutes' WHEN ? = 1 THEN '+20 minutes'
       WHEN url IN (${PRIORITY_FEEDS.map(() => '?').join(',')}) THEN '+3 hours' ELSE '+18 hours' END), 1 - ?
     FROM sources WHERE id = ?
     ON CONFLICT(source_id) DO UPDATE SET
       next_at = CASE WHEN excluded.failures = 0 THEN excluded.next_at
         ELSE datetime('now', '+' || MIN(360, 30 * (source_poll_state.failures + 1)) || ' minutes') END,
       failures = CASE WHEN excluded.failures = 0 THEN 0 ELSE source_poll_state.failures + 1 END`
  ).bind(Number(success), Number(fast), ...PRIORITY_FEEDS, Number(success), sourceId)];
  if (success) statements.push(db.prepare("UPDATE sources SET last_fetched_at = datetime('now') WHERE id = ?").bind(sourceId));
  return db.batch(statements);
}

export interface ArticleInsert {
  sourceId: number;
  urlHash: string;
  url: string;
  title: string;
  contentSnippet: string | null;
  publishedAt: string | null;
}

export function getArticleAudit(db: D1Database, url: string) {
  return db.prepare(
    `SELECT title, stage, observed_at FROM article_audit
     WHERE url = ? ORDER BY observed_at DESC, id DESC LIMIT 10`
  ).bind(url).all<{ title: string; stage: string; observed_at: string }>();
}

export function pruneArticleAudit(db: D1Database) {
  return db.batch([
    db.prepare("DELETE FROM telegram_webhook_updates WHERE touched_at < datetime('now', '-7 days')"),
    db.prepare("DELETE FROM article_audit WHERE observed_at < datetime('now', '-7 days')"),
    db.prepare("DELETE FROM bulletin_stories WHERE selected_at < datetime('now', '-7 days')"),
    db.prepare("DELETE FROM bulletin_audio WHERE edition_day < date('now', '+210 minutes', '-1 day')"),
    db.prepare("DELETE FROM bulletin_deliveries WHERE edition_day < date('now', '+210 minutes', '-7 days')"),
    db.prepare("DELETE FROM bulletin_editions WHERE edition_day < date('now', '+210 minutes', '-7 days')"),
    db.prepare(`DELETE FROM rich_article_translations AS t WHERE updated_at < datetime('now', '-7 days')
      AND NOT EXISTS (SELECT 1 FROM rich_article_links l WHERE l.url = t.url)`),
  ]);
}

export async function recordFilteredArticles(db: D1Database, items: { link: string; title: string }[]) {
  if (!items.length) return;
  await db.batch(items.map(({ link, title }) => db.prepare(
    `INSERT INTO article_audit (url, title, stage)
     SELECT ?, ?, 'keyword_filtered'
     WHERE NOT EXISTS (SELECT 1 FROM article_audit WHERE url = ? AND stage = 'keyword_filtered')`
  ).bind(link, title.slice(0, 250), link)));
}

export function batchInsertArticles(
  db: D1Database,
  articles: ArticleInsert[]
): Promise<D1Result[]> {
  if (!articles.length) return Promise.resolve([]);
  const stmts = articles.map((a) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO articles
         (source_id, url_hash, url, title, content_snippet, published_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(
        a.sourceId,
        a.urlHash,
        a.url,
        a.title,
        a.contentSnippet,
        a.publishedAt
      )
  );
  return db.batch(stmts);
}

export function getRawArticlesBatch(db: D1Database, limit: number) {
  return db
    .prepare(
      `SELECT a.id, a.source_id, a.url, a.url_hash, a.title, a.content_snippet,
              a.published_at, a.fetched_at, s.name as source_name
       FROM articles a
       LEFT JOIN sources s ON a.source_id = s.id
       WHERE a.status = 'raw'
       AND a.fetched_at > datetime('now', '-${MAX_ARTICLE_AGE_HOURS} hours')
       ORDER BY a.fetched_at DESC
       LIMIT ?`
    )
    .bind(limit)
    .all<RawArticle>();
}

// D1 caps bound parameters at 100 per statement. We bind status + ids, so chunk at 99.
const D1_MAX_VARS = 99;

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function updateStatusByIds(db: D1Database, ids: number[], status: string) {
  if (!ids.length) return Promise.resolve([]);
  const statements = chunk(ids, D1_MAX_VARS).map((group) =>
    db
      .prepare(
        `UPDATE articles SET status = ? WHERE status = 'raw' AND id IN (${group.map(() => '?').join(',')})`
      )
      .bind(status, ...group)
  );
  return db.batch(statements);
}

export function markArticlesSkipped(db: D1Database, ids: number[]) {
  return updateStatusByIds(db, ids, 'skipped');
}

export function markArticlesSelected(db: D1Database, ids: number[]) {
  return updateStatusByIds(db, ids, 'selected');
}

export async function countPendingFullTranslations(db: D1Database, publicationHosts: string | null): Promise<number> {
  const row = await db.prepare(`
    SELECT (
      SELECT COUNT(*) FROM rich_article_translations t
      WHERE t.parts IS NULL AND t.failure IS NULL
        AND ${publicationHostFilter('t.url')}
    ) + (
      SELECT COUNT(*) FROM articles a
      WHERE a.status IN ('selected', 'processing', 'done') AND a.delivered = 0
        AND ${publicationHostFilter('a.url')}
        AND NOT EXISTS (SELECT 1 FROM rich_article_links l WHERE l.article_id = a.id)
    ) AS pending
  `).bind(publicationHosts, publicationHosts).first<{ pending: number }>();
  return row?.pending ?? 0;
}

export function getSelectedArticles(db: D1Database, limit: number, editorial = false) {
  return db
    .prepare(
      `SELECT a.id, a.source_id, a.url, a.title, a.content_snippet,
              a.published_at, a.fetched_at, s.name as source_name
       FROM articles a
       JOIN sources s ON a.source_id = s.id
       WHERE a.status = 'selected'
       ${editorial ? "AND s.active = 1 AND EXISTS (SELECT 1 FROM editorial_decisions e WHERE e.article_id = a.id AND e.route = 'feature')" : ''}
       ORDER BY ${editorial ? '(SELECT rank FROM editorial_decisions WHERE article_id = a.id) DESC, ' : ''}a.fetched_at ASC, a.id ASC
       LIMIT ?`
    )
    .bind(limit)
    .all<SelectedArticle & { source_name: string }>();
}

export function lockArticle(db: D1Database, articleId: number) {
  return db
    .prepare(
      `UPDATE articles SET status = 'processing', processed_at = datetime('now')
       WHERE id = ? AND status = 'selected'`
    )
    .bind(articleId)
    .run();
}

export function releaseArticleForSummary(db: D1Database, articleId: number) {
  return db.prepare(
    "UPDATE articles SET status = 'selected', processed_at = NULL WHERE id = ? AND status = 'processing'"
  ).bind(articleId).run();
}

export function requeueInterruptedArticles(db: D1Database) {
  return db.prepare(
    `UPDATE articles
     SET status = 'selected', retry_count = retry_count + CASE WHEN status = 'processing' THEN 1 ELSE 0 END
     WHERE status IN ('failed', 'processing') AND retry_count < 2
       AND processed_at < datetime('now', '-45 minutes')`
  ).run();
}

export function markArticleDone(
  db: D1Database,
  articleId: number,
  summaryFa: string,
  fullFa: string | null,
  category: string,
  relevanceScore: number
) {
  return db
    .prepare(
      `UPDATE articles SET status = 'done', summary_fa = ?, full_fa = ?, category = ?, relevance_score = ?,
       processed_at = datetime('now') WHERE id = ?`
    )
    .bind(summaryFa, fullFa, category, relevanceScore, articleId)
    .run();
}

export function markArticleFailed(db: D1Database, articleId: number, error: string) {
  return db
    .prepare(
      `UPDATE articles SET status = 'failed', retry_count = retry_count + 1,
       error_message = ? WHERE id = ?`
    )
    .bind(error, articleId)
    .run();
}

export function getRecentStoryTitles(db: D1Database, limit: number) {
  return db
    .prepare(
      `SELECT title FROM (
         SELECT title, MAX(COALESCE(delivered_at, processed_at, fetched_at)) AS latest_at
         FROM articles
         WHERE status IN ('selected', 'processing', 'done')
         GROUP BY title
       ) ORDER BY latest_at DESC LIMIT ?`
    )
    .bind(limit)
    .all<{ title: string }>();
}

export async function upsertSubscriber(
  db: D1Database,
  chatId: number,
  username: string | null,
  firstName: string | null
): Promise<{ isNew: boolean }> {
  const existing = await db
    .prepare('SELECT id FROM subscribers WHERE chat_id = ?')
    .bind(chatId)
    .first();
  const isNew = !existing;

  // Insert with is_admin=0 first, then promote the very first subscriber.
  // This avoids a race where concurrent first /start calls both see COUNT=0.
  await db
    .prepare(
      `INSERT INTO subscribers (chat_id, username, first_name, is_active, is_admin)
       VALUES (?, ?, ?, 1, 0)
       ON CONFLICT(chat_id) DO UPDATE SET
         is_active = 1, username = excluded.username, first_name = excluded.first_name, stopped_at = NULL`
    )
    .bind(chatId, username, firstName)
    .run();

  if (isNew) {
    await db
      .prepare(
        `UPDATE subscribers SET is_admin = 1
         WHERE chat_id = ?
         AND (SELECT COUNT(*) FROM subscribers WHERE is_admin = 1) = 0`
      )
      .bind(chatId)
      .run();
  }

  return { isNew };
}

export function unsubscribe(db: D1Database, chatId: number) {
  return db
    .prepare(
      `UPDATE subscribers SET is_active = 0, stopped_at = datetime('now') WHERE chat_id = ?`
    )
    .bind(chatId)
    .run();
}

export function deactivateSubscriber(db: D1Database, chatId: number) {
  return db
    .prepare('UPDATE subscribers SET is_active = 0 WHERE chat_id = ?')
    .bind(chatId)
    .run();
}

export function isAdmin(db: D1Database, chatId: number) {
  return db
    .prepare('SELECT is_admin FROM subscribers WHERE chat_id = ? AND is_active = 1')
    .bind(chatId)
    .first<{ is_admin: number }>();
}

export function getAllSources(db: D1Database) {
  return db.prepare('SELECT * FROM sources ORDER BY name').all<Source>();
}

// Delete articles older than the retention window. delivery_log.article_id has a
// FK to articles(id) with no ON DELETE CASCADE, so the dependent delivery_log rows
// MUST be deleted first or the whole statement aborts with a FOREIGN KEY error —
// which previously killed fetchCron before any inserts ran. 'processing' is included
// so rows orphaned by a worker killed mid-summarize also get reclaimed.
export async function cleanupOldArticles(db: D1Database) {
  const cond = `fetched_at < datetime('now', '-${MAX_ARTICLE_AGE_HOURS} hours')
       AND (fetched_at < datetime('now', '-72 hours') OR (
         status IN ('done', 'failed', 'raw', 'skipped', 'processing', 'news') AND (delivered <> 0 OR NOT EXISTS (
           SELECT 1 FROM rich_article_links l JOIN rich_article_translations t ON t.url = l.url
           WHERE l.article_id = articles.id AND t.failure IS NULL
         ))
       ))`;
  const [, articleResult] = await db.batch([
    db.prepare(
      `DELETE FROM delivery_log WHERE article_id IN (
         SELECT id FROM articles WHERE ${cond})`
    ),
    db.prepare(`DELETE FROM articles WHERE ${cond}`),
  ]);
  return articleResult;
}
