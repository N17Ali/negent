# Negent

[فارسی](README.fa.md)

Negent is a Persian-language Telegram bot for AI, programming, and gaming news. It curates RSS and Atom feeds, publishes formatted Persian translations of eligible stories, and sends a morning audio bulletin. It runs on one TypeScript Cloudflare Worker with D1 as its only data store. The MP3 encoder is bundled with the Worker.

## What the bot does

- Rotates through feeds defined in [seed.sql](seed.sql), filters for relevant topics, and deduplicates URLs. Gemini ranks candidates, avoids repeat coverage, and can request a closer look at shortlisted articles.
- Builds Persian summaries and prepares eligible full translations in sections. It saves progress in D1 so jobs can resume across cron ticks. Translation preserves article structure, links, code, and supported media. Optional extraction and translation reviews can hold uncertain output for review.
- Delivers ready translations as Telegram Rich Messages and resumes multipart sends from the last confirmed part. A short Persian reading brief and a separate voice reply are available when configured and content is ready.
- Prepares the audio bulletin from high-relevance stories selected before 08:15 Tehran time. Script generation backs off on provider overload and can fall back to stored summaries. The Worker generates audio in chunks and starts sending from 09:00.
- Honors Gemini cooldowns after HTTP 429 or 503, including `Retry-After` when supplied. Confirmed publisher access denials are remembered per URL for 24 hours. Summary jobs can use the feed excerpt if the page is unavailable.

## Telegram commands

| Command | What it does |
| --- | --- |
| `/start`, `/stop` | Subscribe or unsubscribe. The first subscriber becomes an admin. |
| `/sources` | List active feeds. |
| `/translate <url>` | Request a Persian translation of an eligible article. A translation button can also be available on bot messages. |
| `/translation_notes <url>` | Show approved notes for a translation you received, in a private chat. |
| `/status`, `/missed <url>` | Show pipeline statistics or an article’s audit history. Admin only. |
| `/translation_review <url>` | Inspect editorial suggestions in a private admin chat. Use the generated approval or rejection command to record a decision. |

## Run locally

Install Bun and run:

```sh
bun install --frozen-lockfile
bun run db:local
bun run seed:local
bun run dev --test-scheduled
```

For provider calls, put `BOT_TOKEN` and `GEMINI_API_KEY` in a local `.dev.vars` file. Use a test bot for local Telegram delivery. Set `NEGENT_SHADOW_MODE=true` to exercise background work with Telegram sends and the webhook disabled.

- Check liveness at `http://localhost:8787/health`.
- Trigger one local feed poll at `http://localhost:8787/__scheduled?cron=*/10+*+*+*+*`.
- Send `POST /run-select` or `POST /run-deliver` with `Authorization: Bearer <OPERATIONS_TOKEN>`. Set this independent token in `.dev.vars` or with `bun run wrangler secret put OPERATIONS_TOKEN`. With no token configured, manual triggers are disabled. Use `?force=1` to bypass delivery hours and, for delivery, the per-subscriber hourly limit.

## Deploy and operate

1. For a new environment, run `bun run wrangler d1 create negent-db` and set the returned database ID in [wrangler.toml](wrangler.toml). Verify the target D1 database and run `bun run db:remote` and `bun run seed:remote`.
   For an existing installation, run `bun run db:remote` before deploying to create the webhook and delivery queue tables.
2. Run `bun run wrangler secret put BOT_TOKEN` and `bun run wrangler secret put GEMINI_API_KEY`.
3. Before deploying, store a separate random secret using `bun run wrangler secret put TELEGRAM_WEBHOOK_SECRET` (Telegram permits 1–256 characters from `A–Z`, `a–z`, `0–9`, `_` and `-`). Run `bun run deploy`, then register `https://<worker-host>/webhook` with Telegram’s `setWebhook` and pass the same value as `secret_token`. Include `message` and `callback_query` updates. If the bot token was previously in a URL, rotate it in BotFather and update `BOT_TOKEN`.

| Schedule in Tehran | Job |
| --- | --- |
| Every 10 minutes at :00, :10, … | Poll one feed. |
| Hourly from 09:00 through 20:00 | Select stories for daytime delivery. |
| 01:00, 04:00, 07:00, 08:00, 22:00 | Select overnight stories for the next morning bulletin. |
| Every minute | Attempt urgent-news deliveries and advance queued summaries, translations, or the morning bulletin. |
| Every 10 minutes at :05, :15, …, during 09:00–21:00 | Deliver one ready article per tick, with a rolling limit of three articles per subscriber per hour. |

Cron expressions in [wrangler.toml](wrangler.toml) use UTC and must match the registrations in [src/cron](src/cron). Use Cloudflare Workers Observability for historical logs and traces, and `bun run tail` for live logs.

[Environment settings](src/types.ts) include model quota budgets, optional QA, and release controls. Use the same quota pool name and limits for workloads sharing a provider quota. Set `AGENTIC_PUBLICATION_HOSTS` to a JSON list of exact HTTPS publisher hostnames approved for full translation. An empty list holds full translations. Omitting the variable preserves the legacy unrestricted host policy.

## Verify changes

```sh
bun run tsc --noEmit
bun run test
bun run test:extraction
bun run test:shadow
```

The extraction check uses labeled offline fixtures. The shadow smoke test uses an isolated local Worker and D1 database with dummy credentials.
