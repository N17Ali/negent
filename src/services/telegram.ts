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
  handleTgError(resp.status);
  return null;
}

export async function answerCallback(id: string, token: string): Promise<void> {
  await tgFetch(token, 'answerCallbackQuery', { callback_query_id: id });
}

function replyParameters(messageId?: number | null) {
  return messageId ? { message_id: messageId, allow_sending_without_reply: true } : undefined;
}

export type RichSendResult =
  | { status: 'sent'; messageId: number }
  | { status: 'rate_limited'; retryAfter: number }
  | { status: 'blocked' | 'rejected' | 'unknown'; detail: string };

export async function sendRichArticlePart(
  chatId: number, part: RichPart, token: string, replyTo: number | null
): Promise<RichSendResult> {
  const reply = replyParameters(replyTo);
  const body = { chat_id: chatId, rich_message: { html: part.html }, reply_parameters: reply };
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
    const data = await response.json() as { result?: { message_id?: number }; parameters?: { retry_after?: number }; description?: string };
    const messageId = data.result?.message_id;
    if (response.ok && typeof messageId === 'number') return { status: 'sent', messageId };
    if (response.status === 429) return { status: 'rate_limited', retryAfter: Math.max(1, data.parameters?.retry_after ?? 60) };
    const detail = data.description ?? `Telegram HTTP ${response.status}`;
    if (response.status === 403) return { status: 'blocked', detail };
    return { status: response.status >= 400 && response.status < 500 ? 'rejected' : 'unknown', detail };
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
 * Upload a WAV voice reading as a Telegram audio message. Best-effort — returns false
 * on ordinary failures and only throws BLOCKED/RATE_LIMITED (same contract as the other
 * senders) so the caller can react. Uses multipart/form-data via the built-in FormData
 * (no deps). sendAudio (not sendVoice) because sendVoice requires OGG/Opus, while a
 * WAV plays inline as audio.
 *
 * The upload filename is derived from the title so Telegram (e.g. macOS) shows the
 * article name instead of a generic "negent.wav"; `performer` tags the artist as negent.
 */
export async function sendAudio(
  chatId: number,
  wav: Uint8Array,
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
    new Blob([wav], { type: 'audio/wav' }),
    `${audioFileName(title)}.wav`
  );

  const resp = await fetch(`https://api.telegram.org/bot${token}/sendAudio`, {
    method: 'POST',
    body: form,
  });
  if (resp.ok) return true;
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

function tgFetch(token: string, method: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(35_000),
  });
}

function handleTgError(status: number): boolean {
  if (status === 403) throw new Error('BLOCKED');
  if (status === 429) throw new Error('RATE_LIMITED');
  return false;
}

