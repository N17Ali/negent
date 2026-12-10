import { fallbackBulletinScript, generateBulletinScript, type BulletinScript, type BulletinStory } from '../services/bulletin';
import { BULLETIN_DIALOGUE_AUDIO_PROFILE, chunkBulletinDialogue, synthesizeBulletinDialogue } from '../services/bulletinAudio';
import type { Env } from '../types';
import { MIN_RELEVANCE_SCORE } from '../utils/constants';
import { registerCron } from '../utils/cronRegistry';
import { AUDIO_LANGUAGE_CODE, AUDIO_MODEL, AUDIO_VOICE } from '../utils/constants';
import { chunkText, synthesizeChunk } from '../services/tts';
import { concatBytes } from '../utils/audio';
import { encodeNarrationMp3 } from '../utils/mp3';
import { sendAudio } from '../services/telegram';
import { processRichTranslation } from '../services/richTranslation';
import { summarizePending } from './select';
import { createEditorialQuotaGuard, createModelCooldownGuard, createModelQuotaGuard } from '../services/modelQuota';
import { isModelQuotaDeferral } from '../services/geminiClient';
import { editorialDay } from '../utils/time';
import { deliverNews } from './editorial';

const JOBS_CRON = '* * * * *';
const MAX_UPLOAD_BYTES = 1_000_000;
const LEGACY_AUDIO_PROFILE = `${AUDIO_MODEL}/${AUDIO_VOICE}/${AUDIO_LANGUAGE_CODE}/12k/330/mp3-v1`;

export function getEditorialBulletinStories(db: D1Database, cutoff: string) {
  return db.prepare(
    `SELECT event_key AS id, title, url, summary_fa AS summaryFa, excerpt AS sourceExcerpt
     FROM editorial_news
     WHERE ready_at >= datetime(?, '-24 hours') AND ready_at < ? AND summary_fa IS NOT NULL
     ORDER BY CASE route WHEN 'urgent_news' THEN 0 ELSE 1 END, discovered_at DESC, event_key`
  ).bind(cutoff, cutoff).all<BulletinStory & { id: string }>();
}

export async function prepareBulletin(env: Env, now = new Date()): Promise<void> {
  const day = editorialDay(now);
  const cutoff = `${day} 04:45:00`;
  const editorial = env.EDITORIAL_V2 === 'true';
  const { results: stories } = editorial ? await getEditorialBulletinStories(env.DB, cutoff) : await env.DB.prepare(
    `SELECT article_id AS id, title, url, summary_fa AS summaryFa, source_excerpt AS sourceExcerpt
     FROM bulletin_stories
     WHERE selected_at >= datetime(?, '-24 hours') AND selected_at < ? AND relevance_score >= ?
     ORDER BY relevance_score DESC, selected_at DESC, article_id DESC`
  ).bind(cutoff, cutoff, MIN_RELEVANCE_SCORE).all<BulletinStory & { id: number }>();
  if (!stories.length) return;
  const reserve = createModelQuotaGuard(env.DB, env.GEMINI_BACKGROUND_TEXT_QUOTAS) ?? createModelCooldownGuard(env.DB);

  const claim = await env.DB.prepare(
    `INSERT INTO bulletin_editions (edition_day, cutoff_at, story_ids) VALUES (?, ?, ?)
     ON CONFLICT(edition_day) DO UPDATE SET claimed_at = datetime('now'),
       attempts = bulletin_editions.attempts + 1, story_ids = excluded.story_ids
     WHERE bulletin_editions.script IS NULL AND bulletin_editions.attempts < 3
       AND bulletin_editions.claimed_at <= datetime('now',
         CASE WHEN bulletin_editions.attempts = 1 THEN '-5 minutes' ELSE '-10 minutes' END)
     RETURNING claimed_at, attempts`
  ).bind(day, cutoff, JSON.stringify(stories.map(({ id }) => id))).first<{ claimed_at: string; attempts: number }>();
  if (!claim) return;

  let script: BulletinScript | null;
  try {
    script = editorial
      ? await generateBulletinScript(stories, env.GEMINI_API_KEY, createEditorialQuotaGuard(env), true)
      : await generateBulletinScript(stories, env.GEMINI_API_KEY, reserve);
  } catch (error) {
    const quotaDeferred = isModelQuotaDeferral(error);
    const fallbackTime = Date.parse(`${day}T05:15:00Z`);
    const claimedAt = Date.parse(claim.claimed_at.replace(' ', 'T') + 'Z');
    if (claim.attempts >= 3 || claimedAt >= fallbackTime) {
      script = fallbackBulletinScript(stories);
      console.warn('bulletin: using stored summaries', { day, attempts: claim.attempts });
    } else {
      if (quotaDeferred) {
        await env.DB.prepare(
          'UPDATE bulletin_editions SET attempts = attempts - 1 WHERE edition_day = ? AND script IS NULL AND claimed_at = ?'
        ).bind(day, claim.claimed_at).run();
      }
      console.warn('bulletin: script generation deferred', { day, attempts: claim.attempts });
      return;
    }
  }
  if (!script) throw new Error('Empty bulletin script');
  await env.DB.prepare('UPDATE bulletin_editions SET script = ? WHERE edition_day = ? AND script IS NULL AND claimed_at = ?')
    .bind(JSON.stringify(script), day, claim.claimed_at).run();
}

async function advanceAudio(env: Env, day: string, deliver: boolean): Promise<void> {
  const edition = await env.DB.prepare('SELECT script FROM bulletin_editions WHERE edition_day = ?')
    .bind(day).first<{ script: string | null }>();
  if (!edition?.script) return;

  const dialogue: BulletinScript | null = edition.script.startsWith('{"model":')
    ? JSON.parse(edition.script) : null;
  const profile = dialogue ? BULLETIN_DIALOGUE_AUDIO_PROFILE : LEGACY_AUDIO_PROFILE;
  // Reserve chunk -1 for the audio profile, so an upgrade cannot join together
  // already persisted chunks from different voices. Keep confirmed editions intact.
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM bulletin_audio WHERE edition_day = ?
       AND NOT EXISTS (SELECT 1 FROM bulletin_audio WHERE edition_day = ? AND chunk_index = -1
         AND CAST(pcm AS TEXT) = ?)
       AND NOT EXISTS (SELECT 1 FROM bulletin_deliveries WHERE edition_day = ? AND status = 'sent')`
    ).bind(day, day, profile, day),
    env.DB.prepare(
      'INSERT OR IGNORE INTO bulletin_audio (edition_day, chunk_index, part_index, pcm) VALUES (?, -1, 0, ?)'
    ).bind(day, new TextEncoder().encode(profile).buffer),
  ]);

  const chunks = dialogue ? chunkBulletinDialogue(dialogue.sections)
    : edition.script.split(/\n\s*\n/).map((text) => text.trim()).filter(Boolean)
      .flatMap((story, index) => chunkText(story, 330).map((text) => ({ text, story: index })));
  const progress = await env.DB.prepare(
    'SELECT COUNT(DISTINCT chunk_index) AS chunks FROM bulletin_audio WHERE edition_day = ? AND chunk_index >= 0'
  ).bind(day).first<{ chunks: number }>();
  const next = progress?.chunks ?? 0;
  if (next < chunks.length) {
    const chunk = chunks[next];
    let raw: Uint8Array | null;
    try {
      raw = 'turns' in chunk
        ? await synthesizeBulletinDialogue(chunk.turns, env.GEMINI_API_KEY, createModelCooldownGuard(env.DB))
        : await synthesizeChunk(chunk.text, env.GEMINI_API_KEY, createModelQuotaGuard(env.DB, env.GEMINI_LIVE_QUOTAS));
    } catch (error) {
      if (isModelQuotaDeferral(error)) return;
      throw error;
    }
    if (!raw || raw.length < 4) {
      throw new Error(`bulletin: edition ${day}, chunk ${next + 1}/${chunks.length} returned no audio`);
    }
    const mp3 = encodeNarrationMp3(raw);
    if (!mp3.length || mp3.length > MAX_UPLOAD_BYTES) throw new Error('bulletin: encoded segment exceeds upload budget');
    await env.DB.prepare('INSERT OR IGNORE INTO bulletin_audio (edition_day, chunk_index, part_index, pcm) VALUES (?, ?, 0, ?)')
      .bind(day, next, mp3.buffer).run();
    console.log(`bulletin: edition ${day} saved chunk ${next + 1}/${chunks.length}`);
    return;
  }
  if (!deliver) return;

  // The initial rollout is for the admin who requested the bulletin.
  const recipient = await env.DB.prepare(
    `SELECT chat_id FROM subscribers WHERE is_active = 1 AND is_admin = 1
     AND NOT EXISTS (SELECT 1 FROM bulletin_deliveries WHERE edition_day = ? AND chat_id = subscribers.chat_id)
     ORDER BY id LIMIT 1`
  ).bind(day).first<{ chat_id: number }>();
  if (!recipient) return;

  const { results: sizes } = await env.DB.prepare(`SELECT chunk_index, SUM(length(pcm)) AS bytes FROM bulletin_audio
    WHERE edition_day = ? AND chunk_index >= 0 GROUP BY chunk_index ORDER BY chunk_index`)
    .bind(day).all<{ chunk_index: number; bytes: number }>();
  const ranges: { start: number; end: number; bytes: number }[] = [];
  const storyBytes = new Map<number, number>();
  for (const { chunk_index: index, bytes } of sizes) {
    const story = chunks[index].story;
    storyBytes.set(story, (storyBytes.get(story) ?? 0) + bytes);
  }
  for (const { chunk_index: index, bytes } of sizes) {
    if (bytes > MAX_UPLOAD_BYTES) throw new Error('bulletin: invalid stored segment size');
    const last = ranges.at(-1);
    const startsStory = index === 0 || chunks[index - 1].story !== chunks[index].story;
    const storySize = storyBytes.get(chunks[index].story) ?? bytes;
    const required = startsStory && storySize <= MAX_UPLOAD_BYTES ? storySize : bytes;
    if (last && last.bytes + required <= MAX_UPLOAD_BYTES) {
      last.end = index;
      last.bytes += bytes;
    } else {
      ranges.push({ start: index, end: index, bytes });
    }
  }
  const progressRow = await env.DB.prepare(`SELECT COUNT(*) AS count FROM bulletin_audio_dispatches
    WHERE edition_day = ? AND chat_id = ? AND status = 'sent'`).bind(day, recipient.chat_id).first<{ count: number }>();
  const part = progressRow?.count ?? 0;
  if (!ranges.length) return;
  if (part === ranges.length) {
    await env.DB.prepare("INSERT OR IGNORE INTO bulletin_deliveries (edition_day, chat_id, status) VALUES (?, ?, 'sent')")
      .bind(day, recipient.chat_id).run();
    return;
  }
  const range = ranges[part];
  const { results: audio } = await env.DB.prepare(`SELECT pcm FROM bulletin_audio WHERE edition_day = ?
    AND chunk_index BETWEEN ? AND ? ORDER BY chunk_index, part_index`)
    .bind(day, range.start, range.end).all<{ pcm: number[] | ArrayBuffer }>();
  const mp3 = concatBytes(audio.map(({ pcm }) => pcm instanceof ArrayBuffer ? new Uint8Array(pcm) : Uint8Array.from(pcm)));
  if (mp3.length !== range.bytes) throw new Error('bulletin: stored MP3 size changed');
  const title = `بولتن صبحگاهی · ${day}${ranges.length > 1 ? ` · ${part + 1}/${ranges.length}` : ''}`;
  const claim = await env.DB.prepare(
    "INSERT OR IGNORE INTO bulletin_audio_dispatches (edition_day, chat_id, part, status) VALUES (?, ?, ?, 'sending')"
  ).bind(day, recipient.chat_id, part).run();
  if (!claim.meta.changes) return;
  try {
    const sent = await sendAudio(recipient.chat_id, mp3, title, env.BOT_TOKEN);
    if (sent) {
      const confirm = env.DB.prepare("UPDATE bulletin_audio_dispatches SET status = 'sent' WHERE edition_day = ? AND chat_id = ? AND part = ?")
        .bind(day, recipient.chat_id, part);
      if (part + 1 === ranges.length) {
        await env.DB.batch([confirm, env.DB.prepare("INSERT OR IGNORE INTO bulletin_deliveries (edition_day, chat_id, status) VALUES (?, ?, 'sent')")
          .bind(day, recipient.chat_id)]);
      } else {
        await confirm.run();
      }
      return;
    }
    await releaseDelivery(env.DB, day, recipient.chat_id, part);
    console.warn(`bulletin: Telegram rejected edition ${day}`);
  } catch (error) {
    if (error instanceof Error && error.message === 'RATE_LIMITED') {
      await releaseDelivery(env.DB, day, recipient.chat_id, part);
    }
    throw error; // Retain ambiguous claims to avoid duplicate audio.
  }
}

function releaseDelivery(db: D1Database, day: string, chatId: number, part: number) {
  return db.prepare("DELETE FROM bulletin_audio_dispatches WHERE edition_day = ? AND chat_id = ? AND part = ? AND status = 'sending'")
    .bind(day, chatId, part).run();
}

export async function runBackgroundJobs(env: Env, _force = false, scheduledTime = Date.now()): Promise<void> {
  if (env.EDITORIAL_V2 === 'true') {
    try { await deliverNews(env); }
    catch (error) { console.error('urgent news delivery deferred', error); }
  }
  const now = new Date(scheduledTime);
  const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
  const bulletinWindow = minute >= 285 && minute < 510;
  // Give queued stories a turn while leaving odd minutes for requested translations.
  if (!bulletinWindow && minute % 2 === 0 && await summarizePending(env, 1)) return;

  const day = editorialDay(now);
  // Prepare from 08:15 Tehran. Continue a stalled edition until 12:00 Tehran.
  try {
    if (bulletinWindow) {
      await prepareBulletin(env, now);
      if (env.NEGENT_SHADOW_MODE !== 'true') await advanceAudio(env, day, minute >= 330);
    }
  } finally {
    await processRichTranslation(env);
  }
}

registerCron(JOBS_CRON, runBackgroundJobs);
