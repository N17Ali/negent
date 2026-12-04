# Negent implementation plan

## Coding handoff

Implement only the work package selected for the coding session. A and C can ship independently. B1 establishes the audit trail, B2 changes overnight processing, and D depends on B2 and durable story snapshots. Land additive D1 migrations before deploying code that reads the new fields. Update `schema.sql` for fresh installations. Keep production migrations, source activation, and deployment out of local verification unless explicitly requested.

Work from the current source and `AGENTS.md`. Use Bun and the committed lockfile. Preserve the existing webhook authentication, manual force routes, daytime delivery window, subscriber rate limits, and text-first delivery behavior for regular stories. Keep the Worker dependency-free at runtime where practical. Run `bun run test`, the installed TypeScript compiler with `--noEmit`, and `git diff --check`. Compare failures with the baseline before attributing them to the patch. Use fixtures or stubbed provider calls in automated tests.

### A · Source catalogue and rollout

1. Use the watchlist below to locate each project's official feed. Check the HTTP response and run representative entries through `src/services/rss.ts` and `src/utils/filter.ts`. Check that release entries point to the original announcement and record why any feed was deferred.
2. Add verified feeds through `seed.sql` or an explicit source-data migration. Make seeding idempotent and preserve operator-controlled activation and fetch timestamps. Start with a cross-ecosystem cohort, then activate further batches once fetch lag is acceptable.
3. Use `src/cron/fetch.ts` and the source rotation queries in `src/db.ts` to measure time since each feed's last successful fetch. If the single-feed rotation becomes too slow, design due-time scheduling with a per-run fetch cap and fairness for slow or failing feeds before enabling the whole catalogue.
4. Accept when samples from several ecosystems enter D1 with correct source, URL, title and description, repeated fetches avoid duplicate URL rows, and existing feeds still receive turns. Keep followed-project direct delivery as a separate optional change.

### B1 · Selection and delivery audit

1. Add a compact, separately retained D1 audit record keyed by article identity and observation time. Capture source, canonical URL or URL hash, pipeline stage, disposition, and a reason only when known. Retain at least seven days and keep the audit independent of the 24-hour article cleanup. Capture filtered items before they disappear from the fetch pipeline, subject to a bounded write budget.
2. Instrument `src/cron/fetch.ts`, `src/cron/select.ts`, and `src/cron/deliver.ts`. Distinguish fetch failures, keyword filtering, carryover, skips, summarization failures, successful text delivery, and audio failures. Expose `/missed <url>` and recent feed or voice failures through the existing admin command checks in `src/bot/`.
3. Accept when a filtered URL, a skipped URL and a delivered URL produce distinct explanations, and historical audit records survive article cleanup. Report incomplete evidence for URLs absent from the audit.

### B2 · Overnight selection and Persian preparation

1. In `src/cron/select.ts`, separate eligibility to select and summarize from the rule controlling Telegram delivery in `src/cron/deliver.ts`. Add a bounded overnight schedule initially spaced two or three hours apart. Update registrations in `src/utils/cronRegistry.ts` callers and `wrangler.toml` together. Preserve manual forced runs and explicitly test UTC-to-Tehran boundaries.
2. Use existing selected, processing and done states. Review the current lock, retry and cleanup queries in `src/db.ts` so interrupted or failed work can resume and queued overnight picks survive until morning. Use the existing selector carryover behavior and include recent queued stories in the dedup context.
3. Keep model work within a measured overnight budget and skip empty batches. Retain each picked story's selection timestamp and summary through the bulletin window. Starting at 09:00, let existing delivery ticks drain eligible individual stories.
4. Accept when a multi-batch night processes incoming articles, a failed summary can be retried, a duplicate from another feed is suppressed, and overnight automation sends no Telegram messages. Confirm the morning queue still drains at the existing rate.

### C · On-demand complete Persian translation

1. Add `/translate <url>` through `src/bot/commands.ts` and `src/bot/handlers.ts`. Route the «ترجمه کامل» article button through the same job. Extend `src/index.ts` update parsing for callbacks and acknowledge them promptly. Store queued work durably so long translations can finish across invocations.
2. In `src/services/extract.ts`, add a structured extraction path for the full article. Keep the existing length-limited summary extractor behavior. For user-supplied URLs, allow public HTTP(S) sources only, validate redirects, and enforce fetch time and size bounds. Explicitly report missing or partial content.
3. Translate complete sections with Gemma 4 31B as the first candidate. Preserve the original ordering, code, figures and captions, tables, links, numbers, and benchmark conditions. Store progress and finished output in D1 keyed by canonical URL and source version when available. Concurrent requests should share work.
4. Render escaped right-to-left HTML and send it as a Telegram document through `src/services/telegram.ts`. Keep extraction, translation, and document rendering separate from `full_fa` and the audio path.
5. Accept when an article absent from D1 can be translated with `/translate`, an article button reuses the same cache, and code blocks and technical caveats survive a representative Laravel post.

### D · Morning Persian radio bulletin

1. Define a stable edition key based on the Tehran date and a fixed 24-hour editorial window. Decide the production cutoff and treatment of stories selected between that cutoff and 09:00. Snapshot qualifying stories from D1, including stories already delivered individually, before cleanup. Deduplicate alternate coverage and record story IDs included in the edition.
2. Use Gemini 4 Hydrogen (`gemini-4-hydrogen`) for the Persian script. Prefer one script-generation call per edition. Start with low thinking effort and budget retries against the reported 5 RPM, 250K input TPM, and 20 RPD. Persist the finished script so a synthesis or delivery retry can reuse it.
3. Use a newsreader-style intro, lead stories, grouped updates, and brief transitions. Cover all selected stories in the edition and give the strongest articles longer analysis segments. Give Hydrogen relevant passages from the original sources for those segments. Explain why the story matters, how the technology works, and its constraints or trade-offs. Attribute benchmark claims and distinguish reported facts from the presenter's analysis.
4. Use Gemini 4 Live for narration. Prepare the script and synthesize ahead of the 05:30 UTC send tick. Aim for 15 minutes or more when the story slate supports it. Measure the assembled audio duration and let light news days run shorter. Use a separate bulletin length budget and resumable chunks. Validate storage, assembly, Worker CPU and memory, and Telegram's supported voice-note format before choosing an encoder or storage binding.
5. Persist edition preparation and per-recipient delivery states. Send one voice note with no text or caption at 09:00 Tehran for eligible recipients. Retry known failures with the original audio, skip confirmed deliveries, and record ambiguous Telegram outcomes for a deliberate retry policy. Keep individual delivery independent. Decide opt-in defaults and late-delivery behavior before rollout.
6. Accept with a 15-minute-or-longer audio audition on a representative story slate and a scheduled replay. Check Persian pronunciation across chunks, source fidelity in the analysis segments, the Tehran send time, story coverage, one voice message per recipient, retry behavior, and individual article delivery.

## Overnight audit · December 3, 2026

Production D1 retained 53 articles fetched between 21:00 on December 2 and 09:00 on December 3, Tehran time. Of those, 51 were marked skipped and two were processed at 09:00 and delivered at 09:05 and 09:15. The delivered stories covered Gemini 4 Live and Fortnite on Linux. Negent fetched articles overnight and processed at least part of the backlog at opening. D1 has no skip timestamp or rejection reason, and fetch filtering can exclude articles before insertion. The historical Workers Observability query returned HTTP 403, so overnight invocation outcomes and feed failures remain unverified.

The fetch job runs every ten minutes. Selection and ordinary delivery pause overnight. The first selection run considers up to 150 newest raw articles and can choose up to three. Candidates the selector buckets get another chance, while other considered candidates are marked skipped. Busy nights can concentrate too many candidates into one batch. Article cleanup after 24 hours prevents retrospective weekly audits.

## Choices for the next release

| Option | Scope | What success looks like |
|---|---|---|
| A. Broaden sources | Medium | Major language and framework releases and independent engineering write-ups reach the selector. |
| B. Diagnose overnight coverage | Small to medium | Explain which stories were filtered, skipped, carried forward, or failed delivery. |
| C. On-demand full Persian reading | Medium | A URL or button returns a complete Persian document. |
| D. 09:00 Persian radio bulletin | Larger | One voice-only bulletin arrives at 09:00 Tehran every day. |

### A. Broaden sources

Build a broad source catalogue from official engineering blogs, project news feeds, and release announcements. Use RSS or Atom where the project publishes it. For projects without a suitable editorial feed, verify the official release feed or changelog and filter for milestones. This is a rollout watchlist. Feed endpoints and parser compatibility need verification before activation.

| Ecosystem | Candidate official sources |
|---|---|
| Languages and runtimes | TC39 and V8 for JavaScript, TypeScript, Node.js, Deno, Bun, Python, Go, Rust, Zig, PHP, Ruby, Java and OpenJDK, Kotlin, Scala, .NET and C#, Swift, Dart, C++, Clojure, Elixir, Erlang/OTP, Haskell, OCaml, Julia, and Lua |
| Web UI and full-stack JavaScript | React, Next.js, Vue, Nuxt, Angular, Svelte, SvelteKit, Astro, React Router and Remix, Solid, Qwik, and Lit |
| Server-side JavaScript and TypeScript | Express, Fastify, NestJS, Hono, AdonisJS, and tRPC |
| Python web and data | Django, Flask, FastAPI, Starlette, and Pydantic |
| PHP, Ruby, and Elixir | Laravel's [official RSS](https://laravel.com/feed) for PHP, Rust, and Go announcements, plus Symfony, WordPress, Ruby on Rails, and Phoenix |
| JVM and .NET frameworks | Spring, Quarkus, Micronaut, Ktor, ASP.NET Core, and Blazor |
| Go and Rust frameworks | Gin, Echo, Fiber, Chi, Axum and Tokio, Actix Web, Rocket, and Tauri |
| Mobile, desktop, and build tools | Flutter, React Native, Expo, Android Developers and Jetpack Compose, Apple Developer and SwiftUI, Electron, Qt, Vite, Webpack, Turbopack, Rollup, Rspack, esbuild, and Bazel |
| Engineering and independent discovery | Cloudflare Blog, Netflix TechBlog, Google Gemini announcements, Lobsters, Changelog News, matklad, and Julia Evans |

- Prioritize major launches, betas and stable releases, breaking changes, runtime and compiler improvements, and first-party benchmark or design write-ups. Deduplicate announcements against repository tags and community coverage. Track followed projects for optional direct delivery of especially relevant launches.
- Use the articles that appealed to the reader as editorial examples. Favor independent technical analysis, practical experiments, and engineering stories that explain what changed, why it matters, and the constraints involved.
- Roll sources out by ecosystem and check that entries survive the keyword filter and reach the selector. Keep the gaming feeds during the trial. At one source per ten-minute tick, 30 feeds would take about five hours to rotate, so measure fetch lag and plan per-source polling priorities before enabling the whole catalogue.

### B. Diagnose overnight coverage

- Record compact candidate history for at least seven days, independent of article cleanup. Capture source, fetch time, selector disposition, short reason when available, and delivery outcome. Add an admin `/missed <url>` lookup and expose last feed success and voice errors in `/status`.
- Preferred trial: keep fetching overnight and run selection plus Persian summarization in smaller batches before 09:00. Queue successful results in D1 and keep individual Telegram delivery quiet until morning. This spreads the overnight backlog across several decisions and gives the bulletin time to prepare. Full article translation remains on demand.
- Start with a two- or three-hour overnight cadence and a final pass early enough to build the bulletin. Skip model calls when the queue is empty, budget overnight calls alongside daytime traffic, and use the existing Gemma fallback for rate limits. Retry failed summaries and retain unfinished and selected records through morning delivery.
- Preserve carryover and deduplicate against recent queued as well as delivered stories. Review the overnight picks together before finalizing the bulletin so one event gets one segment. Keep morning individual delivery paced and track queued, processed, skipped, retried, and delivered counts to compare with the current opening batch.
- Keep current cross-source deduplication. Replaying a batch should count alternate coverage as delivered when the same story reached the reader. Feed descriptions and source names already reach the selector. Use concrete preference examples such as the Circleback search migration and first-party framework releases only if replay reveals a ranking gap.

### C. On-demand full Persian reading

- Add `/translate <url>` for any supported public article and a «ترجمه کامل» button for delivered articles. Fetch the complete article, translate by section, and send a right-to-left HTML document with the source link.
- Preserve headings, code, tables, figures and captions, benchmark conditions, and technical terminology. Report extraction failures explicitly. Cache by canonical article URL and keep full translations separate from the capped `full_fa` narration field.
- Start the comparison with Gemma 4 31B. Compare factual preservation and Persian readability on the Laravel launch posts and Cloudflare's post-quantum article.

### D. 09:00 Persian radio bulletin

- Send one Persian Telegram voice note at **09:00 Asia/Tehran (05:30 UTC)**. Aim for **15 minutes or longer** when there is enough material. Cover the interesting stories selected in the preceding 24 hours, including stories already sent individually, with deeper analysis of the strongest articles.
- Record selection time and preserve bulletin inputs beyond the 24-hour cleanup boundary. Pin each edition to a fixed cutoff and deduplicate by story. To include overnight stories in the 09:00 edition, move their selection and summarization ahead of the bulletin deadline. The current first run starts at 09:00 and cannot feed an audio file already due at that time.
- Prepare the script with Gemini 4 Hydrogen and narrate it with Gemini 4 Live ahead of delivery. Generate in resumable chunks and assemble one Telegram-compatible voice note. Validate output format, runtime limits, and Persian pronunciation on a long test. The current per-story audio path caps narration at 1,500 characters.
- Persist edition and per-recipient delivery state so retries can reuse the audio and avoid duplicate messages where delivery is confirmed. Decide opt-in defaults, cutoff lead time, and whether subscribers can choose the bulletin instead of individual voice replies.

## Other options discussed

- **Model routing** · Keep Gemini 3.5 Flash-Lite → Gemma 4 31B as the baseline.
