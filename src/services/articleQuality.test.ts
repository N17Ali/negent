import { afterEach, expect, it, vi } from 'vitest';
import { researchTranslationContext, reviewTechnicalTranslation, verifyArticleExtraction } from './articleQuality';
import { extractRichArticle } from './richArticle';

afterEach(() => vi.unstubAllGlobals());

it.each([
  [{ decision: 'accept', evidenceIds: [1] }, []],
  [{ decision: 'accept', evidenceIds: [99] }, false],
  [{ decision: 'hold', evidenceIds: [1] }, false],
  [{ decision: 'accept', evidenceIds: [1], excludeIds: [2] }, [2]],
  [{ decision: 'accept', evidenceIds: [2], excludeIds: [1] }, false],
])('uses only supplied article evidence to accept extraction (%j)', async (result, expected) => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(result) }] } }],
  }));
  vi.stubGlobal('fetch', fetchMock);
  const reserve = vi.fn().mockResolvedValue(true);
  await expect(verifyArticleExtraction([
    { id: 0, text: 'Headline' }, { id: 1, text: 'Article body' }, { id: 2, text: 'Advertisement' },
  ], 'mock-key', reserve, [2])).resolves.toEqual(expected);
  expect(reserve).toHaveBeenCalledOnce();
  expect(fetchMock).toHaveBeenCalledOnce();
});

it('researches only configured HTTPS references and verifies the cited excerpt', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response('<article><p>Verified research evidence.</p></article>', {
      headers: { 'content-type': 'text/html' },
    }))
    .mockResolvedValueOnce(Response.json({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
        sourceId: 1, evidence: 'Verified research evidence.', text: 'توضیح تکمیلی',
      }) }] } }],
    }));
  vi.stubGlobal('fetch', fetchMock);
  const guard = vi.fn().mockResolvedValue(true);
  await expect(researchTranslationContext(
    'https://example.com/translated', { id: 8, text: 'Source article passage' },
    JSON.stringify({ 'example.com': ['http://example.org/insecure', 'https://example.org/reference'] }),
    'fixture', guard,
  )).resolves.toEqual({
    id: 8, evidence: 'Source article passage', text: 'توضیح تکمیلی',
    references: [{ url: 'https://example.org/reference', evidence: 'Verified research evidence.' }],
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[0]).toEqual(['https://example.org/reference', expect.objectContaining({ redirect: 'error' })]);
});

it('allows a translation reviewer to flag supplied units and rejects foreign IDs', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: '{"checkIds":[1]}' }] } }] }))
    .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: '{"checkIds":[99]}' }] } }] }));
  vi.stubGlobal('fetch', fetchMock);
  const guard = vi.fn().mockResolvedValue(true);
  const units = [{ id: 1, text: 'Specific technical fact' }];
  const translations = ['ترجمه'];
  await expect(reviewTechnicalTranslation(units, translations, 'fixture', guard)).resolves.toEqual([1]);
  await expect(reviewTechnicalTranslation(units, translations, 'fixture', guard)).rejects.toThrow('Invalid translation review');
});

it('lets the model select an approved body link before any reference is fetched', async () => {
  const articleUrl = 'https://huggingface.co/blog/example';
  const article = extractRichArticle(
    '<article><h1>Title</h1><p>Read <a href="https://github.com/example/project">Repository</a>'
    + ' or <a href="https://arxiv.org/abs/1234?utm_source=feed">Research paper</a>'
    + ' or <a href="https://arxiv.org.bad.example/leak">Unapproved source</a>.</p>'
    + '<nav><a href="https://docs.github.com/nav">Navigation</a></nav></article>', articleUrl,
  );
  const response = (value: object) => Response.json({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(value) }] } }],
  });
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(response({ sourceIds: [2] }))
    .mockResolvedValueOnce(new Response('<article><p>Verified research evidence.</p></article>', {
      headers: { 'content-type': 'text/html' },
    }))
    .mockResolvedValueOnce(response({ sourceId: 2, evidence: 'Verified research evidence.', text: 'توضیح تکمیلی' }));
  vi.stubGlobal('fetch', fetchMock);
  const guard = vi.fn().mockResolvedValue(true);
  const result = await researchTranslationContext(
    articleUrl, { id: 8, text: 'Question passage' }, undefined, 'fixture', guard,
    { references: article.references, question: 'How was the benchmark run?' },
  );
  expect(result?.references[0].url).toBe('https://arxiv.org/abs/1234');
  const [endpoint, request] = fetchMock.mock.calls[0];
  const input = JSON.parse(JSON.parse(request.body).contents[0].parts[0].text);
  expect(endpoint).toContain('generativelanguage.googleapis.com');
  expect(input.question).toBe('How was the benchmark run?');
  expect(input.candidates).toEqual([
    { id: 1, title: 'Repository', host: 'github.com' },
    { id: 2, title: 'Research paper', host: 'arxiv.org' },
  ]);
  expect(fetchMock.mock.calls[1]).toEqual(['https://arxiv.org/abs/1234', expect.objectContaining({ redirect: 'error' })]);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(guard).toHaveBeenCalledTimes(2);
});

it.each([[], [99], [1, 1], [1, 2, 3]].map((sourceIds) => ({ sourceIds })))('makes no fetch for a declined or invalid link selection %j', async ({ sourceIds }) => {
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({
    candidates: [{ content: { parts: [{ text: JSON.stringify({ sourceIds }) }] } }],
  }));
  vi.stubGlobal('fetch', fetchMock);
  await expect(researchTranslationContext(
    'https://example.com/article', { id: 1, text: 'Passage' }, undefined, 'fixture',
    vi.fn().mockResolvedValue(true), { references: [{ url: 'https://github.com/example/project', title: 'Repository' }] },
  )).resolves.toBeNull();
  expect(fetchMock).toHaveBeenCalledOnce();
});
