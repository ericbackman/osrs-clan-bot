// D1 query layer. Prepared statements + .batch(), mirroring picks-worker/store.ts.

import type { PlayerGains, SkillGain } from "./scoring";
import type { WomPlayer } from "./wom";
import type { DinkEvent } from "./dink"; // type-only — the runtime edge is dink -> store (canonicalRsn)

export interface PlayerRow {
  rsn: string;
  display_name: string;
  discord_user_id: string | null;
}

export interface SnapshotRow {
  snapshot_id: number;
  rsn: string;
  captured_at: string;
  overall_xp: number;
  overall_level: number;
  ehp: number;
  collog: number | null;
}

/** A per-player "gained N of something over a window" row, best-first. */
export interface GainRow {
  rsn: string;
  displayName: string;
  discordUserId: string | null;
  gained: number;
}

/** One Dink loot event, for the "biggest drop" highlight (`/loot`). */
export interface LootRow {
  rsn: string;
  displayName: string;
  discordUserId: string | null;
  item: string | null;
  value: number;
  rarity: number | null;
  source: string | null;
  kc: number | null;
}

/** A boss personal-best time, for `/pb`. */
export interface PbRow {
  rsn: string;
  displayName: string;
  discordUserId: string | null;
  pbSeconds: number;
  source: string | null;
}

/** Sentinel milestone row marking "we've seeded this player" (see schema.sql). */
export const SEEDED = "__seeded__";

/** OSRS names are case-insensitive and treat spaces/underscores alike. */
export function canonicalRsn(name: string): string {
  return name.trim().toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ");
}

export interface SeedEntry {
  rsn: string; // canonical
  displayName: string; // spelling to show (as written in the seed)
  discordUserId: string | null;
}

/**
 * Parse the SEED_PLAYERS secret into roster entries — the declarative source for
 * the clan's core members, so the roster self-heals if the players table is
 * ever emptied (fresh/wiped D1, wrong-env write, manual mistake). Format:
 * comma- or newline-separated, each `RSN` or `RSN=discordId` (`:` also works).
 * OSRS names never contain `=`/`:`/`,`, so those are unambiguous separators.
 * Blanks are skipped and duplicates (by canonical RSN) collapse to the first
 * spelling. Pure (no IO) so it's unit-testable against fixtures.
 */
export function parseSeedRoster(raw: string | null | undefined): SeedEntry[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: SeedEntry[] = [];
  for (const part of raw.split(/[,\n]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const link = trimmed.match(/^(.*?)\s*[=:]\s*(\d+)\s*$/); // "RSN=id" / "RSN:id"
    const name = (link ? link[1] : trimmed).trim();
    if (!name) continue;
    const rsn = canonicalRsn(name);
    if (seen.has(rsn)) continue;
    seen.add(rsn);
    out.push({ rsn, displayName: name, discordUserId: link ? link[2] : null });
  }
  return out;
}

/** How far before a window's start its baseline may be. Captures are nightly. */
const BASELINE_SLACK_MS = 36 * 3_600_000;

/**
 * SQL for each player's baseline in a window: their last row at or before the
 * cutoff, or, when captures were missed around it, their first row after it. A
 * gain is then always earned inside the window. Reaching back to whatever row
 * came last would show weeks of missed nights as one day's gain. Binds ?1 cutoff
 * and ?2 floor (see baselineBinds); further parameters start at ?3.
 */
function baselineSql(columns: string, from: string, where: string, per = "s.rsn"): string {
  return (
    `SELECT * FROM (SELECT ${columns}, ROW_NUMBER() OVER (PARTITION BY ${per} ORDER BY ` +
    "s.captured_at > ?1, CASE WHEN s.captured_at <= ?1 THEN s.captured_at END DESC, s.captured_at) AS rn " +
    `FROM ${from} WHERE s.captured_at >= ?2 AND ${where}) WHERE rn = 1`
  );
}

function baselineBinds(cutoffIso: string): [string, string] {
  return [cutoffIso, new Date(Date.parse(cutoffIso) - BASELINE_SLACK_MS).toISOString()];
}

export class Store {
  constructor(private db: D1Database) {}

  // ── settings ───────────────────────────────────────────────────────────────
  async getSetting(key: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind(key)
      .first<{ value: string }>();
    return row?.value ?? null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO settings(key, value) VALUES(?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .bind(key, value)
      .run();
  }

  // ── players ────────────────────────────────────────────────────────────────
  async addPlayer(
    rsn: string,
    displayName: string,
    addedBy: string,
    addedAt: string,
  ): Promise<boolean> {
    const res = await this.db
      .prepare(
        "INSERT OR IGNORE INTO players(rsn, display_name, discord_user_id, added_by, added_at) " +
          "VALUES(?, ?, NULL, ?, ?)",
      )
      .bind(canonicalRsn(rsn), displayName.trim(), addedBy, addedAt)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async removePlayer(rsn: string): Promise<boolean> {
    const res = await this.db
      .prepare("DELETE FROM players WHERE rsn = ?")
      .bind(canonicalRsn(rsn))
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  /**
   * /iam — upsert the player and attach the caller's Discord id. Guarded
   * against identity hijack: the ON CONFLICT update only fires when the rsn
   * is unclaimed (discord_user_id IS NULL) or already owned by this same
   * caller, so one member can't steal an RSN someone else already linked.
   * Returns whether the link was actually applied — a fresh insert or a
   * same-owner re-link both count as success; false means a DIFFERENT user
   * already owns this rsn and the WHERE guard blocked the update.
   */
  async linkDiscord(
    rsn: string,
    discordUserId: string,
    displayName: string,
    addedBy: string,
    addedAt: string,
  ): Promise<boolean> {
    const res = await this.db
      .prepare(
        "INSERT INTO players(rsn, display_name, discord_user_id, added_by, added_at) " +
          "VALUES(?, ?, ?, ?, ?) " +
          "ON CONFLICT(rsn) DO UPDATE SET discord_user_id = excluded.discord_user_id " +
          "WHERE players.discord_user_id IS NULL OR players.discord_user_id = excluded.discord_user_id",
      )
      .bind(canonicalRsn(rsn), displayName.trim(), discordUserId, addedBy, addedAt)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async listPlayers(): Promise<PlayerRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT rsn, display_name, discord_user_id FROM players " +
          "ORDER BY display_name COLLATE NOCASE",
      )
      .all<PlayerRow>();
    return results;
  }

  /**
   * Record an admin as the row's voucher. `/track add` calls this so a row a
   * member first created with `/iam` becomes admin-vouched (addPlayer alone is
   * INSERT OR IGNORE and would leave the member as `added_by` forever). Only
   * vouches a row that is unlinked or linked to `memberId`, so an admin add
   * never vouches for someone squatting on the name.
   */
  async vouch(rsn: string, adminId: string, memberId: string | null): Promise<void> {
    await this.db
      .prepare(
        "UPDATE players SET added_by = ? WHERE rsn = ? " +
          "AND (discord_user_id IS NULL OR discord_user_id = ?)",
      )
      .bind(adminId, canonicalRsn(rsn), memberId ?? "")
      .run();
  }

  /**
   * The player linked to this Discord user whose row someone else created (an
   * admin's `/track add`, or the seed, whose added_by is 'seed'). Rows a member
   * created for themselves via `/iam` don't count. Gates `/dink setup`.
   */
  async vouchedPlayerFor(discordUserId: string): Promise<PlayerRow | null> {
    return this.db
      .prepare(
        "SELECT rsn, display_name, discord_user_id FROM players " +
          "WHERE discord_user_id = ? AND (added_by IS NULL OR added_by <> ?) " +
          "ORDER BY rsn LIMIT 1",
      )
      .bind(discordUserId, discordUserId)
      .first<PlayerRow>();
  }

  async resolveRsn(
    rsn: string | null,
    discordUserId: string | null,
  ): Promise<PlayerRow | null> {
    if (rsn) {
      return this.db
        .prepare("SELECT rsn, display_name, discord_user_id FROM players WHERE rsn = ?")
        .bind(canonicalRsn(rsn))
        .first<PlayerRow>();
    }
    if (discordUserId) {
      return this.db
        .prepare(
          "SELECT rsn, display_name, discord_user_id FROM players WHERE discord_user_id = ?",
        )
        .bind(discordUserId)
        .first<PlayerRow>();
    }
    return null;
  }

  /**
   * Reconcile a declarative seed roster into `players` (idempotent). Inserts any
   * missing seeded player and back-fills a Discord link — but the merge policy is
   * deliberately non-destructive: it NEVER removes a player you added via
   * `/track add`, and NEVER overwrites a Discord link a member set with `/iam`
   * (the WHERE ... IS NULL guard). The seed only ever *adds*. Returns how many
   * players were newly inserted. Cheap to run repeatedly — a no-op once present.
   */
  async ensureSeedPlayers(entries: SeedEntry[], addedAt: string): Promise<number> {
    if (!entries.length) return 0;
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO players(rsn, display_name, discord_user_id, added_by, added_at) " +
        "VALUES(?, ?, ?, 'seed', ?)",
    );
    const results = await this.db.batch(
      entries.map((e) => insert.bind(e.rsn, e.displayName, e.discordUserId, addedAt)),
    );
    const added = results.reduce(
      (n, r) => n + ((r.meta.changes ?? 0) > 0 ? 1 : 0),
      0,
    );

    // Link seeded players that carry a Discord id but aren't linked yet. The
    // `IS NULL` guard is the merge policy: a member's own /iam link always wins.
    const links = entries.filter((e) => e.discordUserId);
    if (links.length) {
      const update = this.db.prepare(
        "UPDATE players SET discord_user_id = ? WHERE rsn = ? AND discord_user_id IS NULL",
      );
      await this.db.batch(links.map((e) => update.bind(e.discordUserId, e.rsn)));
    }
    return added;
  }

  // ── snapshots ──────────────────────────────────────────────────────────────
  async latestSnapshotFor(rsn: string): Promise<SnapshotRow | null> {
    return this.db
      .prepare(
        "SELECT snapshot_id, rsn, captured_at, overall_xp, overall_level, ehp, collog " +
          "FROM snapshots WHERE rsn = ? ORDER BY captured_at DESC LIMIT 1",
      )
      .bind(rsn)
      .first<SnapshotRow>();
  }

  /**
   * Store one capture. The snapshot and its rows go in one batch, which D1 runs as
   * a transaction, so a failure leaves nothing behind. Storing the same capture
   * again rewrites the same rows.
   */
  async insertSnapshot(
    rsn: string,
    capturedAt: string,
    p: WomPlayer,
  ): Promise<void> {
    const child = (table: string, cols: string, values: unknown[]) =>
      this.db
        .prepare(
          `INSERT OR REPLACE INTO ${table}(snapshot_id, ${cols}) ` +
            `SELECT snapshot_id, ${values.map(() => "?").join(", ")} ` +
            "FROM snapshots WHERE rsn = ? AND captured_at = ?",
        )
        .bind(...values, rsn, capturedAt);
    await this.db.batch([
      this.db
        .prepare(
          "INSERT OR IGNORE INTO snapshots(rsn, captured_at, overall_xp, overall_level, ehp, collog) " +
            "VALUES(?, ?, ?, ?, ?, ?)",
        )
        .bind(rsn, capturedAt, p.overallXp, p.overallLevel, p.ehp, p.collog),
      ...p.skills.map((s) => child("skill_xp", "skill, level, xp", [s.skill, s.level, s.xp])),
      ...p.bosses.map((b) => child("boss_kc", "boss, kills", [b.boss, b.kills])),
      ...p.activities.map((a) => child("activity_score", "activity, score", [a.activity, a.score])),
    ]);
  }

  /**
   * Per-player per-skill gains from `cutoffIso` to now. "End" is each player's
   * latest snapshot; "start" is their baseline (see baselineSql). We
   * pull every needed skill row in one query and diff in memory (a handful of
   * queries total, not one-per-player). Players without a baseline are skipped.
   */
  async gainsSince(cutoffIso: string): Promise<PlayerGains[]> {
    // SQLite idiom: with MAX(captured_at), the bare snapshot_id is taken from
    // the row holding that max — i.e. the latest snapshot per player.
    const endRows = (
      await this.db
        .prepare(
          "SELECT rsn, snapshot_id AS sid, MAX(captured_at) AS captured_at " +
            "FROM snapshots GROUP BY rsn",
        )
        .all<{ rsn: string; sid: number; captured_at: string }>()
    ).results;
    const startRows = (
      await this.db
        .prepare(baselineSql("s.rsn AS rsn, s.snapshot_id AS sid", "snapshots s", "1"))
        .bind(...baselineBinds(cutoffIso))
        .all<{ rsn: string; sid: number }>()
    ).results;

    const endBy = new Map<string, number>(
      endRows.map((r): [string, number] => [r.rsn, r.sid]),
    );
    const startBy = new Map<string, number>(
      startRows.map((r): [string, number] => [r.rsn, r.sid]),
    );

    const ids = new Set<number>();
    for (const sid of endBy.values()) ids.add(sid);
    for (const sid of startBy.values()) ids.add(sid);
    if (ids.size === 0) return [];

    const idList = [...ids];
    const placeholders = idList.map(() => "?").join(",");
    const skillRows = (
      await this.db
        .prepare(
          `SELECT snapshot_id AS sid, skill, level, xp FROM skill_xp WHERE snapshot_id IN (${placeholders})`,
        )
        .bind(...idList)
        .all<{ sid: number; skill: string; level: number; xp: number }>()
    ).results;

    const bySnap = new Map<number, Map<string, { level: number; xp: number }>>();
    for (const r of skillRows) {
      let m = bySnap.get(r.sid);
      if (!m) {
        m = new Map();
        bySnap.set(r.sid, m);
      }
      m.set(r.skill, { level: r.level, xp: r.xp });
    }

    const out: PlayerGains[] = [];
    for (const p of await this.listPlayers()) {
      const endId = endBy.get(p.rsn);
      const startId = startBy.get(p.rsn);
      if (endId === undefined || startId === undefined || endId === startId) continue;

      const endSkills = bySnap.get(endId) ?? new Map();
      const startSkills = bySnap.get(startId) ?? new Map();
      const gains: SkillGain[] = [];
      for (const [skill, after] of endSkills) {
        const before = startSkills.get(skill);
        if (!before) continue;
        gains.push({
          skill,
          beforeXp: before.xp,
          afterXp: after.xp,
          xpGained: Math.max(after.xp - before.xp, 0),
          beforeLevel: before.level,
          afterLevel: after.level,
          levelsGained: Math.max(after.level - before.level, 0),
        });
      }
      out.push({
        rsn: p.rsn,
        displayName: p.display_name,
        discordUserId: p.discord_user_id,
        skillGains: gains,
      });
    }
    return out;
  }

  /** Per-player collection-log (rare-drop) gains since `cutoffIso`, best first. */
  async dropGainsSince(
    cutoffIso: string,
  ): Promise<
    { rsn: string; displayName: string; discordUserId: string | null; dropsGained: number }[]
  > {
    const end = (
      await this.db
        .prepare(
          "SELECT rsn, collog, MAX(captured_at) AS captured_at FROM snapshots " +
            "WHERE collog IS NOT NULL GROUP BY rsn",
        )
        .all<{ rsn: string; collog: number }>()
    ).results;
    const start = (
      await this.db
        .prepare(baselineSql("s.rsn AS rsn, s.collog AS collog", "snapshots s", "s.collog IS NOT NULL"))
        .bind(...baselineBinds(cutoffIso))
        .all<{ rsn: string; collog: number }>()
    ).results;

    const startBy = new Map<string, number>(
      start.map((r): [string, number] => [r.rsn, r.collog]),
    );
    const players = new Map<string, PlayerRow>(
      (await this.listPlayers()).map((p): [string, PlayerRow] => [p.rsn, p]),
    );

    const out: {
      rsn: string;
      displayName: string;
      discordUserId: string | null;
      dropsGained: number;
    }[] = [];
    for (const e of end) {
      const before = startBy.get(e.rsn);
      const p = players.get(e.rsn);
      if (before === undefined || !p) continue;
      const dropsGained = e.collog - before;
      if (dropsGained <= 0) continue;
      out.push({
        rsn: e.rsn,
        displayName: p.display_name,
        discordUserId: p.discord_user_id,
        dropsGained,
      });
    }
    out.sort((a, b) => b.dropsGained - a.dropsGained);
    return out;
  }

  /**
   * Players whose collection-log count rose between the snapshot taken at `runAt`
   * and the one before it. A player with no snapshot from this run is skipped:
   * their last two are old, and comparing them again would repeat an old drop.
   */
  async newDropsSincePrevious(runAt: string): Promise<
    { displayName: string; discordUserId: string | null; gained: number }[]
  > {
    const out: { displayName: string; discordUserId: string | null; gained: number }[] = [];
    for (const p of await this.listPlayers()) {
      const rows = (
        await this.db
          .prepare(
            "SELECT collog, captured_at FROM snapshots WHERE rsn = ? AND collog IS NOT NULL " +
              "ORDER BY captured_at DESC LIMIT 2",
          )
          .bind(p.rsn)
          .all<{ collog: number; captured_at: string }>()
      ).results;
      if (rows.length < 2 || rows[0].captured_at !== runAt) continue;
      const gained = rows[0].collog - rows[1].collog;
      if (gained > 0) {
        out.push({ displayName: p.display_name, discordUserId: p.discord_user_id, gained });
      }
    }
    out.sort((a, b) => b.gained - a.gained);
    return out;
  }

  // ── boss / activity gains (same window-diff shape as gains, keyed by metric) ──

  /** Turn per-player end/start values into positive gains, joined to players. */
  private async diffGains(
    end: { rsn: string; val: number }[],
    start: { rsn: string; val: number }[],
  ): Promise<GainRow[]> {
    const startBy = new Map<string, number>(
      start.map((r): [string, number] => [r.rsn, r.val]),
    );
    const players = new Map<string, PlayerRow>(
      (await this.listPlayers()).map((p): [string, PlayerRow] => [p.rsn, p]),
    );
    const out: GainRow[] = [];
    for (const e of end) {
      const before = startBy.get(e.rsn);
      const p = players.get(e.rsn);
      if (before === undefined || !p) continue; // no baseline for this player/metric
      const gained = e.val - before;
      if (gained <= 0) continue;
      out.push({
        rsn: e.rsn,
        displayName: p.display_name,
        discordUserId: p.discord_user_id,
        gained,
      });
    }
    out.sort((a, b) => b.gained - a.gained);
    return out;
  }

  /**
   * Per-player gains for one metric in a keyed child table (boss_kc/activity_score)
   * since `cutoffIso`. "End" = latest value per player; "start" = the baseline
   * (see baselineSql). `table`/columns are
   * internal constants (never user input); only `key` is bound.
   */
  private async keyedGainsSince(
    cutoffIso: string,
    table: "boss_kc" | "activity_score",
    keyCol: string,
    valCol: string,
    key: string,
  ): Promise<GainRow[]> {
    const end = (
      await this.db
        .prepare(
          `SELECT s.rsn AS rsn, t.${valCol} AS val, MAX(s.captured_at) AS captured_at ` +
            `FROM snapshots s JOIN ${table} t ON t.snapshot_id = s.snapshot_id ` +
            `WHERE t.${keyCol} = ? AND t.${valCol} IS NOT NULL GROUP BY s.rsn`,
        )
        .bind(key)
        .all<{ rsn: string; val: number }>()
    ).results;
    const start = (
      await this.db
        .prepare(
          baselineSql(
            `s.rsn AS rsn, t.${valCol} AS val`,
            `snapshots s JOIN ${table} t ON t.snapshot_id = s.snapshot_id`,
            `t.${keyCol} = ?3 AND t.${valCol} IS NOT NULL`,
          ),
        )
        .bind(...baselineBinds(cutoffIso), key)
        .all<{ rsn: string; val: number }>()
    ).results;
    return this.diffGains(end, start);
  }

  /** KC gained for one boss (WOM metric key) since the cutoff, best-first. */
  bossKcGainsSince(cutoffIso: string, boss: string): Promise<GainRow[]> {
    return this.keyedGainsSince(cutoffIso, "boss_kc", "boss", "kills", boss);
  }

  /** Score gained for one activity (e.g. a clue tier) since the cutoff, best-first. */
  activityGainsSince(cutoffIso: string, activity: string): Promise<GainRow[]> {
    return this.keyedGainsSince(cutoffIso, "activity_score", "activity", "score", activity);
  }

  /**
   * Total boss KC gained across ALL bosses per player since the cutoff. Diffs
   * per (player, boss) and sums the positive deltas — a boss present at end but
   * with no baseline is skipped so it can't over-count.
   */
  async totalBossGainsSince(cutoffIso: string): Promise<GainRow[]> {
    const end = (
      await this.db
        .prepare(
          "SELECT s.rsn AS rsn, t.boss AS boss, t.kills AS kills, MAX(s.captured_at) AS captured_at " +
            "FROM snapshots s JOIN boss_kc t ON t.snapshot_id = s.snapshot_id " +
            "WHERE t.kills IS NOT NULL GROUP BY s.rsn, t.boss",
        )
        .all<{ rsn: string; boss: string; kills: number }>()
    ).results;
    const start = (
      await this.db
        .prepare(
          baselineSql(
            "s.rsn AS rsn, t.boss AS boss, t.kills AS kills",
            "snapshots s JOIN boss_kc t ON t.snapshot_id = s.snapshot_id",
            "t.kills IS NOT NULL",
            "s.rsn, t.boss",
          ),
        )
        .bind(...baselineBinds(cutoffIso))
        .all<{ rsn: string; boss: string; kills: number }>()
    ).results;

    const startBy = new Map<string, number>();
    for (const r of start) startBy.set(`${r.rsn}|${r.boss}`, r.kills);
    const gainedByRsn = new Map<string, number>();
    for (const r of end) {
      const before = startBy.get(`${r.rsn}|${r.boss}`);
      if (before === undefined) continue; // no baseline for this boss
      const g = r.kills - before;
      if (g > 0) gainedByRsn.set(r.rsn, (gainedByRsn.get(r.rsn) ?? 0) + g);
    }

    const players = new Map<string, PlayerRow>(
      (await this.listPlayers()).map((p): [string, PlayerRow] => [p.rsn, p]),
    );
    const out: GainRow[] = [];
    for (const [rsn, gained] of gainedByRsn) {
      const p = players.get(rsn);
      if (!p) continue;
      out.push({ rsn, displayName: p.display_name, discordUserId: p.discord_user_id, gained });
    }
    out.sort((a, b) => b.gained - a.gained);
    return out;
  }

  /**
   * A player's boss KC from their two most recent snapshots, for per-night
   * milestone crossings (e.g. "hit 300 Zulrah"). Returns null until they have
   * two snapshots, or when the newest isn't from the run at `runAt` (that night's
   * fetch failed), so a crossing is announced exactly once.
   */
  async bossKcLastTwo(
    rsn: string,
    runAt: string,
  ): Promise<{ curr: Map<string, number>; prev: Map<string, number> } | null> {
    const snaps = (
      await this.db
        .prepare(
          "SELECT snapshot_id, captured_at FROM snapshots WHERE rsn = ? ORDER BY captured_at DESC LIMIT 2",
        )
        .bind(rsn)
        .all<{ snapshot_id: number; captured_at: string }>()
    ).results;
    if (snaps.length < 2 || snaps[0].captured_at !== runAt) return null;
    const currId = snaps[0].snapshot_id;
    const prevId = snaps[1].snapshot_id;
    const rows = (
      await this.db
        .prepare(
          "SELECT snapshot_id AS sid, boss, kills FROM boss_kc " +
            "WHERE snapshot_id IN (?, ?) AND kills IS NOT NULL",
        )
        .bind(currId, prevId)
        .all<{ sid: number; boss: string; kills: number }>()
    ).results;
    const curr = new Map<string, number>();
    const prev = new Map<string, number>();
    for (const r of rows) (r.sid === currId ? curr : prev).set(r.boss, r.kills);
    return { curr, prev };
  }

  // ── milestones (dedup so each WOM achievement is announced at most once) ──────

  /** All milestone names already processed for a player (includes SEEDED sentinel). */
  async getSeenMilestones(rsn: string): Promise<Set<string>> {
    const { results } = await this.db
      .prepare("SELECT milestone FROM announced_milestones WHERE rsn = ?")
      .bind(rsn)
      .all<{ milestone: string }>();
    return new Set(results.map((r) => r.milestone));
  }

  /** Record milestone names as processed (INSERT OR IGNORE — re-recording is a no-op). */
  async recordMilestones(rsn: string, names: string[], at: string): Promise<void> {
    if (!names.length) return;
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO announced_milestones(rsn, milestone, announced_at) VALUES(?, ?, ?)",
    );
    await this.db.batch(names.map((n) => stmt.bind(rsn, n, at)));
  }

  // ── Dink events (real-time push source — see src/dink.ts) ────────────────────

  /**
   * Insert one normalized Dink event. INSERT OR IGNORE on the stable `dedup_key`
   * makes Dink's identical retries idempotent (same pattern as snapshots). Returns
   * true if the row was new (false = a duplicate/retry we correctly dropped).
   */
  async recordDinkEvent(rsn: string, ev: DinkEvent, receivedAt: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        "INSERT OR IGNORE INTO dink_events" +
          "(rsn, type, occurred_at, source, item, item_id, quantity, value, rarity, kc, pb_seconds, detail, account_hash, dedup_key) " +
          "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        rsn,
        ev.type,
        receivedAt,
        ev.source,
        ev.item,
        ev.itemId,
        ev.quantity,
        ev.value,
        ev.rarity,
        ev.kc,
        ev.pbSeconds,
        ev.detail,
        ev.accountHash,
        ev.dedupKey,
      )
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  /** Total captured Dink events — only used to give `/loot` and `/pb` a helpful
   *  empty state ("no data yet — here's the setup guide") vs "none in this window". */
  async dinkEventCount(): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM dink_events")
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /** Total loot gp per player since the cutoff, best-first. */
  async lootValueSince(cutoffIso: string): Promise<GainRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT e.rsn AS rsn, p.display_name AS displayName, p.discord_user_id AS discordUserId, " +
          "SUM(e.value) AS gained " +
          "FROM dink_events e JOIN players p ON p.rsn = e.rsn " +
          "WHERE e.type = 'LOOT' AND e.value IS NOT NULL AND e.occurred_at >= ? " +
          "GROUP BY e.rsn HAVING gained > 0 ORDER BY gained DESC",
      )
      .bind(cutoffIso)
      .all<GainRow>();
    return results;
  }

  /**
   * Highest-value loot rows since the cutoff — candidates for the "biggest drop"
   * highlight, which the handler re-ranks via dropScore() (tunable). Value-ordered
   * prefilter keeps this cheap; widen `limit` if dropScore weights heavily on rarity.
   */
  async topLootRowsSince(cutoffIso: string, limit = 25): Promise<LootRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT e.rsn AS rsn, p.display_name AS displayName, p.discord_user_id AS discordUserId, " +
          "e.item AS item, e.value AS value, e.rarity AS rarity, e.source AS source, e.kc AS kc " +
          "FROM dink_events e JOIN players p ON p.rsn = e.rsn " +
          "WHERE e.type = 'LOOT' AND e.value IS NOT NULL AND e.occurred_at >= ? " +
          "ORDER BY e.value DESC LIMIT ?",
      )
      .bind(cutoffIso, limit)
      .all<LootRow>();
    return results;
  }

  /** Fastest recorded PB per player for one boss (case-insensitive on Dink's boss
   *  spelling), fastest-first. */
  async bestPbForBoss(boss: string): Promise<PbRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT e.rsn AS rsn, p.display_name AS displayName, p.discord_user_id AS discordUserId, " +
          "MIN(e.pb_seconds) AS pbSeconds, e.source AS source " +
          "FROM dink_events e JOIN players p ON p.rsn = e.rsn " +
          "WHERE e.type = 'KILL_COUNT' AND e.pb_seconds IS NOT NULL AND LOWER(e.source) = LOWER(?) " +
          "GROUP BY e.rsn ORDER BY pbSeconds ASC",
      )
      .bind(boss)
      .all<PbRow>();
    return results;
  }

  /** Most recent PB events across the clan (any boss), newest-first. */
  async recentPbs(limit = 15): Promise<PbRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT e.rsn AS rsn, p.display_name AS displayName, p.discord_user_id AS discordUserId, " +
          "e.pb_seconds AS pbSeconds, e.source AS source " +
          "FROM dink_events e JOIN players p ON p.rsn = e.rsn " +
          "WHERE e.type = 'KILL_COUNT' AND e.pb_seconds IS NOT NULL " +
          "ORDER BY e.occurred_at DESC LIMIT ?",
      )
      .bind(limit)
      .all<PbRow>();
    return results;
  }
}
