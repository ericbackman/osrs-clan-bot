// REST errors get logged, so they must not carry an interaction token or an id.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { editOriginalResponse, postToChannel, type Env } from "../src/discord";

const APP_ID = "1".repeat(18);
const CHANNEL_ID = "2".repeat(18);
const env = { DISCORD_TOKEN: "t", DISCORD_APPLICATION_ID: APP_ID } as Env;

beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response("bad", { status: 400 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("rest() error text", () => {
  it("redacts the interaction token and the application id from a webhook path", async () => {
    const err = await editOriginalResponse(env, "SECRET-TOKEN.abc", { content: "x" }).catch((e) => String(e));
    expect(err).not.toContain("SECRET-TOKEN");
    expect(err).not.toContain(APP_ID);
    expect(err).toContain("/webhooks/<id>/");
    expect(err).toContain("HTTP 400");
  });

  it("redacts a channel id", async () => {
    const err = await postToChannel(env, CHANNEL_ID, { content: "x" }).catch((e) => String(e));
    expect(err).not.toContain(CHANNEL_ID);
    expect(err).toContain("/channels/<id>/messages");
  });
});
