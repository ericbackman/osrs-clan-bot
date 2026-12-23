// brick: picks-worker/src/discord.ts — canonical home; see Github/BRICKS.md
// Discord interaction verification, REST helpers, and shared constants.
// Mirrors picks-worker/src/discord.ts: WebCrypto Ed25519, zero npm deps.

export interface Env {
  DB: D1Database;
  DISCORD_TOKEN: string; // secret: wrangler secret put DISCORD_TOKEN
  DISCORD_APPLICATION_ID: string; // var
  DISCORD_PUBLIC_KEY: string; // var
  GUILD_ID: string; // var — single-server bot
  SEED_PLAYERS?: string; // secret — declarative roster, reconciled into D1 (see store.ts)
  DINK_SECRET?: string; // secret: wrangler secret put DINK_SECRET — shared key Dink puts in the webhook URL (?key=…); gates POST /dink
  WOM_API_KEY?: string; // secret, optional: Wise Old Man API key, gives the bot its own rate limit (see wom.ts)
  ANTHROPIC_API_KEY?: string; // secret, phase 3 (/ask)
}

export const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
} as const;

export const ResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE: 4,
  DEFERRED_CHANNEL_MESSAGE: 5,
} as const;

export const EPHEMERAL = 64; // message flag: only the invoking user sees it
export const EMBED_COLOR = 0x21c065; // groovy green — consistent across Eric's bots

const DISCORD_API = "https://discord.com/api/v10";

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Verify an incoming interaction really came from Discord. Discord signs every
 * request with Ed25519 over (timestamp + raw body); we verify against our app's
 * public key. A failed/missing signature must be rejected with HTTP 401.
 */
export async function verifyDiscordRequest(
  publicKeyHex: string,
  signature: string | null,
  timestamp: string | null,
  body: string,
): Promise<boolean> {
  if (!signature || !timestamp || !publicKeyHex) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(publicKeyHex),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "Ed25519",
      key,
      hexToBytes(signature),
      new TextEncoder().encode(timestamp + body),
    );
  } catch {
    return false;
  }
}

const MAX_REST_ATTEMPTS = 4;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// One Discord REST call, resilient to transient failure (backported from
// picks-worker's brick fix: Discord rate-limits per-channel, so a burst of posts —
// e.g. the daily auto-post — can trip a 429 and, without this, abort outright with
// no retry). On a 429 we wait exactly as long as Discord tells us (`retry_after`)
// and try again; 5xx get an exponential backoff.
async function rest(
  env: Env,
  method: string,
  path: string,
  body?: unknown,
  attempt = 0,
): Promise<any> {
  const resp = await fetch(`${DISCORD_API}${path}`, {
    method,
    headers: {
      Authorization: `Bot ${env.DISCORD_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (resp.ok) return resp.status === 204 ? null : resp.json();

  const retryable = resp.status === 429 || (resp.status >= 500 && resp.status < 600);
  if (retryable && attempt < MAX_REST_ATTEMPTS) {
    let waitMs: number;
    if (resp.status === 429) {
      // Discord reports the wait in the body (`retry_after`, seconds) and header.
      const text = await resp.text();
      let retryAfter = 1;
      try {
        retryAfter = JSON.parse(text).retry_after ?? retryAfter;
      } catch {
        /* non-JSON body — fall back to the header/default below */
      }
      const header = resp.headers.get("Retry-After");
      if (header) retryAfter = Math.max(retryAfter, Number(header));
      waitMs = Math.ceil(retryAfter * 1000) + 100; // small cushion past the window
    } else {
      waitMs = 400 * 2 ** attempt; // 0.4s, 0.8s, 1.6s …
    }
    await sleep(waitMs);
    return rest(env, method, path, body, attempt + 1);
  }
  // Callers log this error, so tokens and Discord ids are redacted from the path.
  const safePath = path.replace(/^(\/webhooks\/\d+\/)[^/]+/, "$1<token>").replace(/\d{15,}/g, "<id>");
  throw new Error(
    `Discord ${method} ${safePath}: HTTP ${resp.status} ${await resp.text().catch(() => "")}`,
  );
}

// User-supplied strings (RSNs) flow into these payloads; suppress all pings
// unless a caller explicitly opts in with its own allowed_mentions.
function withNoMentions(payload: object): object {
  return { allowed_mentions: { parse: [] }, ...payload };
}

/** Replace the deferred ("thinking…") message once slow work completes. */
export async function editOriginalResponse(
  env: Env,
  interactionToken: string,
  payload: object,
): Promise<void> {
  await rest(
    env,
    "PATCH",
    `/webhooks/${env.DISCORD_APPLICATION_ID}/${interactionToken}/messages/@original`,
    withNoMentions(payload),
  );
}

/** Post a standalone message to a channel (used by the daily cron auto-post). */
export async function postToChannel(
  env: Env,
  channelId: string,
  payload: object,
): Promise<void> {
  await rest(env, "POST", `/channels/${channelId}/messages`, withNoMentions(payload));
}

// ── interaction field helpers (interaction shape is loosely typed `any`, as in
//    picks-worker — the payloads are large and we only read a few fields) ──────

export function displayName(interaction: any): string {
  const member = interaction.member ?? {};
  const user = member.user ?? interaction.user ?? {};
  return member.nick ?? user.global_name ?? user.username ?? "someone";
}

export function userId(interaction: any): string {
  return String(interaction.member?.user?.id ?? interaction.user?.id ?? "0");
}

export function option(interaction: any, name: string): any {
  return interaction.data?.options?.find((o: any) => o.name === name)?.value;
}

export function subcommand(interaction: any): string | undefined {
  const opt = interaction.data?.options?.[0];
  return opt?.type === 1 ? opt.name : undefined; // type 1 = SUB_COMMAND
}

export function subOption(interaction: any, name: string): any {
  const sub = interaction.data?.options?.[0];
  return sub?.options?.find((o: any) => o.name === name)?.value;
}
