import { Env, type Source } from '../types';
import { parseFeed, computeUrlHash, parsePubDate } from '../services/rss';
import { getNextSource, getDueNewsSources, advanceSourceOrder, batchInsertArticles, ArticleInsert, cleanupOldArticles, pruneArticleAudit, recordFilteredArticles, PRIORITY_FEEDS } from '../db';
import { isRelevantArticle } from '../utils/filter';
import { MAX_ARTICLE_AGE_HOURS } from '../utils/constants';
import { registerCron } from '../utils/cronRegistry';
import { readResponseText } from '../utils/responseText';
import { runEditorial } from './editorial';

const SPECIALIZED_FEEDS = [
  'https://feeds.feedburner.com/ign/news', 'https://www.eurogamer.net/feed', 'https://www.rockpapershotgun.com/feed',
  'https://laravel.com/feed', 'https://blog.rust-lang.org/feed.xml', 'https://go.dev/blog/feed.atom',
  'https://react.dev/rss.xml', 'https://nextjs.org/feed.xml', 'https://nodejs.org/en/feed/blog.xml',
  'https://www.djangoproject.com/rss/weblog/', 'https://rubyonrails.org/feed.xml', 'https://devblogs.microsoft.com/dotnet/feed/',
  'https://www.cncf.io/feed/',
];

export async function fetchCron(env: Env): Promise<void> {
  // Cleanup is best-effort — fetching new articles is the point of this cron, so a
  // cleanup failure must never block the inserts below (it previously did: a FK error
  // here aborted the whole run and nothing new was ever saved).
  try {
    const cleanup = await cleanupOldArticles(env.DB);
    await pruneArticleAudit(env.DB);
    if (cleanup.meta.changes) {
      console.log(`fetch: cleaned up ${cleanup.meta.changes} old articles`);
    }
  } catch (err) {
    console.error('fetch: cleanup failed (continuing):', err instanceof Error ? err.message : err);
  }

  const editorial = env.EDITORIAL_V2 === 'true';
  const source = await getNextSource(env.DB, editorial);
  if (!editorial) {
    if (source) await fetchSource(env, source);
  } else {
    const { results: fast } = await getDueNewsSources(env.DB);
    const outcomes = await Promise.allSettled([
      ...(source ? [fetchSource(env, source)] : []),
      ...fast.map((feed) => fetchSource(env, feed, true)),
    ]);
    for (const outcome of outcomes) if (outcome.status === 'rejected') console.warn('fetch: source processing failed', String(outcome.reason));
    await runEditorial(env);
  }
}

async function fetchSource(env: Env, source: Source, fast = false) {
  let xml: string;
  try {
    console.log(`fetch: ${source.name} → ${source.url}`);
    const resp = await fetch(source.url, {
      headers: { 'User-Agent': 'negent/1.0 (RSS reader)' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      console.warn(`fetch: ${source.name} returned HTTP ${resp.status}`);
      await advanceSourceOrder(env.DB, source.id, false, fast);
      return;
    }
    xml = await readResponseText(resp, 3_000_000);
  } catch (err) {
    console.error(`fetch: ${source.name} failed:`, err instanceof Error ? err.message : err);
    await advanceSourceOrder(env.DB, source.id, false, fast);
    return;
  }

  const maxAgeMs = MAX_ARTICLE_AGE_HOURS * 60 * 60 * 1000;
  const items = parseFeed(xml, Date.now() - maxAgeMs);
  console.log(`fetch: ${source.name} parsed ${items.length} recent or undated items`);

  let skipped = 0;
  const toInsert: ArticleInsert[] = [];
  const filtered: { link: string; title: string }[] = [];
  for (const item of items) {
    if (!item.link) continue;
    if (!PRIORITY_FEEDS.includes(source.url) && !SPECIALIZED_FEEDS.includes(source.url)
      && !isRelevantArticle(item.title, item.description || '')) {
      skipped++;
      if (filtered.length < 25) filtered.push({ link: item.link, title: item.title });
      continue;
    }
    const urlHash = await computeUrlHash(item.link);
    const publication = parsePubDate(item.pubDate);
    toInsert.push({
      sourceId: source.id,
      urlHash,
      url: item.link,
      title: item.title,
      contentSnippet: item.description || null,
      publishedAt: publication === null ? null : new Date(publication).toISOString().slice(0, 19).replace('T', ' '),
    });
  }

  let inserted = 0;
  if (toInsert.length) {
    const results = await batchInsertArticles(env.DB, toInsert);
    inserted = results.filter((r) => r.meta.changes).length;
  }
  try {
    await recordFilteredArticles(env.DB, filtered);
  } catch (err) {
    console.warn('fetch: unable to retain filtered article audit', err);
  }

  console.log(
    `fetch: ${source.name} inserted ${inserted} new, skipped ${skipped} irrelevant`
  );
  await advanceSourceOrder(env.DB, source.id, true, fast);
}

registerCron('*/10 * * * *', fetchCron);
