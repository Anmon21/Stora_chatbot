# Day 3: AI and the Handoff Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish the customer → bot → handoff → agent reply → return-to-bot loop: LLM answers from the FAQ, keyword handoff, working hours, 24h/7d agent-reply logic, and closing a human chat back to the bot.

**Architecture:** Extend the existing `processInbound` pipeline (`src/core/pipeline.ts`) with a keyword check and an LLM step before the Day 2 "anything else → handoff" fallthrough. LLM access is a small `LlmClient` with two providers using plain `fetch` (no SDKs). Agent replies go through a window-aware branch in the Meta sender; return-to-bot is an idle sweep plus a Bitrix24 close-event handler.

**Tech Stack:** Node 22, TypeScript, Fastify, pg, zod, vitest. Integration tests run only with `TEST_DATABASE_URL`.

**Spec:** `stora_chatbot_5_day_plan.md` (sections 6, 8, 9, 10, 12 "Day 3", 15)

## Global Constraints

- Check the official docs before every Meta/Bitrix24 call shape or event name (spec 0.1). Pin `META_GRAPH_VERSION` (already in config).
- Never invent a `TODO(team)` value; use the stated default and say so in the report (spec 0.2).
- One service, one database; no broker, Redis, vector DB (spec 0.3). No new runtime dependencies.
- Secrets only in env vars; never in code, logs, tests, fixtures (spec 0.4). Fictional data in tests (spec 0.5).
- Defaults: working hours Mon–Sat 09:00–18:00 `Asia/Ulaanbaatar`; return-to-bot timeout 12 hours; two inexpensive models from two providers.
- Phone and order numbers never reach the LLM. Never log full phone or order numbers (spec 11).
- AI output is validated with zod; invalid JSON, empty reply, timeout, or error → handoff. The AI's only action is `needs_human`. Last 6 messages as context. Log model, latency, token counts in `meta_json` (spec 8.3).
- Customer-facing Mongolian text lives only in `src/core/templates.ts`.
- Reply language: Mongolian Cyrillic (English if the customer writes English), at most 3 short sentences, plain text (spec 8.2).
- Without `content/faq.md`, the bot hands every non-lookup question to a human (spec section 4).

## Review Focus

Input classes the spec implies but does not spell out (each has a test in the owning task):

1. **Earlier phone/order number inside the last-6 history** reaches the LLM even though the current message has none → mask digits in history (Task 3).
2. **LLM returns JSON wrapped in ```json fences or with extra keys** → accept fenced JSON, ignore extra keys; any other shape → handoff (Task 3).
3. **Keyword inside a longer word / mixed case / Latin spelling** (`АЖИЛТАН`, `Ajiltan bn uu`) → matches; handoff still runs outside working hours (Tasks 2, 4).
4. **Agent reply to a conversation with no `last_customer_message_at`, or exactly 24h / 7d boundary** → null treated as "too old" (fail visibly, never send untagged); boundaries inclusive of ≤24h and ≤7d (Task 5).
5. **Customer writes while `state=human` right after the sweep closed it** → next message starts in `bot` (already Day 2) and sweep never closes a chat with a recent customer message (Task 6).

---

### Task 0: Commit pending Instagram unified-login change

**Files:** `.env.example`, `src/meta/send.ts`, `test/send.test.ts` (already modified, uncommitted).

- [ ] **Step 1:** Run `npm run typecheck && npm test`. Expected: PASS (integration tests skipped without `TEST_DATABASE_URL`).
- [ ] **Step 2:** Commit.
```bash
git add .env.example src/meta/send.ts test/send.test.ts
git commit -m "Instagram sends via Unified login host (graph.facebook.com); add send tests"
```

---

### Task 1: Config additions and working-hours helper

**Files:**
- Modify: `src/config.ts`, `.env.example`
- Create: `src/core/hours.ts`, `test/hours.test.ts`
- Modify: `src/core/templates.ts` (no change to text; `HANDOFF_CLOSED_HOURS` already exists)

**Interfaces:**
- Produces: `Config` gains `WORK_DAYS: number[]` (ISO 1=Mon..7=Sun, default `1,2,3,4,5,6`), `WORK_OPEN: string` (`HH:MM`, default `09:00`), `WORK_CLOSE` (default `18:00`), `WORK_TZ` (default `Asia/Ulaanbaatar`, validated with `Intl.DateTimeFormat`), `RETURN_TO_BOT_HOURS: number` (default 12), `LLM_PROVIDER: 'anthropic'|'openai'|undefined`, `LLM_MODEL?: string`, `ANTHROPIC_API_KEY?`, `OPENAI_API_KEY?`, `LLM_TIMEOUT_MS` (default 15000), `LLM_MAX_TOKENS` (default 300), `FAQ_PATH` (default `content/faq.md`).
- Produces: `isWorkingTime(now: Date, cfg: Pick<Config,'WORK_DAYS'|'WORK_OPEN'|'WORK_CLOSE'|'WORK_TZ'>): boolean`.

- [ ] **Step 1: Write failing tests** in `test/hours.test.ts` (2026-12-07 is a Monday, UTC+8 so 09:00 local = 01:00Z; 2026-12-06 is a Sunday):
  - `isWorkingTime(new Date('2026-12-07T01:00:00Z'), cfg)` → `true` (opens inclusive)
  - `new Date('2026-12-07T09:59:59Z')` → `true` (17:59:59 local); `new Date('2026-12-07T10:00:00Z')` → `false` (closes exclusive)
  - `new Date('2026-12-07T00:59:00Z')` → `false`
  - `new Date('2026-12-06T05:00:00Z')` → `false` (Sunday)
  - Add to `test/config.test.ts`: defaults applied; `WORK_TZ=Nowhere/Land` rejected; `WORK_CLOSE=25:00` rejected.
- [ ] **Step 2:** Run `npx vitest run test/hours.test.ts test/config.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Add the config fields (zod; `WORK_DAYS` parsed from comma list). Implement `isWorkingTime` in `src/core/hours.ts` using `Intl.DateTimeFormat('en-GB', {timeZone, weekday:'short', hour:'2-digit', minute:'2-digit', hourCycle:'h23'})`; compare minutes since midnight. Document new vars in `.env.example` (all optional, defaults stated).
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit `feat: config for LLM, working hours, return-to-bot timeout; isWorkingTime`.

---

### Task 2: Keyword check

**Files:**
- Create: `src/core/handoff-keywords.ts` (data only), `src/core/keywords.ts`, `test/keywords.test.ts`

**Interfaces:**
- Produces: `HANDOFF_KEYWORDS: readonly string[]` — the spec 9.1 list: `ажилтан, ajiltan, оператор, operator, буцаалт, butsaalt, буцаах, butsaah, гомдол, gomdol, гэмтсэн, gemtsen, эвдэрсэн, evdersen, хагарсан, hagarsan, алга болсон, alga bolson, дутуу, dutuu, луйвар, luivar`.
- Produces: `matchesHandoffKeyword(text: string, list?: readonly string[]): string | null` (returns the matched keyword for logging, else `null`).

- [ ] **Step 1: Write failing tests:** `'Ажилтантай холбоорой'` → `'ажилтан'`; `'AJILTAN bn uu'` → `'ajiltan'`; `'бараа алга  болсон'` (double space) → `'алга болсон'`; `'хэд хоног болно'` → `null`; `''` → `null`.
- [ ] **Step 2:** Run `npx vitest run test/keywords.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement: lowercase, collapse whitespace, substring match (stems like `ажилтан` must match `ажилтантай`). Substring (not word-boundary) is intentional; note the false-positive trade-off in a comment.
- [ ] **Step 4:** Run test. Expected: PASS.
- [ ] **Step 5:** Commit `feat: handoff keyword check`.

---

### Task 3: LlmClient, prompt builder, output validation

**Files:**
- Create: `src/llm/client.ts`, `src/llm/prompt.ts`, `src/llm/answer.ts`, `test/llm.test.ts`

**Interfaces:**
- Produces (`client.ts`):
  - `type LlmMessage = { role: 'user' | 'assistant'; content: string }`
  - `type LlmResult = { text: string; model: string; latencyMs: number; inputTokens?: number; outputTokens?: number }`
  - `interface LlmClient { complete(system: string, messages: LlmMessage[]): Promise<LlmResult> }` — returns an object, not a bare string as in spec 8.1, because spec 8.3 needs tokens/latency logged.
  - `createLlmClient(cfg: Config, fetchImpl?: typeof fetch): LlmClient | null` (null when `LLM_PROVIDER` unset or key missing). Anthropic: `POST https://api.anthropic.com/v1/messages`; OpenAI: `POST https://api.openai.com/v1/chat/completions`. **Check both providers' current docs first** for headers, version header and usage field names; do not use memory. Timeout `AbortSignal.timeout(cfg.LLM_TIMEOUT_MS)`, output cap `cfg.LLM_MAX_TOKENS`.
- Produces (`prompt.ts`): `buildSystemPrompt(faq: string): string` — the spec 8.2 prompt verbatim with `{{FAQ}}` replaced; `redactForLlm(text: string, orderRegex?: RegExp): string` — replaces phone numbers and order-number matches (reuse `detectIdentifiers`) with `[дугаар]`, and any other run of 6+ digits too.
- Produces (`answer.ts`): `parseLlmReply(raw: string): { reply: string; needs_human: boolean } | null` (zod; strips ```json fences; trims; empty `reply` → `null`); 
  `type AiOutcome = { kind: 'reply'; reply: string; meta: Record<string, unknown> } | { kind: 'handoff'; reason: 'needs_human' | 'invalid' | 'error'; meta: Record<string, unknown> }`;
  `askAi(llm: LlmClient, faq: string, history: HistoryRow[], text: string, orderRegex?: RegExp): Promise<AiOutcome>` — last 6 history rows mapped to roles (`customer` → user; `bot`/`agent` → assistant), redacted, then the current redacted text; any thrown error → `{kind:'handoff', reason:'error'}`; `meta` carries `model, latencyMs, inputTokens, outputTokens`.

- [ ] **Step 1: Write failing tests** (fake `LlmClient` objects; fake `fetch` for the providers):
  - `parseLlmReply('{"reply":"Сайн байна уу","needs_human":false}')` → object; fenced version → same; `'{"reply":"","needs_human":false}'` → `null`; `'not json'` → `null`; extra key `foo` ignored.
  - `askAi` with `needs_human:true` → `handoff/needs_human` and the reply text is NOT returned; invalid JSON → `handoff/invalid`; client throws → `handoff/error`.
  - Review Focus 1: history containing `'утас 99112233'` → the `messages` passed to the fake client contain no `99112233`.
  - `askAi` passes at most 6 history messages plus the current one.
  - `buildSystemPrompt('FAQ TEXT')` contains `<faq>\nFAQ TEXT\n</faq>` and no `{{FAQ}}`.
  - Provider adapters: fake `fetch` returning a canned provider body → `LlmResult.text/inputTokens/outputTokens` mapped; HTTP 500 → throws.
- [ ] **Step 2:** Run `npx vitest run test/llm.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the three files per the signatures above. `meta` must never contain customer text or keys.
- [ ] **Step 4:** Run test. Expected: PASS.
- [ ] **Step 5:** Commit `feat: LlmClient (anthropic/openai), prompt, zod-validated askAi`.

---

### Task 4: Pipeline integration (keyword → lookup → AI → handoff, working hours)

**Files:**
- Modify: `src/core/pipeline.ts`, `src/index.ts`, `src/server.ts` (`Deps` type only if needed)
- Test: `test/pipeline.int.test.ts` (extend), plus a pure unit test `test/handoff-notice.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces: `PipelineDeps` gains `llm: LlmClient | null`, `faq: string | null`, `now?: () => Date` (injectable clock; default `() => new Date()`).
- Produces: `handoffNotice(cfg: Config, now: Date): string` in `src/core/templates.ts` or `hours.ts` — returns `T.HANDOFF_OPEN` inside working hours, otherwise `fill(T.HANDOFF_CLOSED_HOURS, { open_time: cfg.WORK_OPEN })`.
- Pipeline order after `closed → bot`: keyword match → handoff (route `handoff`); lookup (existing); if `llm && faq` → `askAi` → `reply` (route `ai`, `say` with `meta`) or handoff (route `handoff`, meta reason); else handoff.

- [ ] **Step 1: Write failing tests.** Unit: `handoffNotice` Monday 10:00 local → `HANDOFF_OPEN`; Sunday → text containing `09:00`. Integration (mock `llm`):
  - keyword text → one `HANDOFF_OPEN`, `state=human`, Bitrix24 got history; `llm.complete` never called.
  - FAQ question, fake LLM returns `needs_human:false` → customer gets the reply, route `ai`, `state` stays `bot`, `meta_json` has `model` and `latencyMs`.
  - fake LLM returns `needs_human:true` → handoff; invalid JSON → handoff; LLM throws → handoff.
  - `llm: null` or `faq: null` → handoff without calling anything (Day 2 behaviour kept).
  - order-number message → still order lookup, LLM not called.
  - Sunday clock + handoff → customer receives `HANDOFF_CLOSED_HOURS` text and Bitrix24 still gets history (Review Focus 3).
  - Existing 10 integration tests still pass (update `mk()` to supply `llm: null, faq: null`).
- [ ] **Step 2:** Run `TEST_DATABASE_URL=... npx vitest run test/pipeline.int.test.ts test/handoff-notice.test.ts`. Expected: FAIL on new cases.
- [ ] **Step 3:** Implement: replace the `T.HANDOFF_OPEN` use in `handoff()` with `handoffNotice(d.cfg, (d.now ?? ...)())`; extend `say()` route union with `'ai'`; wire the order in `processInbound`. In `src/index.ts`, build `llm = createLlmClient(cfg)`, read `cfg.FAQ_PATH` with `readFile` (missing file → `faq = null` plus `log.warn`; empty/whitespace file → `null`).
- [ ] **Step 4:** Run the tests plus `npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat: keyword check, AI answer step and working-hours handoff in pipeline`.

---

### Task 5: Meta send with 24h / 7d window logic

**Files:**
- Modify: `src/meta/send.ts`, `src/server.ts` (`handleAgentMessage`)
- Test: `test/send.test.ts`, `test/agent-reply.test.ts` (new)

**Interfaces:**
- Produces: `sendWindow(lastCustomerAt: Date | null, now: Date): 'standard' | 'human_agent' | 'expired'` in `src/meta/window.ts` — `≤ 24h` standard; `> 24h and ≤ 7d` human_agent; otherwise (including `null`) expired.
- Produces: `MetaSender` signature becomes `(platform, recipientId, text, opts?: { humanAgent?: boolean }) => Promise<SendResult>`. With `humanAgent`: Messenger body `messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT'`; Instagram body: **look up the Instagram Messaging docs** for the Human Agent shape; if undocumented, use the same `tag` fields and mark it UNVERIFIED in the code comment and Day 3 report. Every part of a split message carries the tag.
- Produces: `notifyAgentFailure(deps, conv, text)` in `server.ts`: posts `[SYSTEM] Мессеж хүргэгдсэнгүй: хэрэглэгчийн сүүлийн мессежээс 7 хоногоос илүү хугацаа өнгөрсөн.` into the Bitrix24 chat. **Check Bitrix24 docs** for a method that posts a system/service message to an Open Line chat (e.g. in `imopenlines.*` / `im.*`); if none is usable, send it via `bitrix.sendMessage` (appears as a marked customer-side message) and say so in the report.

- [ ] **Step 1: Write failing tests:**
  - `sendWindow`: 23h59m → standard; exactly 24h → standard; 24h01m → human_agent; exactly 7d → human_agent; 7d+1m → expired; `null` → expired (Review Focus 4).
  - `send.test.ts`: Messenger with `humanAgent` posts `messaging_type:'MESSAGE_TAG'` and `tag:'HUMAN_AGENT'`; without it still `RESPONSE`; a 2-part message tags both requests.
  - `agent-reply.test.ts` (fake deps/pool or integration): agent message at 30h → `sendMeta` called with `{humanAgent:true}`, row `sent`; at 8d → `sendMeta` not called, row `failed`, failure notice sent to Bitrix24, `sendDeliveryStatus` not called; at 1h → plain send, delivery status called. Meta error with the HUMAN_AGENT tag → row `failed` with error in `meta_json` and failure notice sent.
- [ ] **Step 2:** Run `npx vitest run test/send.test.ts test/agent-reply.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Export `handleAgentMessage` from `server.ts` (or move to `src/core/agent-reply.ts`) so it is testable. Window uses `conv.last_customer_message_at`.
- [ ] **Step 4:** Run tests and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat: agent replies use 24h standard / 7d HUMAN_AGENT / expired failure notice`.

---

### Task 6: Return to the bot

**Files:**
- Modify: `src/db/queries.ts`, `src/bitrix/events.ts`, `src/server.ts`, `src/index.ts`
- Test: `test/bitrix-events.test.ts` (extend), `test/pipeline.int.test.ts` (extend)

**Interfaces:**
- Produces: `closeIdleHumanConversations(pool: Pool, idleHours: number): Promise<number>` in `queries.ts` — sets `state='closed'` where `state='human'` and `GREATEST(last_customer_message_at, last_agent_message_at, handoff_at) < now() - idleHours` (NULLs ignored); returns the count.
- Produces: `extractFinishedChat(body: Record<string, any>, connectorId: string): string | null` in `events.ts` — the external chat id (`{platform}:{userId}`) of a closed dialog, `null` when the event belongs to another connector.
- Produces: `closeByExternalChat(pool, externalChatId): Promise<boolean>` in `queries.ts`.

- [ ] **Step 1: Check the docs** for `OnImConnectorDialogFinish` (payload shape, whether it fires on final close, relation to `OnSessionFinish`; spec section 15 flags `close_term` as unconfirmed). Record the chosen event and the payload fields in a code comment and the report. If the payload cannot be confirmed, keep the timeout sweep as the only mechanism and state this.
- [ ] **Step 2: Write failing tests:** `extractFinishedChat` with a fixture shaped from the docs → `'instagram:1234567890'`; other connector id → `null`; malformed → `null`. Integration: conversation in `human` with all timestamps 13h old → sweep returns 1 and state is `closed`; one with a customer message 1h ago and an old agent message → untouched (Review Focus 5); `bot` conversations untouched; after closing, a new customer message processes as `bot` (existing path).
- [ ] **Step 3:** Run the tests. Expected: FAIL.
- [ ] **Step 4:** Implement. In `/webhooks/bitrix`, add the `ONIMCONNECTORDIALOGFINISH` branch (after `application_token` check) calling `closeByExternalChat`. In `src/index.ts`, `setInterval(() => closeIdleHumanConversations(pool, cfg.RETURN_TO_BOT_HOURS), 10 * 60_000).unref()` with errors logged, never thrown.
- [ ] **Step 5:** Run all tests and `npm run typecheck`. Expected: PASS.
- [ ] **Step 6:** Commit `feat: return-to-bot via idle sweep and Bitrix24 dialog-finish event`.

---

### Task 7: Non-text check, full verification, report

**Files:**
- Test: `test/webhook.test.ts` (extend), `test/pipeline.int.test.ts`
- Modify: `stora_chatbot_5_day_plan.md` (tick Day 3 boxes honestly; add Day 3 progress-log entry in the spec 14 format)

- [ ] **Step 1:** Confirm with a test that a Meta payload containing only attachments (image, audio, sticker) and one with a reaction/echo parses without crashing and yields `text: null` (or is ignored), and the pipeline answers `NON_TEXT` once. Fix `parseWebhook` only if a case fails.
- [ ] **Step 2:** Run `npm run typecheck && npm run build && TEST_DATABASE_URL=<throwaway db> npm test`. Expected: all pass; record counts.
- [ ] **Step 3:** Write the Day 3 report: Changed / Tested / Not verified (HUMAN_AGENT live call, Instagram tag shape, close event live behaviour, whether a closed Bitrix24 session reopens, history as first message, real LLM calls and prompt quality, FAQ absent so AI path untested live) / Blocked (`content/faq.md`, LLM keys and model choice, Meta/Bitrix24 credentials) / Next (Day 4 eval script).
- [ ] **Step 4:** Commit `docs: Day 3 report and plan status`.

**Acceptance (Day 3):** the end-to-end loop with test accounts. It cannot be run until Meta and Bitrix24 credentials and a public HTTPS URL exist, so the report states it as not verified; everything else is covered by the tests above.
