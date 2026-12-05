import type { Env } from '../types';
import { sendAudio } from '../services/telegram';
import { generateAudio } from '../services/tts';
import { deliverRichTranslation } from '../services/richTranslation';
import type { RichPart } from '../services/richArticle';
import { registerCron } from '../utils/cronRegistry';
import { MAX_MESSAGES_PER_HOUR, SEND_AUDIO } from '../utils/constants';
import { isWithinDeliveryHours } from '../utils/time';

export async function deliverCron(env: Env, force = false): Promise<boolean> {
  if (!force && !isWithinDeliveryHours()) return false;
  const db = env.DB;

  // Reconcile confirmed messages even if the previous invocation stopped before the article log.
  await db.batch([
    db.prepare(`INSERT INTO delivery_log (article_id, chat_id, success)
      SELECT a.id, d.chat_id, 1 FROM articles a JOIN rich_article_links l ON l.article_id = a.id
      JOIN rich_article_deliveries d ON d.url = l.url AND d.request_id = 0 AND d.status = 'complete'
      WHERE a.delivered = 0 AND NOT EXISTS (
        SELECT 1 FROM delivery_log log WHERE log.article_id = a.id AND log.chat_id = d.chat_id AND log.success = 1
      )`),
    db.prepare(`UPDATE articles AS a SET delivered = 1, delivered_at = datetime('now')
      WHERE a.delivered = 0 AND EXISTS (SELECT 1 FROM delivery_log log WHERE log.article_id = a.id AND log.success = 1)
        AND EXISTS (SELECT 1 FROM rich_article_links l WHERE l.article_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM subscribers s WHERE s.is_active = 1 AND NOT EXISTS (
          SELECT 1 FROM rich_article_links l JOIN rich_article_deliveries d ON d.url = l.url
          WHERE l.article_id = a.id AND d.chat_id = s.chat_id AND d.request_id = 0
            AND d.status IN ('complete', 'blocked', 'rejected', 'unknown')
        ))`),
  ]);
  const available = `s.is_active = 1 AND (d.status IS NULL OR
    (d.status = 'pending' AND (d.retry_at IS NULL OR d.retry_at <= datetime('now'))) OR
    (d.status = 'sending' AND d.lease_at < datetime('now', '-5 minutes')))
    AND (? OR d.next_part > 0 OR (SELECT COUNT(*) FROM delivery_log log WHERE log.chat_id = s.chat_id AND log.success = 1
      AND log.sent_at > datetime('now', '-1 hour')) < ${MAX_MESSAGES_PER_HOUR})`;
  const article = await db.prepare(
    `SELECT a.id, a.title, a.full_fa, a.summary_fa, t.url, t.parts FROM articles a
     JOIN rich_article_links l ON l.article_id = a.id JOIN rich_article_translations t ON t.url = l.url
     WHERE a.delivered = 0 AND t.parts IS NOT NULL AND EXISTS (
       SELECT 1 FROM subscribers s LEFT JOIN rich_article_deliveries d
       ON d.url = t.url AND d.chat_id = s.chat_id AND d.request_id = 0 WHERE ${available}
     ) ORDER BY a.fetched_at, a.id LIMIT 1`
  ).bind(Number(force)).first<{
    id: number; title: string; url: string; parts: string; full_fa: string | null; summary_fa: string | null;
  }>();
  if (!article) return false;

  const { results: recipients } = await db.prepare(
    `SELECT s.chat_id FROM subscribers s LEFT JOIN rich_article_deliveries d
       ON d.url = ? AND d.chat_id = s.chat_id AND d.request_id = 0 WHERE ${available}
       ORDER BY s.chat_id LIMIT 8`
  ).bind(article.url, Number(force)).all<{ chat_id: number }>();
  const parts = JSON.parse(article.parts) as RichPart[];
  const confirmed: { chatId: number; messageId: number }[] = [];
  const deadline = Date.now() + 65_000;
  for (const { chat_id: chatId } of recipients) {
    if (Date.now() >= deadline) break;
    const messageId = await deliverRichTranslation(env, article.url, chatId, 0, parts, {
      articleId: article.id, force, deadline,
    });
    if (messageId === null) continue;
    confirmed.push({ chatId, messageId });
  }
  if (confirmed.length) {
    await db.prepare(
      `UPDATE articles SET delivered = 1, delivered_at = datetime('now') WHERE id = ? AND delivered = 0
       AND NOT EXISTS (SELECT 1 FROM subscribers s WHERE s.is_active = 1 AND NOT EXISTS (
         SELECT 1 FROM rich_article_deliveries d WHERE d.url = ? AND d.chat_id = s.chat_id
           AND d.request_id = 0 AND d.status IN ('complete', 'blocked', 'rejected', 'unknown')
       ))`
    ).bind(article.id, article.url).run();
  }
  const narration = article.full_fa || article.summary_fa;
  if (confirmed.length && SEND_AUDIO && narration) {
    try {
      const wav = await generateAudio(narration, article.title, env.GEMINI_API_KEY);
      if (wav) for (const { chatId, messageId } of confirmed) {
        try {
          await sendAudio(chatId, wav, article.title, env.BOT_TOKEN, messageId);
        } catch {
          console.warn('deliver: audio reply failed', { articleId: article.id, chatId });
        }
      }
    } catch (error) {
      console.error('deliver: audio failed', error instanceof Error ? error.message : 'unknown error');
    }
  }
  return confirmed.length > 0;
}

registerCron('5-59/10 * * * *', deliverCron);
