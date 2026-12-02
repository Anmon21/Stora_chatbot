# Meta App Review: Stora.mn Messenger bot

Messenger only. Instagram is not part of this submission: request no Instagram permission.

**Status on 2026-12-01: not ready to submit.** The service has never run against Meta, Bitrix24 or
Gemini, it is not deployed, and several items in the
[pre-submission checklist](#6-pre-submission-checklist) are not met.

Meta requirements here come from notes taken on 2026-12-01: model-generated summaries of the official
pages, not quotations. `[S1]` to `[S12]` refer to [Sources](#9-sources). Check the live page and the
App Dashboard before relying on any of them; where pages disagree or were not read, see
[section 8](#8-conflicts-and-unverified-items). `TODO(team)` marks a value or decision only the team
can provide.

## 1. What the app does

Stora.mn is a cross-border shopping and parcel service in Mongolia. Customers message its Facebook
Page, and the app (a server with no user interface of its own):

1. Receives each message through the Messenger webhook.
2. Passes the chat to support staff when the message contains a listed keyword (for example `ажилтан`,
   "staff member").
3. Otherwise, when the message contains a phone number (or an order number, once the team configures
   its format), replies with parcel status and estimated delivery date, with the order number masked.
   **Today the order data is fictional** (a mock service).
4. Otherwise answers from the company FAQ using Google Gemini, or passes the chat to staff. **Today
   there is no FAQ file**, so every such message goes to staff.
5. Delivers staff replies, written in Bitrix24, back to the customer in Messenger.

Customer-facing fixed messages are in Mongolian.

## 2. Permissions and features

Meta's Messenger overview tells apps using Facebook Login for Business to request five permissions
`[S4]`. Unneeded permissions are a common rejection reason `[S2]`.

| Name | Type | What this code does with it | Request? |
|---|---|---|---|
| `pages_messaging` | Permission | Receives messages and sends replies | Yes |
| `pages_manage_metadata` | Permission | One setup call that subscribes the Page to the webhook (made by hand, see `docs/deploy.md` step 8). Dependency of `pages_messaging` `[S2]` | Yes |
| `pages_show_list` | Permission | No call of its own. Dependency of `pages_messaging` and `pages_manage_metadata` `[S2]` | Yes |
| Human Agent (`human_agent` tag) | Feature, requested additionally `[S3]` | Staff replies between 24 hours and 7 days | Yes |
| `pages_read_engagement` | Permission | Nothing | TODO(team): in the list `[S4]`, unused by the code |
| `business_management` | Permission | Nothing | TODO(team): the pages disagree (`[S4]` lists it as a dependency, `[S2]` does not) |

Each permission and feature needs its own specific use-case description `[S6]`. Paste these after the
team has confirmed that they are true on the day of submission (in particular the AI step, the real
order data, and no promotional messages).

### `pages_messaging`

> Stora.mn is a cross-border shopping and parcel service in Mongolia. Customers send messages to our
> Facebook Page. Our app uses pages_messaging to receive those messages and to reply in the same
> conversation. If a message contains a phone number, the app replies with the parcel status and
> estimated delivery date only, with the order number masked. It answers other common questions from
> our company FAQ using an AI model (Google Gemini). When a customer asks for a person, reports a
> problem, or the question cannot be answered from the FAQ, the app passes the conversation to our
> support staff in Bitrix24 and sends their replies back to the customer. The app writes only to
> people who have messaged our Page, and we do not use it for promotional messages.

TODO(team): lookup by order number is left out on purpose, because it does not work while
`ORDER_NUMBER_REGEX` is empty. Add it to the text above only after the format is configured and an
order-number lookup has been tested on the deployed server.

### `pages_manage_metadata`

> We use pages_manage_metadata to subscribe our own Facebook Page to our app's "messages" webhook
> (POST /{page-id}/subscribed_apps with subscribed_fields=messages). Without this subscription,
> messages that customers send to our Page do not reach our server and cannot be answered. It is also a
> dependency of pages_messaging.

### `pages_show_list`

> We request pages_show_list because pages_messaging and pages_manage_metadata depend on it. We need it
> only for the Facebook Page that our company manages and connects to this app for customer support
> messaging.

### Human Agent

> Our support staff answer customers from our helpdesk (Bitrix24). We reply outside the 24-hour window:
> when a staff member's answer to a customer's question comes more than 24 hours after the customer's
> last message, for example after a day off or while a parcel problem is being checked, the app sends
> that staff reply with the human_agent tag, up to 7 days after the customer's last message. The app's
> automated replies never use this tag. After 7 days the app does not send the reply and tells the
> staff member. We do not send promotional content with this tag.

How the code decides: a staff reply sent at most 24 hours after the customer's last message is a normal
`RESPONSE`; after that and up to 7 days it is `MESSAGE_TAG` with `HUMAN_AGENT`; later it is not sent
and a `[SYSTEM]` notice is posted into the Bitrix24 chat. This request body has **never been sent to
Meta**.

### `pages_read_engagement` and `business_management`

No description is drafted, because the code has no use for either. TODO(team): check what the App
Dashboard requires. Either leave them out, or request them and describe the actual reason.

## 3. Reviewer test instructions

### Prepare (team, before submitting)

- Deployed server, published Page, working webhook, connector on a **test** Open Channel
  (`docs/deploy.md`).
- `content/faq.md`, `GEMINI_API_KEY` and `LLM_MODEL` in place, or step 2 cannot pass.
- A named staff member watching the Bitrix24 test line for the whole review period, at any hour the
  reviewer might test. TODO(team): who.
- Run every step below yourself on the deployed server and correct the expected replies.
- Never put personal or fake Facebook account credentials in the instructions: this rejects the whole
  submission `[S6][S7]`.

### How the chat state affects testing

After a handoff the chat is in `human` state: the bot sends no FAQ answers or order lookups, and text
messages go to staff. It returns to the bot when staff finish the conversation in Bitrix24 (never
tested live) or after 12 hours without activity (`RETURN_TO_BOT_HOURS`, checked every 10 minutes). So
if step 1 or 2 ends in a handoff, staff must finish that conversation before the next step.

**There is now a welcome message** (`T.WELCOME` in `src/core/templates.ts`). It tells the customer the
assistant is a bot, how to reach a person (`ажилтан`) and how to stop automated replies (`зогс`). It is
sent once per conversation, before the answer to the customer's first message, when the chat is in `bot`
or `closed` state (never in `human`). If the send fails it is logged, the answer still goes out, and the
welcome is tried again on the next message. Implemented and unit-tested against fakes only; never seen
live. A greeting such as `Сайн байна уу` is then answered with the welcome **plus** whatever the normal
flow gives: with no AI or FAQ it is handed to staff, and with them the prompt tells the model to hand off
anything the FAQ does not cover. TODO(team): add a greeting entry to the FAQ if you want a second reply
that is not a handoff, and check step 1 on the deployed server.

**Opt-out.** A message that is exactly `зогс`, `зогсоо`, `зогсоох`, `stop` or `unsubscribe` (case and
surrounding punctuation ignored) stops automated replies: the bot confirms once, then stays silent and
forwards nothing. `эхлэх` or `start` turns it back on; a handoff keyword (`ажилтан`...) reaches a person.
Agent replies to an opted-out chat are not sent to Meta: the agent gets a `[SYSTEM]` notice. If a
reviewer tries `зогс`, send `эхлэх` before the next step.

### Text to paste into the submission

Fill in every `TODO(team)` first.

> **About this test.** Our app is a customer-support bot on the Facebook Page TODO(team: Page name and
> link). Open the Page, press Message, and send the messages below in order. Replies are in Mongolian;
> an English translation is given. Please use only the fictional data below and do not send personal
> information. Order data shown in this test is fictional.
>
> **1. Greeting.** Send: `Сайн байна уу` (Hello).
> Expected: first the welcome, `Сайн байна уу! Би Stora.mn-ийн автомат туслах (бот). ...` (Hello! I am
> Stora.mn's automated assistant (bot). Write your question. Write "ажилтан" to talk to a staff member,
> or "зогс" to stop automated replies), then a second reply. TODO(team: the second reply seen on the
> deployed server, with translation; without a FAQ entry it is the handoff notice).
>
> **2. FAQ question.** Send: TODO(team: one question answered by the FAQ, with no phone number and no
> handoff keyword from `src/core/handoff-keywords.ts`).
> Expected: TODO(team: the answer, with translation). It is written by an AI model from our FAQ, so the
> wording can differ.
>
> **3. Order status (fictional).** Send: `99112233`
> Expected:
>
> ```
> Таны сүүлийн 2 захиалга:
> ••••4821 — Монголд ирсэн (2026-12-02)
> ••••3177 — Хүргэгдсэн
> ```
>
> (Your last 2 orders: ••••4821, arrived in Mongolia (estimated 2026-12-02); ••••3177, delivered.)
>
> Optional: `88001122` gives `Таны захиалга ••••9999: Хятадын агуулахад.` (Your order ••••9999: in the
> warehouse in China.) `99000000` gives a "no order found" reply that suggests writing `ажилтан`.
>
> **4. Ask for a person.** Send: `ажилтан` (staff member; `operator` also works).
> Expected during working hours (TODO(team: confirm; default Monday to Saturday, 09:00-18:00,
> Ulaanbaatar, UTC+8)):
> `Таныг ажилтантай холбож байна. Түр хүлээнэ үү.` (Connecting you to a staff member. Please wait.)
> Outside working hours:
> `Манай ажилтнууд 09:00 цагаас хариулна. Таны мессежийг хүлээн авлаа.` (Our staff will reply from
> 09:00. We have received your message.)
>
> **5. Reply from a person.** Send: `This is a test question for your staff.`
> The automated bot stays silent. A staff member answers from our helpdesk within TODO(team: response
> time), and the answer appears in the same Messenger conversation.
>
> **6. Human Agent (replies after 24 hours).** After step 4 or 5, send nothing for more than 24 hours.
> A staff member then replies (TODO(team: how this is arranged with the reviewer)), and the reply
> arrives in the same conversation. It is sent with the human_agent tag. Our app allows this up to 7
> days after your last message.

### Notes for the team (do not paste)

- Step 3 works only with a phone number. While `ORDER_NUMBER_REGEX` is empty, sending `SM-20264821`
  reads its 8 digits as a phone number and answers "not found". Do not offer order numbers to reviewers.
- The mock's estimated delivery date is fixed at `2026-12-02`, so it will be in the past at review time.
- Images, stickers and other non-text messages get `Одоогоор зөвхөн текст мессеж уншиж чадна.
  Асуултаа текстээр бичнэ үү.` (Only text can be read; please type your question), also during a
  handoff, and are not forwarded to staff.
- More than 10 messages in 60 seconds from one person: the extra ones get no reply.
- Only messages are processed. Button taps (postbacks, such as a "Get Started" button) get no reply, so
  do not add such buttons.
- Step 6: Meta requires a way for reviewers to trigger gated features `[S1]`; whether a 24-hour wait is
  acceptable to them is not covered by the notes.

## 4. Screencast checklist

From `[S10]` unless marked otherwise. The owner records it.

- [ ] Every requested permission and feature is shown.
- [ ] 1080p or higher; monitor width 1440 or less.
- [ ] English interface where possible, captions, no audio.
- [ ] Caption the Mongolian messages in English (suggested).
- [ ] Full login flow starting logged out, then the permission grant, then the use. How a server-only
      app with no login screen shows this is **not covered by any page read** (TODO(team)).
- [ ] `pages_messaging`: a message sent by the app, shown arriving in the Messenger inbox. Sending it
      with cURL from App Dashboard > Messenger is allowed.
- [ ] `pages_manage_metadata`: the webhook subscription call, then a customer message arriving
      (suggested; use a placeholder or blur the token).
- [ ] `pages_show_list`: the Page appearing during the permission grant (suggested).
- [ ] Human Agent: explain that the business replies outside 24 hours `[S3]`.
- [ ] Human Agent: show a staff reply in Bitrix24 reaching the customer more than 24 hours after their
      last message; send that message the day before recording (suggested).
- [ ] Steps 1 to 5 of section 3, with fictional data only (suggested).
- [ ] No token, app secret, real customer name, phone number or live Bitrix24 chat visible
      (suggested).

## 5. Privacy policy, data deletion and app settings

### Privacy policy

- Text: `docs/privacy.html` in this repository. The service does **not** serve it.
- Privacy policy URL: **TODO(team)** (host it publicly over HTTPS).

`docs/privacy.html` was corrected on 2026-12-02 for the points below. The edits are unreviewed by the
team or a lawyer, and nothing here has been checked against the hosted page:

| Point | Status |
|---|---|
| Free Gemini tier | Added to the page as a testing-phase notice between `<!-- TESTING-PHASE-NOTICE -->` markers (find and remove it when the paid tier is on). TODO(team): remove it only after billing is enabled |
| Token storage | Page now says the Bitrix24 connection tokens are in our database and other secrets only in server configuration |
| Finding a person's data | Page now says: write "delete my data" to the Page (staff see the chat) or email the contact; deleted within 30 days. Procedure and script exist (`docs/deploy.md`, "Deleting a person's data"); never run against live data |
| Retention | Page says message text is deleted from our database after 90 days and that Bitrix24 and backup copies may be kept longer and are removed on request. The job runs daily. While the app runs, a message left unprocessed is processed within 24 hours or marked failed, and its text is then deleted on the normal schedule. Stored error messages from Meta or Bitrix24 are never purged |
| Phone and order numbers and the AI | Page now says phone numbers and runs of 6 or more digits are masked before text goes to the AI. While `ORDER_NUMBER_REGEX` is empty, a shorter order code would reach the AI |
| Instagram | Removed from the page (Messenger only; the code still supports it) |
| Automated assistant | New paragraph: the chatbot is automated; `ажилтан` for a person, `зогс` to stop |

### Data deletion

A data deletion URL may be a section of the privacy policy; the notes do not say it is mandatory
`[S11]`. The page has a "Your choices and data deletion" section (write "delete my data" to the Page or
email the contact listed there; deleted within 30 days). It has no anchor of its own. The procedure
now exists: staff find the chat in Bitrix24 (`messenger:<userId>`), run `scripts/delete-user-data.ts`
dry first and then with `--yes`, and delete the Bitrix24 chat by hand (`docs/deploy.md`). It is
implemented and tested against a throwaway database only: **not tested live**, and backups keep
copies until they expire (retention is the team's to define). URL to enter: **TODO(team)**. Meta's
data-deletion callback page was not read, and the app has no callback.

### App Dashboard settings

| Setting | Requirement | Value |
|---|---|---|
| App icon | 1024x1024, no Meta marks `[S1][S11]` | TODO(team): none in the repository |
| Privacy policy URL | Required `[S11]` | TODO(team) |
| Terms of Service URL | Required to go Live `[S11]` | TODO(team): no terms document in the repository |
| Display name | Required to go Live `[S11]` | TODO(team) |
| Contact email | Required to go Live `[S11]` | TODO(team): confirm; the privacy page names a contact address |
| App purpose, category, primary contact | `[S11]` | TODO(team) |

## 6. Pre-submission checklist

Nothing below is ticked: none of it has been done and verified.

### Server and product

- [ ] **Deployed server with HTTPS** (`docs/deploy.md`). Not done: no server or domain yet. The guide
      clones the default branch, so this work must be merged first.
- [ ] **App finished and reachable by reviewers** `[S1]`. Not met: order data comes from
      `MockOrderService`. TODO(team): real Order API, or decide whether to submit with fictional data
      (an incomplete app is a rejection reason `[S7]`).
- [ ] **FAQ** `content/faq.md` written. Missing.
- [ ] Gemini key and model set, `eval/questions.jsonl` evaluated and the answers reviewed by a person.
      Not done: no key, FAQ or questions.
- [ ] Gemini billing (paid tier) enabled before real customers; until then fictional data only, and see
      the privacy point above. Also check Google's terms about apps likely accessed by under-18s.
- [ ] Working hours confirmed (the closed-hours message always names the opening time, not the next
      working day).
- [ ] Full loop run on the deployed server with test accounts: message, reply, handoff, agent reply,
      return to the bot. Never run.
- [ ] Bitrix24 test line has no automatic messages or chatbots of its own (suggested): the app treats
      every connector message event from Bitrix24 as a staff reply, without checking the author, and may
      send it with the `HUMAN_AGENT` tag. Human Agent is for human replies only `[S3]`.
- [ ] Uptime monitor and `ALERT_WEBHOOK_URL` in place, so a failure during review is noticed.

### Messenger policy

- [ ] **Reply within 30 seconds** for automated replies `[S5]`. **May not be met**, and never measured.
      The app answers Meta's webhook first and replies afterwards. There are no Gemini retries in the
      live app, but the timeouts add up:

  | Path | Longest wait set by outbound timeouts |
  |---|---|
  | AI answer | 8 s Gemini (`LLM_TIMEOUT_MS`) + 8 s Meta send = 16 s |
  | Keyword handoff | 8 s Bitrix24 + 8 s Meta = 16 s; 24 s with a token refresh (8 s) |
  | AI fails, then handoff | 8 s + 8 s + 8 s = 24 s |
  | AI answer fails to send, then handoff | 8 s + 8 s + 8 s + 8 s = 32 s: a rare double failure, **still over 30 s** |
  | Order service down (first message) | 2 attempts of 5 s + 8 s Meta = 18 s |

  The welcome message adds at most 8 s (a slow Meta send) on a chat's first message only. Database waits,
  an expired-token retry, each further part of a long reply (8 s) and earlier messages queued in the same
  chat add to this. The customer gets **no reply at all** if Bitrix24 fails during a handoff, if
  processing fails, or when rate-limited. The 8 s limits are in one constant (`src/timeouts.ts`); the
  Gemini default follows it. These are sums of timeouts, not measurements.
- [ ] Hybrid bot (bot and humans): set the response setting in Page Settings > Advanced Messaging
      `[S5]`. TODO(team).
- [ ] **Bot disclosure** where law requires it, otherwise best practice `[S5]`. Implemented and
      unit-tested: the welcome message names the assistant as a bot, once per chat. Not verified live.
      TODO(team): approve the Mongolian wording and check the law that applies.
- [ ] **Opt-out honoured** `[S12]`. Implemented and unit-tested: the opt-out words stop automated
      replies, the state is stored (`opted_out`), and staff replies to an opted-out chat are not sent to
      Meta (the agent is told). Not verified live. A person can still be reached with a handoff keyword,
      which ends the opt-out state; whether Meta accepts that is not covered by the notes.
- [ ] **24-hour window** `[S5]`. Bot replies follow an incoming message. A message left unprocessed by
      a restart or crash is processed at the next start only while it is under 24 hours old (counted
      from when the bot stored it); an older one is marked failed and alerted, never answered. Tested
      against fakes and a local Docker restart only.
- [ ] Page shows support contact information `[S12]`. TODO(team).
- [ ] No promotional content in tagged messages `[S12]`. The code does not check content: staff rule.
- [ ] Never ask for card or account numbers `[S12]`. The fixed messages do not; the AI prompt has no
      explicit rule against it. TODO(team): check FAQ, prompt and staff practice.
- [ ] No confusing or generic error messages `[S12]`. Review the Mongolian texts in
      `src/core/templates.ts`.
- [ ] Recommended: subscribe to `messaging_policy_enforcement` webhooks `[S1]`. Not done: the app
      handles messages only.

### Meta account and dashboard

- [ ] **Business Verification** (needed for Advanced Access `[S2][S8]` and Human Agent `[S3]`). Owner.
- [ ] Facebook Page published `[S1]`. App published for the webhook subscription `[S9]`.
- [ ] Token holder has the `MESSAGING` and `MODERATE` tasks on the Page `[S4]`.
- [ ] Webhook verified and the Page subscribed to `messages` `[S9]`; the server answers `200` within 5
      seconds.
- [ ] At least 1 successful API call per requested permission in the previous 30 days; logging can take
      up to 2 days `[S1]`. The app itself exercises `pages_messaging` (send) and, in setup,
      `pages_manage_metadata`. TODO(team): how to make the call for `pages_show_list` and any other
      requested permission (not covered by the notes).
- [ ] App icon, privacy policy URL, Terms of Service URL and the other settings in section 5.
- [ ] Section 3 text filled in; screencast recorded (section 4).
- [ ] Data-handling questions answered if asked `[S6]` (that page was not read).

## 7. Submitting and afterwards

- The owner submits. A decision is expected within about a week `[S6]`.
- Standard Access reaches only people with a role on the app; Advanced Access reaches everyone, needs
  App Review and Business Verification `[S2][S8]`, and needs an annual Data Use Checkup `[S8]`.
- Switch the app to Live after review `[S6]`.
- Common rejection reasons `[S7]`: app inaccessible, no screencast, app incomplete, a permission needed
  only later, broken Facebook Login, fake credentials.
- Before real customers, also complete "Before real customers" in `docs/deploy.md`.

## 8. Conflicts and unverified items

**Pages disagree**

| Topic | One page | Another | Plan |
|---|---|---|---|
| Messaging only for your own Page | `[S4]`: review not required | `[S9]`, `[S1]`, `[S8]`: customers without an app role need Advanced Access through App Review | Submit |
| Webhook acknowledgement | `[S1]`: 20 seconds | `[S9]`: 5 seconds | Design for 5 |
| `business_management` | `[S4]`: dependency of `pages_messaging` and `pages_show_list` | `[S2]`: not a dependency | TODO(team) |

Also unreconciled: `[S9]` requires a published app for the webhook subscription, and `[S6]` says to
switch to Live after review.

**Unverified**

- How a server-only app with no login screen (system-user or Page token) satisfies the Facebook Login
  screencast steps: not covered by any page read.
- Not read: data-deletion callback, data-handling questions, Business Verification, access
  verification, message-tags reference, App Review FAQs.
- How a reviewer's account reaches the bot while the app still has Standard Access: not covered by the
  notes.
- Everything about the live behaviour of this service: no message has been exchanged with Meta,
  Bitrix24 or Gemini. Expected replies for steps 3 and 4 and the send types were checked against the
  code with fake services.

## 9. Sources

Read 2026-12-01.

| ID | Page |
|---|---|
| S1 | https://developers.facebook.com/docs/messenger-platform/app-review |
| S2 | https://developers.facebook.com/docs/permissions |
| S3 | https://developers.facebook.com/docs/features-reference/human-agent |
| S4 | https://developers.facebook.com/docs/messenger-platform/overview |
| S5 | https://developers.facebook.com/docs/messenger-platform/policy/policy-overview |
| S6 | https://developers.facebook.com/docs/resp-plat-initiatives/app-review/submission-guide |
| S7 | https://developers.facebook.com/docs/app-review/submission-guide/common-mistakes |
| S8 | https://developers.facebook.com/docs/graph-api/overview/access-levels |
| S9 | https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks |
| S10 | https://developers.facebook.com/docs/app-review/submission-guide/screen-recordings |
| S11 | https://developers.facebook.com/documentation/development/create-an-app/app-dashboard/basic-settings |
| S12 | https://developers.facebook.com/devpolicy |
