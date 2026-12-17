# Badminton Planner

Vote on court times, log court bookings, and keep track of who owes whom. Built with Next.js 16 and SQLite, with an optional Redis cache.

![Badminton Planner: the court log on desktop and the court vote on a phone](docs/screenshots/hero.webp)

## Features

- **Court vote** (`/vote`): a when2meet-style poll for weekdays (7–9 pm or 8–10 pm) and weekends (2-hour slots starting 10 am, 12 pm, 2 pm, 4 pm or 7 pm). Anyone can vote by signing in with just a name and an optional password; no account is needed. Slots are coloured from blue to lime as more people pick them.
- **Court log checklist**: like the old spreadsheet. Each session has a *Played* and a *Paid* checkbox per person, and a **Total owed** row adds up each person's unpaid shares. Ticking *Paid* counts as paying that share back to the host (whoever booked).
- **Money owed**, **Settle up** (the fewest payments that clear every balance) and **payment history**.
- **Accounts**:
  - The first account created becomes the **admin**.
  - Any signed-in account (a **host**) can log courts and tick boxes.
  - Admins manage accounts, players, whether new accounts can be created, and Discord notifications. They can also **edit a logged session's details** (date, venue, courts, hours, cost, who paid, notes) from the court log, and **reset voting logins**: this clears a voter's password and signs them out everywhere (their votes are kept), or removes the voter along with their votes.
  - Visitors who aren't signed in see the costs page read-only.
- **Profile pictures** are generated from a SHA-256 hash of each person's name, so the same name always gets the same face. They use [Notionists](https://heyzoish.gumroad.com/l/notionists) by Zoish (CC0) via DiceBear.
- **Discord notifications**: an admin pastes a webhook URL and picks which events to post:
  - courts logged
  - payments
  - new accounts
  - a **weekly vote reminder**, sent once per voting week from 9 am server time (the voting week rolls over on Saturday)
  - a post **per person** when they vote *or remove votes*, sent once they stop tapping, summarising what changed (voted, removed, or updated, with Added/Removed lists)
- **Settings** (Admin): the site URL that Discord messages link back to.

## Screenshots

**Court vote.** A when2meet-style poll. Each slot's colour runs from blue (a few votes) through teal to lime (the most), and your own picks are outlined.

![Court vote page](docs/screenshots/vote.webp)

**Courts & costs.** The court log checklist, who owes what, and the fewest payments to settle up.

![Courts and costs page](docs/screenshots/costs.webp)

**Admin.** Accounts and roles, voting logins, the site URL, the sign-up switch, players, and Discord notifications.

![Admin panel](docs/screenshots/admin.webp)

**On a phone.** Floating tab bar, and the court log scrolls sideways.

![Mobile views](docs/screenshots/mobile.webp)

<sub>Screenshots use made-up demo data.</sub>

## Run with Docker

```bash
docker compose up -d --build     # http://localhost:1263
PORT=8080 docker compose up -d   # use a different host port
TZ=Europe/London SITE_URL=https://badminton.example.com docker compose up -d
```

This starts the app plus a Redis container used as a cache. The SQLite database is stored in the `app-data` volume. Open the site and create the first account: it becomes the admin.

## Run locally

```bash
npm install
npm run dev          # http://localhost:3000
npm run build && npm start   # production server
```

Requires Node 22.13 or newer, because it uses the built-in `node:sqlite` module.

| Variable    | Default              | Purpose                                     |
| ----------- | -------------------- | ------------------------------------------- |
| `DB_PATH`   | `./data/badminton.db` | SQLite database file                        |
| `REDIS_URL` | unset (no cache)     | e.g. `redis://localhost:6379` turns the cache on |
| `PORT`      | 3000 (1263 in Docker) | HTTP port                                   |
| `TZ`        | system (UTC in Docker) | Timezone for dates and the 9 am weekly reminder |
| `SITE_URL`  | unset                | Fallback for the site URL setting (links in Discord) |
| `API_TOKEN` | unset (API off)      | Bearer token for the shares API (24+ characters) |
| `SUMMARY_TOKEN` | unset (summary off) | Read-only bearer token for `GET /api/summary` (24+ characters, must differ from `API_TOKEN`) |
| `SUMMARY_HOST` | `Lian` | Whose courts the summary counts |
| `TRANSFERS_REQUIRE_REFERENCE` | unset | `1` makes the shares API refuse payments without a bank `reference` |

## Shares API

A small JSON API lets scripts and integrations (a bank-transfer matcher, an assistant, a bot) see who owes what and record payments. It is off unless `API_TOKEN` is set; every request needs `Authorization: Bearer <API_TOKEN>`. With Docker, put `API_TOKEN=...` in a `.env` file next to `docker-compose.yml` (git-ignored).

```bash
# Players, every unpaid share (oldest first) with who it's owed to, unused credit, unmatched transfers
curl -H "Authorization: Bearer $API_TOKEN" http://localhost:1263/api/shares

# Record an e-Transfer: ticks the payer's oldest unpaid shares owed to Lian that their credit covers
curl -X POST -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"reference": "CA1AbCdEfGhI", "payer_name": "QING YUN YAO", "amount_cents": 3000,
       "received_at": "2026-12-16T22:40:00Z", "actor": "e-Transfer bot"}' \
  http://localhost:1263/api/shares
```
`POST /api/transfers/assign` (with `API_TOKEN`) says who sent an unmatched transfer, the same as the admin page picker: `{reference, player, actor?, dry_run?}`. The payer name is remembered for next time and the money ticks the player's oldest unpaid shares. Repeating it answers `duplicate: true`; a transfer already given to someone else gets 409.

`GET /api/summary` (with `Authorization: Bearer <SUMMARY_TOKEN>`) answers a few read-only numbers for a homelab dashboard: unpaid shares and what's owed to the host, the oldest unpaid share, unmatched transfers, the next court and this month's courts, as `{asOf, headline, metrics}`. That token can't use `/api/shares`, and `API_TOKEN` can't read the summary. `GET /api/health` needs no token and says whether the database answers.


`POST` fields:

| Field | Meaning |
| --- | --- |
| `reference` | The bank's transfer reference. Makes the call safe to repeat (see below). Optional unless `TRANSFERS_REQUIRE_REFERENCE=1` |
| `payer_name` | The sender's name as the bank wrote it. Matched to a player: a payer name learned earlier, then an exact player name (no first-name guessing) |
| `player` | Or name the player directly (case-insensitive) |
| `amount_cents` | The amount received |
| `received_at`, `host` (default `Lian`), `actor` (shown on the Discord post, default `API`), `dry_run` (preview, writes nothing) | |

Money is recorded as a transfer and ticks the payer's oldest unpaid shares, oldest share first, while their credit covers each one. Money that can't cover the next share stays as **credit** and is used by their next transfer or their next logged session ("paid from credit" on the Discord post). Credit is worked out from the transfers and the shares they paid, so unticking *Paid* on a share a transfer paid, removing the player from the session, changing its cost or deleting it gives the money back as credit instead of losing it. Balances count unused credit as money already sent.

Repeats and unknown payers:

- Same `reference` again: the first answer comes back with `duplicate: true`; nothing is ticked or posted.
- Same `reference` with a different amount or payer: `409`.
- A `payer_name` that matches no player, with a `reference`: saved as an **unmatched transfer** (`202`). Admins assign it on the Admin page; the payer name is remembered, so their next transfer matches by itself.

The answer has `status` (`ticked`, `nothing_owed` or `unmatched`), `ticked`, `credit_cents` (also as `leftover_cents` for older clients) and what is still owed. Ticking works like the *Paid* checkbox: same Discord "payments" post, and the cached dashboard is cleared.

### Tests and migration checks

```bash
npm test                                            # node --test, against temporary databases
node scripts/check-migration.ts /tmp/copy.db        # migrate a COPY of a database and compare balances
node scripts/seed-payer-names.ts <db> pairs.json    # one-off: payer names already known elsewhere
```

Make the copy with `VACUUM INTO` or SQLite's backup API, not by copying the file: recent writes sit in the WAL file.

## Caching

When `REDIS_URL` is set, the costs dashboard, weekly vote tallies and avatars are cached in Redis. Every change deletes the cached copy, so the next load is fresh. Entries also expire after 5 minutes, in case a deletion is ever missed.

If Redis is unreachable, the app reads straight from SQLite. Account and login data is never cached.

## Layout

- `lib/db.ts`, `lib/schema.ts`: SQLite connection; schema and migrations
- `lib/transfers.ts`: transfers, credit and payer matching for the shares API
- `lib/auth.ts`, `lib/passwords.ts`: accounts, login sessions (tokens stored hashed), scrypt password hashing
- `lib/cache.ts`: optional Redis read-through cache
- `lib/discord.ts`: webhook settings and delivery
- `lib/split.ts`: split, balance and settle-up math (integer cents)
- `lib/voters.ts`, `lib/dates.ts`: voting
- `app/actions.ts`, `app/vote/actions.ts`, `app/login/actions.ts`, `app/admin/actions.ts`: Server Actions
- `app/avatar/[seed]/route.ts`: generated profile pictures
- `app/api/shares/route.ts`: shares API (unpaid shares, record payments)
- `app/api/transfers/assign/route.ts`: assign an unmatched transfer by its reference
