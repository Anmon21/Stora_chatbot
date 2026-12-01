# Deploying the Stora chatbot

One VPS runs three containers with Docker Compose: `app` (the bot), `db` (Postgres) and `caddy`
(HTTPS). Replace `bot.example.com` with your own host name everywhere below, and run every
`docker compose` command from the repository folder on the server.

**Before you start**

- The Order API is still a **mock with fictional data**. Do not connect real customers until it
  has been replaced (see [Before real customers](#before-real-customers)).
- Use a **new test** Open Channel in Bitrix24, never a live one.
- Instagram is out of scope: leave the `INSTAGRAM_*` variables empty.
- The Bitrix24 and Meta steps come from the documentation notes in this repository and have
  **never been run against a live portal or app**. Steps marked **(not verified)** are not
  covered by those notes at all.

## 1. Server

- A Linux VPS with a public IPv4 address and SSH access.
- Docker Engine with the Compose plugin (`docker compose version` works), `git`, `curl`, `openssl`.
- Size: not load-tested. 2 GB of RAM and 20 GB of disk is an assumed starting point.
- Outbound HTTPS must be open (Meta, Bitrix24, Gemini, the alert webhook, certificate issuance,
  and image and package downloads during builds).

## 2. DNS

Create an `A` record for `bot.example.com` pointing to the server. Add an `AAAA` record only if
the server is really reachable over IPv6. Do this before the first start, because Caddy requests
the HTTPS certificate for that name. Check with `dig +short bot.example.com`.

## 3. Firewall

Allow inbound TCP **80** and **443**, plus your SSH port. Nothing else is needed: the app port is
bound to `127.0.0.1` only, and the database is not published. Ports published by Docker bypass
`ufw` rules, so do not rely on `ufw` alone to hide a port you publish later.

## 4. Code and configuration

```sh
git clone https://github.com/Anmon21/Stora_chatbot.git
cd Stora_chatbot
cp .env.example .env
chmod 600 .env
```

Keep the folder name: Compose uses it to name the database volume. Never commit `.env`.

Edit `.env`. Generate random values with `openssl rand -hex 24`.

| Variable | Value |
|---|---|
| `PUBLIC_HOST` | `bot.example.com` (host name only) |
| `PUBLIC_BASE_URL` | `https://bot.example.com` (no trailing slash) |
| `POSTGRES_PASSWORD` | A random value. It must be URL-safe. Set it **before the first start**: changing it later does not change the existing database's password |
| `PORT` | Keep `3000`: Compose and Caddy expect it |
| `META_APP_SECRET` | The Meta app secret (App settings, Basic) |
| `META_VERIFY_TOKEN` | A random value you choose; you give the same one to Meta in step 8 |
| `META_GRAPH_VERSION` | Keep the value in `.env.example` |
| `MESSENGER_PAGE_ID`, `MESSENGER_PAGE_TOKEN` | The Facebook Page ID and Page access token |
| `BITRIX_DOMAIN` | The portal host name only, e.g. `yourportal.bitrix24.com` |
| `BITRIX_CLIENT_ID`, `BITRIX_CLIENT_SECRET` | From the Bitrix24 local app (step 7). Put any placeholder text until you have them |
| `BITRIX_LINE_ID` | Numeric ID of the new test Open Channel (step 7). Must be a positive number |
| `GEMINI_API_KEY`, `LLM_MODEL`, `LLM_THINKING_LEVEL` | Optional. The AI step is off unless the key, the model **and** `content/faq.md` all exist. `gemini-3.8-flash` needs `LLM_THINKING_LEVEL=low` or higher |
| `ALERT_WEBHOOK_URL` | Optional but recommended: receives error alerts as `{"text": "..."}`. Treat it as a secret |
| `RETENTION_DAYS` | Empty means 90, which is what `docs/privacy.html` promises |

`DATABASE_URL` in `.env` is ignored by Compose, which builds its own. Other variables are
explained in `.env.example`. If a value contains `$`, wrap it in single quotes
(`ORDER_NUMBER_REGEX='...'`), otherwise Compose may treat the `$` as a variable.

## 5. FAQ

Put the FAQ in `content/faq.md` (the team writes it). Without it, every question that is not an
order lookup goes to a human. The app container runs as an unprivileged user, so the file must be
readable by everyone: `chmod 755 content && chmod 644 content/faq.md`.

## 6. Start and check

```sh
docker compose up -d --build --wait --wait-timeout 180   # returns when the app is healthy
docker compose ps
curl https://bot.example.com/health       # {"ok":true}
docker compose logs app
```

If `curl` fails on the certificate, wait a minute, then check `docker compose logs caddy`: the
DNS record and ports 80 and 443 must be right.

`/health` answers `503` with `{"ok":false}` when the database is unreachable. Compose shows an
unhealthy container but does not restart it because of that.

These startup warnings are expected until the matching item is in place:
`Using MockOrderService`, `AI step disabled`, `FAQ missing or empty`.

If the app keeps restarting, the log lists the missing or invalid variables.

## 7. Bitrix24

What the documentation notes say (section 15 of `stora_chatbot_5_day_plan.md`):

1. Create a **local application** in the portal. The project spec places this under
   "Developer resources"; the exact clicks are **(not verified)**. The portal needs a plan that
   includes the REST API.
2. Permissions: `imopenlines` (connector methods and events). `event.bind` and `app.info` need
   only `basic`.
3. **Initial installation path:** `https://bot.example.com/bitrix/install`.
4. **Your handler path:** must be a real page even for a server-only app. This service has one at
   `https://bot.example.com/bitrix/placement` (using it for this field is **(not verified)**).
5. Leave **"Application completes the installation itself"** turned **off**.
6. Saving the form makes Bitrix24 send `ONAPPINSTALL` to the installation path. The app accepts
   it only if the portal domain equals `BITRIX_DOMAIN` and the app's code equals
   `BITRIX_CLIENT_ID`.
7. Create a new test Open Channel and put its numeric ID in `BITRIX_LINE_ID`. The UI steps are
   not documented in the notes **(not verified)**. Over REST, `imopenlines.config.list.get` lists
   lines and `imopenlines.config.add` creates one (`TEMPORARY: "Y"` deletes it after 8 hours, so
   do not use that).

If you only get the Client ID and secret after saving the form, the first installation request is
rejected, because the app does not know the ID yet. Then:

```sh
# 1. put the real BITRIX_CLIENT_ID, BITRIX_CLIENT_SECRET and BITRIX_LINE_ID in .env
docker compose up -d                      # recreates the app with the new values
# 2. save the application form in Bitrix24 again
docker compose logs app
```

Whether saving again re-sends `ONAPPINSTALL` is **(not verified)**. Success is the log line
`bitrix app installed, tokens stored`. The line `bitrix install rejected: unexpected portal
domain` means `BITRIX_DOMAIN` is wrong. `bitrix install rejected: app.info CODE mismatch` means
`BITRIX_CLIENT_ID` is wrong, or the server could not check it with the portal. If neither these
nor the success line appears, the request did not arrive or lacked the expected fields.

Then register the connector on the test line, and restart the app:

```sh
docker compose exec app node dist/scripts/bitrix-setup.js
docker compose restart app
```

Add `--test-message` after `bitrix-setup.js` to also send a fictional test message into the line.
The script registers and activates the connector, checks its status and binds the two events to
`https://bot.example.com/webhooks/bitrix`. It ends with `setup failed: ...` and a non-zero exit
code if a step fails; `not installed` means the installation above has not succeeded yet. Restart
the app after every run: the script is a separate process that may renew the Bitrix24 tokens, and
the running app keeps its own copy.

## 8. Meta (Messenger)

Notes used: section 15 of the plan, `.env.example`, and the Meta documentation facts collected on
2026-12-01 for App Review. They are summaries of the official pages: if the dashboard or an API
answer differs, trust the official documentation.

1. **Webhook callback URL:** `https://bot.example.com/webhooks/meta`, with the verify token equal
   to `META_VERIFY_TOKEN`. Where to enter them in the App Dashboard is **(not verified)**.
   You can test the app's side of the handshake yourself; it must print `ping`:

   ```sh
   read -rs VERIFY_TOKEN                  # paste the token, press Enter
   curl "https://bot.example.com/webhooks/meta?hub.mode=subscribe&hub.challenge=ping&hub.verify_token=$VERIFY_TOKEN"
   unset VERIFY_TOKEN
   ```

2. **Subscribe the Page** to the `messages` field:
   `POST /<PAGE_ID>/subscribed_apps?subscribed_fields=messages` with a Page access token.
   It needs `pages_messaging` and `pages_manage_metadata`, a token holder with the `MESSAGING`
   and `MODERATE` tasks on the Page, and a **published** app (the notes also say to switch the
   app to Live after review, and do not say how the two fit together). Passing the token in a
   header, as below, is **(not verified)**:

   ```sh
   read -rs PAGE_TOKEN
   curl -X POST "https://graph.facebook.com/v27.0/<PAGE_ID>/subscribed_apps?subscribed_fields=messages" \
     -H "Authorization: Bearer $PAGE_TOKEN"
   unset PAGE_TOKEN
   ```

3. Until the app has Advanced Access (App Review and Business Verification), plan on messages
   arriving only from people who have a role on the app.
4. Meta expects `200` within 5 seconds (another page says 20). After **1 hour** of failing
   webhooks it unsubscribes the app, and you must repeat step 2. This is why the uptime monitor
   below is required.

## 9. External uptime monitor (required)

A server that is down cannot send its own alerts. Set up a monitor **outside this server**:

- URL: `https://bot.example.com/health`
- Healthy: HTTP 200 and the body contains `"ok":true`
- Interval: 5 minutes or less
- Notify someone who can act well within the hour

`/health` checks only the app and its database. It does not tell you that Meta, Bitrix24 or
Gemini are working; for failures inside the app, set `ALERT_WEBHOOK_URL` and read the logs.

## Daily operations

### Change the FAQ

Edit `content/faq.md`, then:

```sh
docker compose restart app
docker compose logs --since 1m app        # no "FAQ missing or empty" warning
```

### Change a setting

After editing `.env`, run `docker compose up -d`. `docker compose restart` does **not** re-read
`.env`.

### Logs

```sh
docker compose logs -f app                # the bot
docker compose logs --since 1h caddy      # HTTPS and certificates
docker compose ps
```

### Update

Back up the database first (below).

```sh
git rev-parse HEAD                        # write this down for a rollback
git pull
docker compose up -d --build --wait --wait-timeout 180
curl https://bot.example.com/health
```

If the update changed `Caddyfile`, also run `docker compose restart caddy`.

### Roll back

```sh
git checkout <commit you wrote down>
docker compose up -d --build --wait --wait-timeout 180
curl https://bot.example.com/health
```

Database migrations run at startup and are **not** undone by a rollback. If the update added a
file in `migrations/`, check that the old code works with the new schema, or restore the backup.
Do not roll back past the commit that added this guide: the older Docker setup is incomplete
(for example, Caddy does not receive `PUBLIC_HOST`). To follow updates again:
`git checkout main`, then update as above.

**Never run `docker compose down -v` on the server:** it deletes the database (conversations and
Bitrix24 tokens) and the HTTPS certificates.

### Back up the database

```sh
mkdir -p ~/stora-backups && chmod 700 ~/stora-backups
f=~/stora-backups/stora-$(date +%F-%H%M).dump
(umask 077; docker compose exec -T db pg_dump -U stora -d stora -Fc > "$f") \
  && echo "ok: $f" || { rm -f "$f"; echo "BACKUP FAILED"; }
find ~/stora-backups -name 'stora-*.dump' -mtime +14 -delete
```

Run it daily and copy the files off the server. A backup holds customer message text and
Bitrix24 tokens: store it encrypted or access-restricted, and never in the repository. Also keep
a protected copy of `.env` and `content/faq.md`.

**Retention does not cover backups or Bitrix24.** The daily job deletes message text older than
`RETENTION_DAYS` from this database only. Copies in Bitrix24 chats and in database backups stay.
**Keep backups no longer than the retention period** (the command above deletes them after about
14 days; keep that number below `RETENTION_DAYS`), and apply the same limit to off-server copies.
Even so, a backup can hold a message's text for the backup's lifetime after the database has
deleted it, so shorter is better. Handle data deletion requests with these copies in mind.

### Restore a backup

This replaces the current data. Keep it short, because Meta's webhooks fail while the app is
stopped.

```sh
docker compose stop app
docker compose exec -T db pg_restore -U stora -d stora --clean --if-exists --single-transaction < ~/stora-backups/<file>.dump
docker compose up -d --wait --wait-timeout 180
curl https://bot.example.com/health
```

Check that `pg_restore` printed no error: if it did, nothing was changed. On a new server, run
`docker compose up -d --wait db`, then the `pg_restore` line, then
`docker compose up -d --build`. The restored Bitrix24 tokens may be outdated; if token refresh
fails, install the Bitrix24 app again (step 7).

### Evaluate the AI

Run the evaluation on a **development checkout**, not on the server (the server image is not set
up for it): `npm ci`, a `.env` with `GEMINI_API_KEY`, `content/faq.md`,
`eval/questions.jsonl`, then `npm run eval`. It never overwrites an existing report; pass
`-- --out <path>` for a second run on the same day. A person grades the answers.

## Before real customers

All of these are required:

- [ ] **Real Order API.** The bot uses `MockOrderService` with fictional data. Replacing it is a
      code change (the real client is not written; the API contract, order number format and
      status texts are still `TODO(team)`). Do not connect real customers before that.
- [ ] **Paid Gemini tier.** The free tier is for testing with fictional data only: Google may use
      free-tier content and have people review it. Enable billing on the key first. Also check
      Google's terms, which bar apps "likely accessed" by under-18s.
- [ ] **Meta approval.** App Review for Advanced Access (including `pages_messaging`), Business
      Verification, the Human Agent feature (agent replies after 24 hours), and the app switched
      to Live, which needs public privacy policy and terms of service URLs. This service does not
      serve `docs/privacy.html`; host it separately.
- [ ] The real `content/faq.md`, a reviewed evaluation report, and confirmed working hours.
- [ ] The uptime monitor, alerts and database backups are in place.
- [ ] The full loop tested with test accounts: customer, bot, handoff, agent reply in Bitrix24,
      customer receives it, chat returns to the bot.
- [ ] Move from the test line to a live channel only by the going-live steps in section 12 of
      `stora_chatbot_5_day_plan.md`: one channel, at a quiet time, with staff watching and the
      rollback (reconnect Bitrix24's built-in connector) ready.
