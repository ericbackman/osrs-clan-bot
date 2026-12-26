// Gains stay inside their window, a capture is stored whole or not at all, a night
// that captured nobody fails, and a Dink key only speaks for its owner.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../src/discord";
import { dinkKeyFor } from "../src/dink";
import worker, { runDailySnapshot } from "../src/index";
import { Store } from "../src/store";
import type { WomPlayer } from "../src/wom";

let db: DatabaseSync;
let store: Store;
let env: Env;

/** D1 over real SQLite, with batch() as one transaction, which is what D1 does. */
function d1(): D1Database {
  const prepare = (sql: string) => {
    const stmt = db.prepare(sql);
    const bound = (args: never[]) => ({
      all: async () => ({ results: stmt.all(...args) }),
      first: async () => stmt.get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(stmt.run(...args).changes) } }),
      runSync: () => ({ meta: { changes: Number(stmt.run(...args).changes) } }),
    });
    return { bind: (...args: never[]) => bound(args), ...bound([]) };
  };
  const batch = async (stmts: { runSync(): unknown }[]) => {
    db.exec("BEGIN");
    try {
      const out = stmts.map((s) => s.runSync());
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  return { prepare, batch } as unknown as D1Database;
}

const capture = (xp: number, kills = 0): WomPlayer => ({
  displayName: "Player One", overallXp: xp, overallLevel: 1, ehp: 0, collog: xp,
  skills: [{ skill: "slayer", level: 1, xp }],
  bosses: [{ boss: "zulrah", kills }],
  activities: [],
});
const night = (d: string) => `2026-${d}T08:00:00.000Z`;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "schema.sql"), "utf8"));
  db.exec("INSERT INTO players(rsn, display_name, discord_user_id, added_at) VALUES('player one', 'Player One', '11', 't0')");
  db.exec("INSERT INTO players(rsn, display_name, discord_user_id, added_at) VALUES('player two', 'Player Two', '22', 't0')");
  env = { DB: d1(), DINK_SECRET: "s" } as Env;
  store = new Store(env.DB);
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const all = async (cutoff: string) => ({
  xp: (await store.gainsSince(cutoff)).map((g) => g.skillGains[0].xpGained),
  drops: (await store.dropGainsSince(cutoff)).map((g) => g.dropsGained),
  boss: (await store.bossKcGainsSince(cutoff, "zulrah")).map((g) => g.gained),
  bosses: (await store.totalBossGainsSince(cutoff)).map((g) => g.gained),
});

describe("gains in a window", () => {
  it("uses the last capture before the window when nights were not missed", async () => {
    await store.insertSnapshot("player one", night("12-20"), capture(100, 1));
    await store.insertSnapshot("player one", night("12-21"), capture(150, 3));
    await store.insertSnapshot("player one", night("12-22"), capture(180, 7));
    expect(await all("2026-12-21T20:00:00.000Z")).toEqual({ xp: [30], drops: [30], boss: [4], bosses: [4] });
  });

  it("never counts weeks of missed nights as one day", async () => {
    await store.insertSnapshot("player one", night("10-25"), capture(100, 1));
    await store.insertSnapshot("player one", night("12-22"), capture(49_100, 90));
    expect(await all("2026-12-21T20:00:00.000Z")).toEqual({ xp: [], drops: [], boss: [], bosses: [] });
    // two days after the outage the week shows only what was earned since
    await store.insertSnapshot("player one", night("12-23"), capture(49_300, 95));
    expect(await all("2026-12-17T20:00:00.000Z")).toEqual({ xp: [200], drops: [200], boss: [5], bosses: [5] });
  });
});

describe("insertSnapshot", () => {
  it("leaves nothing behind when a row fails, and a retry stores it all", async () => {
    const bad = capture(100);
    bad.skills.push({ skill: null as unknown as string, level: 1, xp: 1 });
    await expect(store.insertSnapshot("player one", night("12-22"), bad)).rejects.toThrow();
    expect(db.prepare("SELECT COUNT(*) n FROM snapshots").get()).toEqual({ n: 0 });
    await store.insertSnapshot("player one", night("12-22"), capture(100));
    await store.insertSnapshot("player one", night("12-22"), capture(100));
    expect(db.prepare("SELECT COUNT(*) n FROM snapshots").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) n FROM skill_xp").get()).toEqual({ n: 1 });
  });
});

describe("nightly run", () => {
  it("fails when nobody could be captured, and passes when somebody was", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 429 }));
    await expect(runDailySnapshot(env)).rejects.toThrow("none of 2 players");
    vi.stubGlobal("fetch", async (url: string) =>
      url.includes("One") && !url.includes("achievements") ? Response.json({}) : new Response("", { status: 429 }));
    await runDailySnapshot(env);
  });
});

describe("Dink keys", () => {
  const post = async (key: string, playerName: string) => {
    const req = new Request(`https://bot.test/dink?key=${encodeURIComponent(key)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "LEVEL", playerName, extra: { levelledSkills: { Slayer: 99 }, allSkills: { Slayer: 99 } } }),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    return `${res.status} ${await res.text()}`;
  };
  beforeEach(() => {
    // Workers' crypto.subtle has timingSafeEqual; Node's does not.
    (crypto.subtle as unknown as Record<string, unknown>).timingSafeEqual ??= (a: ArrayBuffer, b: ArrayBuffer) =>
      new Uint8Array(a).join() === new Uint8Array(b).join();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
  });

  it("post for their owner's players only", async () => {
    const key = await dinkKeyFor("s", "11");
    expect(await post(key, "Player One")).toBe("200 ok");
    expect(await post(key, "Player Two")).toBe("202 not your player");
    expect(await post(key.replace("11.", "22."), "Player Two")).toBe("401 bad dink key");
    expect(await post("", "Player One")).toBe("401 bad dink key");
  });

  it("the old shared key works until its last day", async () => {
    expect(await post("s", "Player One")).toBe("200 ok");
    vi.setSystemTime(new Date("2027-02-01T00:00:00Z"));
    expect(await post("s", "Player Two")).toBe("401 bad dink key");
  });
});
