# PLAYBOOK — osrs-clan-bot

> Operations manual. Read README.md first for context; this file is PROCEDURE.
> Tier rule: **Sonnet executes what's written here; Opus may change it (log why in
> Maintenance); Eric approves anything public or irreversible.** Not covered here ->
> stop, leave a note, don't improvise.
>
> Provenance: created 2026-07-04 (Fable-week Track 5). See workspace [PLAYBOOKS.md] for
> the doc-role model and [_fable_week/playbooks-report.md] for why this exists.
>
> No CLAUDE.md exists for this repo (README-driven). This file does not duplicate
> README.md's architecture map, command table, or setup walkthrough: read those
> there.

## 1. System map

- **What**: ToS-safe Discord bot for "The Dawg Pound" OSRS friend clan. Cloudflare
  Worker answers 11 slash commands from Cloudflare D1; the only machine-driven
  recurring op is a nightly cron that refreshes every tracked player via the
  **Wise Old Man** API, stores a snapshot (skills + boss KC + activities),
  announces new rare drops **and milestones** (99s/maxes/KC via WOM achievements),
  and optionally auto-posts the weekly gains board.
- **Second, optional data path (added 2026-07-18)**: `POST /dink`. Clanmates'
  RuneLite **Dink** plugin pushes real-time in-game events (loot, boss KC + PB
  times, pets, clues, levels…) to the Worker; the bot normalizes them
  (`src/dink.ts`), stores them in `dink_events`, and serves `/loot` + `/pb` from
  D1. **Silent capture — no channel posts** (never double-posts against a clan's
  raw Dink→Discord feed). Additive + per-player opt-in: WOM stays the baseline for
  everyone. Gated by `DINK_SECRET` (a Worker secret) **and** roster-gated (only
  tracked RSNs are stored). Only the public event tier is stored — deaths/trades/
  GE are dropped on arrival (`CAPTURED_TYPES` in `src/dink.ts`). Player setup:
  `DINK_SETUP.md`. Full menu/roadmap: `DINK_ROADMAP.md`.
- **Live URL**: `https://osrs-clan-bot.ericbackman81.workers.dev`
- **Schedule**: nightly cron `0 8 * * *` (08:00 UTC), `osrs-clan-bot/wrangler.jsonc`
  `triggers.crons`. Registered in workspace [`AUTOMATION.md`](../AUTOMATION.md#L101)
  under Layer 3 (Cloudflare Worker crons).
- **D1 database**: `osrs_clan` (binding `DB`, id `ac74f21d-1ae4-4fa8-b118-a67f829ddd18`: `wrangler.jsonc`). Tables: `settings`, `players`, `snapshots` (append-only,
  one row per player per capture), `skill_xp`, `boss_kc`, `activity_score`
  (per-snapshot child rows), and `announced_milestones` (milestone dedup): see
  `schema.sql`. `boss_kc`/`activity_score`/`announced_milestones` were added
  2026-07-08 (§8); apply with the additive `wrangler d1 execute ... --file schema.sql`
  step (OP-4) before deploying the code that reads them. `dink_events`
  (append-only Dink push events; idempotent on a stable `dedup_key`) was added
  2026-07-18 (§8) — same additive OP-4 apply step.
- **Source of truth**: Wise Old Man (`api.wiseoldman.net/v2`) is the baseline
  stats source; D1 is the store. Discord's 3s interaction deadline means commands
  always answer from D1, never call WOM live (exception: `/track add` grabs one
  immediate snapshot: `src/index.ts` `handleTrack`, sub `add`). **Dink** is a
  second, optional source that pushes to D1 via `/dink` (not a WOM replacement).
- **Roster self-heal**: the core roster is declared in the `SEED_PLAYERS`
  Worker secret and reconciled into `players`
  (INSERT OR IGNORE) on every interaction (marker-guarded on the `seed_applied`
  setting) and unconditionally on the nightly cron: survives a wiped/reset D1
  with no manual `/track add`. Additive only: never removes `/track add` players
  or clobbers `/iam` links (`src/store.ts` `ensureSeedPlayers`; `ensureSeed` in
  `src/index.ts`). See OP-5.
- **Entry points**: `src/index.ts` `fetch()` (routes `/interactions` **and**
  `POST /dink` -> `handleDink`) and `scheduled()` (cron) -> `runDailySnapshot()`.
- **Eric's metric**: `scorePlayer()` in `src/scoring.ts` (line 44) ranks the
  leaderboard: owner:Eric, see section 5.
- **No staging.** The guild is production. Verify changes with ephemeral,
  read-only commands (`/help`, `/stats`) in the live server, never test posts.

## 2. Health check: run first

Confirm last night's cron actually landed a snapshot for every tracked player.

```bash
cd osrs-clan-bot
npx wrangler d1 execute osrs_clan --remote --command "SELECT captured_at, COUNT(*) AS n FROM snapshots GROUP BY captured_at ORDER BY captured_at DESC LIMIT 3"
```

**Expected output**: 3 rows, most-recent `captured_at` within the last ~24h
(cron runs 08:00 UTC), and `n` for that row equal to the tracked-player count,
cross-check with:

```bash
npx wrangler d1 execute osrs_clan --remote --command "SELECT COUNT(*) AS tracked FROM players"
```

If `n` < `tracked`, one or more players silently failed that night (see section 4
"player skipped"). If there's no row for last night at all, the cron itself
didn't fire or `runDailySnapshot` threw before the per-player loop: check:

```bash
npx wrangler tail osrs-clan-bot
```

(live tail only, it does not show past invocations; for historical cron runs
use the Cloudflare dashboard: Workers & Pages -> osrs-clan-bot -> Logs, or
Triggers -> Cron Triggers to see recent invocation times/status.)

Also sanity-check settings are what's expected:

```bash
npx wrangler d1 execute osrs_clan --remote --command "SELECT * FROM settings"
```

Expect a `schedule` row (`daily`/`weekly`/`off`) and, if not `off`, a
`post_channel_id` row.

## 3. Operations

### OP-1: Verify the nightly snapshot + auto-post

- **Trigger**: routine, run this whenever asked "did the bot post last night" /
  as part of any health check.
- **Steps**: run the Health Check queries above.
- **Verify**: snapshot row count for the latest `captured_at` == tracked-player
  count; if `schedule` is `daily` or (`weekly` AND today is Monday UTC), a
  "Weekly gains" embed should exist in the configured Discord channel around
  08:00 UTC.
- **If it fails**: see section 4. A **missing weekly board on a non-Monday when
  schedule='weekly' is expected, not a failure** (`isMonday` check,
  `src/index.ts` ~line 328).
- **Note (for editors):** the "row count == tracked players" verify relies on
  `capturedAt` being set **once per cron run** (`src/index.ts` ~line 291, before
  the per-player loop). If a future edit moves it inside the loop (true per-player
  timestamps), `GROUP BY captured_at` silently returns one row per player and this
  check breaks: change the query too.

### OP-2: Deploy a code change

- **Trigger**: after any edit under `src/` or `scripts/`.
- **Pre-flight**: `cd osrs-clan-bot`
- **Steps**:
  ```bash
  npm test          # vitest run — test/scoring.test.ts must stay green
  npm run check     # tsc --noEmit
  npm run deploy    # wrangler deploy
  ```
- **Verify**: all three commands exit 0. Then run a read-only command in the
  live Discord server, `/help` or `/stats <rsn>`, and confirm it responds.
  **Never post a test message to the live channel** (see section 7).
- **If it fails**: `npm test` red on a `scorePlayer`/`rankGains` change usually
  means monotonicity broke (section 5): do not weaken the test to pass it.
  `npm run deploy` failing on auth means the Cloudflare API token/login expired;
  re-run `npx wrangler login` (interactive, do not pipe credentials).

### OP-3: Re-register slash commands

- **Trigger**: only when command definitions in `scripts/register.mjs` change
  (new command, new option, new choice).
- **Pre-flight**: `DISCORD_TOKEN` must be resolvable, from `.dev.vars`
  (gitignored, copy from `.dev.vars.example`) or already in the environment.
  App/guild IDs come from `wrangler.jsonc` `vars` (public, not secret).
- **Steps**:
  ```bash
  npm run register
  ```
- **Verify**: console prints `Registered 11 commands to guild 690589122833678427.`
  (count matches however many top-level commands are in `scripts/register.mjs`
  at the time — 12 after the 2026-09-27 `/dink setup` addition; 11 after `/loot` + `/pb`). The
  new/changed command appears in the Discord guild **immediately.** It's
  guild-scoped, not global.
- **If it fails**: exit code 1 with `Missing config...` means `DISCORD_TOKEN` /
  `DISCORD_APPLICATION_ID` / `GUILD_ID` didn't resolve: check `.dev.vars`
  exists and is non-empty. **Never enter `DISCORD_TOKEN` by piping it through
  PowerShell** — BOM corruption (workspace-wide gotcha); enter it via
  `npx wrangler secret put DISCORD_TOKEN` interactively, or write `.dev.vars`
  directly with a file-write tool, not a piped echo.

### OP-4: D1 schema change (additive only)

- **Trigger**: rare, adding a feature that needs a new table/column (e.g. a
  deferred Dink named-drops feature).
- **Pre-flight**: confirm the new SQL is `CREATE TABLE IF NOT EXISTS` /
  `ALTER TABLE ... ADD COLUMN` style: additive only. Non-additive changes
  (`DROP`, destructive `ALTER`) are out of scope for this playbook: stop, see
  section 6.
- **Steps**:
  ```bash
  npx wrangler d1 execute osrs_clan --file schema.sql --remote
  ```
- **Verify**: `npx wrangler d1 execute osrs_clan --remote --command "SELECT * FROM <new_table> LIMIT 1"` runs without error (empty result is fine, proves the table exists).
- **If it fails**: SQL error on apply means the statement wasn't idempotent,
  fix `schema.sql` to `IF NOT EXISTS` form and re-run (safe to re-run in full,
  per file header comment).

### OP-5: Populate or update the seed roster (self-heal source)

- **What it is**: `SEED_PLAYERS` (a Worker secret) is the
  declarative core roster, reconciled into `players` by `ensureSeedPlayers`
  (`src/store.ts`): marker-guarded on every interaction (`seed_applied` setting),
  unconditional on the nightly cron (`runDailySnapshot`). This is what makes an
  emptied `players` table self-heal. **Seed only ADDS.** Never removes
  `/track add` extras, never overwrites an `/iam` link (`WHERE ... discord_user_id
  IS NULL` guard).
- **Trigger**: first deploy of this feature; whenever the core roster changes for
  good; or to make the roster survive a future D1 reset.
- **Populate from the LIVE roster (no retyping)**:
  ```bash
  npx wrangler d1 execute osrs_clan --remote --command "SELECT group_concat(display_name || CASE WHEN discord_user_id IS NOT NULL THEN '=' || discord_user_id ELSE '' END, ', ') AS seed_players FROM players"
  ```
  Paste the value at the prompt of `npx wrangler secret put SEED_PLAYERS`. No separate
  `wrangler deploy` is needed, because `secret put` deploys a new version itself. The
  one exception was the 2026-10-30 cutover from a var, which deployed first (see §8). Never
  put it in `wrangler.jsonc`: the repo is PUBLIC.
- **Verify**: after a command/cron, `SELECT value FROM settings WHERE key='seed_applied'`
  equals the `SEED_PLAYERS` string; `/track list` shows everyone.
- **If it fails**: a player didn't seed → check its entry is `RSN` or
  `RSN=discordId` (digits-only id). `npx wrangler secret delete SEED_PLAYERS` disables the feature.

### OP-6: Set / rotate the Dink secret + verify the `/dink` endpoint

- **What it is**: `DINK_SECRET` is a Worker **secret** that every member's own key
  is derived from (`…/dink?key=<discord id>.<code>`, see `dinkKeyFor`). A key only
  posts for players linked to that Discord account. Until 2027-01-31 the secret
  itself is also accepted, because everyone set up before 2026-12-26 pasted it: the
  log line `still uses the shared key` names who has to run `/dink setup` again. It gates `POST /dink`:
  no/blank secret → the endpoint 503s (fails closed); wrong key → 401. It is NOT
  in `wrangler.jsonc` (that's public) and NOT in this repo.
- **Trigger**: first enable of the Dink feature; whenever the key is rotated
  (e.g. someone leaked the URL).
- **Set it**:
  ```bash
  npx wrangler secret put DINK_SECRET   # interactive — paste a random string; don't pipe it (BOM, §7)
  ```
- **Verify the endpoint is live and gated** (no D1 write happens — bad key is
  rejected before any parse):
  ```bash
  curl -s -o /dev/null -w "%{http_code}\n" -X POST "https://osrs-clan-bot.ericbackman81.workers.dev/dink?key=WRONG"
  # expect 401 (endpoint up, key gating works). 503 = DINK_SECRET not set yet.
  ```
  Then confirm a real event lands: have one clanmate (already set up per
  `DINK_SETUP.md`) get a drop or boss kill, wait a few seconds, and run `/loot`
  or `/pb` in Discord — or check the row count:
  ```bash
  npx wrangler d1 execute osrs_clan --remote --command "SELECT type, COUNT(*) n FROM dink_events GROUP BY type ORDER BY n DESC"
  ```
- **Share the key** by pointing clanmates at `/dink setup`: it replies
  ephemerally with the member's own webhook URL, key filled in, to members linked to a
  player an admin added (`/track add` or the seed); admins always pass. A member
  can still `/iam` onto an unlinked admin-added RSN, so the real boundary is
  "server members", accepted for a friends-only server. After a rotation, everyone re-runs it and
  re-pastes. Never put the key in the repo or a public channel.
- **If it fails**: 401 for a clanmate who has the right key → check for a trailing
  space/newline in their pasted URL. Events arriving but not stored → the sender's
  RSN isn't in `players` (roster gate) — `/track add` them; or the event type is
  intentionally dropped (not in `CAPTURED_TYPES`, e.g. DEATH/GE/TRADE).

### OP-7: Set / rotate the Wise Old Man API key

- **What it is**: `WOM_API_KEY`, an optional Worker **secret** sent as `x-api-key`.
  Without it WOM limits by IP address, which a Worker shares with other Cloudflare
  customers. With it the bot has its own limit (100 requests a minute).
- **Get one**: Eric asks in the #support channel of WOM's Discord, linked from
  <https://docs.wiseoldman.net/api#rate-limits--api-keys>.
- **Set it**:
  ```bash
  npx wrangler secret put WOM_API_KEY   # interactive; don't pipe it (BOM, §7)
  ```
- **Verify**: after the next nightly run, the health-check count query (§2) shows a
  fresh `captured_at` with one row per tracked player.
- **If it fails**: a wrong key makes WOM answer 403 to every call. Set it again, or
  `npx wrangler secret delete WOM_API_KEY` to go back to no key.

## 4. Failure modes & recovery

| Symptom | Cause | Fix | Verify |
|---|---|---|---|
| One player missing from last night's snapshot batch | Per-player WOM call failed (404/renamed/rate-limited): caught individually, `console.error`, loop continues (`src/index.ts` `runDailySnapshot`, the `try/catch` around `wom.updatePlayer`) | Usually self-heals — WOM tracks renames server-side (`src/wom.ts` header comment). Check `npx wrangler tail osrs-clan-bot` while re-triggering, or wait for tomorrow's run | Re-run the health-check count query the next day; row count matches tracked players |
| No new snapshots for anyone, night after night | WOM is refusing every call. 429: the shared outgoing IP is over WOM's limit and no `WOM_API_KEY` is set. 403: the key is wrong | OP-7 | A fresh `captured_at` with one row per tracked player |
| No rare-drops message posted overnight | Either no one's collection-log count rose, or the announce step threw (`drops announce skipped: ...` in logs) | Check `wrangler tail` / CF dashboard logs for that string; if `schedule='off'` or `post_channel_id` unset in `settings`, that's expected: check via the settings query in section 2 | `SELECT * FROM settings` shows `post_channel_id` set and `schedule != 'off'` |
| No milestone message ever posts, or a player's history never announces | **Expected on a player's FIRST cron after 2026-07-08:** they're seeded silently (all current achievements recorded, nothing announced) so we don't dump years of 99s at once, real milestones announce from the *next* one earned. Also expected if `schedule='off'`/no channel. Per-player fetch errors log `milestones skipped for <name>: ...` | Confirm the player has a row in `announced_milestones` (seeding ran): `SELECT COUNT(*) FROM announced_milestones WHERE rsn='<canonical rsn>'`. If a specific fetch fails, check `wrangler tail` for the skip line, usually a transient WOM 404/429, self-heals next night | A milestone earned *after* the seeding night appears in the channel; `announced_milestones` has a `__seeded__` sentinel row for that player |
| A player's milestone announces twice | Dedup relies on stable WOM achievement `name` strings keyed by canonical `rsn`; a mid-flight rsn change could re-seed under a new key | Rare: confirm the `rsn` in `players` matches what `announced_milestones` used; do not delete rows to "fix" (that re-announces). Escalate if it recurs | Each `(rsn, milestone)` pair appears once in `announced_milestones` (PRIMARY KEY enforces it) |
| No weekly board posted | `auto-post skipped: ...` logged, OR `schedule='weekly'` and today isn't Monday UTC (expected, not a bug), OR `schedule='off'` | Check logs for the skip message; check `isMonday` logic only applies when `schedule='weekly'` | Settings query + `new Date().getUTCDay() === 1` check |
| `/leaderboard` or `/drops` says "not enough history" for a newly-added roster | Gains need **two** nightly snapshots as a baseline: expected for brand-new players (README callout) | None needed: wait for the next nightly cron | `/stats <rsn>` should already work (immediate snapshot on `/track add`); `/leaderboard` works after night 2 |
| Roster empty / players vanished after a redeploy or DB reset | The `players` table was emptied (fresh/reset D1, or writes went to a local `wrangler dev` DB) — **not** caused by `wrangler deploy`, which never touches D1 | Self-heals from `SEED_PLAYERS`: run any command (marker-guarded) or wait for the nightly cron (unconditional). If `SEED_PLAYERS` is empty, populate it (OP-5). Restores roster + links, **not** lost snapshot history | `SELECT COUNT(*) FROM players` matches the roster; `/track list` shows everyone; `/leaderboard` recovers after two fresh snapshots |
| `npm run register` exits 1 with a config message | `DISCORD_TOKEN`/`DISCORD_APPLICATION_ID`/`GUILD_ID` didn't resolve | Confirm `.dev.vars` exists (copy from `.dev.vars.example`) with a valid token, or the env var is set in-shell | Re-run `npm run register`; expect the `Registered N commands...` success line |
| Interactions return HTTP 401 / Discord shows "app didn't respond" | `DISCORD_PUBLIC_KEY` mismatch, or the Discord bot token was rotated/expired without updating the Worker secret | Confirm `DISCORD_PUBLIC_KEY` in `wrangler.jsonc` matches the Developer Portal; if the token itself is bad, this is a stop-condition (section 6): token rotation is Eric's | `/help` responds successfully in Discord after the secret is corrected |
| A `scorePlayer`/`rankGains` edit breaks monotonicity | More XP in a skill lowered a player's score | `npm test`: `test/scoring.test.ts` "monotonicity" case goes red | Fix the scoring function until `npm test` is green; never edit the test to force a pass |
| `/loot` or `/pb` says "No Dink … captured yet" for everyone | `DINK_SECRET` unset (endpoint 503s), no clanmate has set up the webhook, or the endpoint URL is wrong | OP-6: confirm the secret is set (`curl` returns 401 not 503) and at least one clanmate followed `DINK_SETUP.md`. Empty state is **expected** until someone opts in — WOM commands are unaffected | `SELECT COUNT(*) FROM dink_events` > 0; the row appears after a real in-game event |
| A clanmate's drops/PBs never appear, but others' do | Their RSN isn't in `players` (roster gate silently ignores the event), or they didn't enable the matching Dink notifier (Loot / Kill Count) | `/track add <rsn>` (or `/iam`); have them tick the notifier. Check `wrangler tail` for `dink: ignoring … from untracked '<name>'` | Their events appear in `dink_events` after the next drop/kill |
| Same drop counted twice on `/loot` | Would require two DB rows with different `dedup_key` for one event — shouldn't happen (stable natural key + INSERT OR IGNORE) | Rare — inspect the two rows' `dedup_key`; if a Dink schema change altered a keyed field, reconcile in `dedupKeyFor` (`src/dink.ts`). Do **not** hand-delete rows | Each real event has exactly one `dink_events` row (UNIQUE on `dedup_key`) |
| `POST /dink` returns 401 for a set-up clanmate | Wrong/rotated key, or a trailing space/newline in their pasted webhook URL | Have them re-run `/dink setup` and re-paste the URL on one line | `curl … ?key=<correct>` with a minimal body no longer 401s |

## 5. Tuning knobs

| Param | Where | Current | Safe range | Owner |
|---|---|---|---|---|
| `scorePlayer()` leaderboard metric | `src/scoring.ts:44` (boxed "MAKE IT YOURS" comment); design twin `data_explorer/osrs/scoring.py` | raw-XP sum | any monotonic function of `SkillGain[]`: more XP in a skill must never lower score (`test/scoring.test.ts` enforces this) | **Eric.** Propose a new metric, never change ranking semantics unilaterally |
| Milestone chattiness (`milestones_mode`) | **D1 `settings`, live via `/config milestones`** (admin Discord command, no redeploy). Mode → filter is `shouldAnnounceMilestone(m, mode)` in `src/milestones.ts` | `all` (default when unset) | `all` = life milestones (99s/maxes/100m/200m/combat) + boss-KC; `big` = life only; `off` = none (`test/milestones.test.ts` pins the mapping) | **Admins (Eric/Stevie)** via `/config`. Cron records every processed WOM milestone, so changing modes never floods history |
| Boss-KC milestone interval (`boss_kc_interval`) | **D1 `settings`, live via `/config bosskc`** (admin, no redeploy). Computed from `boss_kc` snapshots via `crossedMultiple()` in `src/milestones.ts`, NOT WOM achievements (whose thresholds jump 200→500→1000) | `100` (default when unset/invalid) | any positive int; UI offers 25/50/100/250: lower = more shout-outs. Only fires when `milestones_mode='all'` | **Admins (Eric/Stevie)** via `/config`. Per-night diff, so each crossing announces exactly once (no dedup table) |
| Auto-post channel + cadence | D1 `settings` table, set via `/config channel` / `/config schedule` (admin-only Discord command) | varies per clan config: read via `SELECT * FROM settings` or `/config show` | `daily` / `weekly` / `off` | **Admins (Eric/Stevie)** via Discord command: not a file edit |
| Cron time | `wrangler.jsonc` `triggers.crons` | `"0 8 * * *"` (08:00 UTC) | any valid cron string; keep once-daily | agent (mechanical, redeploy required after changing) |
| WOM politeness delay between players | `src/index.ts` `runDailySnapshot`, ~line 300, `setTimeout(r, 300)` | 300ms | do not shrink — WOM asks for polite, identifiable usage (also see `src/wom.ts` `USER_AGENT`) | agent, but treat as a floor not a target |
| Leaderboard/drops display cap | `src/index.ts` `boardLines(ranked, limit = 15)` line 61; `/drops` handler `.slice(0, 15)` line 258 | 15 | cosmetic: any positive integer | agent |
| Core seed roster | Worker secret `SEED_PLAYERS`; reconciled by `src/store.ts` `ensureSeedPlayers` (OP-5) | set in the secret, not in the repo | comma-sep `RSN`/`RSN=discordId`; additive only (never removes/clobbers) | agent may edit the *string*; **membership** is Eric's call |
| Seed merge policy (seed vs `/iam`) | `src/store.ts` `ensureSeedPlayers`, the `WHERE ... discord_user_id IS NULL` guard | member's `/iam` link wins over the seed | flip to seed-wins only with Eric's OK — would overwrite members' self-set links | **Eric** |
| `dropScore()` "biggest drop" metric | `src/dink.ts` (boxed "MAKE IT YOURS" comment); `test/dink.test.ts` pins the baseline | raw gp value | any function of (value, rarity) — e.g. weight rarity to reward luck over gear. If it leans on rarity, widen `topLootRowsSince`'s value-ordered prefilter too | **Eric** — it's a ranking-semantics call, like `scorePlayer` |
| Dink privacy allowlist (`CAPTURED_TYPES`) | `src/dink.ts` — the set of stored event types | public tier only (loot/KC/pet/clue/level/quest/diary/CA/…); DEATH/GE/TRADE/GROUP_STORAGE/CHAT dropped on arrival | adding a type = the bot starts storing + can surface it; **what the clan broadcasts is Eric's call** (§6). Removing a type stops new capture (no backfill) | **Eric** approves opting a sensitive type in; agent may edit the set on his say-so |
| `DINK_SECRET` (endpoint key) | Worker **secret** (`wrangler secret put DINK_SECRET`); set/rotate via OP-6 | set out-of-band (not in repo) | any random string; rotate if leaked. Blank/unset → `/dink` fails closed (503) | agent may rotate (mechanical); Eric holds/shares the value |

## 6. Escalate to Eric (stop conditions)

- Any non-additive D1 change (dropping/rewriting `snapshots`, the append-only
  gains history has **no documented backup**).
- Discord token appears leaked, or Discord REST calls start failing with 401:
  token rotation happens in the Developer Portal, Eric's account.
- Wise Old Man starts returning repeated 429s across the whole roster (not one
  player): a contact/API-key decision is Eric's, not a code fix.
- Any request to build a still-deferred feature: a CF dashboard, or `/ask` (LLM
  command reading `ANTHROPIC_API_KEY` per `.dev.vars.example`) — unbuilt product
  decisions pending Eric. (Dink **named-item drops** shipped 2026-07-18, §8.)
- Expanding what the Dink layer captures or posts beyond the shipped scope:
  opting a **privacy-sensitive** type into `CAPTURED_TYPES` (deaths, GE, trades,
  group storage, chat), or turning on **real-time channel posting** for Dink
  events (currently silent-capture only). Both change what the clan sees / what
  personal data is stored — Eric's call, per `DINK_ROADMAP.md` privacy tiers.
- Changing what the bot posts publicly in the clan channel beyond what
  `/config` already exposes (new message formats/cadence) — Eric approves what
  the clan sees.
- Changing `scorePlayer`'s ranking semantics (not mechanical fixes): propose,
  don't ship.

## 7. Do-not list

- **Never** run `DROP`/`DELETE`/destructive `UPDATE` against the remote
  `osrs_clan` D1. Schema changes must stay additive (`CREATE ... IF NOT EXISTS`
  pattern in `schema.sql`).
- **Never** commit or print `.dev.vars` or any `*.env` file (gitignored;
  `.gitleaks.toml` present). `DISCORD_TOKEN` enters only via interactive
  `npx wrangler secret put DISCORD_TOKEN`: never piped through PowerShell
  (BOM corruption; workspace-wide gotcha).
- **Never** keep a plaintext bot token in a working file at the repo root. Secrets
  belong in `wrangler secret put` (production) or `.dev.vars` (local, gitignored).
  `.gitignore` covers `.dev.vars`, `*.env` and `*.vars`; verify a new secret file
  is matched by one of those rules *before* any repo-wide action (`git add -A`,
  tarball, zip-and-send), and treat exposing or committing one as equivalent to
  leaking `DISCORD_TOKEN` (§6 stop condition).
- **Never** post test/debug messages to the live Discord channel: it's a real
  friend group's server. Verify with ephemeral, read-only commands (`/help`,
  `/stats`) instead.
- **Never** shrink or remove the WOM `User-Agent` (`src/wom.ts`) or the 300ms
  per-player delay (`src/index.ts`): the free WOM API asks for polite,
  identifiable usage; losing that risks the whole roster getting rate-limited.
- **Never** add game-automation features — no logging in, clicking, or
  automating gameplay. The bot observes and reports only; this is the hard,
  non-negotiable ToS boundary.
- **RuneLite/Dink integration is now allowed** (revised 2026-07-18, Eric-approved,
  §8). Rationale: Dink is ToS-safe — it *observes the player's own client and
  reports*, exactly like the bot; RuneLite is Jagex-sanctioned. The old "no
  plugin-dependent features" line was about **zero-install friction**, not safety,
  and the clan opted in. Guardrails that remain: (a) WOM stays the universal
  baseline — Dink is additive, never a replacement, so a non-Dink member loses
  nothing; (b) capture only the public tier (`CAPTURED_TYPES`); (c) silent-capture
  — no new public posting without Eric (§6).
- **Do not** change `scorePlayer`'s ranking semantics without Eric: it's
  explicitly his metric. Mechanical/refactor changes must keep
  `test/scoring.test.ts` green.

## 8. Maintenance

Update this playbook in the SAME change as any operation change.

- 2026-07-04: initial playbook created (Fable-week Track 5), grounded against
  README.md, wrangler.jsonc, schema.sql, src/*.ts, scripts/register.mjs,
  test/scoring.test.ts, and AUTOMATION.md L101.
- 2026-07-08 — **zero-install feature batch** (Eric-picked): milestone
  announcements (`src/milestones.ts` + `announced_milestones` table + nightly
  achievements fetch in `runDailySnapshot`), and `/boss` + `/clues` leaderboards
  (`boss_kc`/`activity_score` tables + `handleBoss`/`handleClues`). New public
  message format = the "🎉 Milestones!" nightly embed (Eric-approved). New tuning
  knob `shouldAnnounceMilestone` (§5). Deploy order: apply schema (OP-4) → deploy
  (OP-2) → re-register 9 commands (OP-3). First cron post-deploy seeds milestones
  silently (§4). Deferred, still pending Eric: weekly SOTW (needs a WOM group +
  verification code as a secret), Dink named drops, `/ask`.
- 2026-07-08 — **boss-KC milestones + live tuning** (Stevie feedback: not maxed,
  wanted per-100-KC shout-outs; WOM achievements only fire at 10/50/100/200/500/
  1k/5k). Boss-KC milestones now computed from `boss_kc` snapshots via
  `crossedMultiple()` (not WOM), at a live-tunable interval (`/config bosskc`,
  default 100). WOM boss-KC achievements are now suppressed in `shouldAnnounceMilestone`
  to avoid dupes. `all` mode = life + boss-KC; `big` = life only. No schema/table
  change (reuses `boss_kc`); still 9 top-level commands. Deploy = redeploy + (no new
  register needed unless the `/config bosskc` subcommand is being added: it is, so
  re-register).
- 2026-07-09 — **self-healing seed roster**. `SEED_PLAYERS` (`wrangler.jsonc`,
  RSN-only: public repo) reconciled into `players` via `ensureSeedPlayers`
  (`src/store.ts`); interaction path marker-guarded on a `seed_applied` setting,
  cron path unconditional (`ensureSeed`/`runDailySnapshot`, `src/index.ts`).
  Motivation: roster was imperative-only (`/track add`), so an emptied `players`
  table forced manual re-entry. Additive: never removes `/track add` players or
  clobbers `/iam` links. Parser `parseSeedRoster` unit-tested (`test/seed.test.ts`).
  Added OP-5, a §4 failure row, two §5 knobs. **Incident note:** landed after an
  accidental deploy of a stale branch briefly regressed prod (missing milestones/
  boss/clues); caught via a stray `boss_kc_interval` setting, rolled back
  (`wrangler rollback`), then seed was ported here and redeployed clean (version
  877b7bc8). Lesson: check `wrangler deployments` + all branches for what's live
  before deploying. **Context (external to the bot):** the clan adopted a RuneLite
  **Dink → Discord** live drop feed (client→webhook, no bot code) for real-time
  named drops; the Phase-2 *bot-side* named-drop leaderboard (webhook receiver +
  `drops` table) remains deferred per §6.
- 2026-07-18 — **Dink receiver shipped (Phase 0 + Phase 1)**. The whole clan now
  runs Dink, so Eric lifted the "no plugin-dependent features" boundary (§7,
  revised — safety was never the issue; it was zero-install friction, now moot).
  New: `POST /dink` route + `handleDink` (auth via `DINK_SECRET`, roster-gated,
  multipart/JSON body, silent capture) in `src/index.ts`; pure normalizer
  `src/dink.ts` (`parseDinkEvent`, privacy allowlist `CAPTURED_TYPES`, tunable
  `dropScore`, `formatGp`/`formatDuration`); `dink_events` table (additive) +
  Store methods; `/loot` + `/pb` commands (9→11). Tests: `test/dink.test.ts` (13).
  **Deliberately NOT shipped** (still Eric-gated, §6): real-time channel posting
  (silent-capture only, so no double-post vs the raw Dink→Discord feed) and the
  privacy-sensitive tiers (deaths/GE/trades — dropped on arrival). New docs:
  `DINK_ROADMAP.md` (full menu), `DINK_SETUP.md` (player onboarding). New knobs
  (§5): `dropScore`, `CAPTURED_TYPES`, `DINK_SECRET`. New op: OP-6 (secret +
  endpoint verify). **Deploy order**: `wrangler secret put DINK_SECRET` (OP-6) →
  apply schema (OP-4, adds `dink_events`) → deploy (OP-2) → re-register 11
  commands (OP-3). All 37 tests green + `tsc` clean pre-deploy. First real event
  from a set-up clanmate confirms the path (OP-6 verify).
- 2026-10-30 — **seed roster moved to a secret**. `SEED_PLAYERS` left `wrangler.jsonc`
  so players' names are not in the public repo; the code is unchanged. **Deploy order**:
  deploy (OP-2) to drop the var, then `wrangler secret put SEED_PLAYERS`, because a var and
  a secret cannot share a name. Unset in between is safe: seeding returns early and D1 keeps
  the roster.
- 2026-12-22 — **nightly stats outage and repeated drop posts**. No snapshot was stored
  after 2026-10-25 because WOM answered 429 to every call. The rare-drops and boss-KC
  announcements compared a player's last two snapshots whatever their age, so an old
  drop could be posted again each night. Both now need a snapshot from the current run.
  Added optional `WOM_API_KEY` (OP-7).
