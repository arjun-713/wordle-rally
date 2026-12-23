import { cookies, headers } from "next/headers";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { NextResponse } from "next/server";
import { GameError, requireGame } from "./engine";

// Browsers reuse one connection for every request to the site. When a network
// blip silently kills it, requests hang until the browser notices (~12s in
// Safari, ~21s in Chrome, ~66s in Firefox and Zen). The client resends stalled
// requests another way (see lib/client-api.ts), and proves the player's
// identity there with this short-lived signed token, which every response
// carries in the X-Rally-Auth header.
export const AUTH_HEADER = "x-rally-auth";
const AUTH_TTL_MS = 6 * 60 * 60 * 1000;
let localSecret: string | undefined;
function authSecret(): string {
  // Hosted deployments always have the daily secret; the label below keeps
  // these signatures separate from its other use.
  const configured =
    process.env.RALLY_AUTH_SECRET || process.env.RALLY_DAILY_SECRET;
  return configured || (localSecret ??= randomBytes(32).toString("hex"));
}
const signature = (id: string, expires: number) =>
  createHmac("sha256", authSecret())
    .update(`rally-auth-v1:${id}:${expires}`)
    .digest("base64url");
export function issueAuth(id: string, now = Date.now()): string {
  const expires = now + AUTH_TTL_MS;
  return `${id}.${expires}.${signature(id, expires)}`;
}
export function verifyAuth(token: string, now = Date.now()): string | null {
  const match = /^([a-f0-9]{32})\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return null;
  const [, id, expiresText, given] = match;
  const expires = Number(expiresText);
  if (expires < now) return null;
  const expected = Buffer.from(signature(id, expires));
  const actual = Buffer.from(given);
  return expected.length === actual.length && timingSafeEqual(expected, actual)
    ? id
    : null;
}
// The identity resolved for the current request, so respond() can attach a
// fresh token. Passed explicitly so each route shows where it comes from.
export type RequestScope = { id?: string };
export async function identity(scope?: RequestScope): Promise<string> {
  const resolved = (id: string) => {
    if (scope) scope.id = id;
    return id;
  };
  const jar = await cookies();
  let token = jar.get("rally-player")?.value;
  if (!token || !/^[a-f0-9]{64}$/.test(token)) {
    // A backup-connection request carries no cookie, only a signed token.
    // Never mint a new player for it: that would split one person in two.
    const signed = (await headers()).get(AUTH_HEADER);
    if (signed) {
      const id = verifyAuth(signed);
      requireGame(id, "Your session expired. Reload the page.", 401, "AUTH");
      return resolved(id);
    }
    token = randomBytes(32).toString("hex");
    jar.set("rally-player", token, {
      httpOnly: true,
      secure:
        process.env.NODE_ENV === "production" &&
        process.env.ALLOW_LOCAL_STORE !== "true",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 365 * 5,
    });
  }
  return resolved(
    createHash("sha256").update(token).digest("hex").slice(0, 32),
  );
}
export const MAX_REQUEST_BYTES = 4096;
// Browsers name the page a request came from. `required` is for WebSockets,
// where every browser sends it.
export function requireSameSite(request: Request, required = false) {
  const origin = request.headers.get("origin");
  requireGame(origin || !required, "Invalid request origin.", 403);
  // Next's internal request URL can use the bind address (0.0.0.0) instead
  // of the public hostname. Browsers supply the actual destination in Host.
  if (origin) {
    let source: URL;
    try {
      source = new URL(origin);
    } catch {
      throw new GameError("Invalid request origin.", 403);
    }
    const host = request.headers.get("host") ?? new URL(request.url).host;
    const protocol =
      request.headers.get("x-forwarded-proto") ??
      new URL(request.url).protocol.replace(":", "");
    requireGame(
      source.host === host && source.protocol === `${protocol}:`,
      "This request came from another site. Reload and try again.",
      403,
    );
  }
}
export async function body(request: Request): Promise<Record<string, unknown>> {
  requireSameSite(request);
  const declared = request.headers.get("content-length");
  requireGame(
    declared === null ||
      (/^\d+$/.test(declared) && Number(declared) <= MAX_REQUEST_BYTES),
    "Request is too large.",
    413,
  );
  requireGame(request.body, "Send a valid JSON request.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REQUEST_BYTES) {
        await reader.cancel().catch(() => {});
        throw new GameError("Request is too large.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let position = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GameError("Send a valid JSON request.");
  }
  requireGame(
    parsed && typeof parsed === "object" && !Array.isArray(parsed),
    "Send a valid request.",
  );
  return parsed;
}
// What a player sees when a request fails. Unexpected errors are logged and
// described only in general terms.
export function failure(error: unknown) {
  const known = error instanceof GameError ? error : null;
  if (!known)
    console.error(
      "Room request failed",
      error instanceof Error ? error.message : "Unknown error",
    );
  return {
    status: known?.status ?? 503,
    body: {
      ...(known?.code ? { code: known.code } : {}),
      error: known?.message ?? "Could not reach the room. Please try again.",
    },
  };
}
export async function respond(work: (scope: RequestScope) => Promise<unknown>) {
  const scope: RequestScope = {};
  try {
    const data = await work(scope);
    return NextResponse.json(data, {
      headers: {
        "Cache-Control": "private, no-store",
        ...(scope.id ? { "X-Rally-Auth": issueAuth(scope.id) } : {}),
      },
    });
  } catch (error) {
    const { status, body } = failure(error);
    return NextResponse.json(body, {
      status,
      headers: { "Cache-Control": "no-store" },
    });
  }
}
