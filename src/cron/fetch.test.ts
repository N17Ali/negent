import { afterEach, expect, it, vi } from 'vitest';
import { batchInsertArticles, recordFilteredArticles } from '../db';
import type { Env } from '../types';
import { fetchCron } from './fetch';

vi.mock('../db', () => ({
  PRIORITY_FEEDS: [],
  cleanupOldArticles: vi.fn().mockResolvedValue({ meta: { changes: 0 } }),
  pruneArticleAudit: vi.fn(),
  getNextSource: vi.fn().mockResolvedValue({ id: 1, name: 'Feed', url: 'https://example.com/feed' }),
  advanceSourceOrder: vi.fn(),
  batchInsertArticles: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }]),
  recordFilteredArticles: vi.fn(),
}));

afterEach(() => vi.unstubAllGlobals());

it('keeps the original framework launch and audits a keyword-filtered article', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
    '<rss><channel>'
      + '<item><title>Introducing Laravel Go</title><link>https://example.com/laravel</link></item>'
      + '<item><title>A walk in the park</title><link>https://example.com/walk</link></item>'
      + '</channel></rss>'
  )));
  const env = { DB: {} } as Env;
  await fetchCron(env);
  expect(batchInsertArticles).toHaveBeenCalledWith(env.DB, [
    expect.objectContaining({ title: 'Introducing Laravel Go', url: 'https://example.com/laravel' }),
  ]);
  expect(recordFilteredArticles).toHaveBeenCalledWith(env.DB, [
    { title: 'A walk in the park', link: 'https://example.com/walk' },
  ]);
});
