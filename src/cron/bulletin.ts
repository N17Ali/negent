import { generateBulletinScript, type BulletinStory } from '../services/bulletin';
import type { Env } from '../types';
import { MIN_RELEVANCE_SCORE, TIMEZONE } from '../utils/constants';
import { registerCron } from '../utils/cronRegistry';
import { AUDIO_CHUNK_CHARS, AUDIO_LANGUAGE_CODE, AUDIO_MODEL, AUDIO_SAMPLE_RATE, AUDIO_VOICE } from '../utils/constants';
import { chunkText, synthesizeChunk } from '../services/tts';
import { concatBytes, pcmToWav } from '../utils/audio';
import { sendAudio } from '../services/telegram';
import { processRichTranslation } from '../services/richTranslation';
import { summarizePending } from './select';

const JOBS_CRON = '* * * * *';
const PCM_PART_BYTES = 1_800_000;
const MAX_UPLOAD_BYTES = 49_000_000;
const BULLETIN_SAMPLE_RATE = AUDIO_SAMPLE_RATE / 2;
const BULLETIN_AUDIO_PROFILE = `${AUDIO_MODEL}/${AUDIO_VOICE}/${AUDIO_LANGUAGE_CODE}/12k/330/v2`;

export function downsampleBulletinPcm(input: Uint8Array): Uint8Array {
  const samples = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const output = new Uint8Array(Math.floor(input.byteLength / 4) * 2);
  const reduced = new DataView(output.buffer);
  for (let offset = 0; offset < output.length; offset += 2) {
    const source = offset * 2;
    reduced.setInt16(offset, (samples.getInt16(source, true) + samples.getInt16(source + 2, true)) / 2, true);
  }
  return output;
}

function editionDay(now: Date): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: TIMEZONE }).format(now);
}

export async function prepareBulletin(env: Env): Promise<void> {
  const day = editionDay(new Date());
  const cutoff = `${day} 04:45:00`;
  const { results: stories } = await env.DB.prepare(
    `SELECT article_id AS id, title, url, summary_fa AS summaryFa, source_excerpt AS sourceExcerpt
     FROM bulletin_stories
     WHERE selected_at >= datetime(?, '-24 hours') AND selected_at < ? AND relevance_score >= ?
     ORDER BY relevance_score DESC, selected_at DESC, article_id DESC`
  ).bind(cutoff, cutoff, MIN_RELEVANCE_SCORE).all<BulletinStory & { id: number }>();
  if (!stories.length) return;

  const claim = await env.DB.prepare(
    `INSERT INTO bulletin_editions (edition_day, cutoff_at, story_ids) VALUES (?, ?, ?)
     ON CONFLICT(edition_day) DO UPDATE SET claimed_at = datetime('now'),
       attempts = bulletin_editions.attempts + 1, story_ids = excluded.story_ids
     WHERE bulletin_editions.script IS NULL AND bulletin_editions.attempts < 3
       AND bulletin_editions.claimed_at <= datetime('now', '-5 minutes')`
  ).bind(day, cutoff, JSON.stringify(stories.map(({ id }) => id))).run();
  if (!claim.meta.changes) return;

  const script = await generateBulletinScript(stories, env.GEMINI_API_KEY);
  if (!script) throw new Error('Empty bulletin script');
  await env.DB.prepare('UPDATE bulletin_editions SET script = ? WHERE edition_day = ? AND script IS NULL')
    .bind(script, day).run();
}

async function advanceAudio(env: Env, day: string, deliver: boolean): Promise<void> {
  const edition = await env.DB.prepare('SELECT script FROM bulletin_editions WHERE edition_day = ?')
    .bind(day).first<{ script: string | null }>();
  if (!edition?.script) return;

  // Reserve chunk -1 for the audio profile, so an upgrade cannot join together
  // already persisted chunks from different voices. Keep confirmed editions intact.
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM bulletin_audio WHERE edition_day = ?
       AND NOT EXISTS (SELECT 1 FROM bulletin_audio WHERE edition_day = ? AND chunk_index = -1
         AND CAST(pcm AS TEXT) = ?)
       AND NOT EXISTS (SELECT 1 FROM bulletin_deliveries WHERE edition_day = ? AND status = 'sent')`
    ).bind(day, day, BULLETIN_AUDIO_PROFILE, day),
    env.DB.prepare(
      'INSERT OR IGNORE INTO bulletin_audio (edition_day, chunk_index, part_index, pcm) VALUES (?, -1, 0, ?)'
    ).bind(day, new TextEncoder().encode(BULLETIN_AUDIO_PROFILE).buffer),
  ]);

  const chunks = chunkText(edition.script, AUDIO_CHUNK_CHARS);
  const progress = await env.DB.prepare(
    'SELECT COUNT(DISTINCT chunk_index) AS chunks, COALESCE(SUM(length(pcm)), 0) AS bytes FROM bulletin_audio WHERE edition_day = ? AND chunk_index >= 0'
  ).bind(day).first<{ chunks: number; bytes: number }>();
  const next = progress?.chunks ?? 0;
  if (next < chunks.length) {
    // Keep the durable chunk boundaries stable for partially prepared editions.
    // Shorten individual Live requests so a long reading cannot stall the whole chunk.
    const segments = chunkText(chunks[next], 330);
    const audio: Uint8Array[] = [];
    for (const segment of segments) {
      const raw = await synthesizeChunk(segment, env.GEMINI_API_KEY);
      if (!raw || raw.length < 4) {
        throw new Error(`bulletin: edition ${day}, chunk ${next + 1}/${chunks.length}, segment ${audio.length + 1}/${segments.length} returned no audio`);
      }
      audio.push(downsampleBulletinPcm(raw));
    }
    const pcm = concatBytes(audio);
    const parts: D1PreparedStatement[] = [];
    for (let offset = 0; offset < pcm.length; offset += PCM_PART_BYTES) {
      parts.push(env.DB.prepare(
        'INSERT OR IGNORE INTO bulletin_audio (edition_day, chunk_index, part_index, pcm) VALUES (?, ?, ?, ?)'
      ).bind(day, next, parts.length, pcm.slice(offset, offset + PCM_PART_BYTES).buffer));
    }
    await env.DB.batch(parts);
    console.log(`bulletin: edition ${day} saved chunk ${next + 1}/${chunks.length}`);
    return;
  }
  if (!deliver) return;
  if ((progress?.bytes ?? 0) + 1024 > MAX_UPLOAD_BYTES) {
    throw new Error('bulletin: WAV exceeds Telegram upload budget');
  }

  // The initial rollout is for the admin who requested the bulletin.
  const recipient = await env.DB.prepare(
    `SELECT chat_id FROM subscribers WHERE is_active = 1 AND is_admin = 1
     AND NOT EXISTS (SELECT 1 FROM bulletin_deliveries WHERE edition_day = ? AND chat_id = subscribers.chat_id)
     ORDER BY id LIMIT 1`
  ).bind(day).first<{ chat_id: number }>();
  if (!recipient) return;

  const pcmParts: Uint8Array[] = [];
  for (let index = 0; index < chunks.length; index++) {
    const audio = await env.DB.prepare(
      'SELECT pcm FROM bulletin_audio WHERE edition_day = ? AND chunk_index = ? ORDER BY part_index'
    ).bind(day, index).all<{ pcm: number[] | ArrayBuffer }>();
    for (const { pcm } of audio.results) pcmParts.push(pcm instanceof ArrayBuffer ? new Uint8Array(pcm) : Uint8Array.from(pcm));
  }
  const title = `بولتن صبحگاهی · ${day}`;
  const wav = pcmToWav(concatBytes(pcmParts), BULLETIN_SAMPLE_RATE, 1);
  pcmParts.length = 0;
  const claim = await env.DB.prepare(
    "INSERT OR IGNORE INTO bulletin_deliveries (edition_day, chat_id, status) VALUES (?, ?, 'sending')"
  ).bind(day, recipient.chat_id).run();
  if (!claim.meta.changes) return;
  try {
    const sent = await sendAudio(recipient.chat_id, wav, title, env.BOT_TOKEN);
    if (sent) {
      await env.DB.prepare("UPDATE bulletin_deliveries SET status = 'sent' WHERE edition_day = ? AND chat_id = ?")
        .bind(day, recipient.chat_id).run();
      return;
    }
    await releaseDelivery(env.DB, day, recipient.chat_id);
    console.warn(`bulletin: Telegram rejected edition ${day}`);
  } catch (error) {
    if (error instanceof Error && error.message === 'RATE_LIMITED') {
      await releaseDelivery(env.DB, day, recipient.chat_id);
    }
    throw error; // Retain ambiguous claims to avoid duplicate audio.
  }
}

function releaseDelivery(db: D1Database, day: string, chatId: number) {
  return db.prepare("DELETE FROM bulletin_deliveries WHERE edition_day = ? AND chat_id = ? AND status = 'sending'")
    .bind(day, chatId).run();
}

export async function runBackgroundJobs(env: Env, _force = false, scheduledTime = Date.now()): Promise<void> {
  const now = new Date(scheduledTime);
  const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
  const bulletinWindow = minute >= 285 && minute < 510;
  // Give queued stories a turn while leaving odd minutes for requested translations.
  if (!bulletinWindow && minute % 2 === 0 && await summarizePending(env, 1)) return;

  const day = editionDay(now);
  // Prepare from 08:15 Tehran. Continue a stalled edition until 12:00 Tehran.
  try {
    if (bulletinWindow) {
      await prepareBulletin(env);
      await advanceAudio(env, day, minute >= 330);
    }
  } finally {
    await processRichTranslation(env);
  }
}

registerCron(JOBS_CRON, runBackgroundJobs);
