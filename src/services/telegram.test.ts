import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sendMessage, sendAudio, sendRichArticlePart } from './telegram';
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

describe('sendRichArticlePart', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([undefined, '<html dir="rtl">سند</html>'])('sets RTL for a Persian translation with document %s', async (document) => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);
    await sendRichArticlePart(1, { html: '<p>VAKRA یک چارچوب است.</p>', document }, 'TOKEN', null);
    const [url, { body }] = fetchMock.mock.calls[0];
    expect(url).toContain('/sendRichMessage');
    const message = body instanceof FormData
      ? JSON.parse(String(body.get('rich_message')))
      : JSON.parse(body).rich_message;
    expect(message).toMatchObject({ is_rtl: true, html: '<p>VAKRA یک چارچوب است.</p>' });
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

  const mp3 = new Uint8Array([0xff, 0xe3, 0x44, 0xc4]);

  it('tags performer as negent and names the file from the title', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    await sendAudio(1, mp3, 'My Cool Article', 'TOKEN');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/sendAudio');
    const form = (init as { body: FormData }).body;
    expect(form.get('performer')).toBe('negent');
    expect(form.get('title')).toBe('My Cool Article');
    const file = form.get('audio') as unknown as File;
    expect(file.name).toBe('My Cool Article.mp3');
    expect(file.type).toBe('audio/mpeg');
  });

  it('sanitizes path characters out of the filename', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    await sendAudio(1, mp3, 'a/b\\c: d', 'TOKEN');
    const file = (fetchMock.mock.calls[0][1] as { body: FormData }).body.get('audio') as unknown as File;
    expect(file.name).toBe('a b c d.mp3');
  });

  it('quotes the text message when a reply id is given', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    await sendAudio(1, mp3, 'Article', 'TOKEN', 4242);
    const form = (fetchMock.mock.calls[0][1] as { body: FormData }).body;
    expect(form.get('reply_to_message_id')).toBe('4242');
    expect(form.get('allow_sending_without_reply')).toBe('true');
  });

  it('omits reply fields when no reply id is given', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    await sendAudio(1, mp3, 'Article', 'TOKEN');
    const form = (fetchMock.mock.calls[0][1] as { body: FormData }).body;
    expect(form.get('reply_to_message_id')).toBeNull();
  });
});
