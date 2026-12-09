import { editorialDay } from '../utils/time';

export const MAX_DAILY_FEATURES = 3;

/** Call with SQL expressions from the delivery queries, never with input strings. */
export function dailyFeatureAvailable(chat: string, url: string, nextPart: string) {
  return `(COALESCE(${nextPart}, 0) > 0 OR
    (SELECT COUNT(*) FROM editorial_daily_slots q WHERE q.edition_day = ? AND q.chat_id = ${chat}
      AND q.article_url <> ${url}) < ${MAX_DAILY_FEATURES})`;
}

export function claimFeaturePart(
  db: D1Database, claim: D1PreparedStatement, chatId: number, url: string, lease: string, day = editorialDay(),
) {
  return db.batch([
    claim,
    db.prepare(`INSERT OR IGNORE INTO editorial_daily_slots (edition_day, chat_id, article_url)
      SELECT ?, chat_id, url FROM rich_article_deliveries
      WHERE url = ? AND chat_id = ? AND request_id = 0 AND lease_id = ? AND next_part = 0`)
      .bind(day, url, chatId, lease),
  ]);
}
