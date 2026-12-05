import { Env, RawArticle, SelectedArticle } from '../types';
import { selectTopArticles, ArticleCandidate } from '../services/selector';
import { summarizeAndTranslate } from '../services/summarize';
import { fetchArticleText } from '../services/extract';
import { registerCron } from '../utils/cronRegistry';
import {
  getRawArticlesBatch,
  getRecentStoryTitles,
  markArticlesSkipped,
  markArticlesSelected,
  getSelectedArticles,
  lockArticle,
  markArticleDone,
  markArticleFailed,
  requeueInterruptedArticles,
} from '../db';
import { BATCH_SELECT_SIZE, RECENT_DELIVERED_TITLES } from '../utils/constants';
import { isWithinDeliveryHours } from '../utils/time';

export async function selectCron(env: Env, force = false, overnight = false): Promise<void> {
  if (!force && isWithinDeliveryHours() === overnight) {
    console.log('select: outside scheduled selection window, skipping');
    return;
  }
  if (force) {
    console.log('select: force=true — bypassing delivery-hours gate');
  }

  await requeueInterruptedArticles(env.DB);
  const { results: rawRows } = await getRawArticlesBatch(env.DB, overnight ? 60 : BATCH_SELECT_SIZE);
  if (rawRows.length) {
    console.log(`select: ${rawRows.length} raw articles found`);
    await selectAndSummarize(env, rawRows);
  } else {
    console.log('select: no raw articles to select from');
  }
  await summarizePending(env);
  // Delivery is a separate cron (cron/deliver.ts) — this run only produces `done`
  // articles for it to ship one-per-tick with their voice reading.
}

async function selectAndSummarize(
  env: Env,
  rawRows: RawArticle[]
): Promise<void> {
  // Include queued stories so overnight batches can deduplicate before delivery opens.
  const { results: recent } = await getRecentStoryTitles(env.DB, RECENT_DELIVERED_TITLES);
  const recentTitles = recent.map((r) => r.title);

  let selectedIds: number[];
  const reasons = new Map<number, string>();
  const deferred = new Set<number>();
  try {
    const candidates: ArticleCandidate[] = rawRows.map((r) => ({
      id: r.id,
      title: r.title,
      snippet: r.content_snippet || '',
      source: r.source_name || '',
    }));

    const first = await selectTopArticles(candidates, recentTitles, env.GEMINI_API_KEY);
    selectedIds = first.selected.map((s) => s.id);
    for (const decision of [...first.selected, ...first.rejected]) reasons.set(decision.id, decision.reason);
    const inspect = first.inspect.slice(0, 6);
    for (const candidate of first.inspect.slice(6)) deferred.add(candidate.id);
    const inspected = await Promise.all(inspect.map(async ({ id }) => {
      const article = rawRows.find((row) => row.id === id)!;
      const text = await fetchArticleText(article.url);
      if (!text) {
        reasons.set(id, 'Full article passage unavailable for selection review');
        return null;
      }
      return { id, title: article.title, source: article.source_name ?? '', snippet: text };
    }));
    const review = inspected.filter((candidate) => candidate !== null);
    if (review.length) {
      const selectedTitles = first.selected.map(({ id }) => rawRows.find((row) => row.id === id)?.title ?? '');
      try {
        const second = await selectTopArticles(review, [...recentTitles, ...selectedTitles], env.GEMINI_API_KEY, true);
        selectedIds.push(...second.selected.map(({ id }) => id));
        for (const decision of [...second.selected, ...second.rejected]) reasons.set(decision.id, decision.reason);
      } catch (error) {
        for (const candidate of review) deferred.add(candidate.id);
        console.warn('select: article review deferred', error instanceof Error ? error.message : 'unknown error');
      }
    }

    console.log(`select: selector chose ${selectedIds.length} articles: [${selectedIds.join(',')}]`);
  } catch (err) {
    console.error('select: selector failed:', err instanceof Error ? err.message : err);
    return;
  }

  const keep = new Set(selectedIds);
  const notSelectedIds = rawRows.map((r) => r.id).filter((id) => !keep.has(id) && !deferred.has(id));
  if (reasons.size) {
    const audit = rawRows.filter(({ id }) => reasons.has(id)).map(({ id, url, title }) =>
      env.DB.prepare('INSERT INTO article_audit (url, title, stage) VALUES (?, ?, ?)')
        .bind(url, title, `selector_${keep.has(id) ? 'selected' : 'rejected'}: ${reasons.get(id)}`));
    for (let i = 0; i < audit.length; i += 40) await env.DB.batch(audit.slice(i, i + 40));
  }
  if (notSelectedIds.length) {
    await markArticlesSkipped(env.DB, notSelectedIds);
    console.log(`select: marked ${notSelectedIds.length} articles as skipped`);
  }

  if (!selectedIds.length) {
    console.log('select: no articles selected');
    return;
  }

  await markArticlesSelected(env.DB, selectedIds);
}

export async function summarizePending(env: Env, limit = 3): Promise<boolean> {
  const { results: selectedArticles } = await getSelectedArticles(env.DB, limit);
  if (!selectedArticles.length) return false;

  let succeeded = 0;
  let processed = false;
  for (const article of selectedArticles) {
    const lock = await lockArticle(env.DB, article.id);
    if (!lock.meta.changes) {
      console.log(`select: article ${article.id} could not be locked`);
      continue;
    }

    processed = true;
    console.log(`select: summarizing article ${article.id} "${article.title}"`);

    // Fetch the full article body for the summarizer; the RSS teaser is often too
    // short to contain the key facts (numbers, records). Fall back to the teaser
    // if the page fetch yields nothing useful or is shorter than what we have.
    const teaser = article.content_snippet || '';
    const pageText = await fetchArticleText(article.url);
    const usablePageText = pageText && pageText.length > teaser.length ? pageText : null;
    if (!usablePageText) {
      console.warn('select: using feed excerpt for summary and audio', {
        articleId: article.id,
        source: article.source_name,
        reason: pageText ? 'page_not_longer_than_excerpt' : 'page_unavailable',
      });
    }

    try {
      const result = await summarizeAndTranslate(
        article.title,
        usablePageText ?? teaser,
        article.source_name || '',
        env.GEMINI_API_KEY,
        { summaryOnly: usablePageText === null }
      );
      console.log(
        `select: article ${article.id} [${result.category}|${result.relevance_score}] done`
      );
      await markArticleDone(
        env.DB,
        article.id,
        result.summary,
        usablePageText ? result.full_fa : null,
        result.category,
        result.relevance_score
      );
      succeeded++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error(`select: article ${article.id} failed: ${msg}`);
      await markArticleFailed(env.DB, article.id, msg);
    }
  }

  console.log(`select: summarized ${succeeded}/${selectedArticles.length} articles`);
  return processed;
}

registerCron('30 5,6,7,8,9,10,11,12,13,14,15,16 * * *', (env, force) => selectCron(env, force));
// Tehran 22:00, 01:00, 04:00, 07:00, and 08:00.
registerCron('30 0,3,4,18,21 * * *', (env, force) => selectCron(env, force, true));
