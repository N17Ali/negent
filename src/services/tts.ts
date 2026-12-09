import { ModelQuotaUnavailable } from './geminiClient';
import type { ModelQuotaGuard } from './modelQuota';
import {
  AUDIO_MODEL,
  AUDIO_VOICE,
  AUDIO_LANGUAGE_CODE,
  AUDIO_SAMPLE_RATE,
  AUDIO_MAX_CHARS,
  AUDIO_CHUNK_CHARS,
} from '../utils/constants';
import { base64ToBytes, concatBytes } from '../utils/audio';
import { encodeNarrationMp3 } from '../utils/mp3';

// Gemini 4 Live is a Live API model — reachable only over a
// WebSocket (BidiGenerateContent), NOT the generateContent REST endpoint the rest of
// the code uses. Cloudflare Workers support outbound client WebSockets via
// fetch(url, { headers: { Upgrade: 'websocket' } }) → response.webSocket.accept().
//
// Per-chunk flow: connect → send `setup` (audio modality + voice + pronunciation
// system instruction) → wait for `setupComplete` → send the text turn (`clientContent`,
// turnComplete) → collect base64 PCM from each `serverContent.modelTurn.parts[].inlineData`
// until `turnComplete`/`generationComplete` → close. Long summaries are split into
// paragraph-sized chunks (long single generations drift in quality) and each chunk's PCM
// is concatenated before one WAV wrap.
//
// NOTE: exact Live API field names verified against
// https://ai.google.dev/gemini-api/docs/live-api/capabilities
//
// The URL uses the https:// scheme, NOT wss://. Cloudflare Workers' fetch() rejects
// ws:// / wss:// with "Fetch API cannot load: wss://..."; with the Upgrade: websocket
// header the runtime performs the WebSocket handshake internally over https.

const WS_URL =
  'https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
// Tight per-chunk timeouts: a scheduled Worker has a bounded run duration, so a single
// stalled Live API turn must not sit for a minute. These bound one chunk; delivery voices
// one article per cron tick (cron/deliver.ts), so a whole article stays well within limits.
const CONNECT_TIMEOUT_MS = 10000;
const GENERATION_TIMEOUT_MS = 30000;
const MAX_SESSION_MS = 75_000;
const MAX_PCM_BYTES = AUDIO_SAMPLE_RATE * 2 * 90;

// Persian, informal reading + delivery guidance and pronunciation guidance so the TTS
// says abbreviations and English tech terms correctly instead of spelling them out or
// translating them. Each chunk is read as a separate turn, so these rules apply per chunk.
const SYSTEM_INSTRUCTION = `این متن خبری رو با صدای یک گوینده مرد، به فارسی محاوره‌ای ایران و با لهجه طبیعی تهرانی بخون. لحن صمیمی و دوستانه باشه، انگار داری برای یه دوست تعریف می‌کنی.

نحوه‌ی خوندن:
- با سرعت معمول گفت‌وگو، آرام و روان بخون. لحن خبری گرم و طبیعی باشه.
- بعد از جمله‌ها و موقع عوض شدن موضوع، مکث طبیعی داشته باش.
- روی ایده‌های مهم تأکید بذار.
- خلاصه نکن؛ چیزی به متن اضافه یا کم نکن.
- کل متن رو تا آخر و کامل بخون.

راهنمای تلفظ:
- حرکت‌های فارسی رو رعایت کن. «بُحرانی» و «بُحران» با ضمّه روی ب، و «حُفره» با ضمّه روی ح خونده می‌شن.
- فقط متن همین بخش رو بخون. بعد از آخرین کلمه فوراً ساکت شو. هیچ توضیح، جمله اضافه، خداحافظی یا افکت صوتی تولید نکن.
- مخفف‌ها رو حرف‌به‌حرف فارسی بخون: CPU را «سی پی یو»، GPU را «جی پی یو»، API را «ای پی آی»، JSON را «جِی‌سان»، SQL را «اس کیو ال»، URL را «یو آر ال»، AI را «ای آی»، LLM را «ال ال ام».
- اصطلاح‌های فنی انگلیسی رو به انگلیسی و با تلفظ درست بخون، ترجمه‌شون نکن: Kubernetes, Docker, Go, Redis, PostgreSQL, TypeScript, JavaScript, React, Python, Rust, GitHub, Linux, API.
- اعداد و نسخه‌ها رو طبیعی و واضح و به انگلیسی بخون.`;

/**
 * Generate a spoken-Persian MP3 reading of `text`, or null if no audio is available.
 * Callers treat audio as best-effort — a null here must not block text delivery.
 */
export async function generateAudio(
  text: string,
  apiKey: string,
  reserve?: ModelQuotaGuard,
): Promise<Uint8Array | null> {
  const trimmed = trimToSentence(text.trim(), AUDIO_MAX_CHARS);
  if (!trimmed) return null;

  const chunks = chunkText(trimmed, AUDIO_CHUNK_CHARS);
  const pcmParts: Uint8Array[] = [];

  console.log(`tts: generating audio for ${trimmed.length} chars in ${chunks.length} chunk(s)`);

  for (let i = 0; i < chunks.length; i++) {
    console.log(`tts: starting chunk ${i + 1}/${chunks.length} (${chunks[i].length} chars)`);
    let pcm = await synthesizeChunk(chunks[i], apiKey, reserve);
    if (!pcm) {
      // The Live API occasionally stalls a single turn (generation timeout) even though the
      // surrounding chunks stream fine. A dropped middle chunk leaves an audible gap, so give
      // it one more try on a fresh session before accepting the hole.
      console.warn(`tts: chunk ${i + 1}/${chunks.length} produced no audio, retrying once`);
      pcm = await synthesizeChunk(chunks[i], apiKey, reserve);
    }
    if (pcm) {
      pcmParts.push(encodeNarrationMp3(pcm));
      console.log(`tts: chunk ${i + 1}/${chunks.length} ok (${pcm.length} PCM bytes)`);
    } else {
      console.warn(`tts: chunk ${i + 1}/${chunks.length} produced no audio after retry`);
      // First chunk failing twice (likely auth/model error) → give up; a later chunk failing
      // still yields a partial-but-usable reading of what we have.
      if (i === 0) return null;
    }
  }

  if (!pcmParts.length) return null;
  return concatBytes(pcmParts);
}

/**
 * Cap the spoken text at `maxChars` WITHOUT cutting mid-sentence. If the text is already
 * within the cap, return it whole. Otherwise take as many complete sentences as fit under
 * the cap; if not even one sentence fits (a single very long sentence), fall back to the raw
 * slice so we still read something. Sentence terminators cover Latin (.!?) and Persian (؟ ۔).
 */
export function trimToSentence(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  const window = text.slice(0, maxChars);
  // Last sentence terminator inside the window (any of . ! ? ؟ ۔), keeping the terminator.
  let cut = -1;
  for (let i = window.length - 1; i >= 0; i--) {
    if ('.!?؟۔'.includes(window[i])) {
      cut = i;
      break;
    }
  }
  if (cut >= 0) return window.slice(0, cut + 1).trim();
  return window.trim(); // no sentence break found — read the raw slice rather than nothing
}

/**
 * Split text into chunks no longer than maxChars, preferring paragraph (\n\n) then
 * sentence boundaries so a chunk never ends mid-sentence.
 */
export function chunkText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];

  const chunks: string[] = [];
  let current = '';
  const flush = () => {
    const t = current.trim();
    if (t) chunks.push(t);
    current = '';
  };

  for (const para of text.split(/\n\n+/)) {
    if (para.length > maxChars) {
      // A single oversized paragraph: break it on sentence boundaries.
      flush();
      const sentences = para.match(/[^.!?؟۔]+[.!?؟۔]+|\S[^.!?؟۔]*$/g) || [para];
      for (const s of sentences) {
        if (current.length + s.length > maxChars) flush();
        let phrase = s.trimStart();
        while (phrase.length > maxChars) {
          const space = phrase.lastIndexOf(' ', maxChars);
          const end = space > 0 ? space : maxChars;
          chunks.push(phrase.slice(0, end));
          phrase = phrase.slice(end).trimStart();
        }
        if (phrase) current += (current ? ' ' : '') + phrase;
      }
      flush();
      continue;
    }
    if (current.length + para.length + 2 > maxChars) flush();
    current += (current ? '\n\n' : '') + para;
  }
  flush();
  return chunks.length ? chunks : [text.slice(0, maxChars)];
}

/** Run one WebSocket session and return the concatenated PCM for `text`, or null. */
export async function synthesizeChunk(text: string, apiKey: string, reserve?: ModelQuotaGuard): Promise<Uint8Array | null> {
  const narration = prepareNarrationText(text);
  if (reserve && !await reserve(AUDIO_MODEL, JSON.stringify({ systemInstruction: SYSTEM_INSTRUCTION, narration }))) {
    throw new ModelQuotaUnavailable();
  }
  let ws: WebSocket;
  try {
    console.log(`tts: connecting to Live API...`);
    const resp = await fetch(`${WS_URL}?key=${apiKey}`, {
      headers: { Upgrade: 'websocket' },
    });
    if (reserve && resp.status === 429) {
      await reserve.recordRateLimit?.(AUDIO_MODEL, resp.headers?.get('Retry-After') ?? null, undefined);
      throw new ModelQuotaUnavailable();
    }
    const socket = resp.webSocket;
    if (!socket) {
      console.error(`tts: no webSocket in response (status ${resp.status})`);
      return null;
    }
    socket.accept();
    ws = socket;
    console.log(`tts: WebSocket connected`);
  } catch (err) {
    if (err instanceof ModelQuotaUnavailable) throw err;
    console.error('tts: connect failed:', err instanceof Error ? err.message : err);
    return null;
  }

  try {
    return await runSession(ws, narration);
  } catch (err) {
    console.error('tts: session failed:', err instanceof Error ? err.message : err);
    try {
      ws.close();
    } catch { }
    return null;
  }
}

export function prepareNarrationText(text: string): string {
  return text.replace(/(?<![\p{L}\p{M}])ب[َُِ]?حران(?![\p{L}\p{M}])(?!‌)/gu, 'بُحران')
    .replace(/(?<![\p{L}\p{M}])ب[َُِ]?حرانی(?![\p{L}\p{M}])/gu, 'بُحرانی')
    .replace(/(?<![\p{L}\p{M}])ح[َُِ]?فره/gu, 'حُفره');
}

function runSession(ws: WebSocket, text: string): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const pcmChunks: Uint8Array[] = [];
    let pcmBytes = 0;
    let setupDone = false;
    let settled = false;

    const hardDeadline = setTimeout(() => fail(new Error('session deadline exceeded')), MAX_SESSION_MS);
    let idleTimer: ReturnType<typeof setTimeout>;
    function resetAudioTimeout() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail(new Error(`audio idle timeout after ${pcmChunks.length} audio frames`));
      }, GENERATION_TIMEOUT_MS);
    }
    const connectTimer = setTimeout(() => {
      if (!setupDone) fail(new Error('setup timeout'));
    }, CONNECT_TIMEOUT_MS);

    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(hardDeadline);
      clearTimeout(idleTimer);
      clearTimeout(connectTimer);
      try {
        ws.close();
      } catch { }
      console.log(`tts: session finished, pcmChunks=${pcmChunks.length}`);
      resolve(pcmChunks.length ? concatBytes(pcmChunks) : null);
    }

    function fail(err: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(hardDeadline);
      clearTimeout(idleTimer);
      clearTimeout(connectTimer);
      try {
        ws.close();
      } catch { }
      reject(err);
    }

    ws.addEventListener('message', (event) => {
      let raw: string;
      let msg: any;
      try {
        raw =
          typeof event.data === 'string'
            ? event.data
            : new TextDecoder().decode(event.data as ArrayBuffer);
        msg = JSON.parse(raw);
      } catch {
        return; // ignore unparseable frames
      }

      if (msg.setupComplete) {
        setupDone = true;
        clearTimeout(connectTimer);
        resetAudioTimeout();
        console.log(`tts: setup complete, sending text turn`);
        ws.send(
          JSON.stringify({
            clientContent: {
              turns: [{ role: 'user', parts: [{ text }] }],
              turnComplete: true,
            },
          })
        );
        return;
      }

      const parts = msg.serverContent?.modelTurn?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          const data = p?.inlineData?.data;
          if (data) {
            if (typeof data !== 'string' || (data.length * 3 / 4) + pcmBytes > MAX_PCM_BYTES) {
              fail(new Error('Live audio exceeded the PCM budget'));
              return;
            }
            const pcm = base64ToBytes(data);
            pcmChunks.push(pcm);
            pcmBytes += pcm.length;
            resetAudioTimeout();
          }
        }
      }

      const done = msg.serverContent?.turnComplete || msg.serverContent?.generationComplete;

      if (msg.error) {
        fail(new Error(`Live API error (code ${msg.error.code ?? 'unknown'})`));
        return;
      }

      if (done) {
        console.log(`tts: turn complete, pcmChunks=${pcmChunks.length}`);
        finish();
      }
    });

    ws.addEventListener('close', (event: any) => {
      if (!settled) {
        console.warn(
          `tts: socket closed before completion (setupDone=${setupDone}, ` +
          `pcmChunks=${pcmChunks.length}, code=${event?.code}, reason=${event?.reason || 'none'})`
        );
      }
      finish();
    });
    ws.addEventListener('error', () => fail(new Error('websocket error')));

    // Kick off the session.
    console.log(`tts: sending setup...`);
    ws.send(
      JSON.stringify({
        setup: {
          model: `models/${AUDIO_MODEL}`,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              languageCode: AUDIO_LANGUAGE_CODE,
              voiceConfig: { prebuiltVoiceConfig: { voiceName: AUDIO_VOICE } },
            },
          },
          systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        },
      })
    );
  });
}
