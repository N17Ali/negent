import { GeminiResult } from '../types';
import { AUDIO_MAX_CHARS, GEMINI_MODEL } from '../utils/constants';
import type { ModelQuotaGuard } from './modelQuota';
import { buildGeminiUrl, buildGeminiBody, callAndParse, withModelFallback, extractJsonObject, type RetryOptions } from './geminiClient';

const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [2000, 5000];

const RETRY: RetryOptions = {
  maxAttempts: MAX_ATTEMPTS,
  retryDelaysMs: RETRY_DELAYS_MS,
  label: 'gemini',
};

export async function summarizeAndTranslate(
  title: string,
  content: string,
  sourceName: string,
  apiKey: string,
  { summaryOnly = false, reserve, cooldown }: {
    summaryOnly?: boolean; reserve?: ModelQuotaGuard; cooldown?: ModelQuotaGuard;
  } = {}
): Promise<GeminiResult> {
  const systemInstruction = summaryOnly ? EXCERPT_INSTRUCTION : buildSystemInstruction();
  if (reserve) return callModel(GEMINI_MODEL, title, content, sourceName, apiKey, systemInstruction, reserve);
  return withModelFallback((model) => callModel(model, title, content, sourceName, apiKey, systemInstruction, cooldown), 'gemini');
}

async function callModel(
  model: string,
  title: string,
  content: string,
  sourceName: string,
  apiKey: string,
  systemInstruction: string,
  reserve?: ModelQuotaGuard,
): Promise<GeminiResult> {
  const prompt = buildPrompt(title, content, sourceName);
  const url = buildGeminiUrl(model);
  const body = buildGeminiBody(prompt, 0.3, 8192, 'application/json', systemInstruction);
  const retry: RetryOptions = { ...RETRY, label: model };
  if (reserve) {
    retry.quota = { model, guard: reserve };
    retry.retryableStatus = new Set([503]);
    retry.timeoutMs = 45_000;
  }

  return callAndParse(url, apiKey, body, parseResult, 'Gemini', retry);
}

const EXCERPT_INSTRUCTION = `Translate the supplied news excerpt into concise, informal Persian.
Use the title for context and use only facts present in the input. If the excerpt is empty, use only the headline.
Preserve concrete facts, names, and numbers. Keep technical terms in English.
Use short sentences and up to three paragraphs separated by blank lines, under 900 characters in total.
Begin with a short Persian reading brief explaining what changed and why a reader might open the article. Ground any stated benefit or caveat in the excerpt.
Categorize into ai, programming, or gaming and assign an importance score from 1 to 5.
A well-supported analysis with original findings or broadly useful insights can score 4 or 5.
Return only JSON with the fields summary, category, and relevance_score.`;

function buildSystemInstruction(): string {
  return `You are a Persian tech news translator and summarizer.

## Task

1. Categorize into exactly ONE: "ai", "programming", or "gaming"
2. Rate importance 1-5. A well-supported analysis with original findings or broadly useful insights can score 4 or 5, even without a new announcement.
3. Summarize in 2-4 paragraphs (field "summary")
   Start with what changed, who can use it, and why it is worth opening. Give a concrete takeaway supported by the input and state a material limitation when available.
4. Produce a Persian rendering of the article for reading aloud, capped in length (field "full_fa")

## Length & completeness (important)

- Keep the "summary" UNDER 900 characters so it fits in one Telegram message without being cut.
- ALWAYS finish the final paragraph and the final sentence. Never stop mid-sentence or mid-word.
- If you're running out of room in the summary, write FEWER paragraphs rather than cutting one off — a complete 2-paragraph summary beats a truncated 4-paragraph one.

## Full translation ("full_fa") — this is what gets read aloud

- Add Persian diacritics (َ ُ ِ ّ ً ٌ ٍ) only where they disambiguate spoken words, such as بُحرانی and حُفره.

- Produce a faithful Persian rendering of the article, but keep "full_fa" UNDER ${AUDIO_MAX_CHARS} characters. It is spoken aloud and the voice budget is limited, so this is a hard cap.
- ALWAYS finish the final sentence. Never stop mid-sentence or mid-word — if you're approaching the ${AUDIO_MAX_CHARS}-character limit, wrap up the current thought and end cleanly rather than cutting off.
- Within that budget, cover the article's most important points in order — the lead facts first. If the article is long, it's fine to leave out minor tail details, but never truncate mid-sentence to do so.
- It's a translation, not a retelling: preserve the article's structure and flow for the parts you include.
- This text is spoken aloud by a text-to-speech voice, so optimize it for LISTENING:
  - Prefer SHORTER sentences — break long, clause-heavy sentences into two or three short ones.
  - Use natural transitions between sentences and paragraphs so it flows when heard (e.g. «از طرف دیگه»، «در نهایت»، «نکته‌ی جالب اینه که»).
  - Use punctuation that guides speech — commas for short pauses, periods for full stops — so the voice paces itself and doesn't run on.
  - Expand abbreviations into spoken words where it helps the listener (write the full form the way it's said), instead of leaving a bare acronym mid-sentence.
- Same Persian writing rules as below. Separate paragraphs with \\n\\n — the reader pauses between paragraphs, so group each idea into its own paragraph.
- If the source body is very short, translate what's there; don't pad it.

## Persian writing rules

- Write in informal/conversational Persian (like talking to a friend, use "تو" not "شما")
- Keep technical terms in English (e.g., API, GPU, React, LLM, etc.)
- Do not add opinions or information not in the original
- If quoting someone, prefix the quote line with "> " (markdown quote style)
- If the content is too short or unclear, summarize what's available

## Keep the specifics (important)

Preserve every concrete fact the article states — never flatten a specific into a vague phrase:
- Numbers and figures: sales/records, prices, benchmarks, dates, version numbers, percentages, player/download counts
- Named entities: products, companies, people, studios, model names
- Example: if the article says a game "broke its sales record with X million copies sold", you MUST include the "X million" — do NOT write just "hit a record" without the number
- Never invent a figure that isn't in the source, but never drop one that is

## Output format

Respond in this exact JSON format (summary 2 to 4 paragraphs separated by \\n\\n and under 900 characters; full_fa the Persian reading separated by \\n\\n and under ${AUDIO_MAX_CHARS} characters; every sentence finished):
{"summary": "paragraph 1\\n\\nparagraph 2\\n\\n...up to paragraph 4", "full_fa": "full translation paragraph 1\\n\\nparagraph 2\\n\\n...", "category": "ai", "relevance_score": 4}`;
}

function buildPrompt(title: string, content: string, sourceName: string): string {
  return `## Article

Title: ${title}
Source: ${sourceName}

## Article body

${content}`;
}

function parseResult(text: string): GeminiResult {
  const parsed = JSON.parse(extractJsonObject(text)) as GeminiResult;
  if (!parsed.summary) throw new Error('No summary in Gemini response');
  if (!parsed.category) throw new Error('No category in Gemini response');
  if (typeof parsed.relevance_score !== 'number')
    throw new Error('No relevance_score in Gemini response');

  if (!parsed.full_fa) parsed.full_fa = parsed.summary;
  return parsed;
}
