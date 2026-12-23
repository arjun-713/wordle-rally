import { upgradeWebSocket } from "@vercel/functions";
import { requireSameSite, respond } from "@/lib/http";
import { answerSocket, clientIp } from "@/lib/api-handlers";
export const runtime = "nodejs";
export const maxDuration = 15;
// Long enough for a slow phone to finish connecting, short enough that an
// abandoned socket doesn't keep a server instance running.
const IDLE_MS = 10000;

// The backup for stalled requests. Browsers open a new connection for every
// WebSocket, so this gets through while their usual connection is dead. Each
// socket carries one request and one reply, then closes.
export async function GET(request: Request) {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response(null, {
      status: 426,
      headers: { Upgrade: "websocket" },
    });
  try {
    // Other sites can open sockets here too: the browser's own-site rules for
    // fetch don't cover them.
    requireSameSite(request, true);
  } catch (error) {
    return respond(() => Promise.reject(error));
  }
  const ip = clientIp(request.headers);
  return upgradeWebSocket(
    (socket) =>
      new Promise<void>((resolve) => {
        const idle = setTimeout(() => socket.close(), IDLE_MS);
        socket.once("close", () => {
          clearTimeout(idle);
          resolve();
        });
        socket.on("error", () => socket.close());
        socket.once("message", async (data: unknown) => {
          const reply = await answerSocket(String(data), ip);
          socket.send(JSON.stringify(reply));
          socket.close();
        });
      }),
    { maxPayload: 8192 },
  );
}
