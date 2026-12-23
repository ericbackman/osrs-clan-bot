// The nightly run: announcements only use that run's snapshots, and WOM calls carry the key.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Store } from "../src/store";
import { getAchievements, updatePlayer } from "../src/wom";

const NIGHT_1 = "2026-01-01T08:00:00.000Z";
const NIGHT_2 = "2026-01-02T08:00:00.000Z";
const NIGHT_3 = "2026-01-03T08:00:00.000Z";

function setup() {
  const schemaPath = join(dirname(fileURLToPath(import.meta.url)), "..", "schema.sql");
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(schemaPath, "utf8"));
  const prepare = (sql: string) => {
    const stmt = db.prepare(sql);
    const bound = (args: unknown[]) => ({
      all: async () => ({ results: stmt.all(...(args as never[])) }),
    });
    return { bind: (...args: unknown[]) => bound(args), ...bound([]) };
  };
  db.exec("INSERT INTO players(rsn, display_name, added_at) VALUES('player one', 'Player One', 't0')");
  const snapshot = (at: string, collog: number, zulrah: number) => {
    db.exec(`INSERT INTO snapshots(rsn, captured_at, collog) VALUES('player one', '${at}', ${collog})`);
    db.exec(`INSERT INTO boss_kc(snapshot_id, boss, kills) VALUES(last_insert_rowid(), 'zulrah', ${zulrah})`);
  };
  return { store: new Store({ prepare } as unknown as D1Database), snapshot };
}

describe("nightly announcements", () => {
  it("reports a drop and boss KC on the night they were captured", async () => {
    const { store, snapshot } = setup();
    snapshot(NIGHT_1, 100, 95);
    snapshot(NIGHT_2, 103, 105);
    expect(await store.newDropsSincePrevious(NIGHT_2)).toEqual([
      { displayName: "Player One", discordUserId: null, gained: 3 },
    ]);
    const kc = await store.bossKcLastTwo("player one", NIGHT_2);
    expect(kc?.prev.get("zulrah")).toBe(95);
    expect(kc?.curr.get("zulrah")).toBe(105);
  });

  it("does not repeat them on a later night with no snapshot", async () => {
    const { store, snapshot } = setup();
    snapshot(NIGHT_1, 100, 95);
    snapshot(NIGHT_2, 103, 105);
    expect(await store.newDropsSincePrevious(NIGHT_3)).toEqual([]);
    expect(await store.bossKcLastTwo("player one", NIGHT_3)).toBeNull();
  });
});

describe("WOM API key", () => {
  afterEach(() => vi.unstubAllGlobals());

  function captureHeaders() {
    const seen: Headers[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers));
      return new Response("[]");
    });
    return seen;
  }

  it("is sent on every nightly call when set", async () => {
    const seen = captureHeaders();
    await updatePlayer("Player One", "test-key\n");
    await getAchievements("Player One", "test-key");
    expect(seen.map((h) => h.get("x-api-key"))).toEqual(["test-key", "test-key"]);
  });

  it("is left out when unset or blank", async () => {
    const seen = captureHeaders();
    await updatePlayer("Player One");
    await updatePlayer("Player One", " ");
    expect(seen.some((h) => h.has("x-api-key"))).toBe(false);
  });
});
