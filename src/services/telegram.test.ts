import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sendMessage, sendAudio } from './telegram';
function okResponse(): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ result: { message_id: 123 } }),
  } as unknown as Response;
}

describe('sendMessage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the message_id on ok', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    const id = await sendMessage(1, 'hello', 'TOKEN');
    expect(id).toBe(123);
  });

  it('returns null on non-429/403 error', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400 } as Response);
    const id = await sendMessage(1, 'hello', 'TOKEN');
    expect(id).toBeNull();
  });

  it('throws BLOCKED on 403', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403 } as Response);
    await expect(sendMessage(1, 'x', 'TOKEN')).rejects.toThrow('BLOCKED');
  });

  it('throws RATE_LIMITED on 429', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429 } as Response);
    await expect(sendMessage(1, 'x', 'TOKEN')).rejects.toThrow('RATE_LIMITED');
  });
});

describe('sendAudio', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46]);

  it('tags performer as negent and names the file from the title', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    await sendAudio(1, wav, 'My Cool Article', 'TOKEN');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/sendAudio');
    const form = (init as { body: FormData }).body;
    expect(form.get('performer')).toBe('negent');
    expect(form.get('title')).toBe('My Cool Article');
    const file = form.get('audio') as unknown as File;
    expect(file.name).toBe('My Cool Article.wav');
  });

  it('sanitizes path characters out of the filename', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    await sendAudio(1, wav, 'a/b\\c: d', 'TOKEN');
    const file = (fetchMock.mock.calls[0][1] as { body: FormData }).body.get('audio') as unknown as File;
    expect(file.name).toBe('a b c d.wav');
  });

  it('quotes the text message when a reply id is given', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    await sendAudio(1, wav, 'Article', 'TOKEN', 4242);
    const form = (fetchMock.mock.calls[0][1] as { body: FormData }).body;
    expect(form.get('reply_to_message_id')).toBe('4242');
    expect(form.get('allow_sending_without_reply')).toBe('true');
  });

  it('omits reply fields when no reply id is given', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    await sendAudio(1, wav, 'Article', 'TOKEN');
    const form = (fetchMock.mock.calls[0][1] as { body: FormData }).body;
    expect(form.get('reply_to_message_id')).toBeNull();
  });
});
