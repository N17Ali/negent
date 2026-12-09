import { Env } from '../types';
import {
  handleStart, handleStop, handleSources, handleStatus, handleMissed,
  handleTranslationReview, handleTranslationNoteDecision, handlePublishedTranslationNotes,
} from './handlers';
import { requestRichTranslation } from '../services/richTranslation';
import { answerCallback } from '../services/telegram';

export interface TelegramUpdate {
  callback_query?: { id: string; from: { id: number }; data?: string; message?: { message_id: number; chat: { id: number } } };
  message?: {
    chat: { id: number };
    message_id: number;
    from?: { id?: number; username?: string; first_name?: string };
    text?: string;
  };
}

export async function handleUpdate(update: TelegramUpdate, env: Env): Promise<void> {
  const callback = update.callback_query;
  const articleId = callback?.data?.match(/^translate:(\d+)$/)?.[1];
  if (callback && articleId) {
    await answerCallback(callback.id, env.BOT_TOKEN);
    const article = await env.DB.prepare('SELECT url FROM articles WHERE id = ?')
      .bind(Number(articleId)).first<{ url: string }>();
    if (callback.message?.chat.id === callback.from.id) {
      await requestRichTranslation(callback.from.id, article?.url ?? '', env, callback.message.message_id);
    }
    return;
  }
  const msg = update.message;
  if (!msg?.text) return;

  const chatId = msg.chat.id;
  const text = msg.text.trim();
  const notes = /^\/translation_notes(?:@[a-z0-9_]+)?(?:\s+(\S+)(?:\s+(\d+))?)?$/i.exec(text);
  if (notes) {
    if (chatId > 0 && msg.from?.id === chatId) {
      await handlePublishedTranslationNotes(chatId, notes[1] ?? '', Number(notes[2] ?? 0), env);
    }
    return;
  }
  const decision = /^\/translation_note(?:@[a-z0-9_]+)?\s+(approve|reject)\s+(\S+)\s+(\d+)\s+(\d+)\s+([0-9a-f]{16})$/i.exec(text);
  if (decision) {
    if (chatId > 0 && msg.from?.id === chatId) {
      await handleTranslationNoteDecision(chatId, decision[2], Number(decision[3]), Number(decision[4]),
        decision[1].toLowerCase() === 'approve' ? 'approve' : 'reject', decision[5].toLowerCase(), env);
    }
    return;
  }
  const review = /^\/translation_review(?:@[a-z0-9_]+)?(?:\s+(\S+)(?:\s+(\d+))?)?$/i.exec(text);
  if (review) {
    if (chatId > 0 && msg.from?.id === chatId) {
      await handleTranslationReview(chatId, review[1] ?? '', Number(review[2] ?? 0), env);
    }
    return;
  }
  const translation = /^\/translate(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (translation) {
    await requestRichTranslation(chatId, translation[1]?.trim() ?? '', env, msg.message_id);
    return;
  }
  const username = msg.from?.username || null;
  const firstName = msg.from?.first_name || null;

  if (text === '/missed' || text.startsWith('/missed ')) {
    await handleMissed(chatId, text.slice('/missed'.length).trim(), env);
    return;
  }

  console.log(`command from ${chatId} (${username || firstName}): "${text}"`);

  switch (text) {
    case '/start':
      await handleStart(chatId, username, firstName, env);
      break;
    case '/stop':
      await handleStop(chatId, env);
      break;
    case '/sources':
      await handleSources(chatId, env);
      break;
    case '/status':
      await handleStatus(chatId, env);
      break;
    default:
      console.log(`unknown command: "${text}"`);
  }
}
