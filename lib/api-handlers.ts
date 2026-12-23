import { dailyAction } from "./daily";
import { GameError, requireGame } from "./engine";
import { validateGuessInput } from "./guess-input";
import { failure, issueAuth, MAX_REQUEST_BYTES, verifyAuth } from "./http";
import { readRoom } from "./room-cache";
import { createRoom, roomAction } from "./service";
import { soloAction } from "./solo";
import { getStats } from "./stats";
import { rateLimit } from "./store";

// What each API request does, once we know who is asking. The ordinary routes
// and the WebSocket backup share these, so checks and limits can't differ.
type Input = Record<string, unknown>;

export async function viewRoom(
  code: string,
  id: string,
  params: URLSearchParams,
) {
  const known = params.get("revision");
  const fresh = params.get("fresh") === "1";
  const revision = fresh ? 0 : Number(known ?? 0);
  const room = await readRoom(code.toUpperCase(), id, revision, fresh);
  if (!fresh && known !== null && room.revision === revision)
    return {
      unchanged: true,
      revision: room.revision,
      serverTime: room.serverTime,
    };
  return room;
}

export async function actOnRoom(
  code: string,
  id: string,
  ip: string,
  input: Input,
) {
  validateGuessInput(input);
  if (ip) input.ip = ip;
  await rateLimit(
    id,
    input.action === "join" ? "join" : "actions",
    input.action === "join" ? 20 : 100,
  );
  return roomAction(code.toUpperCase(), id, input);
}

export async function openRoom(id: string, input: Input) {
  await rateLimit(id, "create", 8);
  return createRoom(id, input);
}

export async function playSolo(id: string, input: Input) {
  validateGuessInput(input);
  await rateLimit(id, "solo", 120);
  return soloAction(id, input);
}

export async function playDaily(id: string, input: Input) {
  validateGuessInput(input);
  await rateLimit(id, "daily", 120);
  return dailyAction(id, input);
}

export const clientIp = (headers: Headers) =>
  headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
  headers.get("x-real-ip") ||
  "";

function handle(url: string, id: string, ip: string, input?: Input) {
  const [path, query] = url.split("?", 2);
  const code = /^\/api\/rooms\/([a-z0-9]{1,12})$/i.exec(path)?.[1];
  if (code)
    return input
      ? actOnRoom(code, id, ip, input)
      : viewRoom(code, id, new URLSearchParams(query));
  if (path === "/api/rooms" && input) return openRoom(id, input);
  if (path === "/api/solo") return input ? playSolo(id, input) : soloAction(id);
  if (path === "/api/daily")
    return input ? playDaily(id, input) : dailyAction(id);
  if (path === "/api/stats" && !input) return getStats(id);
  throw new GameError("Unknown request.", 404);
}

export type SocketReply = { status: number; body: unknown; auth?: string };

// Answers one request that arrived over a WebSocket (see app/api/live).
export async function answerSocket(
  message: string,
  ip: string,
): Promise<SocketReply> {
  try {
    requireGame(
      Buffer.byteLength(message) <= MAX_REQUEST_BYTES,
      "Request is too large.",
      413,
    );
    let request: { url?: unknown; data?: unknown; token?: unknown } | null;
    try {
      request = JSON.parse(message);
    } catch {
      throw new GameError("Send a valid JSON request.");
    }
    const id =
      typeof request?.token === "string" ? verifyAuth(request.token) : null;
    requireGame(id, "Your session expired. Reload the page.", 401, "AUTH");
    const { url, data } = request!;
    requireGame(
      typeof url === "string" &&
        (data === undefined ||
          (data && typeof data === "object" && !Array.isArray(data))),
      "Send a valid request.",
    );
    const body = await handle(url, id, ip, data as Input | undefined);
    return { status: 200, body, auth: issueAuth(id) };
  } catch (error) {
    return failure(error);
  }
}
