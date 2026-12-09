import { expect, it, vi } from 'vitest';
import worker from './index';
import { deliverCron } from './cron/deliver';
import type { Env } from './types';

it('blocks live webhook and article delivery in a shadow environment', async () => {
  const prepare = vi.fn();
  const env = { DB: { prepare }, BOT_TOKEN: 'fixture', TELEGRAM_WEBHOOK_SECRET: 'webhook-secret', NEGENT_SHADOW_MODE: 'true' } as unknown as Env;
  const response = await worker.fetch(new Request('https://example.com/webhook', {
    method: 'POST', body: '{}', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'webhook-secret' },
  }), env, {} as ExecutionContext);
  expect(response.status).toBe(503);
  await expect(deliverCron(env, true)).resolves.toBe(false);
  expect(prepare).not.toHaveBeenCalled();
});

it.each([
  ['/webhook/fixture', 'POST', {}, 404],
  ['/run-select/fixture', 'POST', {}, 404],
  ['/run-deliver/fixture', 'POST', {}, 404],
  ['/webhook', 'POST', { 'X-Telegram-Bot-Api-Secret-Token': 'fixture' }, 401],
  ['/webhook', 'POST', { 'X-Telegram-Bot-Api-Secret-Token': 'webhook-secret' }, 400],
  ['/run-select', 'POST', { Authorization: 'Bearer fixture' }, 401],
  ['/run-deliver', 'POST', { Authorization: 'Bearer webhook-secret' }, 401],
  ['/run-deliver', 'GET', { Authorization: 'Bearer operations-secret' }, 405],
] as const)('checks authorization for %s (%s)', async (path, method, headers, status) => {
  const env = { BOT_TOKEN: 'fixture', TELEGRAM_WEBHOOK_SECRET: 'webhook-secret', OPERATIONS_TOKEN: 'operations-secret' } as Env;
  const request = new Request(`https://example.com${path}`, { method, headers, body: method === 'POST' ? '{}' : undefined });
  expect((await worker.fetch(request, env, {} as ExecutionContext)).status).toBe(status);
});

it('denies both routes when their secrets are missing', async () => {
  const env = { BOT_TOKEN: 'fixture' } as Env;
  for (const path of ['/webhook', '/run-select']) {
    const request = new Request(`https://example.com${path}`, { method: 'POST' });
    expect((await worker.fetch(request, env, {} as ExecutionContext)).status).toBe(401);
  }
});
