import { afterEach, expect, it, vi } from 'vitest';
import { handleUpdate } from './commands';
import { sendMessage } from '../services/telegram';
import type { Env } from '../types';

vi.mock('../services/telegram', () => ({ sendMessage: vi.fn() }));
afterEach(() => vi.clearAllMocks());

async function fixture(admin: boolean) {
  const metadata = JSON.stringify({ editorialNotes: [{ id: 3, evidence: 'Article source', text: '<b>Draft</b>' }] });
  const run = vi.fn().mockResolvedValue({ meta: { changes: 1 } });
  const bind = vi.fn().mockReturnValue({
    first: async () => ({ is_admin: Number(admin), metadata }),
    run,
    all: async () => ({
      results: [
        {
          first_unit_id: 3,
          metadata,
          reviews: JSON.stringify([{ index: 1, decision: 'approve', note: JSON.stringify(JSON.parse(metadata).editorialNotes[0]) }]),
        },
        { first_unit_id: 12, metadata: '{}' },
      ],
    }),
  });
  const prepare = vi.fn().mockReturnValue({ bind });
  const env = { DB: { prepare }, BOT_TOKEN: 'test' } as unknown as Env;
  const message = {
    chat: { id: 17 }, from: { id: 17 }, message_id: 1,
    text: '/translation_review https://example.com/article?utm_source=feed 3',
  };
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(metadata)));
  const version = Array.from(hash.slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { env, message, prepare, bind, run, version };
}

it('shows escaped review metadata and a next unit cursor only in the admin’s private chat', async () => {
  const { env, message, bind } = await fixture(true);
  await handleUpdate({ message }, env);
  expect(bind).toHaveBeenCalledWith('https://example.com/article', 3);
  const sent = vi.mocked(sendMessage).mock.calls[0];
  expect(sent[0]).toBe(17);
  expect(sent[1]).toContain('&lt;b&gt;Draft&lt;/b&gt;');
  expect(sent[1]).toContain('Article source');
  expect(sent[1]).toContain('تأیید شده');
  expect(sent[1]).toContain('/translation_review https://example.com/article 12');
});

it('records and acknowledges an admin note decision with the reviewed snapshot', async () => {
  const { env, message, prepare, bind, run, version } = await fixture(true);
  for (const decision of ['approve', 'reject']) {
    await handleUpdate({ message: { ...message, text: `/translation_note ${decision} https://example.com/article 3 1 ${version}` } }, env);
    expect(bind).toHaveBeenCalledWith(
      'https://example.com/article', 3, 1, decision, 17,
      JSON.stringify({ id: 3, evidence: 'Article source', text: '<b>Draft</b>' }),
      expect.any(String),
    );
  }
  expect(prepare).toHaveBeenCalledWith(expect.stringContaining('AND metadata = ?7'));
  expect(run).toHaveBeenCalledTimes(2);
  expect(sendMessage).toHaveBeenCalledTimes(2);
});

it('refuses note decisions from non-admins and for missing note indexes', async () => {
  for (const [admin, index] of [[false, 1], [true, 2]] as const) {
    const { env, message, run, version } = await fixture(admin);
    await handleUpdate({ message: { ...message, text: `/translation_note approve https://example.com/article 3 ${index} ${version}` } }, env);
    expect(run).not.toHaveBeenCalled();
  }
});

it('rejects approval if the version displayed to the admin is stale', async () => {
  const { env, message, run } = await fixture(true);
  await handleUpdate({
    message: { ...message, text: '/translation_note approve https://example.com/article 3 1 0000000000000000' },
  }, env);
  expect(run).not.toHaveBeenCalled();
  expect(vi.mocked(sendMessage).mock.calls[0][1]).toContain('تغییر کرده');
});

it('does not read review data for non-admins or group chats', async () => {
  const { env, message, prepare } = await fixture(false);
  await handleUpdate({ message }, env);
  expect(prepare).toHaveBeenCalledTimes(1);
  await handleUpdate({ message: { ...message, chat: { id: -20 } } }, env);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(sendMessage).not.toHaveBeenCalled();
});
