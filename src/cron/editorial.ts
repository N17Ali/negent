import type { Env, RawArticle } from '../types';
import { classifyEditorial, translateNews, type EditorialCandidate, type EditorialDecision, type NewsSource } from '../services/editorial';
import { fetchArticleText } from '../services/extract';
import { createEditorialQuotaGuard } from '../services/modelQuota';
import { sendNewsMessage } from '../services/telegram';
import { isWithinDeliveryHours } from '../utils/time';
import { parsePubDate } from '../services/rss';
import { deactivateSubscriber } from '../db';

const NEWS_LIFETIME = '2 hours';

function sourceText(text: string | null) {
  return (text ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

async function saveDecision(db: D1Database, item: RawArticle, candidate: EditorialCandidate, decision: EditorialDecision) {
  const { route, reason, evidence, rank, eventKey } = decision;
  const statements = [db.prepare(
    `INSERT OR IGNORE INTO editorial_decisions (article_id, route, reason, evidence, rank)
     SELECT id, ?, ?, ?, ? FROM articles WHERE id = ? AND status = 'raw'`
  ).bind(route, reason, evidence, rank, item.id)];
  statements.push(db.prepare(
    `INSERT INTO article_audit (url, title, stage)
     SELECT a.url, a.title, 'editorial_' || d.route || ': ' || d.reason
     FROM articles a JOIN editorial_decisions d ON d.article_id = a.id
     WHERE a.id = ? AND a.status = 'raw'`
  ).bind(item.id));
  if (eventKey && (route === 'urgent_news' || route === 'bulletin_news')) {
    const published = item.published_at && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(item.published_at)
      ? Date.parse(item.published_at.replace(' ', 'T') + 'Z') : parsePubDate(item.published_at);
    const publishedAt = published !== null && Number.isFinite(published) && published <= Date.now() + 300_000
      ? new Date(published).toISOString().slice(0, 19).replace('T', ' ') : null;
    statements.push(db.prepare(
      `INSERT INTO editorial_news (event_key, route, title, url, excerpt, published_at, discovered_at)
       SELECT ?, d.route, a.title, a.url, ?, ?, a.fetched_at
       FROM articles a JOIN editorial_decisions d ON d.article_id = a.id
       WHERE a.id = ? AND a.status = 'raw' AND d.route = ?
       ON CONFLICT(event_key) DO UPDATE SET route = 'urgent_news'
       WHERE excluded.route = 'urgent_news' AND editorial_news.route = 'bulletin_news'`
    ).bind(eventKey, (evidence ? evidence + '\n' : '') + candidate.text.slice(0, 1400), publishedAt, item.id, route));
  }
  statements.push(db.prepare(
    `UPDATE articles SET status = CASE (SELECT route FROM editorial_decisions WHERE article_id = articles.id)
       WHEN 'feature' THEN 'selected' WHEN 'reject' THEN 'skipped' ELSE 'news' END
     WHERE id = ? AND status = 'raw'`
  ).bind(item.id));
  await db.batch(statements);
}

export async function selectEditorial(env: Env) {
  const db = env.DB;
  const { results: raw } = await db.prepare(
    `SELECT a.*, s.name AS source_name FROM articles a JOIN sources s ON s.id = a.source_id
     WHERE s.active = 1 AND a.status = 'raw' AND a.fetched_at > datetime('now', '-72 hours')
       AND NOT EXISTS (SELECT 1 FROM editorial_inspection_retry r WHERE r.article_id = a.id AND r.retry_at > datetime('now'))
     ORDER BY CASE WHEN COALESCE(datetime(a.published_at), a.fetched_at) >= datetime('now', '-2 hours') THEN 0 ELSE 1 END,
       a.fetched_at DESC, a.id DESC LIMIT 15`
  ).all<RawArticle>();
  if (!raw.length) return;
  const { results: recent } = await db.prepare(
    `SELECT event_key AS eventKey, title FROM editorial_news
     WHERE discovered_at > datetime('now', '-3 days') ORDER BY discovered_at DESC LIMIT 40`
  ).all<{ eventKey: string; title: string }>();
  const candidates = raw.map(({ id, title, source_name, content_snippet, published_at }) => ({
    id, title, source: source_name || '', text: sourceText(content_snippet), publishedAt: published_at,
  }));
  const guard = createEditorialQuotaGuard(env);
  const decisions = await classifyEditorial(candidates, recent, env.GEMINI_API_KEY, false, guard);
  const toReview = decisions.filter(({ route }) => route === 'inspect').slice(0, 6);
  const reviewed: EditorialCandidate[] = [];
  for (const decision of toReview) {
    const item = raw.find(({ id }) => id === decision.id)!;
    const candidate = candidates.find(({ id }) => id === decision.id)!;
    const extracted = await fetchArticleText(item.url, db);
    if (extracted === null) {
      await db.prepare(`INSERT INTO editorial_inspection_retry (article_id, retry_at) VALUES (?, datetime('now', '+30 minutes'))
        ON CONFLICT(article_id) DO UPDATE SET retry_at = excluded.retry_at`).bind(item.id).run();
      continue;
    }
    const text = sourceText(extracted);
    if (text.length >= 400 && text.length > candidate.text.length) {
      reviewed.push({ ...candidate, text });
    } else {
      await saveDecision(db, item, candidate, { ...decision, route: 'reject', reason: 'Source text unavailable or too short to verify' });
    }
  }
  for (const decision of decisions) {
    if (decision.route === 'inspect') continue;
    const item = raw.find(({ id }) => id === decision.id)!;
    await saveDecision(db, item, candidates.find(({ id }) => id === item.id)!, decision);
  }
  if (!reviewed.length) return;
  const acceptedNews = decisions.flatMap(({ id, eventKey, route }) =>
    eventKey && (route === 'urgent_news' || route === 'bulletin_news')
      ? [{ eventKey, title: candidates.find((candidate) => candidate.id === id)!.title }] : []);
  const final = await classifyEditorial(reviewed, [...recent, ...acceptedNews], env.GEMINI_API_KEY, true, guard);
  for (const decision of final) {
    const item = raw.find(({ id }) => id === decision.id)!;
    await saveDecision(db, item, reviewed.find(({ id }) => id === item.id)!, decision);
  }
}

export async function prepareNews(env: Env) {
  const outcomes = await Promise.allSettled([prepareNewsRoute(env, true), prepareNewsRoute(env, false)]);
  for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
}

async function prepareNewsRoute(env: Env, urgent: boolean) {
  const db = env.DB;
  const lease = crypto.randomUUID();
  const { results: stories } = await db.prepare(
    `UPDATE editorial_news SET translation_lease = ?, translation_retry_at = datetime('now', '+5 minutes')
     WHERE event_key IN (
       SELECT event_key FROM editorial_news WHERE summary_fa IS NULL AND route = ?
         AND discovered_at > datetime('now', '-48 hours')
         AND (translation_retry_at IS NULL OR translation_retry_at <= datetime('now'))
       ORDER BY CASE WHEN route = 'urgent_news'
         AND COALESCE(published_at, discovered_at) > datetime('now', '-${NEWS_LIFETIME}') THEN 0 ELSE 1 END,
         discovered_at, event_key LIMIT 3
     ) RETURNING event_key, title, excerpt`
  ).bind(lease, urgent ? 'urgent_news' : 'bulletin_news').all<NewsSource>();
  if (!stories.length) return;
  const summaries = await translateNews(stories, env.GEMINI_API_KEY, createEditorialQuotaGuard(env));
  await db.batch([...summaries].map(([key, summary]) => db.prepare(
    `UPDATE editorial_news SET summary_fa = ?, ready_at = datetime('now'), translation_lease = NULL, translation_retry_at = NULL
     WHERE event_key = ? AND translation_lease = ?`
  ).bind(summary, key, lease)));
}

interface NewsDelivery {
  chat_id: number;
  event_key: string;
  title: string;
  url: string;
  summary_fa: string;
}

export async function deliverNews(env: Env, force = false): Promise<boolean> {
  if (env.NEGENT_SHADOW_MODE === 'true') return false;
  const db = env.DB;
  const ready = `n.route = 'urgent_news' AND n.summary_fa IS NOT NULL
    AND COALESCE(n.published_at, n.discovered_at) > datetime('now', '-${NEWS_LIFETIME}')
    AND NOT EXISTS (SELECT 1 FROM editorial_news_fanout f WHERE f.event_key = n.event_key)`;
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO editorial_news_deliveries (event_key, chat_id, state, retry_at)
      SELECT n.event_key, s.chat_id, 'pending', datetime('now') FROM editorial_news n CROSS JOIN subscribers s
      WHERE ${ready} AND s.is_active = 1`),
    db.prepare(`INSERT OR IGNORE INTO editorial_news_fanout (event_key)
      SELECT n.event_key FROM editorial_news n WHERE ${ready}`),
  ]);
  if (!force && !isWithinDeliveryHours()) return false;
  const { results } = await db.prepare(`SELECT n.event_key, n.title, n.url, n.summary_fa, d.chat_id
    FROM editorial_news_deliveries d JOIN editorial_news n ON n.event_key = d.event_key
    JOIN subscribers s ON s.chat_id = d.chat_id
    WHERE d.state = 'pending' AND d.retry_at <= datetime('now') AND s.is_active = 1
      AND COALESCE(n.published_at, n.discovered_at) > datetime('now', '-${NEWS_LIFETIME}')
      AND NOT EXISTS (SELECT 1 FROM editorial_news_cooldown WHERE retry_at > datetime('now'))
    ORDER BY COALESCE(n.published_at, n.discovered_at), n.event_key, d.chat_id LIMIT 8`).all<NewsDelivery>();
  let sent = false;
  const deadline = Date.now() + 40_000;
  for (const item of results) {
    if (Date.now() >= deadline) break;
    const claim = crypto.randomUUID();
    const reservation = await db.prepare(
      `UPDATE editorial_news_deliveries SET state = 'sending', claim = ?3, retry_at = datetime('now', '+5 minutes')
       WHERE event_key = ?1 AND chat_id = ?2 AND state = 'pending' AND retry_at <= datetime('now')
         AND EXISTS (SELECT 1 FROM subscribers WHERE chat_id = ?2 AND is_active = 1)
         AND NOT EXISTS (SELECT 1 FROM editorial_news_deliveries active
           WHERE active.chat_id = ?2 AND active.state = 'sending' AND active.retry_at > datetime('now'))
         AND EXISTS (SELECT 1 FROM editorial_news n WHERE n.event_key = ?1
           AND COALESCE(n.published_at, n.discovered_at) > datetime('now', '-${NEWS_LIFETIME}'))
         AND NOT EXISTS (SELECT 1 FROM editorial_news_cooldown WHERE retry_at > datetime('now'))
       RETURNING chat_id`
    ).bind(item.event_key, item.chat_id, claim).first();
    if (!reservation) continue;
    const result = await sendNewsMessage(item.chat_id, item.summary_fa, item.url, env.BOT_TOKEN);
    const update = db.prepare(
      `UPDATE editorial_news_deliveries SET state = ?1, claim = NULL,
       retry_at = datetime('now', ?2), sent_at = CASE WHEN ?1 = 'sent' THEN datetime('now') END
       WHERE event_key = ?3 AND chat_id = ?4 AND claim = ?5`
    ).bind(result.status === 'rate_limited' ? 'pending' : result.status,
      result.status === 'rate_limited' ? `+${result.retryAfter} seconds` : null, item.event_key, item.chat_id, claim);
    if (result.status === 'rate_limited') {
      await db.batch([update, db.prepare(`INSERT INTO editorial_news_cooldown (id, retry_at)
        VALUES (1, datetime('now', ?)) ON CONFLICT(id) DO UPDATE SET retry_at = MAX(retry_at, excluded.retry_at)`)
        .bind(`+${result.retryAfter} seconds`)]);
      break;
    }
    await update.run();
    if (result.status === 'blocked') await deactivateSubscriber(db, item.chat_id);
    if (result.status === 'sent') sent = true;
  }
  return sent;
}

export async function runEditorial(env: Env) {
  for (const job of [selectEditorial, prepareNews]) {
    try {
      await job(env);
    } catch (error) {
      console.warn('editorial job deferred', { job: job.name, error: error instanceof Error ? error.message : String(error) });
    }
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM editorial_news WHERE discovered_at < datetime('now', '-7 days')"),
    env.DB.prepare("DELETE FROM editorial_daily_slots WHERE edition_day < date('now', '-7 days')"),
    env.DB.prepare("UPDATE editorial_news_deliveries SET state = 'unknown', claim = NULL WHERE state = 'sending' AND retry_at < datetime('now')"),
  ]);
}
