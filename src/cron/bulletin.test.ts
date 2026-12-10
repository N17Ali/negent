import { afterEach, expect, it, vi } from 'vitest';
import { generateBulletinScript } from '../services/bulletin';
import { ModelQuotaUnavailable } from '../services/geminiClient';
import type { Env } from '../types';
import { prepareBulletin, runBackgroundJobs } from './bulletin';
import { encodeNarrationMp3 } from '../utils/mp3';
import { sendAudio } from '../services/telegram';
import { processRichTranslation as processTranslation } from '../services/richTranslation';
import { summarizePending } from './select';

vi.mock('../services/telegram', () => ({ sendAudio: vi.fn() }));
vi.mock('../services/richTranslation', () => ({ processRichTranslation: vi.fn() }));
vi.mock('./select', () => ({ summarizePending: vi.fn() }));

it('runs a delayed translation tick using the scheduled minute', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T09:06:01Z'));
  const env = {} as Env;
  await runBackgroundJobs(env, false, Date.parse('2026-12-04T09:05:50Z'));
  expect(processTranslation).toHaveBeenCalledExactlyOnceWith(env);
});

it('runs shadow work during bulletin hours without entering the audio delivery path', async () => {
  const first = vi.fn();
  const prepare = vi.fn(() => ({ bind: () => ({ all: async () => ({ results: [] }), first }) }));
  const env = { DB: { prepare }, NEGENT_SHADOW_MODE: 'true' } as unknown as Env;
  await runBackgroundJobs(env, false, Date.parse('2026-12-04T05:30:00Z'));
  expect(processTranslation).toHaveBeenCalledWith(env);
  expect(first).not.toHaveBeenCalled();
  expect(sendAudio).not.toHaveBeenCalled();
});

it('processes one queued story on an even minute outside the bulletin window', async () => {
  vi.mocked(summarizePending).mockResolvedValueOnce(true);
  const env = {} as Env;
  await runBackgroundJobs(env, false, Date.parse('2026-12-04T09:06:50Z'));
  expect(summarizePending).toHaveBeenCalledExactlyOnceWith(env, 1);
  expect(processTranslation).not.toHaveBeenCalled();
});

vi.mock('../services/bulletin', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/bulletin')>(),
  generateBulletinScript: vi.fn(),
}));
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('encodes one second of PCM as 12 kHz mono MP3', () => {
  const mp3 = encodeNarrationMp3(new Uint8Array(48_000));
  expect([...mp3.slice(0, 4)]).toEqual([0xff, 0xe3, 0x44, 0xc4]);
  expect(mp3.length).toBeGreaterThan(4000);
  expect(mp3.length).toBeLessThan(5000);
});

it('sends one audio-only edition after 09:00 Tehran and records the delivery', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T05:30:00Z'));
  const sent = vi.fn();
  const prepare = vi.fn((sql: string) => ({
    bind: (..._parameters: unknown[]) => ({
      first: vi.fn().mockResolvedValue(
        sql.startsWith('SELECT script') ? { script: 'خبر' }
          : sql.startsWith('SELECT COUNT') ? { chunks: 1, bytes: 4 }
          : { chat_id: 23 }
      ),
      all: vi.fn().mockResolvedValue({
        results: sql.startsWith('SELECT pcm') ? [{ pcm: [255, 227, 0, 0] }]
          : sql.startsWith('SELECT chunk_index') ? [{ chunk_index: 0, bytes: 4 }] : [],
      }),
      run: sql.startsWith('UPDATE bulletin_audio_dispatches') ? sent : vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
    }),
  }));
  vi.mocked(sendAudio).mockResolvedValue(true);
  const batch = vi.fn(async (statements: { run(): Promise<unknown> }[]) => {
    await Promise.all(statements.map((statement) => statement.run()));
  });
  const env = { DB: { prepare, batch }, GEMINI_API_KEY: 'test', BOT_TOKEN: 'bot' } as unknown as Env;
  await runBackgroundJobs(env);
  expect(sendAudio).toHaveBeenCalledExactlyOnceWith(23, expect.any(Uint8Array), 'بولتن صبحگاهی · 2026-12-03', 'bot');
  expect(sent).toHaveBeenCalledOnce();
  expect(batch).toHaveBeenCalledTimes(2);
});

it('preserves the bulletin attempt budget when model quota defers its script', async () => {
  const restore = vi.fn().mockResolvedValue(undefined);
  const prepare = vi.fn((sql: string) => ({
    bind: (..._parameters: unknown[]) => ({
      all: vi.fn().mockResolvedValue({ results: [{ id: 12 }] }),
      first: vi.fn().mockResolvedValue({ claimed_at: '2026-12-03 04:46:00' }),
      run: sql.startsWith('UPDATE') ? restore : vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
    }),
  }));
  const env = { DB: { prepare }, GEMINI_API_KEY: 'test', GEMINI_BACKGROUND_TEXT_QUOTAS: '{}' } as unknown as Env;
  vi.mocked(generateBulletinScript).mockRejectedValueOnce(new ModelQuotaUnavailable());
  await expect(prepareBulletin(env)).resolves.toBeUndefined();
  expect(restore).toHaveBeenCalledOnce();
  expect(prepare).toHaveBeenCalledWith(expect.stringContaining('SET attempts = attempts - 1'));
});

it.each([1, 3])('handles model overload on bulletin attempt %i', async (attempts) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T05:00:00Z'));
  const claimedAt = '2026-12-03 05:00:00';
  const save = vi.fn<(script: string, day: string, claimedAt: string) => unknown>()
    .mockReturnValue({ run: vi.fn().mockResolvedValue(undefined) });
  const prepare = vi.fn((sql: string) => ({
    bind: sql.startsWith('UPDATE') ? save : () => ({
      all: async () => ({ results: [{ id: 12, title: 'Valve news', summaryFa: 'خلاصه خبر' }] }),
      first: async () => ({ claimed_at: claimedAt, attempts }),
    }),
  }));
  const env = { DB: { prepare }, GEMINI_API_KEY: 'test' } as unknown as Env;
  vi.mocked(generateBulletinScript).mockRejectedValueOnce(Object.assign(new Error('Overloaded'), { status: 503 }));

  await expect(prepareBulletin(env)).resolves.toBeUndefined();
  if (attempts === 1) expect(save).not.toHaveBeenCalled();
  else {
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('خلاصه خبر'), '2026-12-03', claimedAt);
    expect(JSON.parse(save.mock.calls[0][0])).toMatchObject({ model: null });
  }
});

it('uses a fixed Tehran edition cutoff and generates the script only once', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T04:46:00Z'));
  const story = { id: 12, title: 'Release', url: 'https://example.com/release', summaryFa: 'خبر' };
  const select = vi.fn().mockReturnValue({ all: vi.fn().mockResolvedValue({ results: [story] }) });
  const claim = vi.fn().mockResolvedValueOnce({ claimed_at: '2026-12-03 04:46:00' })
    .mockResolvedValueOnce(null);
  const claimBind = vi.fn().mockReturnValue({ first: claim });
  const save = vi.fn().mockReturnValue({ run: vi.fn() });
  const prepare = vi.fn((sql: string) => ({
    bind: sql.startsWith('SELECT') ? select : sql.startsWith('INSERT') ? claimBind : save,
  }));
  const env = { DB: { prepare }, GEMINI_API_KEY: 'test' } as unknown as Env;
  const script = {
    model: 'gemini-4-hydrogen',
    sections: [[{ speaker: 'presenter' as const, text: 'متن بولتن' }]],
  };
  vi.mocked(generateBulletinScript).mockResolvedValue(script);

  await prepareBulletin(env);
  await prepareBulletin(env);

  expect(select).toHaveBeenCalledWith('2026-12-03 04:45:00', '2026-12-03 04:45:00', expect.any(Number));
  expect(claimBind).toHaveBeenCalledWith('2026-12-03', '2026-12-03 04:45:00', '[12]');
  expect(generateBulletinScript).toHaveBeenCalledExactlyOnceWith([story], 'test', expect.any(Function));
  expect(save).toHaveBeenCalledWith(JSON.stringify(script), '2026-12-03', '2026-12-03 04:46:00');
});
