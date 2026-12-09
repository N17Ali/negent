export const MAX_CONTENT_LENGTH = 2000;
export const MAX_ARTICLE_TEXT_LENGTH = 8000;
export const MAX_ARTICLE_HTML_BYTES = 2_000_000;
export const GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const GEMMA_MODEL = 'gemma-4-31b-it';
export const ARTICLE_TRANSLATION_MODEL = 'gemini-4-hydrogen';
export const ARTICLE_TRANSLATION_FALLBACK_MODEL = 'gemini-3.5-flash-lite';

export const BATCH_SELECT_SIZE = 15;

export const MIN_RELEVANCE_SCORE = 4;

export const MAX_ARTICLE_AGE_HOURS = 24;

export const DELIVERY_START_HOUR = 9;
export const DELIVERY_END_HOUR = 21;
export const MAX_MESSAGES_PER_HOUR = 3;
export const TIMEZONE = 'Asia/Tehran';

export const RECENT_DELIVERED_TITLES = 50;

// Voice-audio delivery: read the full Persian summary aloud via the Gemini Live API
// (native-audio model, WebSocket-only). Audio is best-effort — text always ships even
// if this fails. Flip SEND_AUDIO to false to disable without touching the pipeline.
export const SEND_AUDIO = true;
export const AUDIO_MODEL = 'gemini-4-live';
export const AUDIO_VOICE = 'Charon'; // Informative preset for news narration.
export const AUDIO_LANGUAGE_CODE = 'fa';
export const AUDIO_SAMPLE_RATE = 24000; // Live API returns 16-bit mono PCM at 24kHz
export const AUDIO_MAX_CHARS = 1500; // hard cap on total text read aloud. On the free Workers
// plan a single invocation's CPU budget can't decode/concat the PCM for a long reading — a
// ~3000-char article (6 chunks, ~11MB PCM) tripped `exceededCpu`. Cap the spoken text to ~2
// chunks so the audio math stays under budget; `generateAudio` trims to a sentence boundary
// (never mid-sentence). Text delivery is unaffected — the full summary always ships.
export const AUDIO_CHUNK_CHARS = 700; // ~230 tokens of Persian per chunk. The native-audio
// Live API degrades WITHIN a single generation — the voice drifts robotic toward the middle
// and end of a long turn — so we keep chunks short and stitch the PCM. Each chunk is its own
// Live API turn (fresh voice quality); chunkText only breaks on paragraph/sentence
// boundaries so a chunk never ends mid-statement. Delivery is one article per cron tick with
// spare time, so the extra WebSocket sessions from smaller chunks are not a concern.

export const RELEVANT_KEYWORDS: Record<string, string[]> = {
  ai: [
    'ai', 'artificial intelligence', 'llm', 'gpt', 'chatgpt', 'openai',
    'anthropic', 'claude', 'gemini', 'machine learning', 'deep learning',
    'neural network', 'transformer', 'fine-tuning', 'fine tuning', 'rag',
    'embedding', 'copilot', 'agi', 'generative ai', 'diffusion',
    'stable diffusion', 'midjourney', 'sora', 'dalle', 'grok',
    'language model', 'foundation model', 'inference', 'training data',
    'gpu', 'nvidia', 'tpu', 'attention mechanism', 'token', 'prompt',
    'model evaluation', 'model training', 'transformers', 'embeddings',
    'ai safety', 'gpu clusters', 'datacenter', 'data center', 'semiconductor',
  ],
  programming: [
    'programming', 'coding', 'developer', 'software engineer', 'api',
    'react', 'vue', 'angular', 'svelte', 'python', 'javascript',
    'typescript', 'rust', 'golang', 'java ', 'c++', 'c#', 'php', 'ruby',
    'node.js', 'deno', 'bun', 'framework', 'library', 'github', 'gitlab',
    'laravel', 'django', 'next.js', 'ruby on rails', 'asp.net',
    'docker', 'kubernetes', 'ci/cd', 'devops', 'serverless', 'microservice',
    'sql', 'nosql', 'database', 'compiler', 'webpack', 'vite', 'npm',
    'pnpm', 'yarn', 'debugging', 'vulnerability', 'cve', 'patched',
    'open source', 'linux', 'kernel', 'bash', 'shell', 'terraform',
    'cloudflare', 'aws', 'azure', 'gcp', 'pipeline', 'refactor',
  ],
  gaming: [
    'game', 'gaming', 'playstation', 'xbox', 'nintendo', 'switch',
    'steam', 'valve', 'unity', 'unreal engine', 'aaa game', 'game release',
    'game dev', 'game engine', 'early access', 'dlc', 'expansion',
    'bethesda', 'ea sports', 'ubisoft', 'cd projekt', 'rockstar',
    'fromsoftware', 'blizzard', 'activision', 'riot games', 'epic games',
    'game awards', 'steam deck', 'vr game', 'ps5', 'ps6', 'xbox series',
    'nintendo switch', 'gameplay', 'trailer', 'release date', 'beta test',
    'game studio', 'indie game', 'modding', 'speedrun', 'esports',
    'counter-strike', 'valorant', 'league of legends', 'dota',
  ],
};
