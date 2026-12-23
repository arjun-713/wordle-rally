export const API_TIMEOUT_MS = 12000;

export class ApiError extends Error {
  constructor(
    message: string,
    public status = 0,
    public code?: string,
  ) {
    super(message);
  }
}

// Invalid dictionary words and words already on the board are both definitive
// rejections: retrying cannot make them valid, so the row should show why.
export const isGuessRejection = (error: unknown): error is ApiError =>
  error instanceof ApiError &&
  (error.code === "INVALID_GUESS" || error.code === "DUPLICATE_GUESS");

export const isDuplicateGuess = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.code === "DUPLICATE_GUESS";

// A lost reply or a busy room says nothing about whether the mutation saved.
// Callers reconcile from a fresh snapshot, then retry with the same request ID.
export const isRetryableActionError = (error: unknown): error is ApiError =>
  error instanceof ApiError &&
  (error.status === 0 || error.status === 503 || error.code === "ROOM_BUSY");

export function newRequestId(): string {
  const crypto = globalThis.crypto;
  if (crypto?.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

// The latest signed identity token from the server (see lib/http.ts). Kept in
// memory only; it lets a stalled request be retried without cookies.
let authToken: string | null = null;

// Browsers send everything over one shared connection. When a network blip
// kills it silently, they keep using it until they notice: about 12s in
// Safari, 21s in Chrome and 66s in Firefox and Zen. True from the moment a
// request had to go another way until the shared connection answers again;
// meanwhile requests take both routes at once instead of waiting first.
let mainStalled = false;

// Safari only gives up on a dead connection after a request has sat on it,
// unanswered, for about 12 seconds; cancelling every stalled request restarts
// that clock and doubles the wait. So one unanswered request at a time is left
// open. A reply on the shared connection, or its own failure, releases it.
export const PARK_MS = 20000;
let parked: AbortController | null = null;
function park(controller: AbortController) {
  parked = controller;
  const timer = setTimeout(() => {
    if (parked === controller) unpark();
  }, PARK_MS);
  // Never hold a Node test process open; browsers return a plain number.
  (timer as { unref?: () => void }).unref?.();
}
function unpark() {
  const controller = parked;
  parked = null;
  controller?.abort();
}

type Attempt = { credentials: RequestCredentials; token?: string };

const unreachable = () =>
  new ApiError(
    "Could not reach the game. Check your connection and try again.",
    0,
    "NETWORK_ERROR",
  );
// The WebSocket never opened, so the server can't have seen the request.
class NotSent extends ApiError {
  constructor() {
    super(unreachable().message, 0, "NETWORK_ERROR");
  }
}
const refused = (
  status: number,
  json: { error?: string; code?: string } | null,
) =>
  new ApiError(
    json?.error ?? "Something went wrong. Please try again.",
    status,
    json?.code,
  );

// What the WebSocket endpoint can answer (see lib/api-handlers.ts).
const socketServes = (url: string) =>
  typeof location !== "undefined" &&
  typeof WebSocket !== "undefined" &&
  /^\/api\/(rooms|solo|daily|stats)\b/.test(url);
// Sends one request over its own WebSocket. Browsers open a new connection for
// every socket, so it works however recently the last blip was.
function sendBySocket<T>(
  url: string,
  data: unknown,
  token: string,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let socket: WebSocket;
    let sent = false;
    try {
      socket = new WebSocket(
        `${location.origin.replace(/^http/, "ws")}/api/live`,
      );
    } catch {
      return reject(new NotSent());
    }
    const stop = () => {
      reject(sent ? unreachable() : new NotSent());
      socket.close();
    };
    signal.addEventListener("abort", stop, { once: true });
    socket.onopen = () => {
      sent = true;
      socket.send(JSON.stringify({ url, data, token }));
    };
    socket.onerror = socket.onclose = stop;
    socket.onmessage = (event) => {
      try {
        const reply = JSON.parse(event.data);
        if (reply.auth) authToken = reply.auth;
        if (reply.status === 200) resolve(reply.body as T);
        else reject(refused(reply.status, reply.body));
      } catch {
        reject(unreachable());
      }
      socket.close();
    };
  });
}

async function send<T>(
  url: string,
  data: unknown,
  attempt: Attempt,
  signal: AbortSignal,
): Promise<T> {
  let response: Response;
  let json: { error?: string; code?: string } | null;
  try {
    response = await fetch(url, {
      method: data ? "POST" : "GET",
      ...(data ? { body: JSON.stringify(data) } : {}),
      headers: {
        ...(data ? { "Content-Type": "application/json" } : {}),
        ...(attempt.token ? { "X-Rally-Auth": attempt.token } : {}),
      },
      credentials: attempt.credentials,
      cache: "no-store",
      signal,
    });
    if (attempt.credentials === "same-origin") {
      // The shared connection is answering again.
      mainStalled = false;
      unpark();
    }
    const issued = response.headers?.get("x-rally-auth");
    if (issued) authToken = issued;
    json = await response.json();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw unreachable();
  }
  if (!response.ok) throw refused(response.status, json);
  return json as T;
}

// Bound the entire response, including its body. A lost mutation reply does
// not imply that the server failed to save it; callers reconcile before retry.
//
// `rescueAfterMs` is for requests that are safe to send twice (reads, and
// writes carrying a request ID). If no reply arrives in time, the same request
// also goes out over a WebSocket. If that fails or is slow to answer, it goes
// out once more without cookies, which Chrome sends on a separate connection.
// The first reply wins and the others are cancelled.
//
// Anything else (a button such as "Next round") must only be sent once. It
// uses the shared connection, or the WebSocket alone while that one is known
// to be dead.
const SOCKET_WAIT_MS = 1500;
// Normal replies take ~80ms, a cold server ~2s.
export const RESCUE = { rescueAfterMs: 1200 };
export async function api<T>(
  url: string,
  data?: unknown,
  signal?: AbortSignal,
  timeoutMs = API_TIMEOUT_MS,
  options: { rescueAfterMs?: number } = {},
): Promise<T> {
  // A caller's own cancellation stays a standard AbortError, distinct from
  // a transport failure.
  const aborted = () => new DOMException("Aborted", "AbortError");
  if (signal?.aborted) throw aborted();
  const { rescueAfterMs } = options;
  const repeatable = rescueAfterMs !== undefined;
  return new Promise<T>((resolve, reject) => {
    const main = new AbortController();
    const backups: AbortController[] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];
    let settled = false;
    let mainWaiting = false;
    let running = 0;
    let rescued = false;
    let plain = false;
    const finish = (outcome: () => void, cancelled = false) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      backups.forEach((c) => c.abort());
      signal?.removeEventListener("abort", cancel);
      // Finished some other way while the shared connection stayed silent.
      const stalled = mainWaiting && !cancelled;
      if (stalled) mainStalled = true;
      if (stalled && repeatable && !parked) park(main);
      else main.abort();
      outcome();
    };
    const cancel = () => finish(() => reject(aborted()), true);
    signal?.addEventListener("abort", cancel, { once: true });
    // Runs one route. `next` starts the following route if this one fails.
    const start = (
      route: Promise<T>,
      next: () => void,
      done: () => void = () => {},
    ) => {
      running++;
      route.then(
        (value) => {
          done();
          finish(() => resolve(value));
        },
        (error) => {
          done();
          running--;
          // The server answered: that answer stands.
          if (error instanceof ApiError && error.status > 0)
            return finish(() => reject(error));
          if (!settled) next();
          if (running === 0) finish(() => reject(error));
        },
      );
    };
    const backup = () => {
      const controller = new AbortController();
      backups.push(controller);
      return controller.signal;
    };
    const rescue = () => {
      if (rescued || settled || !repeatable || !authToken) return;
      rescued = true;
      if (!socketServes(url)) return withoutCookies();
      timers.push(setTimeout(withoutCookies, SOCKET_WAIT_MS));
      start(sendBySocket<T>(url, data, authToken, backup()), withoutCookies);
    };
    const withoutCookies = () => {
      if (plain || settled || !authToken) return;
      plain = true;
      const attempt: Attempt = { credentials: "omit", token: authToken };
      start(send<T>(url, data, attempt, backup()), () => {});
    };
    const usual = () => {
      mainWaiting = true;
      start(
        send<T>(url, data, { credentials: "same-origin" }, main.signal),
        rescue,
        () => {
          mainWaiting = false;
          if (parked === main) parked = null;
        },
      );
    };
    if (!repeatable && mainStalled && authToken && socketServes(url)) {
      const only = sendBySocket<T>(url, data, authToken, backup());
      let unsent = false;
      only.catch((error) => (unsent = error instanceof NotSent));
      start(only, () => unsent && usual());
    } else usual();
    if (repeatable)
      timers.push(setTimeout(rescue, mainStalled ? 0 : rescueAfterMs));
    timers.push(
      setTimeout(
        () =>
          finish(() =>
            reject(
              new ApiError(
                "This request took too long. Please try again.",
                0,
                "REQUEST_TIMEOUT",
              ),
            ),
          ),
        timeoutMs,
      ),
    );
  });
}
