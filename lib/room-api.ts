import { GameError, requireGame } from "./engine";
import { validateGuessInput } from "./guess-input";
import { failure, issueAuth, MAX_REQUEST_BYTES, verifyAuth } from "./http";
import { readRoom } from "./room-cache";
import { roomAction } from "./service";
import { rateLimit } from "./store";

// Room reads and actions, shared by the ordinary route and the WebSocket
// backup so both apply the same checks and limits.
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
  input: Record<string, unknown>,
) {
  if (ip) input.ip = ip;
  await rateLimit(
    id,
    input.action === "join" ? "join" : "actions",
    input.action === "join" ? 20 : 100,
  );
  return roomAction(code.toUpperCase(), id, input);
}

export const clientIp = (headers: Headers) =>
  headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
  headers.get("x-real-ip") ||
  "";

export type SocketReply = { status: number; body: unknown; auth?: string };

// Answers one stalled request that arrived over a WebSocket. It can only do
// what is safe to repeat: read a room, or send a guess or chat message that
// carries a request ID.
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
    const target =
      typeof request?.url === "string"
        ? /^\/api\/rooms\/([a-z0-9]{1,12})(\?[^#]*)?$/i.exec(request.url)
        : null;
    requireGame(target, "Unknown request.", 404);
    const [, code, query] = target;
    let body: unknown;
    if (request?.data === undefined)
      body = await viewRoom(code, id, new URLSearchParams(query));
    else {
      const input = request.data as Record<string, unknown> | null;
      requireGame(
        input &&
          typeof input === "object" &&
          (input.action === "guess" || input.action === "chat") &&
          typeof input.requestId === "string",
        "Send a valid request.",
      );
      validateGuessInput(input);
      body = await actOnRoom(code, id, ip, input);
    }
    return { status: 200, body, auth: issueAuth(id) };
  } catch (error) {
    return failure(error);
  }
}
