import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { selectTopArticles } from './selector';
import { GEMINI_MODEL, GEMMA_MODEL } from '../utils/constants';

const OK_RESPONSE = (text: string) =>
  ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text }] } }],
    }),
  }) as unknown as Response;

const ERR_RESPONSE = (status: number, message: string) =>
  ({
    ok: false,
    status,
    json: async () => ({ error: { message } }),
  }) as unknown as Response;

const VALID_SELECTION = JSON.stringify({
  selected: [
    { id: 1, reason: 'major game release' },
    { id: 3, reason: 'new AI model launch' },
  ],
});

const FENCED_SELECTION = '```json\n' + VALID_SELECTION + '\n```';

describe('selectTopArticles', () => {
  it('ranks valid scored selections and rejects only below-threshold choices', async () => {
    const scores = (value: number) => ({ readerValue: value, relevance: value, evidence: value, novelty: value, uniqueness: value });
    fetchMock.mockResolvedValueOnce(OK_RESPONSE(JSON.stringify({ selected: [
      { id: 1, reason: 'Practical example', scores: scores(4) },
      { id: 2, reason: 'Strong deeper example', scores: scores(5) },
      { id: 3, reason: 'Limited relevance', scores: scores(3) },
      { id: 4, reason: 'Malformed', scores: scores(6) },
    ] })));
    const result = await selectTopArticles([1, 2, 3, 4].map((id) => ({
      id, title: `Story ${id}`, snippet: '', source: 'Example',
    })), [], 'KEY');
    expect(result.selected.map(({ id }) => id)).toEqual([2, 1]);
    expect(result.rejected.map(({ id }) => id)).toEqual([3]);
  });

  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('reserves each managed attempt and stops before fetch when the next reservation is refused', async () => {
    fetchMock.mockResolvedValueOnce(ERR_RESPONSE(503, 'unavailable'));
    const reserve = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const promise = selectTopArticles([{ id: 1, title: 'Story', snippet: '', source: 'Example' }], [], 'KEY', false, reserve);
    const rejected = expect(promise).rejects.toThrow('MODEL_QUOTA_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(3000);
    await rejected;
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(reserve).toHaveBeenCalledWith(GEMINI_MODEL, expect.any(String));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('records provider limits on a managed 429 without retrying', async () => {
    const details = [{ retryDelay: '90s' }];
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: 'quota', details } }, {
      status: 429, headers: { 'Retry-After': '120' },
    }));
    const recordRateLimit = vi.fn().mockResolvedValue(undefined);
    const reserve = Object.assign(vi.fn().mockResolvedValue(true), { recordRateLimit });
    await expect(selectTopArticles(
      [{ id: 1, title: 'Story', snippet: '', source: 'Example' }], [], 'KEY', false, reserve,
    )).rejects.toMatchObject({ status: 429 });
    expect(recordRateLimit).toHaveBeenCalledExactlyOnceWith(GEMINI_MODEL, '120', details);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns selected articles with ids and reasons', async () => {
    fetchMock.mockResolvedValueOnce(OK_RESPONSE(VALID_SELECTION));
    const candidates = [
      { id: 1, title: 'GTA 6 delayed', snippet: 'Rockstar announced', source: 'IGN' },
      { id: 2, title: 'Pride week in games', snippet: 'opinion piece', source: 'Eurogamer' },
      { id: 3, title: 'GPT-5 launched', snippet: 'OpenAI announcement', source: 'TechCrunch' },
    ];
    const { selected } = await selectTopArticles(candidates, [], 'KEY');
    expect(selected).toHaveLength(2);
    expect(selected[0].id).toBe(1);
    expect(selected[0].reason).toBe('major game release');
    expect(selected[1].id).toBe(3);
  });

  it('keeps only the first selection for each candidate ID', async () => {
    fetchMock.mockResolvedValueOnce(
      OK_RESPONSE(
        JSON.stringify({
          selected: [{ id: 1, reason: 'top story' }, { id: 1, reason: 'duplicate' }],
        })
      )
    );
    const candidates = [
      { id: 1, title: 'A', snippet: '', source: 'S' },
      { id: 2, title: 'B', snippet: '', source: 'S' },
      { id: 3, title: 'C', snippet: '', source: 'S' },
    ];
    const { selected } = await selectTopArticles(candidates, [], 'KEY');
    expect(selected).toEqual([{ id: 1, reason: 'top story' }]);
  });

  it('strips markdown code fences from response', async () => {
    fetchMock.mockResolvedValueOnce(OK_RESPONSE(FENCED_SELECTION));
    const { selected } = await selectTopArticles(
      [{ id: 1, title: 'T', snippet: '', source: 'S' }],
      [],
      'KEY'
    );
    expect(selected).toHaveLength(1);
    expect(selected[0].id).toBe(1);
  });

  it('sends prompt with article list to the primary Gemini model', async () => {
    fetchMock.mockResolvedValueOnce(OK_RESPONSE(VALID_SELECTION));
    const candidates = [{ id: 1, title: 'GTA 6', snippet: 'delayed', source: 'IGN' }];
    await selectTopArticles(candidates, [], 'KEY');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain(`/models/${GEMINI_MODEL}:generateContent`);
    expect(new URL(url).search).toBe('');
    expect(new Headers(init.headers).get('x-goog-api-key')).toBe('KEY');
    const body = JSON.parse(init.body);
    expect(body.contents[0].parts[0].text).toContain('GTA 6');
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.generationConfig.temperature).toBe(0.2);
  });

  it('puts curation rules in systemInstruction, not in user content', async () => {
    fetchMock.mockResolvedValueOnce(OK_RESPONSE(VALID_SELECTION));
    const candidates = [{ id: 1, title: 'Fixture headline for prompt routing', snippet: 'delayed', source: 'IGN' }];
    await selectTopArticles(candidates, [], 'KEY');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.systemInstruction).toBeDefined();
    expect(body.systemInstruction.parts[0].text).toContain('AI engineer');
    expect(body.systemInstruction.parts[0].text).toContain('HarnessTax');
    expect(body.systemInstruction.parts[0].text).toContain('System design and architecture');
    expect(body.systemInstruction.parts[0].text).toContain('Small practical tips');
    expect(body.systemInstruction.parts[0].text).toContain('DeepSeek');
    expect(body.systemInstruction.parts[0].text).toContain('benchmarks are helpful and optional');
    // Article data stays in user content, not system instruction
    expect(body.systemInstruction.parts[0].text).not.toContain(candidates[0].title);
  });

  it('includes recent delivered titles in prompt for dedup', async () => {
    fetchMock.mockResolvedValueOnce(OK_RESPONSE(VALID_SELECTION));
    const candidates = [{ id: 1, title: 'Test', snippet: '', source: 'S' }];
    await selectTopArticles(candidates, ['GTA 6 trailer revealed'], 'KEY');
    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.contents[0].parts[0].text).toContain('Already delivered');
    expect(body.contents[0].parts[0].text).toContain('GTA 6 trailer revealed');
  });

  it('passes the inspection question to body review and ignores empty decisions', async () => {
    fetchMock.mockResolvedValueOnce(OK_RESPONSE(JSON.stringify({
      selected: [{ id: 1, reason: '   ' }], rejected: [{ id: 1, reason: 'No reproduction steps' }],
    })));
    const result = await selectTopArticles([
      { id: 1, title: 'Release notes', snippet: 'Version details', source: 'Example', inspectionQuestion: 'Are there reproduction steps?' },
    ], [], 'KEY', true);
    const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(payload.contents[0].parts[0].text).toContain('Are there reproduction steps?');
    expect(result.selected).toEqual([]);
    expect(result.rejected).toEqual([{ id: 1, reason: 'No reproduction steps' }]);
  });

  it('falls back to gemma model when primary is rate-limited', async () => {
    fetchMock
      .mockResolvedValueOnce(ERR_RESPONSE(429, 'quota exceeded'))
      .mockResolvedValueOnce(ERR_RESPONSE(429, 'quota exceeded'))
      .mockResolvedValueOnce(ERR_RESPONSE(429, 'quota exceeded'))
      .mockResolvedValueOnce(OK_RESPONSE(VALID_SELECTION));
    const promise = selectTopArticles(
      [
        { id: 1, title: 'T1', snippet: '', source: 'S' },
        { id: 3, title: 'T3', snippet: '', source: 'S' },
      ],
      [],
      'KEY'
    );
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(8000);
    const { selected } = await promise;
    // 3 attempts on primary (all 429) then fallback succeeds on first gemma try
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[0][0]).toContain(GEMINI_MODEL);
    expect(fetchMock.mock.calls[3][0]).toContain(GEMMA_MODEL);
    expect(selected).toHaveLength(2);
  });

  it('filters out selected ids not in candidates', async () => {
    fetchMock.mockResolvedValueOnce(
      OK_RESPONSE(
        JSON.stringify({
          selected: [
            { id: 1, reason: 'valid' },
            { id: 999, reason: 'invalid id not in candidates' },
          ],
        })
      )
    );
    const candidates = [
      { id: 1, title: 'Valid', snippet: '', source: 'S' },
      { id: 2, title: 'Other', snippet: '', source: 'S' },
    ];
    const { selected } = await selectTopArticles(candidates, [], 'KEY');
    expect(selected).toHaveLength(1);
    expect(selected[0].id).toBe(1);
  });

  it('retries on 503 and succeeds on second attempt', async () => {
    fetchMock
      .mockResolvedValueOnce(ERR_RESPONSE(503, 'service unavailable'))
      .mockResolvedValueOnce(OK_RESPONSE(VALID_SELECTION));
    const promise = selectTopArticles(
      [{ id: 1, title: 'T', snippet: '', source: 'S' }],
      [],
      'KEY'
    );
    await vi.advanceTimersByTimeAsync(3000);
    await promise;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws on non-retryable error immediately (500)', async () => {
    fetchMock.mockResolvedValueOnce(ERR_RESPONSE(500, 'server error'));
    await expect(
      selectTopArticles([{ id: 1, title: 'T', snippet: '', source: 'S' }], [], 'KEY')
    ).rejects.toThrow('selector API error 500: server error');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('throws on empty response', async () => {
    fetchMock.mockResolvedValueOnce(OK_RESPONSE(''));
    await expect(
      selectTopArticles([{ id: 1, title: 'T', snippet: '', source: 'S' }], [], 'KEY')
    ).rejects.toThrow('Empty selector response');
  });

  it('throws when selected array is missing', async () => {
    fetchMock.mockResolvedValueOnce(OK_RESPONSE(JSON.stringify({ wrong_key: [] })));
    await expect(
      selectTopArticles([{ id: 1, title: 'T', snippet: '', source: 'S' }], [], 'KEY')
    ).rejects.toThrow('No selected array in selector response');
  });

  it('keeps all qualifying selections when there are more than three', async () => {
    fetchMock.mockResolvedValueOnce(
      OK_RESPONSE(
        JSON.stringify({
          selected: Array.from({ length: 15 }, (_, i) => ({ id: i + 1, reason: 'test' })),
        })
      )
    );
    const candidates = Array.from({ length: 15 }, (_, i) => ({
      id: i + 1,
      title: `Article ${i + 1}`,
      snippet: '',
      source: 'S',
    }));
    const { selected } = await selectTopArticles(candidates, [], 'KEY');
    expect(selected).toHaveLength(15);
  });
});
