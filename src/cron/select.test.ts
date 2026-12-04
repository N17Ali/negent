import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRawArticlesBatch, getSelectedArticles } from '../db';
import { getCronHandler } from '../utils/cronRegistry';
import { selectCron } from './select';
import type { Env } from '../types';

vi.mock('../db', () => ({
  requeueInterruptedArticles: vi.fn().mockResolvedValue(undefined),
  getRawArticlesBatch: vi.fn().mockResolvedValue({ results: [] }),
  getSelectedArticles: vi.fn().mockResolvedValue({ results: [] }),
}));

const env: Env = { DB: {} as D1Database, BOT_TOKEN: 'test', GEMINI_API_KEY: 'test' };
const overnightCron = '30 0,3,4,18,21 * * *';

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('selection windows', () => {
  it('runs the overnight schedule with a smaller batch and resumes pending work', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T03:30:00Z')); // 07:00 Tehran
    const handler = getCronHandler(overnightCron);
    expect(handler).toBeDefined();
    await handler?.(env);
    expect(getRawArticlesBatch).toHaveBeenCalledWith(env.DB, 60);
    expect(getSelectedArticles).toHaveBeenCalledWith(env.DB);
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
