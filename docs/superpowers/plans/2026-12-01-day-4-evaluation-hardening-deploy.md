# Day 4: Evaluation, Hardening, Deployment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Switch the bot to Gemini, add the evaluation script, alerts and message-text retention, harden failure cases, and make the app deployable and ready for Meta App Review (Messenger).

**Architecture:** No new service or runtime dependency. Gemini replaces both LLM providers inside `src/llm/client.ts`; alerts are one small module passed through the existing deps objects; retention is one query on a timer; the evaluation logic is a testable library under `scripts/`.

**Tech Stack:** Node 22, TypeScript, Fastify, pg, zod, pino, vitest, Docker Compose, Caddy.

**Spec:** `docs/superpowers/specs/2026-12-01-day-4-design.md` (on top of `stora_chatbot_5_day_plan.md` sections 8, 11, 12)

## Global Constraints

- No new runtime dependencies. One service, one database.
- Secrets only in env vars: never in code, logs, tests, fixtures, alerts or commits. Fictional data in tests and examples.
- Never invent a `TODO(team)` value (FAQ, evaluation questions, order API, order regex, status mapping).
- Phone and order numbers never reach the LLM. Never log or alert full phone or order numbers or message text.
- Gemini free tier for now (testing, fictional data); paid before real customers.
- Instagram is out of scope: do not remove its code, do not set it up.
- Check the official docs before every Meta/Bitrix24 claim or call shape.
- Every outbound call has a timeout.
- Gemini request shape (docs read 2026-12-01): `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`, header `x-goog-api-key`; body `systemInstruction.parts[].text`, `contents[]` `{role:'user'|'model', parts:[{text}]}`, `generationConfig.{maxOutputTokens, thinkingConfig.thinkingLevel (lowercase), responseFormat.text:{mimeType:'APPLICATION_JSON', schema}}` (schema types lowercase). Response `candidates[0].content.parts[].text` (skip `thought:true`), `candidates[0].finishReason`, `promptFeedback.blockReason`, `usageMetadata.{promptTokenCount, candidatesTokenCount, thoughtsTokenCount}`.
- Database tests run against a throwaway Postgres, and must run (not skip) before a task is called done:
  `docker run --rm -d --name stora-test-pg -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=test postgres:16-alpine`, then `TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres npm test`.
- Each task ends with `npm run typecheck` clean, tests passing, and a commit.

## Review Focus

1. A blank line copied from `.env.example` (`RETENTION_DAYS=`, `ALERT_WEBHOOK_URL=`, `LLM_THINKING_LEVEL=`) must mean "use the default". `RETENTION_DAYS=` must never become 0 and erase all text. (Tasks 1, 3, 4)
2. Rate-limited or failed calls during evaluation must be reported as errors, never counted as correct handoffs. (Task 6)
3. `LLM_MODEL=gemini-3.8-flash` with thinking `minimal` must fail at startup with a clear message, not hand off every chat. (Task 1)
4. An alert endpoint that is down or hangs must not slow or break message processing. (Task 3)
5. Meta batching two customer messages in one POST: the second AI call sees the first exchange, not itself twice, with alternating roles. (Tasks 1, 2)

---

### Task 1: Gemini client and config

**Files:**
- Modify: `src/llm/client.ts` (rewrite providers), `src/llm/answer.ts` (meta), `src/config.ts`, `src/index.ts` (warning text), `.env.example`
- Test: `test/llm.test.ts` (replace the `createLlmClient` block), `test/config.test.ts`

**Interfaces:**
- Produces:
  - `Config`: removes `LLM_PROVIDER`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`; adds `GEMINI_API_KEY?: string`, `LLM_THINKING_LEVEL: 'minimal'|'low'|'medium'|'high'` (default `minimal`); `LLM_MAX_TOKENS` default `1024`.
  - `type LlmConfig = Pick<Config,'GEMINI_API_KEY'|'LLM_MODEL'|'LLM_THINKING_LEVEL'|'LLM_TIMEOUT_MS'|'LLM_MAX_TOKENS'>`
  - `createLlmClient(cfg: LlmConfig, fetchImpl?: typeof fetch): LlmClient | null` (null unless key and model are set)
  - `LlmResult` adds `thoughtTokens?: number; finishReason?: string`
  - `class LlmHttpError extends Error { readonly status: number }` (message `LLM request failed (<status>)`, no response body)

- [ ] **Step 1: Write failing tests.** In `test/llm.test.ts`, `base = { GEMINI_API_KEY:'k', LLM_MODEL:'test-model', LLM_THINKING_LEVEL:'minimal', LLM_TIMEOUT_MS:1000, LLM_MAX_TOKENS:1024 }`:
  - `returns null without a key or a model`
  - `sends the generateContent request`: URL is `.../v1beta/models/test-model:generateContent`; header `x-goog-api-key: k`; URL does not contain `k=`; body equals the Global Constraints shape with `maxOutputTokens:1024`, `thinkingLevel:'minimal'`, schema `{type:'object', properties:{reply:{type:'string'}, needs_human:{type:'boolean'}}, required:['reply','needs_human']}`
  - `maps text and usage, skipping thought parts`: `thoughtsTokenCount:6` → `thoughtTokens:6`
  - `merges consecutive turns and starts with user`: input `[assistant a, user b, user c, assistant d, assistant e, user f]` → contents `[user "b\nc", model "d\ne", user "f"]`
  - `returns empty text for any finish reason but STOP`: `MAX_TOKENS` with partial valid JSON → `text:''`, `finishReason:'MAX_TOKENS'`, tokens kept
  - `returns empty text for a blocked prompt`: `{promptFeedback:{blockReason:'SAFETY'}}` → `text:''`, `finishReason:'BLOCKED:SAFETY'`
  - `throws LlmHttpError with the status on 429`
  - `askAi` meta includes `thoughtTokens` and `finishReason`
  - config: defaults `LLM_MAX_TOKENS 1024`, `LLM_THINKING_LEVEL 'minimal'`; `LLM_THINKING_LEVEL: ''` → `'minimal'`; `{LLM_MODEL:'gemini-3.8-flash'}` throws `/LLM_THINKING_LEVEL/`; same with `LLM_THINKING_LEVEL:'low'` loads. Replace the `LLM_PROVIDER` assertions.
- [ ] **Step 2:** `npx vitest run test/llm.test.ts test/config.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Replace `anthropic()`/`openai()` with one `gemini()`; export a pure `toContents(messages)` for the turn merging. In `config.ts` add a `superRefine`: `minimal` is rejected for models matching `/^gemini-(3\.8-flash|4-)/`, issue path `LLM_THINKING_LEVEL`. Update `.env.example` and the "AI step disabled" warning (`set GEMINI_API_KEY and LLM_MODEL`).
- [ ] **Step 4:** Same command → PASS. `grep -rniE 'anthropic|openai|LLM_PROVIDER' src test scripts .env.example` → no matches.
- [ ] **Step 5:** Commit `feat: Gemini replaces Anthropic and OpenAI clients`.

---

### Task 2: Deferred Day 3 fixes

**Files:**
- Modify: `src/db/queries.ts`, `src/core/pipeline.ts`, `src/core/agent-reply.ts`
- Test: `test/pipeline.int.test.ts`, `test/agent-reply.int.test.ts`

**Interfaces:**
- Produces: `recentMessages(pool, conversationId, limit, opts?: { beforeInbound?: string }): Promise<HistoryRow[]>` (excludes inbound rows with `id >= beforeInbound`; outbound rows are kept whatever their id)
- Produces: `claimStaleAgentRow(pool, externalMessageId, olderThanSeconds = 60): Promise<string | null>`

- [ ] **Step 1: Write failing tests.**
  - pipeline: `batched messages: each AI call sees earlier turns and its own message once`. Insert `q1` and `q2` as `received`, then process both in order with a fake LLM that records messages. Call 1 contents are `['q1']`; call 2 are `['q1', <reply 1>, 'q2']`.
  - agent reply: `a reply stuck in received for over 60 s is delivered on redelivery` (backdate `created_at` by 2 minutes) → one send, status `sent`; `a fresh received row is still a duplicate` → no send; `two simultaneous redeliveries send once`.
- [ ] **Step 2:** Run the two files with `TEST_DATABASE_URL` → the new tests FAIL.
- [ ] **Step 3: Implement.** Pipeline passes `beforeInbound: i.messageId` and drops the `.slice(0, -1)`, asking for 6 rows. The claim is one atomic `UPDATE messages SET created_at=now() WHERE external_message_id=$1 AND sender='agent' AND status='received' AND created_at < now() - interval RETURNING id`; `handleAgentMessage` uses it when the insert returns null. Comment: delivery is at-least-once (a crash between the Meta send and the status update resends).
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5:** Commit `fix: batched-message history; recover agent replies stuck in received`.

---

### Task 3: Alerts and health check

**Files:**
- Create: `src/core/alerts.ts`, `test/alerts.test.ts`
- Modify: `src/config.ts`, `.env.example`, `src/core/pipeline.ts`, `src/core/agent-reply.ts`, `src/server.ts`, `src/index.ts`, `src/db/index.ts`
- Test: `test/health.test.ts`, `test/config.test.ts`, existing int tests

**Interfaces:**
- Produces: `type AlertKind = 'processing_failed'|'webhook_error'|'bitrix_refresh_failed'|'order_service_down'|'agent_delivery_failed'`; `type Alerter = (kind: AlertKind) => void`; `createAlerter(o: { url?: string; log: Logger; fetchImpl?: typeof fetch; now?: () => number; cooldownMs?: number; timeoutMs?: number }): Alerter`
- Produces: `PipelineDeps.alert?: Alerter`, `AgentReplyDeps.alert?: Alerter`; `Config.ALERT_WEBHOOK_URL?: string`

- [ ] **Step 1: Write failing tests.**
  - alerts: `posts {"text": "[stora-chatbot] …"}` with a signal; `no url: no request, logs a warning`; `one alert per kind per 15 minutes`, a different kind still sends; `returns immediately when fetch hangs`; `a rejected or non-2xx send never throws, clears the cooldown, and does not log the URL`.
  - health: `buildServer` with a fake pool → `GET /health` 200 `{ok:true}`; rejecting query → 503 `{ok:false}`; never-resolving query → 503 within 3 s. A webhook POST whose DB call throws → 500, body `error`, alert `webhook_error`; a 4xx (bad signature) raises no alert.
  - config: `ALERT_WEBHOOK_URL: ''` → undefined; `'not a url'` throws.
  - int: failing Bitrix handoff → `processing_failed`; order service down → `order_service_down`; expired and failed agent replies → `agent_delivery_failed`.
- [ ] **Step 2:** `npx vitest run test/alerts.test.ts test/health.test.ts test/config.test.ts` → FAIL.
- [ ] **Step 3: Implement.** The alerter takes only a kind, with one fixed sentence per kind, so no customer data can leak. Defaults: cooldown `15 * 60_000`, timeout `5000`. Wire: the catch blocks above; `app.setErrorHandler` (alert only for status >= 500); `createBitrixClient`'s `onRefreshFailure`; in `index.ts` the idle-sweep and agent-message catches raise `processing_failed`. `createPool` sets `connectionTimeoutMillis: 5000`; `index.ts` adds `pool.on('error', …)` (log + alert) so a database restart does not crash the process. `/health` runs `SELECT 1` raced against 3 s.
- [ ] **Step 4:** Full test run with `TEST_DATABASE_URL` → PASS.
- [ ] **Step 5:** Commit `feat: error alerts to ALERT_WEBHOOK_URL; database health check`.

---

### Task 4: Message-text retention

**Files:**
- Modify: `src/db/queries.ts`, `src/config.ts`, `src/index.ts`, `.env.example`, the design doc (section 4 wording)
- Test: `test/retention.int.test.ts`, `test/config.test.ts`

**Interfaces:**
- Produces: `deleteOldMessageText(pool, days: number): Promise<number>`; `Config.RETENTION_DAYS: number` (default 90, positive integer, blank → 90)

- [ ] **Step 1: Write failing tests.** Rows backdated 91 and 89 days: only the 91-day text becomes NULL and the row, `route`, `status` and `meta_json` survive; a 91-day inbound `received` row keeps its text; a 91-day agent `received` row is cleared; a second run returns 0. Config: unset and `''` → 90; `'0'` and `'-1'` throw.
- [ ] **Step 2:** Run both files with `TEST_DATABASE_URL` → FAIL.
- [ ] **Step 3: Implement.** `UPDATE messages SET text=NULL WHERE text IS NOT NULL AND NOT (status='received' AND direction='in') AND created_at < now() - ($1 * interval '1 day')`. `index.ts` runs it after startup recovery and every 24 h (`unref`), logs the count, and on error logs and alerts `processing_failed`. Design doc section 4: "Unprocessed inbound rows are skipped."
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5:** Commit `feat: daily deletion of message text past the retention period`.

---

### Task 5: Failure-case tests at the HTTP routes

**Files:**
- Create: `test/server.int.test.ts`
- Modify: only if a test exposes a bug

**Interfaces:**
- Consumes: `buildServer(deps)`, `createKeyedQueue`, `createLlmClient`, `withTimeoutAndRetry`, `Alerter`

- [ ] **Step 1: Write the tests** with `app.inject`, real Postgres, fake Meta/Bitrix, fictional payloads:
  - `unsigned and wrongly signed Meta posts get 401 and store nothing`
  - `the same signed delivery twice gets 200 twice, one stored message, one reply`
  - `a Bitrix event with a wrong application_token gets 403 and sends nothing`
  - `a hanging Order API: ORDER_SERVICE_DOWN, handoff, alert`
  - `invalid Gemini output hands off and the raw text is never sent` (real client, fake fetch returning `finishReason:'STOP'` text `not json`; also a `MAX_TOKENS` response)
  - `a Gemini 429 hands off`
- [ ] **Step 2:** Run with `TEST_DATABASE_URL`. These cover existing behaviour, so PASS is expected; to prove they bite, temporarily break signature verification and see test 1 FAIL, then revert. Any other failure is a real bug: debug it before changing the test.
- [ ] **Step 3:** Commit `test: HTTP failure cases (signatures, duplicates, timeouts, bad model output)`.

---

### Task 6: Evaluation script

**Files:**
- Create: `scripts/eval-lib.ts`, `scripts/eval-llm.ts`, `eval/questions.example.jsonl` (5 fictional lines), `test/eval.test.ts`
- Modify: `package.json` (`"eval": "tsx --env-file=.env scripts/eval-llm.ts"`), `.gitignore` (`eval/report-*.md`)

**Interfaces:**
- Consumes: `askAi`, `createLlmClient`, `LlmHttpError`, `matchesHandoffKeyword`, `detectIdentifiers`
- Produces:
  - `type Question = { question: string; expected: 'answer'|'handoff' }`
  - `parseQuestions(jsonl: string): Question[]`
  - `MODELS`: `gemini-3.5-flash-lite` (`minimal`, $0.30 / $2.50 per 1M) and `gemini-3.8-flash` (`low`, $0.75 / $3.75 before 2027-01-01, $1.50 / $7.50 from then); `priceFor(model: string, date: Date): { input: number; output: number }`
  - `withRetry(llm: LlmClient, sleep: (ms:number)=>Promise<void>, waitsMs = [15_000, 30_000, 60_000]): LlmClient`
  - `runModel(llm, faq, questions, o: { delayMs: number; sleep; orderRegex?: RegExp }): Promise<Row[]>`, `Row = Question & { actual: 'answer'|'handoff'|'error'; reply?: string; note: 'keyword'|'lookup'|''; latencyMs?; inputTokens?; outputTokens?; thoughtTokens? }`
  - `summarize(rows, price)`: `{ total, scored, errors, accuracy, wrongAnswers, wrongHandoffs, medianLatencyMs, p95LatencyMs, costPer1000Usd }`
  - `renderReport(results: { model: string; rows: Row[] }[], date: Date): string`

- [ ] **Step 1: Write failing tests.**
  - `parseQuestions` skips blank lines, accepts a BOM, throws naming the line number for bad JSON, a missing question or another `expected`.
  - `priceFor('gemini-3.8-flash', …)` on 2026-12-31 and 2027-01-01.
  - `withRetry` retries 429 and 503, not 400; gives up after the last wait.
  - `runModel`: a client that always fails → every row `error`; `summarize` gives `scored: 0`, `accuracy: null`, `errors: n`.
  - `runModel`: needs_human → `handoff` (reply not kept); invalid output → `handoff`; keyword and phone-number questions are flagged in `note`; the model never receives the phone number.
  - `summarize`: expected handoff answered → `wrongAnswers`; cost for 1000 input, 100 output, 100 thought tokens at $0.30/$2.50 is `0.80` per 1000 messages.
  - `renderReport`: lists every answer with an empty `Verdict` column; pipes and newlines in text do not break the table.
- [ ] **Step 2:** `npx vitest run test/eval.test.ts` → FAIL.
- [ ] **Step 3: Implement.** The CLI reads only `GEMINI_API_KEY`, `FAQ_PATH`, `ORDER_NUMBER_REGEX` (not `loadConfig`); flags `--questions` (default `eval/questions.jsonl`), `--faq`, `--out` (default `eval/report-YYYY-MM-DD.md`), `--delay-ms` (default `6000`); timeout 30000, max tokens 1024. A missing key, FAQ or questions file prints which one and exits 1. The report states the price date and that costs are paid-tier prices.
- [ ] **Step 4:** Test → PASS. `npx tsx scripts/eval-llm.ts` with no key → exit 1 with the message.
- [ ] **Step 5:** Commit `feat: Gemini evaluation script`.

---

### Task 7: Deployment

**Files:**
- Create: `content/.gitkeep`, `.dockerignore` (`node_modules`, `dist`, `.env`, `.git`), `docs/deploy.md`
- Modify: `docker-compose.yml`, `Dockerfile`, `tsconfig.build.json`, `.env.example`

- [ ] **Step 1:** Reproduce the build failure: `git clone . <scratchpad>/clone && docker build <scratchpad>/clone` → fails on `COPY content`.
- [ ] **Step 2: Fix.** Compose: `app` mounts `./content:/app/content:ro` and gets a `wget` healthcheck on `/health`; `caddy` gets `environment: PUBLIC_HOST: ${PUBLIC_HOST:-localhost}`. Dockerfile copies `scripts`; build config includes `["src","scripts"]`. `.env.example` documents `PUBLIC_HOST` and `POSTGRES_PASSWORD` (URL-safe, e.g. `openssl rand -hex 24`).
- [ ] **Step 3: Write `docs/deploy.md`:** VPS requirements, DNS, firewall (80/443), `.env`, `docker compose up -d --build`, health check, Bitrix24 install and `docker compose exec app node dist/scripts/bitrix-setup.js`, Meta webhook URL, FAQ update (edit, then `docker compose restart app`), logs, update and rollback, database backup command, external uptime monitor on `/health` (required), and go-live requirements (paid Gemini tier, Meta approval, real Order API).
- [ ] **Step 4: Verify** in a fresh scratchpad clone of the branch with a fake `.env` (never the real one) and its own compose project name: `docker compose up -d --build` → `curl -k https://localhost/health` returns `{"ok":true}`; `docker compose exec app node dist/scripts/bitrix-setup.js` fails with `not installed` (proves the script runs); `PUBLIC_HOST=bot.example.com docker compose config` shows it on `caddy`. Then `docker compose down -v`.
- [ ] **Step 5:** Commit `fix: deployable compose setup; deployment guide`.

---

### Task 8: App Review document and Day 4 report

**Files:**
- Create: `docs/app-review.md`
- Modify: `stora_chatbot_5_day_plan.md` (Day 4 checkboxes, progress log)

- [ ] **Step 1:** Read the current official Meta docs on App Review for `pages_messaging` and the Human Agent feature (note any other permission the Messenger setup needs). Record source URLs; mark what could not be read as unverified.
- [ ] **Step 2: Write `docs/app-review.md`:** use-case description per permission, reviewer test steps (greeting, FAQ question, fictional order lookup, `ажилтан` handoff, agent reply), screencast checklist, privacy policy URL and data-deletion notes, and a pre-submission checklist (deployed server, FAQ, Business Verification, reply within 30 seconds). Messenger only.
- [ ] **Step 3:** Final verification: `npm run typecheck && npm run build`, full test run with `TEST_DATABASE_URL` (0 skipped), `docker build .`; `git diff main --stat`.
- [ ] **Step 4:** Update the plan file: check only what was done (VPS deploy stays unchecked) and add the Day 4 report in the section 14 format.
- [ ] **Step 5:** Commit `docs: App Review guide and Day 4 report`.
