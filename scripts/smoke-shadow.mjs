import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const temporaryDirectory = resolve(tmpdir());
const state = await mkdtemp(join(temporaryDirectory, 'negent-shadow-'));
const token = 'shadow-fixture';
let runtime;
try {
  const config = await Bun.file('wrangler.toml').text();
  const database = config.match(/^database_id = "([^"]+)"$/m)?.[1];
  const compatibilityDate = config.match(/^compatibility_date = "([^"]+)"$/m)?.[1];
  if (!database || !compatibilityDate) throw new Error('D1 binding or compatibility date missing from wrangler.toml');

  const schema = Bun.spawnSync([
    'bun', 'run', 'wrangler', 'd1', 'execute', 'negent-db', '--local',
    '--persist-to', state, '--file=schema.sql', '--yes',
  ], {
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(state, 'wrangler.log') },
    stderr: 'pipe',
  });
  if (schema.exitCode !== 0) throw new Error(schema.stderr.toString() || 'Local schema application failed');

  const bundle = await Bun.build({ entrypoints: ['src/index.ts'], format: 'esm', target: 'browser' });
  if (!bundle.success) throw new AggregateError(bundle.logs, 'Worker bundle failed');
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: await bundle.outputs[0].text(),
    compatibilityDate,
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    d1Databases: { DB: database },
    resourcePersistencePath: join(state, 'v3'),
    bindings: { NEGENT_SHADOW_MODE: 'true', EDITORIAL_V2: 'true', BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: 'webhook-fixture', OPERATIONS_TOKEN: 'operations-fixture', GEMINI_API_KEY: 'offline-fixture' },
  }));

  const runtimeUrl = await runtime.ready;
  for (const [path, status, expected, method, headers] of [
    ['/health', 200, 'negent is running'],
    ['/webhook', 503, 'Shadow webhook disabled', 'POST', { 'X-Telegram-Bot-Api-Secret-Token': 'webhook-fixture' }],
    ['/run-select?force=1', 200, 'select done (force)', 'POST', { Authorization: 'Bearer operations-fixture' }],
    ['/run-deliver?force=1', 200, 'nothing to deliver', 'POST', { Authorization: 'Bearer operations-fixture' }],
  ]) {
    const response = await fetch(new URL(path, runtimeUrl), { method, headers, signal: AbortSignal.timeout(10_000) });
    const body = await response.text();
    if (response.status !== status || body !== expected) throw new Error(`Smoke check returned ${response.status}: ${body}`);
  }
  console.log('Local Worker/D1 shadow smoke passed. Telegram and Gemini were not contacted.');
} finally {
  await runtime?.dispose();
  if (dirname(resolve(state)) === temporaryDirectory) await rm(state, { recursive: true, force: true });
}
