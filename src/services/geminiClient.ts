import { GEMINI_MODEL, GEMMA_MODEL } from '../utils/constants';
import type { ModelQuotaGuard } from './modelQuota';

const DEFAULT_RETRYABLE_STATUS = new Set([429, 503]);

export interface GeminiHttpError extends Error {
  status?: number;
}

export function isModelOverloaded(error: unknown): boolean {
  return error instanceof Error && 'status' in error && error.status === 503;
}

export class ModelQuotaUnavailable extends Error {
  constructor() {
    super('MODEL_QUOTA_UNAVAILABLE');
  }
}

export function isModelQuotaDeferral(error: unknown): boolean {
  return error instanceof ModelQuotaUnavailable
    || (error instanceof Error && 'status' in error && error.status === 429);
}

export interface RetryOptions {
  maxAttempts: number;
  retryDelaysMs: number[];
  label: string;
  retryableStatus?: Set<number>;
  requireCompleteOutput?: boolean;
  timeoutMs?: number;
  quota?: { model: string; guard: ModelQuotaGuard };
}

export function buildGeminiUrl(model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

export function buildGeminiBody(
  prompt: string,
  temperature: number,
  maxOutputTokens: number,
  responseMimeType = 'application/json',
  systemInstruction?: string,
  thinkingLevel?: 'LOW',
): string {
  const body: Record<string, unknown> = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature, maxOutputTokens, responseMimeType,
      ...(thinkingLevel && { thinkingConfig: { thinkingLevel } }),
    },
  };
  if (systemInstruction) {
    body.systemInstruction = { parts: [{ text: systemInstruction }] };
  }
  return JSON.stringify(body);
}

async function callGeminiHttp(url: string, apiKey: string, body: string, errorLabel: string, options: RetryOptions): Promise<string> {
  const { quota } = options;
  if (quota && !await quota.guard(quota.model, body)) {
    throw new ModelQuotaUnavailable();
  }
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body,
    signal: options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
  });

  if (!resp.ok) {
    let detail = '';
    let quotaDetails: unknown;
    try {
      const errBody = (await resp.json()) as { error?: { message?: string; details?: unknown } };
      detail = errBody.error?.message || '';
      quotaDetails = errBody.error?.details;
    } catch {}
    if (resp.status === 429 || resp.status === 503) {
      await quota?.guard.recordRateLimit?.(quota.model, resp.headers?.get('Retry-After') ?? null, quotaDetails);
    }
    const err: GeminiHttpError = new Error(
      resp.status === 429
        ? `RATE_LIMITED: ${detail || 'quota exceeded'}`
        : `${errorLabel} API error ${resp.status}: ${detail || 'unknown'}`
    );
    err.status = resp.status;
    throw err;
  }

  const data = (await resp.json()) as {
    candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown; thoughtsTokenCount?: unknown };
  };
  if (quota && typeof data.usageMetadata?.promptTokenCount === 'number') {
    console.log('gemini quota measurement', {
      model: quota.model,
      estimatedInput: new TextEncoder().encode(body).byteLength,
      actualInput: data.usageMetadata.promptTokenCount,
      actualOutput: data.usageMetadata.candidatesTokenCount,
      thinking: data.usageMetadata.thoughtsTokenCount,
    });
  }
  const candidate = data.candidates?.[0];
  if (options.requireCompleteOutput && candidate?.finishReason && candidate.finishReason !== 'STOP') {
    throw new Error(`${errorLabel} returned an incomplete response (${candidate.finishReason})`);
  }
  const text = candidate?.content?.parts?.filter((part) => !part.thought)
    .map((part) => part.text ?? '').join('');
  if (!text) throw new Error(`Empty ${errorLabel} response`);
  return text;
}

async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const retryable = options.retryableStatus ?? DEFAULT_RETRYABLE_STATUS;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      const status = (lastError as GeminiHttpError).status;
      const cooldownRecorded = options.quota?.guard.recordRateLimit && (status === 429 || status === 503);
      const canRetry = status !== undefined && retryable.has(status) && !cooldownRecorded;

      if (attempt < options.maxAttempts && canRetry) {
        const delay = options.retryDelaysMs[attempt - 1];
        console.warn(
          `${options.label}: attempt ${attempt}/${options.maxAttempts} failed (${lastError.message}), retrying in ${delay}ms...`
        );
        await sleep(delay);
        continue;
      }
      throw lastError;
    }
  }
  throw lastError || new Error(`${options.label}: exhausted retries`);
}

export async function withModelFallback<T>(
  callFn: (model: string) => Promise<T>,
  label: string
): Promise<T> {
  try {
    return await callFn(GEMINI_MODEL);
  } catch (err) {
    if (isModelQuotaDeferral(err) || isModelOverloaded(err)) {
      console.warn(`${label}: primary model ${GEMINI_MODEL} unavailable, falling back to ${GEMMA_MODEL}`);
      return await callFn(GEMMA_MODEL);
    }
    throw err;
  }
}

export async function tryModels<T>(models: readonly string[], label: string, call: (model: string) => Promise<T>): Promise<T> {
  for (const [index, model] of models.entries()) {
    try {
      return await call(model);
    } catch (error) {
      if (index === models.length - 1) throw error;
      console.warn('model fallback', { label, model, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  throw new Error('No models configured');
}

export async function callAndParse<T>(
  url: string,
  apiKey: string,
  body: string,
  parse: (text: string) => T,
  errorLabel: string,
  retryOptions: RetryOptions
): Promise<T> {
  return withRetry(async () => {
    const text = await callGeminiHttp(url, apiKey, body, errorLabel, retryOptions);
    return parse(text);
  }, retryOptions);
}

export function extractJsonObject(text: string): string {
  let s = text.trim();
  if (s.startsWith('```')) {
    s = s.replace(/^```(?:json)?\s*\n?/, '');
    s = s.replace(/\n?```\s*$/, '');
    s = s.trim();
  }
  const start = s.indexOf('{');
  if (start === -1) return s;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return s.slice(start).trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
