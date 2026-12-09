import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRawArticlesBatch, getSelectedArticles, markArticleDone, markArticleFailed, markArticlesSkipped, releaseArticleForSummary } from '../db';
import { ModelQuotaUnavailable } from '../services/geminiClient';
import { selectTopArticles } from '../services/selector';
import { fetchArticleText } from '../services/extract';
import { summarizeAndTranslate } from '../services/summarize';
import { getCronHandler } from '../utils/cronRegistry';
import { selectCron, summarizePending } from './select';
import type { Env, SelectedArticle } from '../types';

vi.mock('../db', () => ({
  requeueInterruptedArticles: vi.fn().mockResolvedValue(undefined),
  getRawArticlesBatch: vi.fn().mockResolvedValue({ results: [] }),
  getSelectedArticles: vi.fn().mockResolvedValue({ results: [] }),
  lockArticle: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
  markArticleDone: vi.fn().mockResolvedValue(undefined),
  markArticleFailed: vi.fn(),
  releaseArticleForSummary: vi.fn(),
  getRecentStoryTitles: vi.fn().mockResolvedValue({ results: [] }),
  markArticlesSkipped: vi.fn(),
}));
vi.mock('../services/selector', () => ({ selectTopArticles: vi.fn() }));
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
    article.title, article.content_snippet, article.source_name, env.GEMINI_API_KEY,
    { summaryOnly: true, cooldown: expect.any(Function) },
  );
  expect(markArticleDone).toHaveBeenCalledWith(env.DB, article.id, 'خلاصه فارسی', null, 'ai', 4);
  expect(warn).toHaveBeenCalledWith('select: using feed excerpt for summary and audio', {
    articleId: article.id, source: article.source_name, reason: 'page_unavailable',
  });
});

describe('selection windows', () => {
  it('does not request new rankings when the remaining translation budget is less than one article', async () => {
    vi.mocked(getRawArticlesBatch).mockResolvedValueOnce({
      results: [{ id: 12, title: 'Undecided article', url: 'https://example.com/article' }],
    } as Awaited<ReturnType<typeof getRawArticlesBatch>>);
    const managedEnv = {
      ...env,
      DB: { prepare: () => ({ bind: () => ({ first: async () => ({ used: 13 }) }) }) } as unknown as D1Database,
      GEMINI_TRANSLATION_QUOTAS: JSON.stringify({
        'gemini-4-hydrogen': { rpm: 4, rpd: 16, inputTpm: 200000, pool: 'translation', verifiedFree: true },
      }),
    };
    await selectCron(managedEnv, true);
    expect(selectTopArticles).not.toHaveBeenCalled();
    expect(markArticlesSkipped).not.toHaveBeenCalled();
  });

  it('releases a quota-deferred summary without consuming a failure attempt or blocking translations', async () => {
    vi.mocked(getSelectedArticles).mockResolvedValueOnce({
      results: [{ id: 12, title: 'Title', url: 'https://example.com/article' }],
    } as Awaited<ReturnType<typeof getSelectedArticles>>);
    vi.mocked(fetchArticleText).mockResolvedValueOnce(null);
    vi.mocked(summarizeAndTranslate).mockRejectedValueOnce(new ModelQuotaUnavailable());
    const managedEnv = { ...env, GEMINI_BACKGROUND_TEXT_QUOTAS: '{}' };
    expect(await summarizePending(managedEnv)).toBe(false);
    expect(releaseArticleForSummary).toHaveBeenCalledWith(env.DB, 12);
    expect(markArticleFailed).not.toHaveBeenCalled();
  });

  it('leaves articles pending when the selector omits their decisions', async () => {
    vi.mocked(getRawArticlesBatch).mockResolvedValueOnce({
      results: [{ id: 12, title: 'Undecided article', url: 'https://example.com/article' }],
    } as Awaited<ReturnType<typeof getRawArticlesBatch>>);
    vi.mocked(selectTopArticles).mockResolvedValueOnce({ selected: [], rejected: [], inspect: [] });
    await selectCron(env, true);
    expect(markArticlesSkipped).not.toHaveBeenCalled();
  });

  it('runs the overnight schedule with a smaller batch and resumes pending work', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T03:30:00Z')); // 07:00 Tehran
    const handler = getCronHandler(overnightCron);
    expect(handler).toBeDefined();
    await handler?.(env);
    expect(getRawArticlesBatch).toHaveBeenCalledWith(env.DB, 15);
    expect(getSelectedArticles).toHaveBeenCalledWith(env.DB, 3);
  });

  it('switches to daytime selection at 09:00 Tehran', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T05:30:00Z'));
    await selectCron(env, false, true);
    expect(getRawArticlesBatch).not.toHaveBeenCalled();
    await selectCron(env);
    expect(getRawArticlesBatch).toHaveBeenCalledWith(env.DB, 15);
  });

  it('keeps the normal manual window gate and force override', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T17:30:00Z')); // 21:00 Tehran
    await selectCron(env);
    expect(getRawArticlesBatch).not.toHaveBeenCalled();
    await selectCron(env, true);
    expect(getRawArticlesBatch).toHaveBeenCalledWith(env.DB, 15);
  });
});
