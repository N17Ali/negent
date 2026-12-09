import { Env } from './types';
import { handleUpdate, type TelegramUpdate } from './bot/commands';
import { getCronHandler } from './utils/cronRegistry';
import { serveTranslation } from './services/translation';

// Import cron handlers to trigger their registerCron calls
import './cron/fetch';
import './cron/select';
import './cron/deliver';
import './cron/bulletin';

async function matchesSecret(provided: string | null, secret: string | undefined): Promise<boolean> {
  if (!provided || !secret) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const expected = await crypto.subtle.sign('HMAC', key, encoder.encode(secret));
  return crypto.subtle.verify('HMAC', key, expected, encoder.encode(provided));
}

async function webhook(request: Request, env: Env): Promise<Response> {
  const update = await request.json().catch(() => null) as (TelegramUpdate & { update_id?: number }) | null;
  const id = update?.update_id;
  if (!update || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
    return new Response('Invalid Telegram update', { status: 400 });
  }
  const lease = crypto.randomUUID();
  try {
    const claimed = await env.DB.prepare(`INSERT INTO telegram_webhook_updates (update_id, lease) VALUES (?, ?)
      ON CONFLICT(update_id) DO UPDATE SET lease = excluded.lease, touched_at = datetime('now')
      WHERE done = 0 AND touched_at <= datetime('now', '-2 minutes') RETURNING update_id`).bind(id, lease).first();
    if (!claimed) {
      const state = await env.DB.prepare('SELECT done FROM telegram_webhook_updates WHERE update_id = ?')
        .bind(id).first<{ done: number }>();
      return state?.done ? new Response('OK') : new Response('Retry later', { status: 503 });
    }
    try {
      await handleUpdate(update, env);
    } catch (error) {
      await env.DB.prepare('DELETE FROM telegram_webhook_updates WHERE update_id = ? AND lease = ? AND done = 0')
        .bind(id, lease).run();
      throw error;
    }
    await env.DB.prepare("UPDATE telegram_webhook_updates SET done = 1, touched_at = datetime('now') WHERE update_id = ? AND lease = ?")
      .bind(id, lease).run();
    return new Response('OK');
  } catch (error) {
    console.error('webhook processing failed', { updateId: id, errorType: error instanceof Error ? error.name : 'unknown' });
    return new Response('Retry later', { status: 503 });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const translationId = /^\/translations\/([a-f0-9]{32})$/.exec(url.pathname)?.[1];
    if (translationId && (request.method === 'GET' || request.method === 'HEAD')) {
      return serveTranslation(translationId, env.DB, request.method === 'HEAD');
    }

    if (url.pathname === '/webhook') {
      if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
      if (!await matchesSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token'), env.TELEGRAM_WEBHOOK_SECRET)) {
        return new Response('Unauthorized', { status: 401 });
      }
      if (env.NEGENT_SHADOW_MODE === 'true') return new Response('Shadow webhook disabled', { status: 503 });
      return webhook(request, env);
    }

    if (url.pathname === '/health') {
      return new Response('negent is running');
    }

    if (url.pathname === '/run-select' || url.pathname === '/run-deliver') {
      if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
      const token = /^Bearer (\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1] ?? null;
      if (!await matchesSecret(token, env.OPERATIONS_TOKEN)) return new Response('Unauthorized', { status: 401 });
    }
    //
    // Awaited inline (NOT ctx.waitUntil): waitUntil work is capped to a small window after the
    // response is sent, which truncates the slow summarize/voice passes. Awaiting keeps the
    // invocation alive for the full run. The trade-off is that a client disconnect cancels the
    // invocation — so test with `curl` (which stays connected), not a browser tab that may
    // give up. Delivery sends text before the slow audio pass, so even a mid-run cancel can't
    // lose the summary.
    if (url.pathname === '/run-select') {
      const force = ['1', 'true', 'yes'].includes((url.searchParams.get('force') || '').toLowerCase());
      const handler = getCronHandler('30 5,6,7,8,9,10,11,12,13,14,15,16 * * *');
      if (!handler) {
        return new Response('select cron not registered', { status: 500 });
      }
      try {
        await handler(env, force);
      } catch (err) {
        console.error('run-select error:', err instanceof Error ? err.message : err);
        return new Response('select failed', { status: 500 });
      }
      return new Response(force ? 'select done (force)' : 'select done');
    }

    // Manual trigger for the deliver cron — ships ONE ready article (text, then voice reply).
    // Hit it repeatedly to drain the backlog. `?force=1` bypasses the delivery-hours gate and
    // the per-subscriber rate limit so the bot can be exercised at night during development.
    // Awaited inline for the same reason as run-select — test with `curl`, not a browser tab.
    if (url.pathname === '/run-deliver') {
      const force = ['1', 'true', 'yes'].includes((url.searchParams.get('force') || '').toLowerCase());
      const handler = getCronHandler('5-59/10 * * * *');
      if (!handler) {
        return new Response('deliver cron not registered', { status: 500 });
      }
      try {
        const sent = await handler(env, force);
        return new Response(sent === true ? 'delivered one' : 'nothing to deliver');
      } catch (err) {
        console.error('run-deliver error:', err instanceof Error ? err.message : err);
        return new Response('deliver failed', { status: 500 });
      }
    }

    return new Response('Not Found', { status: 404 });
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    console.log(`cron triggered: "${event.cron}"`);
    const handler = getCronHandler(event.cron);
    if (!handler) {
      console.warn(`unknown cron expression: "${event.cron}"`);
      return;
    }
    await handler(env, false, event.scheduledTime);
  },
};
