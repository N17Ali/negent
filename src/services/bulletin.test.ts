import { afterEach, expect, it, vi } from 'vitest';
import { generateBulletinScript } from './bulletin';

afterEach(() => vi.unstubAllGlobals());

it('uses Hydrogen to script an analytical Persian edition from the supplied stories', async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: '  سلام، خبرهای امروز  ' }] } }],
  })));
  vi.stubGlobal('fetch', fetchMock);
  const story = {
    title: 'Search migration',
    url: 'https://example.com/search',
    summaryFa: 'تغییر موتور جست‌وجو',
    sourceExcerpt: 'The reported result depends on the cache.',
  };
  await expect(generateBulletinScript([story], 'test')).resolves.toBe('سلام، خبرهای امروز');
  const [url, options] = fetchMock.mock.calls[0];
  const request = JSON.parse(options.body);
  expect(url).toContain('/gemini-4-hydrogen:generateContent');
  expect(request.generationConfig.thinkingConfig.thinkingLevel).toBe('LOW');
  expect(request.systemInstruction.parts[0].text).toContain('۱۵ دقیقه');
  expect(JSON.parse(request.contents[0].parts[0].text)).toEqual([story]);
});

it('skips the model call when the edition has no stories', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  await expect(generateBulletinScript([], 'test')).resolves.toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});
