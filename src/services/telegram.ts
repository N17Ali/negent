import type { RichPart } from './richArticle';


type InlineKeyboard = { inline_keyboard: { text: string; callback_data: string }[][] };

export async function sendMessage(
  chatId: number,
  text: string,
  token: string,
  replyMarkup?: InlineKeyboard,
  replyTo?: number | null
): Promise<number | null> {
  const resp = await tgFetch(token, 'sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: false,
    reply_markup: replyMarkup,
    reply_parameters: replyParameters(replyTo),
  });
  if (resp.ok) return messageIdFrom(resp);
  if (resp.status >= 500) throw new Error('Telegram temporarily unavailable');
  handleTgError(resp.status);
  return null;
}

export async function answerCallback(id: string, token: string): Promise<void> {
  const response = await tgFetch(token, 'answerCallbackQuery', { callback_query_id: id });
  if (response.status === 429 || response.status >= 500) throw new Error('Telegram temporarily unavailable');
}

function replyParameters(messageId?: number | null) {
  return messageId ? { message_id: messageId, allow_sending_without_reply: true } : undefined;
}

export type RichSendResult =
  | { status: 'sent'; messageId: number }
  | { status: 'rate_limited'; retryAfter: number }
  | { status: 'blocked' | 'rejected' | 'unknown'; detail: string };

async function telegramDeliveryResult(response: Response): Promise<RichSendResult> {
  const data = await response.json() as { result?: { message_id?: number }; parameters?: { retry_after?: number }; description?: string };
  const messageId = data.result?.message_id;
  if (response.ok && typeof messageId === 'number') return { status: 'sent', messageId };
  if (response.status === 429) return { status: 'rate_limited', retryAfter: Math.max(1, data.parameters?.retry_after ?? 60) };
  const detail = data.description ?? `Telegram HTTP ${response.status}`;
  if (response.status === 403) return { status: 'blocked', detail };
  return { status: response.status >= 400 && response.status < 500 ? 'rejected' : 'unknown', detail };
}

export async function sendNewsMessage(chatId: number, summary: string, url: string, token: string): Promise<RichSendResult> {
  const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  try {
    const source = new URL(url);
    if (source.protocol !== 'https:' && source.protocol !== 'http:') return { status: 'rejected', detail: 'Unsupported source URL' };
    const response = await tgFetch(token, 'sendMessage', {
      chat_id: chatId, parse_mode: 'HTML',
      text: `<b>خبر مهم</b>\n\n${escape(summary)}\n\n<a href="${escape(source.href)}">منبع</a>`,
      link_preview_options: { is_disabled: true },
    }, 8_000);
    return await telegramDeliveryResult(response);
  } catch {
    return { status: 'unknown', detail: 'Telegram did not confirm delivery' };
  }
}

export async function sendRichArticlePart(
  chatId: number, part: RichPart, token: string, replyTo: number | null
): Promise<RichSendResult> {
  const reply = replyParameters(replyTo);
  const body = { chat_id: chatId, rich_message: { html: part.html, is_rtl: true }, reply_parameters: reply };
  try {
    let response: Response;
    if (part.document) {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('rich_message', JSON.stringify({
        ...body.rich_message,
        media: [{ id: 'article-part', media: { type: 'document', media: 'attach://part' } }],
      }));
      if (reply) form.append('reply_parameters', JSON.stringify(reply));
      form.append('part', new Blob([part.document], { type: 'text/html;charset=utf-8' }), 'article-part-fa.html');
      response = await fetch(`https://api.telegram.org/bot${token}/sendRichMessage`, {
        method: 'POST', body: form, signal: AbortSignal.timeout(35_000),
      });
    } else {
      response = await tgFetch(token, 'sendRichMessage', body);
    }
    return await telegramDeliveryResult(response);
  } catch {
    return { status: 'unknown', detail: 'Telegram did not confirm delivery' };
  }
}

/** Extract message_id from a successful Telegram API response, or null if absent. */
async function messageIdFrom(resp: Response): Promise<number | null> {
  try {
    const data = (await resp.json()) as { result?: { message_id?: number } };
    return data.result?.message_id ?? null;
  } catch {
    return null;
  }
}

/**
 * Upload an MP3 reading as a Telegram audio message. Returns false
 * on definitive rejection. Throws on rate limits, blocked recipients, or an ambiguous
 * server failure so scheduled callers can decide whether to retry.
 *
 * The upload filename is derived from the title so Telegram (e.g. macOS) shows the
 * article name instead of a generic "negent.wav"; `performer` tags the artist as negent.
 */
export async function sendAudio(
  chatId: number,
  mp3: Uint8Array,
  title: string,
  token: string,
  replyToMessageId?: number
): Promise<boolean> {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('title', title.slice(0, 64));
  form.append('performer', 'negent');
  // Quote the article's text message so the voice reading shows up as a reply beneath it.
  // allow_sending_without_reply so a deleted/missing text message still lets the audio send.
  if (replyToMessageId != null) {
    form.append('reply_to_message_id', String(replyToMessageId));
    form.append('allow_sending_without_reply', 'true');
  }
  form.append(
    'audio',
    new Blob([mp3], { type: 'audio/mpeg' }),
    `${audioFileName(title)}.mp3`
  );

  const resp = await fetch(`https://api.telegram.org/bot${token}/sendAudio`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(35_000),
  });
  if (resp.ok) return true;
  if (resp.status >= 500) throw new Error('Telegram did not confirm audio delivery');
  return handleTgError(resp.status);
}

/** Sanitize an article title into a safe audio filename stem (no path/control chars). */
function audioFileName(title: string): string {
  const cleaned = title
    .replace(/[\/\\<>:"|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || 'negent';
}

function tgFetch(token: string, method: string, body: Record<string, unknown>, timeout = 35_000): Promise<Response> {
  return fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
}

function handleTgError(status: number): boolean {
  if (status === 403) throw new Error('BLOCKED');
  if (status === 429) throw new Error('RATE_LIMITED');
  return false;
}

