import { Env, Source } from '../types';
import { sendMessage } from '../services/telegram';
import { articleKey } from '../services/richTranslation';
import {
  upsertSubscriber,
  unsubscribe,
  isAdmin,
  getAllSources,
  getArticleAudit,
} from '../db';
import { D1Result } from '@cloudflare/workers-types';
import { editorialDay } from '../utils/time';
import { MAX_DAILY_FEATURES } from '../services/editorialDelivery';

export async function handleStart(chatId: number, username: string | null, firstName: string | null, env: Env): Promise<void> {
  await upsertSubscriber(env.DB, chatId, username, firstName);
  await sendMessage(
    chatId,
    '👋 سلام! به نیجنت خوش اومدی. نیجنت از News + Agent میاد.\n'
    + 'خبرهای مهم فناوری رو به فارسی می‌فرستم. خبرهای کم‌فوریت در بولتن صبحگاهی میان و هر روز ممکنه تا سه مطلب فنی دست‌چین دریافت کنی.\n\n'
    + '📚 دستورها:\n'
    + '/sources — لیست منابع خبری\n'
    + '/stop — لغو اشتراک',
    env.BOT_TOKEN
  );
}

export async function handleStop(chatId: number, env: Env): Promise<void> {
  await unsubscribe(env.DB, chatId);
  await sendMessage(
    chatId,
    '✋ اشتراکت لغو شد.\nهر وقت خواستی دوباره /start بزن.',
    env.BOT_TOKEN
  );
}

export async function handleSources(chatId: number, env: Env): Promise<void> {
  const { results: sources } = await getAllSources(env.DB);
  if (!sources.length) {
    await sendMessage(chatId, 'هنوز منبعی اضافه نشده.', env.BOT_TOKEN);
    return;
  }
  const list = sources
    .map(
      (s: Source, i: number) =>
        `${i + 1}. ${s.active ? '✅' : '⏸'} <b>${escapeHtml(s.name)}</b>\n   <code>${s.url}</code>`
    )
    .join('\n');
  await sendMessage(
    chatId,
    '📡 <b>منابع خبری:</b>\n\n' + list,
    env.BOT_TOKEN
  );
}

export async function handleMissed(chatId: number, input: string, env: Env): Promise<void> {
  const admin = await isAdmin(env.DB, chatId);
  if (!admin?.is_admin) return;

  let url: URL;
  try {
    url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported URL');
  } catch {
    await sendMessage(chatId, 'لینک خبر رو بعد از /missed بفرست.', env.BOT_TOKEN);
    return;
  }

  const { results } = await getArticleAudit(env.DB, url.href);
  if (!results.length) {
    await sendMessage(chatId, 'برای این لینک سابقه‌ای پیدا نکردم.', env.BOT_TOKEN);
    return;
  }
  const history = results.map((event) => `${event.observed_at} UTC · ${escapeHtml(event.stage)}`).join('\n');
  await sendMessage(chatId, `<b>${escapeHtml(results[0].title.slice(0, 250))}</b>\n${history}`, env.BOT_TOKEN);
}

interface ReviewMetadata {
  editorialNotes?: { id: number; evidence: string; text: string; references?: { url: string; evidence: string }[] }[];
  glossarySuggestions?: { id: number; sourceTerm: string; preferredForm: string }[];
  terminologyDecisions?: { id: number; sourceTerm: string; preferredForm: string }[];
  warnings?: { id: number; code: string }[];
}

type NoteDecision = 'approve' | 'reject';
const NOTE_STATUS = { approve: 'تأیید شده', reject: 'رد شده' };

async function reviewVersion(metadata: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(metadata)));
  return Array.from(digest.subarray(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function handleTranslationNoteDecision(
  chatId: number, input: string, firstUnit: number, noteIndex: number, decision: NoteDecision, version: string, env: Env,
): Promise<void> {
  if (!(await isAdmin(env.DB, chatId))?.is_admin) return;
  let url: string;
  try {
    url = articleKey(input);
    if (!Number.isSafeInteger(firstUnit) || firstUnit < 0 || !Number.isInteger(noteIndex) || noteIndex < 1 || noteIndex > 3) {
      throw new Error('Invalid note');
    }
  } catch {
    await sendMessage(chatId, 'لینک و شمارهٔ یادداشت رو از پیام بازبینی بررسی کن.', env.BOT_TOKEN);
    return;
  }
  const row = await env.DB.prepare('SELECT metadata FROM rich_translation_metadata WHERE url = ? AND first_unit_id = ?')
    .bind(url, firstUnit).first<{ metadata: string }>();
  const metadata = row && JSON.parse(row.metadata) as ReviewMetadata | null;
  const note = metadata?.editorialNotes?.[noteIndex - 1];
  if (!row || !note) {
    await sendMessage(chatId, 'این یادداشت رو پیدا نکردم.', env.BOT_TOKEN);
    return;
  }
  if (version !== await reviewVersion(row.metadata)) {
    await sendMessage(chatId, 'متن یادداشت تغییر کرده. اول گزارش بازبینی رو دوباره باز کن.', env.BOT_TOKEN);
    return;
  }

  const result = await env.DB.prepare(`
    INSERT INTO rich_translation_note_reviews (url, first_unit_id, note_index, decision, reviewed_by, note)
    SELECT url, first_unit_id, ?3, ?4, ?5, ?6
    FROM rich_translation_metadata WHERE url = ?1 AND first_unit_id = ?2 AND metadata = ?7
    ON CONFLICT(url, first_unit_id, note_index) DO UPDATE SET
      decision = excluded.decision, reviewed_by = excluded.reviewed_by, note = excluded.note,
      reviewed_at = datetime('now')
  `).bind(url, firstUnit, noteIndex, decision, chatId, JSON.stringify(note), row.metadata).run();
  await sendMessage(chatId, result.meta.changes
    ? `یادداشت ${noteIndex} ${NOTE_STATUS[decision]}.`
    : 'متن یادداشت تغییر کرده. اول گزارش بازبینی رو دوباره باز کن.', env.BOT_TOKEN);
}

export async function handleTranslationReview(chatId: number, input: string, fromUnit: number, env: Env): Promise<void> {
  if (!(await isAdmin(env.DB, chatId))?.is_admin) return;
  let url: string;
  try {
    url = articleKey(input);
    if (!Number.isSafeInteger(fromUnit) || fromUnit < 0) throw new Error('Invalid unit');
  } catch {
    await sendMessage(chatId, 'لینک مقاله رو بعد از /translation_review بفرست.', env.BOT_TOKEN);
    return;
  }
  const { results: [current, next] } = await env.DB.prepare(
    `SELECT m.first_unit_id, m.metadata,
       (SELECT json_group_array(json_object('index', r.note_index, 'decision', r.decision, 'note', r.note, 'reviewer', r.reviewed_by))
        FROM rich_translation_note_reviews r WHERE r.url = m.url AND r.first_unit_id = m.first_unit_id) AS reviews
     FROM rich_translation_metadata m
     WHERE m.url = ? AND m.first_unit_id >= ? ORDER BY m.first_unit_id LIMIT 2`
  ).bind(url, fromUnit).all<{ first_unit_id: number; metadata: string; reviews: string }>();
  if (!current) {
    await sendMessage(chatId, 'در این بخش، موردی برای بازبینی پیدا نکردم.', env.BOT_TOKEN);
    return;
  }

  const metadata = JSON.parse(current.metadata) as ReviewMetadata;
  const reviews = JSON.parse(current.reviews ?? '[]') as { index: number; decision: NoteDecision; note: string; reviewer?: number }[];
  const lines = [
    '<b>بازبینی ترجمه</b>',
    ...(metadata.editorialNotes ?? []).map((note, i) => {
      const review = reviews.find((row) => row.index === i + 1 && row.note === JSON.stringify(note));
      const status = review?.reviewer === 0 ? 'تأیید خودکار' : review ? NOTE_STATUS[review.decision] : 'در انتظار بازبینی';
      const source = note.references?.[0];
      const reference = source ? `\nمنبع تکمیلی · ${escapeHtml(source.url)}\nشاهد منبع · ${escapeHtml(source.evidence)}` : '';
      return `یادداشت ${i + 1} از بخش ${note.id} · ${status}\n${escapeHtml(note.text)}\nشاهد · ${escapeHtml(note.evidence)}${reference}`;
    }),
    ...(metadata.glossarySuggestions ?? []).map(({ id, sourceTerm, preferredForm }) =>
      `پیشنهاد واژه‌نامه برای بخش ${id} · ${escapeHtml(sourceTerm.slice(0, 60))} → ${escapeHtml(preferredForm.slice(0, 60))}`),
    ...(metadata.terminologyDecisions ?? []).map(({ id, sourceTerm, preferredForm }) =>
      `انتخاب مدل در بخش ${id} · ${escapeHtml(sourceTerm.slice(0, 60))} → ${escapeHtml(preferredForm.slice(0, 60))}`),
    ...(metadata.warnings ?? []).map(({ id, code }) => `هشدار بخش ${id} · ${escapeHtml(code)}`),
  ];
  if (metadata.editorialNotes?.length) {
    const version = await reviewVersion(current.metadata);
    lines.push(`تأیید یا رد یادداشت\n<code>/translation_note [approve|reject] URL ${current.first_unit_id} [شمارهٔ یادداشت] ${version}</code>`);
  }
  if (next) {
    lines.push(url.length <= 500
      ? `صفحهٔ بعد\n<code>/translation_review ${escapeHtml(url)} ${next.first_unit_id}</code>`
      : `برای صفحهٔ بعد، شمارهٔ ${next.first_unit_id} رو بعد از لینک اضافه کن.`);
  }
  await sendMessage(chatId, lines.join('\n\n'), env.BOT_TOKEN);
}

export async function handlePublishedTranslationNotes(chatId: number, input: string, fromUnit: number, env: Env): Promise<void> {
  let url: string;
  try {
    url = articleKey(input);
    if (!Number.isSafeInteger(fromUnit) || fromUnit < 0) throw new Error('Invalid unit');
  } catch {
    await sendMessage(chatId, 'لینک مقاله رو بعد از /translation_notes بفرست.', env.BOT_TOKEN);
    return;
  }
  const { results } = await env.DB.prepare(`
    SELECT r.first_unit_id, json_extract(r.note, '$.id') AS unit_id, json_extract(r.note, '$.text') AS text,
      json_extract(r.note, '$.references[0].url') AS reference_url
    FROM rich_translation_note_reviews r
    JOIN rich_translation_metadata m ON m.url = r.url AND m.first_unit_id = r.first_unit_id
    JOIN json_each(m.metadata, '$.editorialNotes') item ON CAST(item.key AS INTEGER) + 1 = r.note_index
    WHERE r.url = ?1 AND r.first_unit_id >= ?2 AND r.decision = 'approve'
      AND json(item.value) = json(r.note)
      AND EXISTS (
        SELECT 1 FROM rich_article_deliveries d
        JOIN subscribers s ON s.chat_id = d.chat_id AND s.is_active = 1
        WHERE d.url = r.url AND d.chat_id = ?3 AND d.status = 'complete'
      )
    ORDER BY r.first_unit_id, r.note_index LIMIT 4
  `).bind(url, fromUnit, chatId).all<{ first_unit_id: number; unit_id: number; text: string; reference_url: string | null }>();
  const current = results[0]?.first_unit_id;
  if (current === undefined) {
    await sendMessage(chatId, 'یادداشت تأییدشده‌ای برای ترجمه‌ای که دریافت کردی پیدا نکردم.', env.BOT_TOKEN);
    return;
  }

  const lines = [
    '<b>یادداشت‌های تحریریه Negent</b>',
    ...results.filter((note) => note.first_unit_id === current).map(({ unit_id, text, reference_url }) =>
      `بخش ${unit_id}\n${escapeHtml(text)}${reference_url ? '\nمنبع · ' + escapeHtml(reference_url) : ''}`),
  ];
  const next = results.find((note) => note.first_unit_id > current);
  if (next) {
    lines.push(url.length <= 500
      ? `صفحهٔ بعد\n<code>/translation_notes ${escapeHtml(url)} ${next.first_unit_id}</code>`
      : `برای صفحهٔ بعد، شمارهٔ ${next.first_unit_id} رو بعد از لینک اضافه کن.`);
  }
  await sendMessage(chatId, lines.join('\n\n'), env.BOT_TOKEN);
}

export async function handleStatus(chatId: number, env: Env): Promise<void> {
  const admin = await isAdmin(env.DB, chatId);
  if (!admin?.is_admin) {
    await sendMessage(chatId, '⛔ Admins only.', env.BOT_TOKEN);
    return;
  }
  if (env.EDITORIAL_V2 === 'true') {
    const [sources, raw, translating, ready, urgent, bulletin, delivered, expired] = await env.DB.batch([
      env.DB.prepare('SELECT COUNT(*) AS c FROM sources WHERE active = 1'),
      env.DB.prepare("SELECT COUNT(*) AS c FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.status = 'raw' AND s.active = 1"),
      env.DB.prepare(`SELECT COUNT(*) AS c FROM articles a JOIN editorial_decisions e ON e.article_id = a.id
        LEFT JOIN rich_article_links l ON l.article_id = a.id LEFT JOIN rich_article_translations t ON t.url = l.url
        WHERE e.route = 'feature' AND a.delivered = 0 AND t.parts IS NULL AND t.failure IS NULL`),
      env.DB.prepare(`SELECT COUNT(*) AS c FROM articles a JOIN editorial_decisions e ON e.article_id = a.id
        JOIN sources s ON s.id = a.source_id JOIN rich_article_links l ON l.article_id = a.id
        JOIN rich_article_translations t ON t.url = l.url
        WHERE e.route = 'feature' AND a.delivered = 0 AND s.active = 1 AND t.parts IS NOT NULL`),
      env.DB.prepare(`SELECT COUNT(*) AS c FROM editorial_news
        WHERE route = 'urgent_news' AND discovered_at >= datetime('now', '-24 hours')`),
      env.DB.prepare(`SELECT COUNT(*) AS c FROM editorial_news
        WHERE route = 'bulletin_news' AND discovered_at >= datetime('now', '-24 hours')`),
      env.DB.prepare(`SELECT COUNT(*) AS c FROM editorial_daily_slots
        WHERE chat_id = ? AND edition_day = ?`).bind(chatId, editorialDay()),
      env.DB.prepare(`SELECT COUNT(*) AS c FROM editorial_news_deliveries d
        JOIN editorial_news n ON n.event_key = d.event_key
        WHERE d.state = 'pending' AND COALESCE(n.published_at, n.discovered_at) <= datetime('now', '-2 hours')
          AND n.discovered_at >= datetime('now', '-24 hours')`),
    ]);
    await sendMessage(chatId, [
      '📊 <b>System status</b>',
      `📡 Active sources · ${count(sources)}`,
      `📥 Awaiting review · ${count(raw)}`,
      `📰 Urgent news in the last 24 hours · ${count(urgent)}`,
      `⌛ Urgent deliveries expired in the last 24 hours · ${count(expired)}`,
      `🎙 Bulletin-only news in the last 24 hours · ${count(bulletin)}`,
      `📝 Articles awaiting translation · ${count(translating)}`,
      `✅ Articles ready to send · ${count(ready)}`,
      `📚 Your article slots used today · ${count(delivered)}/${MAX_DAILY_FEATURES}`,
    ].join('\n'), env.BOT_TOKEN);
    return;
  }
  const stats = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(*) as c FROM sources WHERE active = 1'),
    env.DB.prepare("SELECT COUNT(*) as c FROM articles WHERE status = 'raw'"),
    env.DB.prepare("SELECT COUNT(*) as c FROM articles WHERE status = 'selected'"),
    env.DB.prepare("SELECT COUNT(*) as c FROM articles WHERE status = 'processing'"),
    env.DB.prepare("SELECT COUNT(*) as c FROM articles WHERE status = 'done' AND delivered = 0"),
    env.DB.prepare("SELECT COUNT(*) as c FROM articles WHERE delivered = 1"),
    env.DB.prepare("SELECT COUNT(*) as c FROM articles WHERE status = 'skipped'"),
    env.DB.prepare("SELECT COUNT(*) as c FROM articles WHERE status = 'failed'"),
    env.DB.prepare("SELECT COUNT(*) as c FROM articles WHERE status = 'done' AND relevance_score >= 4"),
    env.DB.prepare('SELECT COUNT(*) as c FROM subscribers WHERE is_active = 1'),
    env.DB.prepare(
      "SELECT COALESCE(category, '?') as cat, COUNT(*) as c FROM articles WHERE status = 'done' GROUP BY category"
    ),
  ]);
  const [src, raw, selected, processing, ready, delivered, skipped, failed, highScore, subs, byCat] =
    stats;
  const catLines = (byCat.results as { cat: string; c: number }[])
    .map((r) => '   • ' + r.cat + ': ' + r.c)
    .join('\n') || '   • (none yet)';
  await sendMessage(
    chatId,
    '📊 <b>System status</b>\n'
      + '<i>Pipeline: raw → selected → processing → ready → delivered</i>\n\n'
      + '📡 <b>Active sources</b>: ' + count(src) + '\n'
      + '   <i>RSS feeds currently being polled</i>\n\n'
      + '📥 <b>Raw (queued)</b>: ' + count(raw) + '\n'
      + '   <i>Fetched, waiting for the LLM to pick the best ones</i>\n\n'
      + '🎯 <b>Selected</b>: ' + count(selected) + '\n'
      + '   <i>Chosen by the LLM, waiting to be summarized</i>\n\n'
      + '⚙️ <b>Processing</b>: ' + count(processing) + '\n'
      + '   <i>Being summarized/translated right now</i>\n\n'
      + '✅ <b>Ready to send</b>: ' + count(ready) + '\n'
      + '   <i>Summarized, not yet delivered to subscribers</i>\n\n'
      + '📤 <b>Delivered</b>: ' + count(delivered) + '\n'
      + '   <i>Successfully sent out</i>\n\n'
      + '⭐ <b>High score (4+)</b>: ' + count(highScore) + '\n'
      + '   <i>Done articles the LLM rated most important</i>\n\n'
      + '⏭ <b>Skipped</b>: ' + count(skipped) + '\n'
      + '   <i>Not selected — filtered out as unimportant</i>\n\n'
      + '❌ <b>Failed</b>: ' + count(failed) + '\n'
      + '   <i>Summarize/deliver errored (see retry_count)</i>\n\n'
      + '👥 <b>Active subscribers</b>: ' + count(subs) + '\n\n'
      + '📋 <b>Done by category</b>:\n' + catLines,
    env.BOT_TOKEN
  );
}

// D1 COUNT(*) helper — the count queries all alias the total to `c`.
function count(result: D1Result): number {
  const row = result.results[0] as { c: number } | undefined;
  return row?.c ?? 0;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
