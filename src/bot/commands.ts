import { Env } from '../types';
import { handleStart, handleStop, handleSources, handleStatus, handleMissed } from './handlers';
import { queueTranslation } from '../services/translation';
import { answerCallback } from '../services/telegram';

interface TelegramUpdate {
  callback_query?: { id: string; from: { id: number }; data?: string; message?: { message_id: number; chat: { id: number } } };
  message?: {
    chat: { id: number };
    message_id: number;
    from?: { username?: string; first_name?: string };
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
    const replyId = callback.message?.chat.id === callback.from.id ? callback.message.message_id : undefined;
    await queueTranslation(callback.from.id, article?.url ?? '', env, replyId);
    return;
  }
  const msg = update.message;
  if (!msg?.text) return;

  const chatId = msg.chat.id;
  const text = msg.text.trim();
  const translation = /^\/translate(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (translation) {
    await queueTranslation(chatId, translation[1]?.trim() ?? '', env, msg.message_id);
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
