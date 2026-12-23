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

// Safari only gives up on a dead connection after a request has sat on it,
// unanswered, for about 12 seconds; cancelling every stalled request restarts
// that clock and doubles the wait. So one timed-out request at a time is left
// open while its caller retries. Any reply, or its own failure, releases it.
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
    // The network is answering again, so nothing needs to stay parked.
    unpark();
    const issued = response.headers?.get("x-rally-auth");
    if (issued) authToken = issued;
    json = await response.json();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      "Could not reach the game. Check your connection and try again.",
      0,
      "NETWORK_ERROR",
    );
  }
  if (!response.ok)
    throw new ApiError(
      json?.error ?? "Something went wrong. Please try again.",
      response.status,
      json?.code,
    );
  return json as T;
}

// Bound the entire response, including its body. A lost mutation reply does
// not imply that the server failed to save it; callers reconcile before retry.
//
// `rescueAfterMs` is for requests that are safe to send twice (reads, and
// writes carrying a request ID). If no reply arrives in time, the same request
// also goes out on the browser's separate cookie-free connection, which a
// network blip that killed the main connection usually hasn't touched. The
// first reply wins and the other is cancelled.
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
  return new Promise<T>((resolve, reject) => {
    const controllers: AbortController[] = [];
    let settled = false;
    let running = 0;
    let rescued = false;
    let lastError: unknown;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const finish = (outcome: () => void, keep?: AbortController) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      controllers.forEach((c) => c !== keep && c.abort());
      signal?.removeEventListener("abort", cancel);
      outcome();
    };
    const cancel = () => finish(() => reject(aborted()));
    signal?.addEventListener("abort", cancel, { once: true });
    const start = (attempt: Attempt) => {
      const controller = new AbortController();
      controllers.push(controller);
      running++;
      send<T>(url, data, attempt, controller.signal).then(
        (value) => finish(() => resolve(value)),
        (error) => {
          if (parked === controller) parked = null;
          running--;
          lastError = error;
          // The server answered: that answer stands.
          if (error instanceof ApiError && error.status > 0)
            return finish(() => reject(error));
          // The connection failed outright: try the backup at once.
          if (!rescue()) if (running === 0) finish(() => reject(lastError));
        },
      );
    };
    const rescue = () => {
      if (rescued || settled || options.rescueAfterMs === undefined)
        return false;
      if (!authToken) return false;
      rescued = true;
      start({ credentials: "omit", token: authToken });
      return true;
    };
    start({ credentials: "same-origin" });
    if (options.rescueAfterMs !== undefined)
      timers.push(setTimeout(rescue, options.rescueAfterMs));
    timers.push(
      setTimeout(() => {
        // Only a request that is safe to send twice may outlive its caller.
        const main =
          options.rescueAfterMs !== undefined && !parked
            ? controllers[0]
            : undefined;
        if (main && !settled) park(main);
        finish(
          () =>
            reject(
              new ApiError(
                "This request took too long. Please try again.",
                0,
                "REQUEST_TIMEOUT",
              ),
            ),
          main,
        );
      }, timeoutMs),
    );
  });
}
