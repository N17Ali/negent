import { AUDIO_SAMPLE_RATE } from '../utils/constants';
import { base64ToBytes, concatBytes } from '../utils/audio';
import type { BulletinTurn } from './bulletin';
import { ModelQuotaUnavailable } from './geminiClient';
import type { ModelQuotaGuard } from './modelQuota';
import { chunkText, prepareNarrationText } from './tts';

const MODEL = 'gemini-3.8-flash-lite-tts';
const MAX_CHARS = 1000;
const MAX_PCM_BYTES = AUDIO_SAMPLE_RATE * 2 * 120;
const VOICES = {
  presenter: { voice: 'Charon', style: 'Warm, clear Iranian Persian news presenter, with a natural Tehran accent.' },
  commentator: { voice: 'Kore', style: 'Thoughtful, conversational Iranian Persian analyst, with a natural Tehran accent.' },
};

export const BULLETIN_DIALOGUE_AUDIO_PROFILE =
  `${MODEL}/${VOICES.presenter.voice}+${VOICES.commentator.voice}/fa/12k/${MAX_CHARS}/mp3-v1`;

export function chunkBulletinDialogue(sections: BulletinTurn[][]) {
  return sections.flatMap((section, story) => {
    const chunks: { turns: BulletinTurn[]; story: number }[] = [];
    let turns: BulletinTurn[] = [];
    let length = 0;
    for (const { speaker, text } of section) {
      for (const part of chunkText(text, MAX_CHARS)) {
        if (turns.length && length + part.length > MAX_CHARS) {
          chunks.push({ turns, story });
          turns = [];
          length = 0;
        }
        turns.push({ speaker, text: part });
        length += part.length;
      }
    }
    if (turns.length) chunks.push({ turns, story });
    return chunks;
  });
}

export async function synthesizeBulletinDialogue(
  turns: BulletinTurn[],
  apiKey: string,
  reserve: ModelQuotaGuard,
): Promise<Uint8Array | null> {
  const speakers = Array.from(new Set(turns.map(({ speaker }) => speaker)));
  const dialogue = speakers.length > 1;
  const body = JSON.stringify({
    model: MODEL,
    store: false,
    input: [{
      type: 'user_input',
      content: turns.map(({ speaker, text }) => ({
        type: 'text',
        text: prepareNarrationText(text),
        annotations: [{
          type: 'speech_metadata',
          ...(dialogue && { speaker }),
          style: VOICES[speaker].style + ' Pronounce English names in English.'
            + (/\bValve\b/i.test(text) ? ' Pronounce Valve as the English word /vælv/.' : ''),
        }],
      })),
    }],
    response_format: { type: 'audio', mime_type: 'audio/l16', sample_rate: AUDIO_SAMPLE_RATE },
    generation_config: {
      speech_config: dialogue
        ? { speakers: speakers.map((speaker) => ({ speaker, voice: VOICES[speaker].voice })) }
        : [{ voice: VOICES[speakers[0]].voice }],
    },
  });
  if (!await reserve(MODEL, body)) throw new ModelQuotaUnavailable();

  const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    signal: AbortSignal.timeout(45_000),
    body,
  });
  if (response.status === 429 || response.status === 503) {
    const error = await response.json<{ error?: { details?: unknown } }>().catch(() => null);
    await reserve.recordRateLimit?.(MODEL, response.headers.get('Retry-After'), error?.error?.details);
    throw new ModelQuotaUnavailable();
  }
  if (!response.ok) throw new Error(`Bulletin TTS returned HTTP ${response.status}`);

  const result = await response.json<{
    status?: string;
    steps?: { type: string; content?: { type: string; data?: string }[] }[];
  }>();
  if (result.status !== 'completed') throw new Error('Bulletin TTS did not complete');
  const audio = (result.steps ?? []).filter(({ type }) => type === 'model_output')
    .flatMap(({ content }) => content ?? [])
    .flatMap(({ type, data }) => type === 'audio' && data ? [data] : []);
  if (!audio.length) return null;
  if (audio.reduce((bytes, data) => bytes + data.length * 3 / 4, 0) > MAX_PCM_BYTES) {
    throw new Error('Bulletin TTS exceeded the PCM budget');
  }
  return concatBytes(audio.map(base64ToBytes));
}
