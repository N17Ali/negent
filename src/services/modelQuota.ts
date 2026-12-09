interface ModelQuotaLimits {
  rpm: number;
  inputTpm: number;
  rpd: number;
}

interface ModelCallReservation {
  id: string;
  pool: string;
  now: number;
  inputTokens: number;
}

export interface ModelQuotaGuard {
  (model: string, body: string): Promise<boolean>;
  recordRateLimit?(model: string, retryAfter: string | null, details: unknown): Promise<void>;
  remainingDaily?(model: string): Promise<number>;
}

// Older deployments can use provider cooldowns without configuring quota budgets.
export function createModelCooldownGuard(db: D1Database): ModelQuotaGuard {
  const guard: ModelQuotaGuard = async (model) => !await db.prepare(
    'SELECT 1 FROM model_quota_cooldowns WHERE pool = ? AND blocked_until > ?'
  ).bind(model, Date.now()).first();
  guard.recordRateLimit = (model, retryAfter, details) => recordCooldown(db, model, retryAfter, details);
  return guard;
}

export function createEditorialQuotaGuard(env: Pick<import('../types').Env, 'DB' | 'GEMINI_ARTICLE_LINK_QUOTAS'>): ModelQuotaGuard {
  return createModelQuotaGuard(env.DB, env.GEMINI_ARTICLE_LINK_QUOTAS) ?? createModelCooldownGuard(env.DB);
}

interface ConfiguredModelQuota extends ModelQuotaLimits {
  pool: string;
  verifiedFree: boolean;
}

export function createModelQuotaGuard(db: D1Database, config: string | undefined): ModelQuotaGuard | undefined {
  if (config === undefined) return undefined;
  const models = JSON.parse(config) as Record<string, ConfiguredModelQuota> | null;
  if (!models || typeof models !== 'object' || Array.isArray(models)) {
    throw new Error('Invalid Gemini quota configuration');
  }
  const encoder = new TextEncoder();
  const lookup = (model: string) => {
    const config = Object.hasOwn(models, model) ? models[model] : undefined;
    return config?.verifiedFree === true && typeof config.pool === 'string' && config.pool.trim() ? config : undefined;
  };
  const guard: ModelQuotaGuard = (model, body) => {
    const limits = lookup(model);
    if (!limits) return Promise.resolve(false);
    return reserveModelCall(db, {
      id: crypto.randomUUID(),
      pool: limits.pool,
      now: Date.now(),
      inputTokens: encoder.encode(body).byteLength,
    }, limits);
  };
  guard.recordRateLimit = async (model, retryAfter, details) => {
    const limits = lookup(model);
    if (!limits) return;
    await recordCooldown(db, limits.pool, retryAfter, details);
  };
  guard.remainingDaily = async (model) => {
    const limits = lookup(model);
    if (!validLimits(limits)) return 0;
    const now = Date.now();
    const row = await db.prepare(`
      SELECT COUNT(*) AS used FROM model_call_reservations
      WHERE pool = ?1 AND quota_day = ?2
      HAVING NOT EXISTS (SELECT 1 FROM model_quota_cooldowns WHERE pool = ?1 AND blocked_until > ?3)
    `).bind(limits.pool, pacificDate.format(now), now).first<{ used: number }>();
    return row ? Math.max(0, limits.rpd - row.used) : 0;
  };
  return guard;
}

async function recordCooldown(db: D1Database, pool: string, retryAfter: string | null, details: unknown) {
  await db.prepare(`
    INSERT INTO model_quota_cooldowns (pool, blocked_until) VALUES (?, ?)
    ON CONFLICT(pool) DO UPDATE SET blocked_until = MAX(blocked_until, excluded.blocked_until)
  `).bind(pool, providerCooldown(Date.now(), retryAfter, details)).run();
}

const pacificDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function providerCooldown(now: number, retryAfter: string | null, details: unknown): number {
  const nextRetry = retryAfter && /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '');
  let blockedUntil = Math.max(now + 120_000, Number.isSafeInteger(nextRetry) ? nextRetry : 0);
  if (!Array.isArray(details)) return blockedUntil;
  for (const detail of details) {
    const retryDelay = typeof detail?.retryDelay === 'string' && /^\d+(?:\.\d+)?s$/.test(detail.retryDelay)
      ? Math.ceil(Number.parseFloat(detail.retryDelay) * 1000) : 0;
    if (Number.isSafeInteger(now + retryDelay)) blockedUntil = Math.max(blockedUntil, now + retryDelay);
    if (Array.isArray(detail?.violations) && detail.violations.some((violation: { quotaId?: string; quotaMetric?: string } | null) =>
      /per[_-]?day|daily/i.test(`${violation?.quotaId ?? ''} ${violation?.quotaMetric ?? ''}`),
    )) blockedUntil = Math.max(blockedUntil, nextPacificMidnight(now) + 60_000);
  }
  return blockedUntil;
}

function nextPacificMidnight(now: number): number {
  const day = pacificDate.format(now);
  let before = Math.floor(now / 60_000);
  let after = before + 26 * 60;
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (pacificDate.format(middle * 60_000) === day) before = middle;
    else after = middle;
  }
  return after * 60_000;
}

export async function reserveModelCall(
  db: D1Database,
  { id, pool, now, inputTokens }: ModelCallReservation,
  limits: ModelQuotaLimits | undefined,
): Promise<boolean> {
  if (!validLimits(limits)) return false;
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 || !Number.isSafeInteger(now)) return false;

  const result = await db.prepare(`
    INSERT INTO model_call_reservations (id, pool, reserved_at, quota_day, input_tokens)
    SELECT ?1, ?2, ?3, ?4, ?5
    WHERE (SELECT COUNT(*) FROM model_call_reservations
           WHERE pool = ?2 AND quota_day = ?4) < ?6
      AND NOT EXISTS (SELECT 1 FROM model_quota_cooldowns
                      WHERE pool = ?2 AND blocked_until > ?3)
      AND EXISTS (
        SELECT COUNT(*) FROM model_call_reservations
        WHERE pool = ?2 AND reserved_at > ?7
        HAVING COUNT(*) < ?8 AND COALESCE(SUM(input_tokens), 0) + ?5 <= ?9
      )
    ON CONFLICT(id) DO NOTHING
  `).bind(
    id, pool, now, pacificDate.format(now), inputTokens, limits.rpd,
    now - 60_000, limits.rpm, limits.inputTpm,
  ).run();
  return result.meta.changes === 1;
}

function validLimits<T extends ModelQuotaLimits>(limits: T | undefined): limits is T {
  return Boolean(limits && [limits.rpm, limits.inputTpm, limits.rpd].every(
    (limit) => Number.isSafeInteger(limit) && limit > 0,
  ));
}
