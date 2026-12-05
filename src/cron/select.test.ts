import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRawArticlesBatch, getSelectedArticles, markArticleDone } from '../db';
import { fetchArticleText } from '../services/extract';
import { summarizeAndTranslate } from '../services/summarize';
import { getCronHandler } from '../utils/cronRegistry';
import { selectCron } from './select';
import type { Env, SelectedArticle } from '../types';

vi.mock('../db', () => ({
  requeueInterruptedArticles: vi.fn().mockResolvedValue(undefined),
  getRawArticlesBatch: vi.fn().mockResolvedValue({ results: [] }),
  getSelectedArticles: vi.fn().mockResolvedValue({ results: [] }),
  lockArticle: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
  markArticleDone: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../services/extract', () => ({ fetchArticleText: vi.fn() }));
vi.mock('../services/summarize', () => ({ summarizeAndTranslate: vi.fn() }));

const env: Env = { DB: {} as D1Database, BOT_TOKEN: 'test', GEMINI_API_KEY: 'test' };
const overnightCron = '30 0,3,4,18,21 * * *';

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it('logs unavailable article text and stores only the Persian summary for delivery', async () => {
  const article = {
    id: 12, title: 'Title', url: 'https://example.com/article',
    source_name: 'Example', content_snippet: 'Feed excerpt.',
  } as SelectedArticle & { source_name: string };
  vi.mocked(getSelectedArticles).mockResolvedValueOnce({ results: [article] } as Awaited<ReturnType<typeof getSelectedArticles>>);
  vi.mocked(fetchArticleText).mockResolvedValueOnce(null);
  vi.mocked(summarizeAndTranslate).mockResolvedValueOnce({
    summary: 'خلاصه فارسی', full_fa: 'متن جداگانه', category: 'ai', relevance_score: 4,
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  await selectCron(env, true);

  expect(summarizeAndTranslate).toHaveBeenCalledWith(
    article.title, article.content_snippet, article.source_name, env.GEMINI_API_KEY, { summaryOnly: true },
  );
  expect(markArticleDone).toHaveBeenCalledWith(env.DB, article.id, 'خلاصه فارسی', null, 'ai', 4);
  expect(warn).toHaveBeenCalledWith('select: using feed excerpt for summary and audio', {
    articleId: article.id, source: article.source_name, reason: 'page_unavailable',
  });
});

describe('selection windows', () => {
  it('runs the overnight schedule with a smaller batch and resumes pending work', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T03:30:00Z')); // 07:00 Tehran
    const handler = getCronHandler(overnightCron);
    expect(handler).toBeDefined();
    await handler?.(env);
    expect(getRawArticlesBatch).toHaveBeenCalledWith(env.DB, 60);
    expect(getSelectedArticles).toHaveBeenCalledWith(env.DB, 3);
  });

  it('switches to daytime selection at 09:00 Tehran', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T05:30:00Z'));
    await selectCron(env, false, true);
    expect(getRawArticlesBatch).not.toHaveBeenCalled();
    await selectCron(env);
    expect(getRawArticlesBatch).toHaveBeenCalledWith(env.DB, 150);
  });

  it('keeps the normal manual window gate and force override', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T17:30:00Z')); // 21:00 Tehran
    await selectCron(env);
    expect(getRawArticlesBatch).not.toHaveBeenCalled();
    await selectCron(env, true);
    expect(getRawArticlesBatch).toHaveBeenCalledWith(env.DB, 150);
  });
});
