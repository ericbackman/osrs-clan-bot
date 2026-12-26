// Worker entry points: fetch() handles Discord interactions, scheduled() runs the
// daily WOM snapshot + optional auto-post. Routing only — logic lives in the
// store/wom/scoring modules. Mirrors picks-worker/src/index.ts.

import {
  Env,
  InteractionType,
  ResponseType,
  EPHEMERAL,
  EMBED_COLOR,
  verifyDiscordRequest,
  editOriginalResponse,
  postToChannel,
  option,
  subcommand,
  subOption,
  userId,
} from "./discord";
import { Store, canonicalRsn, parseSeedRoster, SEEDED, type GainRow, type PlayerRow } from "./store";
import * as wom from "./wom";
import { rankGains, type RankedPlayer } from "./scoring";
import {
  shouldAnnounceMilestone,
  milestoneEmoji,
  crossedMultiple,
  prettyBoss,
  DEFAULT_BOSS_KC_INTERVAL,
  type MilestoneMode,
} from "./milestones";
import { parseDinkEvent, dropScore, formatGp, formatDuration, dinkSetupMessage, dinkKeyFor, SHARED_KEY_UNTIL } from "./dink";

const DAY_MS = 86_400_000;

/** Clue-scroll tiers -> WOM activity metric keys (for /clues). */
const CLUE_TIERS: Record<string, string> = {
  all: "clue_scrolls_all",
  beginner: "clue_scrolls_beginner",
  easy: "clue_scrolls_easy",
  medium: "clue_scrolls_medium",
  hard: "clue_scrolls_hard",
  elite: "clue_scrolls_elite",
  master: "clue_scrolls_master",
};

/** window choice -> number of days. */
function windowDays(window: string | undefined): number {
  return window === "day" ? 1 : window === "month" ? 30 : 7;
}

/** Parse the `boss_kc_interval` setting; fall back to the default if unset/invalid. */
function parseBossKcInterval(raw: string | null): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_BOSS_KC_INTERVAL;
}

/** Best-effort map a typed boss name to a WOM metric key ("K'ril" -> "kril_tsutsaroth" is on the user; we just normalize spacing/case). */
function normalizeBoss(name: string): string {
  return name.trim().toLowerCase().replace(/['`]/g, "").replace(/[\s-]+/g, "_");
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// User-supplied strings (RSNs) are echoed into non-ephemeral messages; without
// this an RSN like "@everyone" would ping the whole server.
const NO_MENTIONS = { parse: [] };

function reply(content: string, ephemeral = true): Response {
  return json({
    type: ResponseType.CHANNEL_MESSAGE,
    data: { content, flags: ephemeral ? EPHEMERAL : 0, allowed_mentions: NO_MENTIONS },
  });
}

function replyEmbed(embed: object, ephemeral = false): Response {
  return json({
    type: ResponseType.CHANNEL_MESSAGE,
    data: { embeds: [embed], flags: ephemeral ? EPHEMERAL : 0, allowed_mentions: NO_MENTIONS },
  });
}

function deferred(ephemeral = false): Response {
  return json({
    type: ResponseType.DEFERRED_CHANNEL_MESSAGE,
    data: { flags: ephemeral ? EPHEMERAL : 0 },
  });
}

function medal(rank: number): string {
  return rank === 1 ? "🥇" : rank === 2 ? "🥈" : rank === 3 ? "🥉" : `#${rank}`;
}

function nameTag(r: RankedPlayer): string {
  return r.discordUserId ? `<@${r.discordUserId}>` : `**${r.displayName}**`;
}

function boardLines(ranked: RankedPlayer[], limit = 15): string {
  return ranked
    .filter((r) => r.xpGained > 0)
    .slice(0, limit)
    .map((r) => `${medal(r.rank)} ${nameTag(r)} — ${r.xpGained.toLocaleString()} xp`)
    .join("\n");
}

/** Render a simple "gained N <unit>" board from GainRow[] (already sorted). */
function gainBoardLines(rows: GainRow[], unit: string, limit = 15): string {
  return rows
    .slice(0, limit)
    .map((r, i) => {
      const who = r.discordUserId ? `<@${r.discordUserId}>` : `**${r.displayName}**`;
      return `${medal(i + 1)} ${who} — ${r.gained.toLocaleString()} ${unit}`;
    })
    .join("\n");
}

function helpEmbed(): object {
  return {
    title: "👋 OSRS Clan Companion",
    color: EMBED_COLOR,
    description:
      "I track the clan's Old School RuneScape stats and gains (via Wise Old Man) " +
      "so we can race XP and flex grinds — nobody has to log into anything.",
    fields: [
      {
        name: "Get on the board",
        value:
          "`/track add <rsn>` — track a player\n" +
          "`/iam <rsn>` — link your Discord to your RSN so you get @-mentioned",
      },
      {
        name: "See stats",
        value:
          "`/leaderboard [day|week|month] [skill]` — the XP gains race\n" +
          "`/drops [day|week|month]` — rare-drop (collection log) race\n" +
          "`/boss [name] [day|week|month]` — PvM KC race (all bosses, or one)\n" +
          "`/clues [tier] [day|week|month]` — clue-scroll casket race\n" +
          "`/stats <rsn | @member>` — a player's current levels & XP",
      },
      {
        name: "Real-time extras (need the RuneLite Dink plugin)",
        value:
          "`/dink setup` — your personal webhook link + the 1-minute RuneLite steps\n" +
          "`/loot [day|week|month]` — named-drop value board + biggest drop\n" +
          "`/pb [boss]` — boss personal-best times (fastest-kill race)",
      },
      {
        name: "Admin controls (Eric & Stevie) — all take effect instantly, no redeploy",
        value:
          "`/config show` — see the bot's current settings\n" +
          "`/config channel #channel` — where I auto-post\n" +
          "`/config schedule daily|weekly|off` — how often I post the gains board\n" +
          "`/config milestones all|big|off` — how chatty milestone shout-outs are\n" +
          "`/config bosskc 25|50|100|250` — announce a boss milestone every N kills",
      },
    ],
    footer: { text: "Built by Eric — admins can tune me live with /config (no redeploy)." },
  };
}

function handleHelp(): Response {
  return replyEmbed(helpEmbed(), true); // ephemeral — only the asker sees it
}

/**
 * Introduce the bot the first time it's used in the server. Interactions-only
 * bots can't see the raw "joined a guild" gateway event, so we greet on first
 * command instead — posted publicly in that channel, then flagged in D1 so it
 * only happens once.
 */
async function maybeGreet(env: Env, store: Store, interaction: any): Promise<void> {
  if (await store.getSetting("greeted")) return;
  const channelId = interaction.channel_id;
  if (!channelId) return;
  await store.setSetting("greeted", "1"); // set first so racing commands don't double-post
  await postToChannel(env, channelId, {
    content: "👋 Thanks for adding me!",
    embeds: [helpEmbed()],
  });
}

/**
 * Reconcile the declarative SEED_PLAYERS roster into D1 so the clan's core
 * members survive any wipe (fresh/reset DB, wrong-env write). Guarded by a
 * marker: steady-state commands do zero writes — it only reconciles when the
 * seed string changed or the marker is gone. A wiped DB drops the marker too,
 * so the roster self-heals on the very next command. Runs off the hot path via
 * ctx.waitUntil, so it never eats into Discord's 3s interaction deadline. The
 * nightly cron reconciles unconditionally as a backstop (see runDailySnapshot).
 */
async function ensureSeed(env: Env, store: Store): Promise<void> {
  const raw = env.SEED_PLAYERS?.trim();
  if (!raw) return;
  if ((await store.getSetting("seed_applied")) === raw) return;
  await store.ensureSeedPlayers(parseSeedRoster(raw), new Date().toISOString());
  await store.setSetting("seed_applied", raw);
}

// ── command handlers ──────────────────────────────────────────────────────────

async function handleTrack(
  env: Env,
  store: Store,
  interaction: any,
  ctx: ExecutionContext,
): Promise<Response> {
  const sub = subcommand(interaction);

  if (sub === "list") {
    const players = await store.listPlayers();
    if (!players.length) return reply("No one tracked yet. Try `/track add <rsn>`.");
    const lines = players.map(
      (p) =>
        `• **${p.display_name}**${p.discord_user_id ? ` — <@${p.discord_user_id}>` : ""}`,
    );
    return reply(`Tracking ${players.length}:\n${lines.join("\n")}`);
  }

  if (sub === "remove") {
    const rsn = String(subOption(interaction, "rsn") ?? "");
    const ok = await store.removePlayer(rsn);
    return reply(ok ? `Removed **${rsn}**.` : `**${rsn}** wasn't tracked.`);
  }

  if (sub === "add") {
    const rsn = String(subOption(interaction, "rsn") ?? "").trim();
    const member = subOption(interaction, "member") as string | undefined;
    const addedAt = new Date().toISOString();
    const by = userId(interaction);
    // Defer: we hit WOM to grab an immediate first snapshot so /stats works now.
    ctx.waitUntil(
      (async () => {
        let text: string;
        try {
          const added = await store.addPlayer(rsn, rsn, by, addedAt);
          const linked = member ? await store.linkDiscord(rsn, member, rsn, by, addedAt) : true;
          if (!linked) {
            const owner = (await store.resolveRsn(rsn, null))?.discord_user_id;
            await editOriginalResponse(env, interaction.token, {
              content: `⚠️ **${rsn}** is already linked to <@${owner}>, not <@${member}>. Nothing changed.`,
              allowed_mentions: { parse: [] },
            });
            return;
          }
          // An admin add vouches for a row first made by /iam (gates /dink setup).
          await store.vouch(rsn, by, member ?? null);
          const p = await wom.updatePlayer(rsn, env.WOM_API_KEY);
          await store.insertSnapshot(canonicalRsn(rsn), addedAt, p);
          text =
            `${added ? "Now tracking" : "Updated"} **${p.displayName}** — ` +
            `${p.overallLevel} total, ${p.overallXp.toLocaleString()} xp` +
            (member ? `, linked to <@${member}>` : "") +
            ".";
        } catch (e) {
          text =
            `Added **${rsn}** to the roster, but couldn't fetch stats yet ` +
            `(${(e as Error).message}). The daily pull will retry.`;
        }
        await editOriginalResponse(env, interaction.token, { content: text });
      })(),
    );
    return deferred();
  }

  return reply("Use `/track add`, `/track remove`, or `/track list`.");
}

async function handleIam(store: Store, interaction: any): Promise<Response> {
  const rsn = String(option(interaction, "rsn") ?? "").trim();
  const uid = userId(interaction);
  const now = new Date().toISOString();
  const linked = await store.linkDiscord(rsn, uid, rsn, uid, now);
  if (!linked) {
    return reply("⚠️ That RuneScape name is already linked to another member.");
  }
  return reply(`Linked you to **${rsn}** — you'll be @-mentioned on the leaderboard.`);
}

async function handleStats(store: Store, interaction: any): Promise<Response> {
  const rsn = (option(interaction, "rsn") as string | undefined) ?? null;
  const member = (option(interaction, "member") as string | undefined) ?? null;
  const row = await store.resolveRsn(rsn, member);
  if (!row) return reply("Couldn't find that player. Add them with `/track add`.");

  const snap = await store.latestSnapshotFor(row.rsn);
  if (!snap) {
    return reply(`No snapshot for **${row.display_name}** yet — the daily pull will grab it.`);
  }
  return replyEmbed(
    {
      title: row.display_name,
      color: EMBED_COLOR,
      description:
        `Total level **${snap.overall_level}**\n` +
        `Overall XP **${snap.overall_xp.toLocaleString()}**\n` +
        `EHP **${snap.ehp.toFixed(1)}**` +
        (snap.collog != null ? `\nCollection log **${snap.collog}**` : ""),
      footer: { text: `as of ${snap.captured_at.slice(0, 10)}` },
    },
    true,
  );
}

async function handleLeaderboard(store: Store, interaction: any): Promise<Response> {
  const window = (option(interaction, "window") as string | undefined) ?? "week";
  const days = window === "day" ? 1 : window === "month" ? 30 : 7;
  const skill = (option(interaction, "skill") as string | undefined)?.toLowerCase();
  const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();

  let players = await store.gainsSince(cutoff);
  if (skill) {
    players = players.map((p) => ({
      ...p,
      skillGains: p.skillGains.filter((g) => g.skill.toLowerCase() === skill),
    }));
  }
  if (!players.length) {
    return reply("Not enough history yet — I need at least two daily snapshots. Check back tomorrow!");
  }

  let ranked: RankedPlayer[];
  try {
    ranked = rankGains(players);
  } catch (e) {
    return reply(`Leaderboard scoring isn't set up yet: ${(e as Error).message}`);
  }

  const lines = boardLines(ranked);
  return replyEmbed({
    title: `🏆 Gains — last ${days}d${skill ? ` · ${skill}` : ""}`,
    color: EMBED_COLOR,
    description: lines || "No gains in this window.",
  });
}

async function handleDrops(store: Store, interaction: any): Promise<Response> {
  const window = (option(interaction, "window") as string | undefined) ?? "week";
  const days = window === "day" ? 1 : window === "month" ? 30 : 7;
  const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();

  const rows = await store.dropGainsSince(cutoff);
  if (!rows.length) {
    return reply(
      "No new collection-log drops in this window yet — needs two snapshots to compare.",
    );
  }
  const lines = rows
    .slice(0, 15)
    .map((r, i) => {
      const who = r.discordUserId ? `<@${r.discordUserId}>` : `**${r.displayName}**`;
      return `${medal(i + 1)} ${who} — ${r.dropsGained} new`;
    })
    .join("\n");
  return replyEmbed({
    title: `💎 Rare drops — last ${days}d`,
    color: EMBED_COLOR,
    description: lines,
  });
}

async function handleBoss(store: Store, interaction: any): Promise<Response> {
  const bossInput = (option(interaction, "boss") as string | undefined)?.trim();
  const days = windowDays(option(interaction, "window") as string | undefined);
  const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();

  if (!bossInput) {
    // No boss named — the "who's been PvMing" board: total KC gained, all bosses.
    const rows = await store.totalBossGainsSince(cutoff);
    if (!rows.length) {
      return reply("No boss KC gained in this window yet — needs two daily snapshots to compare.");
    }
    return replyEmbed({
      title: `☠️ PvM — last ${days}d (all bosses)`,
      color: EMBED_COLOR,
      description: gainBoardLines(rows, "kills"),
    });
  }

  const metric = normalizeBoss(bossInput);
  const rows = await store.bossKcGainsSince(cutoff, metric);
  if (!rows.length) {
    return reply(
      `No **${bossInput}** KC gained in this window. Check the name (I use Wise Old Man's ` +
        `spelling, e.g. \`commander_zilyana\`, \`the_gauntlet\`), or wait for two snapshots.`,
    );
  }
  return replyEmbed({
    title: `☠️ ${bossInput} — last ${days}d`,
    color: EMBED_COLOR,
    description: gainBoardLines(rows, "kc"),
  });
}

async function handleClues(store: Store, interaction: any): Promise<Response> {
  const tier = ((option(interaction, "tier") as string | undefined) ?? "all").toLowerCase();
  const activity = CLUE_TIERS[tier] ?? CLUE_TIERS.all;
  const days = windowDays(option(interaction, "window") as string | undefined);
  const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();

  const rows = await store.activityGainsSince(cutoff, activity);
  if (!rows.length) {
    return reply(
      `No ${tier === "all" ? "" : `${tier} `}clue caskets in this window yet — needs two snapshots.`,
    );
  }
  return replyEmbed({
    title: `📜 Clues — last ${days}d${tier === "all" ? "" : ` · ${tier}`}`,
    color: EMBED_COLOR,
    description: gainBoardLines(rows, "caskets"),
  });
}

/** Render a loot-value board (gp formatted, e.g. "1.23M gp"). */
function lootBoardLines(rows: GainRow[], limit = 15): string {
  return rows
    .slice(0, limit)
    .map((r, i) => {
      const who = r.discordUserId ? `<@${r.discordUserId}>` : `**${r.displayName}**`;
      return `${medal(i + 1)} ${who} — ${formatGp(r.gained)} gp`;
    })
    .join("\n");
}

/**
 * /loot — named-drop value board + the single biggest drop, from Dink events.
 * Empty state distinguishes "no Dink data at all" (point people at the setup
 * guide) from "none in this window" (WOM `/drops` still works either way).
 */
async function handleLoot(store: Store, interaction: any): Promise<Response> {
  const days = windowDays(option(interaction, "window") as string | undefined);
  const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();

  const board = await store.lootValueSince(cutoff);
  if (!board.length) {
    const any = await store.dinkEventCount();
    return reply(
      any === 0
        ? "No Dink loot captured yet. Named-drop tracking needs the RuneLite **Dink** " +
            "plugin pointed at the bot — a one-time webhook paste per person " +
            "(run `/dink setup`). WOM-based `/drops` works without it."
        : `No loot logged in the last ${days}d.`,
    );
  }

  // Biggest drop: re-rank the top value candidates by dropScore() (tunable knob).
  const candidates = await store.topLootRowsSince(cutoff, 25);
  let best = candidates[0];
  let bestScore = best ? dropScore(best.value, best.rarity) : -1;
  for (const c of candidates) {
    const s = dropScore(c.value, c.rarity);
    if (s > bestScore) {
      bestScore = s;
      best = c;
    }
  }

  const embed: any = {
    title: `💰 Loot — last ${days}d`,
    color: EMBED_COLOR,
    description: lootBoardLines(board),
  };
  if (best) {
    const who = best.discordUserId ? `<@${best.discordUserId}>` : `**${best.displayName}**`;
    embed.fields = [
      {
        name: "🏆 Biggest drop",
        value:
          `${who} — ${best.item ?? "loot"} (${formatGp(best.value)} gp)` +
          (best.source ? ` from ${best.source}` : ""),
      },
    ];
  }
  return replyEmbed(embed);
}

/**
 * /pb — boss personal-best times (Dink KILL_COUNT). With a boss: a fastest-kill
 * race for it; without: the clan's most recent PBs. PB times don't exist in WOM
 * or the Hiscores at all — this board is only possible with Dink.
 */
async function handlePb(store: Store, interaction: any): Promise<Response> {
  const bossInput = (option(interaction, "boss") as string | undefined)?.trim().slice(0, 64);

  if (bossInput) {
    const rows = await store.bestPbForBoss(bossInput);
    if (!rows.length) {
      return reply(
        `No personal bests recorded for **${bossInput}** yet. PB times come from Dink ` +
          "(a timed boss kill), so a clanmate needs the webhook set up (`/dink setup`). " +
          'Use the spelling Dink shows (e.g. "Zulrah", "Vorkath", "TzKal-Zuk").',
      );
    }
    const lines = rows
      .slice(0, 15)
      .map((r, i) => {
        const who = r.discordUserId ? `<@${r.discordUserId}>` : `**${r.displayName}**`;
        return `${medal(i + 1)} ${who} — ${formatDuration(r.pbSeconds)}`;
      })
      .join("\n");
    return replyEmbed({
      title: `⏱️ ${bossInput} — fastest kills`,
      color: EMBED_COLOR,
      description: lines,
    });
  }

  const recent = await store.recentPbs(15);
  if (!recent.length) {
    const any = await store.dinkEventCount();
    return reply(
      any === 0
        ? "No personal bests captured yet — PB times need the Dink plugin (run `/dink setup`)."
        : "No personal bests recorded yet. Name a boss too: `/pb boss:Zulrah`.",
    );
  }
  const lines = recent
    .map((r) => {
      const who = r.discordUserId ? `<@${r.discordUserId}>` : `**${r.displayName}**`;
      return `• ${who} — ${r.source ?? "boss"} in ${formatDuration(r.pbSeconds)}`;
    })
    .join("\n");
  return replyEmbed({
    title: "⏱️ Recent personal bests",
    color: EMBED_COLOR,
    description: lines,
  });
}

/**
 * /dink setup — hand the caller their webhook line with their own key filled in,
 * ephemerally. Gated on the caller being linked to a player someone else added
 * (an admin's `/track add`, or the seed roster), because `/iam` creates a row for
 * any name typed. Real boundary: a server member can still `/iam` onto an
 * unlinked admin-added RSN and pass. The key only posts events for players linked
 * to the caller, so for a friends-only server that is accepted. The origin
 * comes from the request, so the link always matches the Worker that served it.
 */
async function handleDinkSetup(
  env: Env,
  store: Store,
  interaction: any,
  origin: string,
): Promise<Response> {
  if (!env.DINK_SECRET) {
    console.error("dink setup: DINK_SECRET not configured");
    return reply("⚠️ The Dink receiver isn't configured yet (no key set). Ping Eric.");
  }
  const uid = userId(interaction);
  // Manage Server (0x20) = the same admins who can /track add; they may add themselves.
  const isAdmin = (BigInt(interaction.member?.permissions ?? "0") & 0x20n) !== 0n;
  const player =
    (await store.vouchedPlayerFor(uid)) ?? (isAdmin ? await store.resolveRsn(null, uid) : null);
  if (!player) {
    return reply(
      "You need to be on the roster first: ask an admin to `/track add <rsn> @you`, " +
        "then run `/dink setup` again.",
    );
  }
  return reply(dinkSetupMessage(origin, await dinkKeyFor(env.DINK_SECRET, uid), player.display_name));
}

async function handleConfig(store: Store, interaction: any): Promise<Response> {
  const sub = subcommand(interaction);
  if (sub === "channel") {
    const channelId = String(subOption(interaction, "channel") ?? "");
    await store.setSetting("post_channel_id", channelId);
    return reply(`Auto-posts will go to <#${channelId}>.`);
  }
  if (sub === "schedule") {
    const cadence = String(subOption(interaction, "cadence") ?? "off");
    await store.setSetting("schedule", cadence);
    return reply(`Auto-post schedule set to **${cadence}**.`);
  }
  if (sub === "milestones") {
    const mode = String(subOption(interaction, "mode") ?? "all");
    await store.setSetting("milestones_mode", mode);
    const interval = parseBossKcInterval(await store.getSetting("boss_kc_interval"));
    const note =
      mode === "off"
        ? " — I'll stop posting milestones (still tracked, so turning it back on won't spam)."
        : mode === "big"
          ? " — life milestones only (99s, maxes, 100m/200m, combat); no boss-KC shout-outs."
          : ` — life milestones plus a shout every **${interval}** boss kills (set with \`/config bosskc\`).`;
    return reply(`Milestone announcements set to **${mode}**${note}`);
  }
  if (sub === "bosskc") {
    const interval = String(subOption(interaction, "interval") ?? DEFAULT_BOSS_KC_INTERVAL);
    await store.setSetting("boss_kc_interval", interval);
    return reply(
      `Boss-KC milestones now fire every **${interval}** kills ` +
        "(only when `/config milestones` is set to **all**).",
    );
  }
  if (sub === "show") {
    const channel = await store.getSetting("post_channel_id");
    const schedule = (await store.getSetting("schedule")) ?? "off";
    const milestones = (await store.getSetting("milestones_mode")) ?? "all";
    const interval = parseBossKcInterval(await store.getSetting("boss_kc_interval"));
    return reply(
      "**Current settings**\n" +
        `• Auto-post channel: ${channel ? `<#${channel}>` : "*not set — use `/config channel`*"}\n` +
        `• Schedule: **${schedule}**\n` +
        `• Milestones: **${milestones}**\n` +
        `• Boss-KC milestone every: **${interval}** kills\n\n` +
        "Change any of these live with `/config` — no redeploy needed.",
    );
  }
  return reply(
    "Use `/config show`, `/config channel`, `/config schedule`, `/config milestones`, or `/config bosskc`.",
  );
}

// ── cron: daily snapshot + optional auto-post ─────────────────────────────────

/**
 * Fetch a player's WOM achievements, seed silently on first sight (so we never
 * dump their whole history of 99s into the channel), else return announcement
 * lines for milestones earned since last night. Records every milestone it
 * processes — announced or filtered out — so each is handled exactly once.
 */
async function collectPlayerMilestones(
  store: Store,
  p: PlayerRow,
  at: string,
  mode: MilestoneMode,
  bossKcInterval: number,
  womApiKey?: string,
): Promise<string[]> {
  const seen = await store.getSeenMilestones(p.rsn);
  const achievements = await wom.getAchievements(p.display_name, womApiKey);
  const tag = p.discord_user_id ? `<@${p.discord_user_id}>` : `**${p.display_name}**`;

  if (!seen.has(SEEDED)) {
    // First sight — seed WOM achievements silently (boss KC needs two snapshots
    // anyway, so there's nothing to announce this pass either way).
    await store.recordMilestones(p.rsn, [SEEDED, ...achievements.map((a) => a.name)], at);
    return [];
  }

  const fresh = achievements.filter((a) => !seen.has(a.name));
  // Record every fresh milestone even when mode='off' so re-enabling never floods.
  if (fresh.length) await store.recordMilestones(p.rsn, fresh.map((a) => a.name), at);

  const lines = fresh
    .filter((m) => shouldAnnounceMilestone(m, mode))
    .map((m) => `${milestoneEmoji(m)} ${tag} — ${m.name}!`);

  // Boss-KC milestones (our own, every `bossKcInterval` kills) — chatty mode only.
  if (mode === "all" && bossKcInterval > 0) {
    const kc = await store.bossKcLastTwo(p.rsn, at);
    if (kc) {
      for (const [boss, curr] of kc.curr) {
        const prev = kc.prev.get(boss);
        if (prev === undefined) continue; // no baseline for this boss yet
        const reached = crossedMultiple(prev, curr, bossKcInterval);
        if (reached !== null) {
          lines.push(`☠️ ${tag} — ${reached} ${prettyBoss(boss)} kills!`);
        }
      }
    }
  }

  return lines;
}

export async function runDailySnapshot(env: Env): Promise<void> {
  const store = new Store(env.DB);
  // Self-heal the roster before snapshotting: re-add any seeded player missing
  // from D1 so tonight's capture covers the whole clan. Unconditional here (the
  // interaction path is marker-guarded) so even a partial manual delete recovers.
  await store.ensureSeedPlayers(
    parseSeedRoster(env.SEED_PLAYERS),
    new Date().toISOString(),
  );
  const players = await store.listPlayers();
  const capturedAt = new Date().toISOString();
  const milestoneMode = ((await store.getSetting("milestones_mode")) ?? "all") as MilestoneMode;
  const bossKcInterval = parseBossKcInterval(await store.getSetting("boss_kc_interval"));

  const milestoneLines: string[] = [];
  let captured = 0;
  for (const p of players) {
    try {
      const wp = await wom.updatePlayer(p.display_name, env.WOM_API_KEY);
      await store.insertSnapshot(p.rsn, capturedAt, wp);
      captured++;
    } catch (e) {
      console.error(`snapshot failed for ${p.display_name}: ${(e as Error).message}`);
    }
    // Milestones — independent GET; recorded even when we don't/can't post (below),
    // so a later "turn posting on" never floods the channel with old milestones.
    try {
      milestoneLines.push(
        ...(await collectPlayerMilestones(
          store,
          p,
          capturedAt,
          milestoneMode,
          bossKcInterval,
          env.WOM_API_KEY,
        )),
      );
    } catch (e) {
      console.error(`milestones skipped for ${p.display_name}: ${(e as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, 300)); // be polite to WOM
  }

  await announceNightly(env, store, capturedAt, milestoneLines);

  console.log(`snapshots: ${captured} of ${players.length} players captured`);
  // One bad name is normal. None at all is an outage, and the run must not pass.
  if (players.length && captured === 0) {
    throw new Error(`nightly snapshot captured none of ${players.length} players`);
  }
}

async function announceNightly(
  env: Env,
  store: Store,
  capturedAt: string,
  milestoneLines: string[],
): Promise<void> {
  const schedule = await store.getSetting("schedule");
  const channel = await store.getSetting("post_channel_id");
  if (!channel || schedule === "off") return;

  // Milestone celebrations — new 99s, maxes, and KC milestones earned overnight.
  if (milestoneLines.length) {
    try {
      await postToChannel(env, channel, {
        embeds: [
          {
            title: "🎉 Milestones!",
            color: EMBED_COLOR,
            description: milestoneLines.slice(0, 20).join("\n"),
          },
        ],
      });
    } catch (e) {
      console.error(`milestones announce skipped: ${(e as Error).message}`);
    }
  }

  // Rare-drop announcement — any day someone's collection log rose overnight.
  try {
    const drops = await store.newDropsSincePrevious(capturedAt);
    if (drops.length) {
      const lines = drops
        .slice(0, 15)
        .map(
          (d) =>
            `🎉 ${d.discordUserId ? `<@${d.discordUserId}>` : `**${d.displayName}**`} — ` +
            `${d.gained} new rare drop${d.gained > 1 ? "s" : ""}!`,
        )
        .join("\n");
      await postToChannel(env, channel, {
        embeds: [{ title: "💎 New rare drops!", color: EMBED_COLOR, description: lines }],
      });
    }
  } catch (e) {
    console.error(`drops announce skipped: ${(e as Error).message}`);
  }

  // Weekly XP gains board — daily, or only Mondays for "weekly".
  const isMonday = new Date().getUTCDay() === 1;
  if (schedule === "daily" || (schedule === "weekly" && isMonday)) {
    const cutoff = new Date(Date.now() - 7 * DAY_MS).toISOString();
    try {
      const lines = boardLines(rankGains(await store.gainsSince(cutoff)));
      if (lines) {
        await postToChannel(env, channel, {
          embeds: [{ title: "🏆 Weekly gains", color: EMBED_COLOR, description: lines }],
        });
      }
    } catch (e) {
      console.error(`auto-post skipped: ${(e as Error).message}`);
    }
  }
}

// ── Dink receiver: real-time in-game events pushed from the RuneLite plugin ────

/** Screenshots ride along as multipart; anything past this is not a Dink event. */
const MAX_DINK_BODY_BYTES = 8 * 1024 * 1024;

class BodyTooLarge extends Error {}

/**
 * Buffer the body, aborting past MAX_DINK_BODY_BYTES. Counts bytes as they
 * stream, so a chunked upload with no (or a lying) content-length is capped too.
 */
async function readCappedBody(req: Request): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_DINK_BODY_BYTES) throw new BodyTooLarge();
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DINK_BODY_BYTES) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Read a Dink webhook body: JSON by default, or multipart when a screenshot is
 * attached (we read `payload_json` and ignore the image — so players never have
 * to disable screenshots). Throws BodyTooLarge past the cap, and on a malformed
 * body so the caller can 400.
 */
async function readDinkBody(req: Request): Promise<any> {
  const ct = req.headers.get("content-type") ?? "";
  const bytes = await readCappedBody(req);
  if (ct.includes("multipart/form-data")) {
    const form = await new Response(bytes, { headers: { "content-type": ct } }).formData();
    const pj = form.get("payload_json");
    if (typeof pj !== "string") throw new Error("multipart without payload_json");
    return JSON.parse(pj);
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** Constant-time secret compare: hash both sides so lengths match, then timingSafeEqual. */
async function secretMatches(given: string, secret: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(secret)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/**
 * POST /dink — capture one Dink event into D1. ADDITIVE + SILENT by design: it
 * only stores (no channel posts), so it never double-posts against the clan's
 * existing raw Dink→Discord feed. WOM stays the universal baseline; this just
 * layers item-level, real-time data on top for whoever opts in.
 *
 * Two guards: (1) the caller's own key (via `?key=` or `x-dink-key`, see
 * dinkKeyFor), which names a Discord account; (2) the event's player must be on
 * the roster and linked to that account, so nobody can post for a clanmate. The
 * old shared key names nobody and stops working after SHARED_KEY_UNTIL.
 * Returns 2xx for accepted OR ignored so Dink doesn't retry-storm; 401 only on a
 * bad key; 413 over the body cap; 500 only on a real store error (idempotent,
 * so a Dink retry is safe).
 */
async function handleDink(req: Request, env: Env, url: URL): Promise<Response> {
  if (!env.DINK_SECRET) {
    console.error("dink: DINK_SECRET not configured — rejecting POST /dink");
    return new Response("dink receiver not configured", { status: 503 });
  }
  const key = url.searchParams.get("key") ?? req.headers.get("x-dink-key") ?? "";
  const owner = key.split(".")[0];
  const personal = await secretMatches(key, await dinkKeyFor(env.DINK_SECRET, owner));
  const shared =
    new Date().toISOString().slice(0, 10) <= SHARED_KEY_UNTIL && (await secretMatches(key, env.DINK_SECRET));
  if (!personal && !shared) {
    return new Response("bad dink key", { status: 401 });
  }

  let payload: any;
  try {
    payload = await readDinkBody(req);
  } catch (e) {
    if (e instanceof BodyTooLarge) return new Response("body too large", { status: 413 });
    console.error(`dink: body parse failed: ${(e as Error).message}`);
    return new Response("bad body", { status: 400 });
  }

  const ev = parseDinkEvent(payload);
  if (!ev) {
    // Unparseable, or a type outside the privacy allowlist (DEATH, TRADE, GE...).
    console.log(`dink: dropped type '${String(payload?.type ?? "?").slice(0, 40)}'`);
    return new Response("ignored", { status: 202 });
  }

  const store = new Store(env.DB);
  try {
    const player = await store.resolveRsn(ev.playerName, null);
    if (!player) {
      console.log(`dink: ignoring ${ev.type} from untracked '${ev.playerName}'`);
      return new Response("untracked player", { status: 202 });
    }
    if (personal && player.discord_user_id !== owner) {
      console.warn(`dink: '${player.display_name}' is not linked to the key's owner; ignored`);
      return new Response("not your player", { status: 202 });
    }
    if (!personal) console.log(`dink: '${player.display_name}' still uses the shared key`);
    const isNew = await store.recordDinkEvent(player.rsn, ev, new Date().toISOString());
    return new Response(isNew ? "ok" : "duplicate", { status: 200 });
  } catch (e) {
    console.error(`dink: store failed for '${ev.playerName}': ${(e as Error).message}`);
    return new Response("store error", { status: 500 }); // Dink retries; INSERT OR IGNORE makes it safe
  }
}

// ── entry points ──────────────────────────────────────────────────────────────

/**
 * True when GUILD_ID is pinned and this interaction didn't come from that
 * guild. Absent guild_id (DM / user-install context) counts as a mismatch —
 * every command is guild-scoped-registered (see scripts/register.mjs), so
 * nothing legitimately runs without a matching guild_id.
 */
export function isWrongGuild(env: Pick<Env, "GUILD_ID">, interaction: { guild_id?: string | null }): boolean {
  return Boolean(env.GUILD_ID) && interaction.guild_id !== env.GUILD_ID;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/") {
      return new Response("osrs-clan-bot up");
    }
    // Dink plugin webhook (real-time in-game events). Separate from Discord
    // interactions — no signature, no 3s deadline; gated by DINK_SECRET instead.
    if (req.method === "POST" && url.pathname === "/dink") {
      return await handleDink(req, env, url);
    }
    if (req.method !== "POST" || url.pathname !== "/interactions") {
      return new Response("not found", { status: 404 });
    }

    const sig = req.headers.get("x-signature-ed25519");
    const ts = req.headers.get("x-signature-timestamp");
    const body = await req.text();
    if (!(await verifyDiscordRequest(env.DISCORD_PUBLIC_KEY, sig, ts, body))) {
      return new Response("bad request signature", { status: 401 });
    }

    const interaction = JSON.parse(body);
    if (interaction.type === InteractionType.PING) {
      return json({ type: ResponseType.PONG });
    }
    if (interaction.type !== InteractionType.APPLICATION_COMMAND) {
      return reply("Unsupported interaction.");
    }
    if (isWrongGuild(env, interaction)) {
      return reply("This bot is configured for a different server.");
    }

    const store = new Store(env.DB);
    // First time the bot is used in the server, introduce itself in that channel.
    ctx.waitUntil(maybeGreet(env, store, interaction).catch(() => {}));
    // Self-heal the roster from SEED_PLAYERS if D1 was ever reset (no-op normally).
    ctx.waitUntil(
      ensureSeed(env, store).catch((e) =>
        console.error(`seed reconcile failed: ${(e as Error).message}`),
      ),
    );
    try {
      switch (interaction.data?.name) {
        case "help":
          return handleHelp();
        case "track":
          return await handleTrack(env, store, interaction, ctx);
        case "iam":
          return await handleIam(store, interaction);
        case "leaderboard":
          return await handleLeaderboard(store, interaction);
        case "drops":
          return await handleDrops(store, interaction);
        case "boss":
          return await handleBoss(store, interaction);
        case "clues":
          return await handleClues(store, interaction);
        case "loot":
          return await handleLoot(store, interaction);
        case "pb":
          return await handlePb(store, interaction);
        case "dink":
          return await handleDinkSetup(env, store, interaction, url.origin);
        case "stats":
          return await handleStats(store, interaction);
        case "config":
          return await handleConfig(store, interaction);
        default:
          return reply("Unknown command.");
      }
    } catch (e) {
      return reply(`⚠️ Something broke: ${(e as Error).message}`);
    }
  },

  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    await runDailySnapshot(env); // awaited so a failure marks the cron run failed
  },
};
