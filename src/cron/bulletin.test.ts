import { afterEach, expect, it, vi } from 'vitest';
import { generateBulletinScript } from '../services/bulletin';
import type { Env } from '../types';
import { downsampleBulletinPcm, prepareBulletin, runBackgroundJobs } from './bulletin';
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

it('processes one queued story on an even minute outside the bulletin window', async () => {
  vi.mocked(summarizePending).mockResolvedValueOnce(true);
  const env = {} as Env;
  await runBackgroundJobs(env, false, Date.parse('2026-12-04T09:06:50Z'));
  expect(summarizePending).toHaveBeenCalledExactlyOnceWith(env, 1);
  expect(processTranslation).not.toHaveBeenCalled();
});

vi.mock('../services/bulletin', () => ({ generateBulletinScript: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('downsamples pairs of signed PCM samples for long audio uploads', () => {
  const pcm = Uint8Array.from([0x64, 0, 0x2c, 1, 0x38, 0xff, 0, 0]);
  expect([...downsampleBulletinPcm(pcm)]).toEqual([200, 0, 156, 255]);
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
        results: sql.startsWith('SELECT pcm') ? [{ pcm: [0, 0, 1, 0] }] : [],
      }),
      run: sql.startsWith('UPDATE bulletin_deliveries') ? sent : vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
    }),
  }));
  vi.mocked(sendAudio).mockResolvedValue(true);
  const batch = vi.fn();
  const env = { DB: { prepare, batch }, GEMINI_API_KEY: 'test', BOT_TOKEN: 'bot' } as unknown as Env;
  await runBackgroundJobs(env);
  expect(sendAudio).toHaveBeenCalledExactlyOnceWith(23, expect.any(Uint8Array), 'بولتن صبحگاهی · 2026-12-03', 'bot');
  expect(sent).toHaveBeenCalledOnce();
  expect(batch).toHaveBeenCalledOnce();
});

it('uses a fixed Tehran edition cutoff and generates the script only once', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T04:46:00Z'));
  const story = { id: 12, title: 'Release', url: 'https://example.com/release', summaryFa: 'خبر' };
  const select = vi.fn().mockReturnValue({ all: vi.fn().mockResolvedValue({ results: [story] }) });
  const claim = vi.fn().mockResolvedValueOnce({ meta: { changes: 1 } })
    .mockResolvedValueOnce({ meta: { changes: 0 } });
  const claimBind = vi.fn().mockReturnValue({ run: claim });
  const save = vi.fn().mockReturnValue({ run: vi.fn() });
  const prepare = vi.fn((sql: string) => ({
    bind: sql.startsWith('SELECT') ? select : sql.startsWith('INSERT') ? claimBind : save,
  }));
  const env = { DB: { prepare }, GEMINI_API_KEY: 'test' } as unknown as Env;
  vi.mocked(generateBulletinScript).mockResolvedValue('متن بولتن');

  await prepareBulletin(env);
  await prepareBulletin(env);

  expect(select).toHaveBeenCalledWith('2026-12-03 04:45:00', '2026-12-03 04:45:00', expect.any(Number));
  expect(claimBind).toHaveBeenCalledWith('2026-12-03', '2026-12-03 04:45:00', '[12]');
  expect(generateBulletinScript).toHaveBeenCalledExactlyOnceWith([story], 'test');
  expect(save).toHaveBeenCalledWith('متن بولتن', '2026-12-03');
});
