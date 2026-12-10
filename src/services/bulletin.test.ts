import { afterEach, expect, it, vi } from 'vitest';
import { generateBulletinScript } from './bulletin';

afterEach(() => vi.unstubAllGlobals());

const sections = [[
  { speaker: 'presenter', text: 'سلام. شرکت ولو چه چیزی اعلام کرد؟' },
  { speaker: 'commentator', text: 'Valve فقط دربارهٔ یک بازی اطلاعیه داده است.' },
  { speaker: 'presenter', text: 'ممنون که همراه بودید.' },
]];

function reply(value: unknown) {
  return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] });
}

it('uses Hydrogen to script an analytical Persian edition from the supplied stories', async () => {
  const fetchMock = vi.fn().mockResolvedValue(reply({ sections }));
  vi.stubGlobal('fetch', fetchMock);
  const story = {
    title: 'Search migration',
    url: 'https://example.com/search',
    summaryFa: 'تغییر موتور جست‌وجو',
    sourceExcerpt: 'The reported result depends on the cache.',
  };
  await expect(generateBulletinScript([story], 'test')).resolves.toEqual({
    model: 'gemini-4-hydrogen',
    sections: [[{ speaker: 'presenter', text: 'سلام. شرکت Valve چه چیزی اعلام کرد؟' }, ...sections[0].slice(1)]],
  });
  const [url, options] = fetchMock.mock.calls[0];
  const request = JSON.parse(options.body);
  expect(url).toContain('/gemini-4-hydrogen:generateContent');
  expect(request.generationConfig.thinkingConfig.thinkingLevel).toBe('LOW');
  expect(request.generationConfig.responseMimeType).toBe('application/json');
  expect(request.systemInstruction.parts[0].text).toContain('۱۵ دقیقه');
  expect(JSON.parse(request.contents[0].parts[0].text)).toEqual([story]);
});

it('rejects spoken instructions and records the model that returned usable dialogue', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(reply({ sections: [[...sections[0], {
      speaker: 'presenter', text: 'باید این متن را به صورت پیوسته بخوانی.',
    }]] }))
    .mockResolvedValueOnce(reply({ sections }));
  vi.stubGlobal('fetch', fetchMock);
  const story = { title: 'Valve statement', url: 'https://example.com/statement', summaryFa: 'اطلاعیه' };
  await expect(generateBulletinScript([story], 'test', undefined, true)).resolves.toMatchObject({
    model: 'gemini-3.5-flash-lite',
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('skips the model call when the edition has no stories', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  await expect(generateBulletinScript([], 'test')).resolves.toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});
