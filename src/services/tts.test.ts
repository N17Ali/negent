import { describe, it, expect, vi } from 'vitest';
import { chunkText, generateAudio, prepareNarrationText, synthesizeChunk, trimToSentence } from './tts';
import { AUDIO_MODEL } from '../utils/constants';

it('reserves the Live setup and narration before opening a WebSocket', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ status: 429 });
  const reserve = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  vi.stubGlobal('fetch', fetchMock);
  try {
    await expect(synthesizeChunk('خبر', 'test', reserve)).rejects.toThrow('MODEL_QUOTA_UNAVAILABLE');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reserve).toHaveBeenCalledWith(AUDIO_MODEL, expect.stringContaining('خبر'));
    await expect(synthesizeChunk('خبر', 'test', reserve)).rejects.toThrow('MODEL_QUOTA_UNAVAILABLE');
    expect(fetchMock).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('allows audio to finish beyond 30 seconds if audio frames keep arriving', async () => {
  vi.useFakeTimers();
  const ws = Object.assign(new EventTarget(), { accept: vi.fn(), send: vi.fn(), close: vi.fn() });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ webSocket: ws }));
  const frame = (value: object) => ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }));
  try {
    const audio = synthesizeChunk('خبر', 'test');
    await vi.advanceTimersByTimeAsync(0);
    frame({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(20_000);
    frame({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'AQI=' } }] } } });
    await vi.advanceTimersByTimeAsync(15_000);
    frame({ serverContent: { turnComplete: true } });
    await expect(audio).resolves.toEqual(Uint8Array.of(1, 2));
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('reserves a fresh session before retrying an audio chunk', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ status: 503 });
  const reserve = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  vi.stubGlobal('fetch', fetchMock);
  try {
    await expect(generateAudio('خبر', 'test', reserve)).rejects.toThrow('MODEL_QUOTA_UNAVAILABLE');
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('marks the correct Persian vowel on critical and crisis', () => {
  expect(prepareNarrationText('این خبر بحرانی بود؛ بَحرانی و بحران.'))
    .toBe('این خبر بُحرانی بود؛ بُحرانی و بُحران.');
  expect(prepareNarrationText('نام بحرانیان')).toBe('نام بحرانیان');
  expect(prepareNarrationText('حفره و حَفره امنیتی')).toBe('حُفره و حُفره امنیتی');
});

describe('chunkText', () => {
  it('returns the text as a single chunk when under the limit', () => {
    expect(chunkText('short text', 1500)).toEqual(['short text']);
  });

  it('splits on paragraph boundaries', () => {
    const para = 'a'.repeat(800);
    const chunks = chunkText(`${para}\n\n${para}\n\n${para}`, 1500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(1500);
  });

  it('breaks an oversized single paragraph on sentence boundaries', () => {
    const sentence = 'این یک جمله است. ';
    const big = sentence.repeat(200); // ~3400 chars, no paragraph breaks
    const chunks = chunkText(big, 1500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(1500);
    // No content lost (ignoring whitespace).
    expect(chunks.join('').replace(/\s/g, '')).toBe(big.replace(/\s/g, ''));
  });

  it('never returns empty chunks', () => {
    const chunks = chunkText('x'.repeat(5000), 1500);
    for (const c of chunks) expect(c.length).toBeGreaterThan(0);
  });
});

describe('trimToSentence', () => {
  it('returns the text unchanged when under the cap', () => {
    expect(trimToSentence('کوتاه است.', 1500)).toBe('کوتاه است.');
  });

  it('cuts at the last sentence boundary within the cap, never mid-sentence', () => {
    const s = 'جمله یک. جمله دو. جمله سه که خیلی طولانی است و از حد می‌گذرد';
    const out = trimToSentence(s, 20);
    // Ends on a terminator, and is a prefix of the original (no invented text).
    expect(/[.!?؟۔]$/.test(out)).toBe(true);
    expect(s.startsWith(out)).toBe(true);
    expect(out.length).toBeLessThanOrEqual(20);
  });

  it('handles Persian sentence terminators', () => {
    const s = 'این جمله اول است؟ این جمله دوم است که باید حذف شود چون طولانی است';
    const out = trimToSentence(s, 25);
    expect(out.endsWith('؟')).toBe(true);
  });

  it('falls back to the raw slice when no sentence break fits', () => {
    const s = 'یک جمله بسیار طولانی بدون هیچ نقطه‌ای که تا آخر ادامه دارد';
    const out = trimToSentence(s, 15);
    expect(out.length).toBeLessThanOrEqual(15);
    expect(out.length).toBeGreaterThan(0);
    expect(s.startsWith(out)).toBe(true);
  });
});
