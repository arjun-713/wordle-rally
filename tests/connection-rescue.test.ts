import assert from "node:assert/strict";
import test from "node:test";
import { api, ApiError } from "../lib/client-api";
import { issueAuth, verifyAuth } from "../lib/http";

const id = "0123456789abcdef0123456789abcdef";

test("signed identity tokens verify, and tampered or expired ones don't", () => {
  const now = Date.now();
  const token = issueAuth(id, now);
  assert.equal(verifyAuth(token, now), id);
  const [who, expires, sig] = token.split(".");
  // Another player's id with this signature.
  assert.equal(verifyAuth(`${"f".repeat(32)}.${expires}.${sig}`, now), null);
  // A later expiry with the old signature.
  assert.equal(verifyAuth(`${who}.${Number(expires) + 1}.${sig}`, now), null);
  // Expired.
  assert.equal(verifyAuth(token, Number(expires) + 1), null);
  assert.equal(verifyAuth("not-a-token", now), null);
  assert.equal(verifyAuth("", now), null);
});

type Call = { credentials?: RequestCredentials; token?: string | null };
function stubFetch(
  t: test.TestContext,
  answer: (call: Call, index: number) => Promise<Response> | "hang",
) {
  const calls: (Call & { aborted: () => boolean })[] = [];
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    const call = {
      credentials: init.credentials,
      token: new Headers(init.headers).get("x-rally-auth"),
      aborted: () => !!init.signal?.aborted,
    };
    calls.push(call);
    const result = answer(call, calls.length - 1);
    if (result !== "hang") return result;
    return new Promise<Response>((_r, reject) =>
      init.signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      ),
    );
  });
  return calls;
}
const reply = (body: unknown, status = 200, token = issueAuth(id)) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "X-Rally-Auth": token },
    }),
  );

test("a stalled request is rescued on the cookie-free connection with the token", async (t) => {
  // Prime the client with a token from an ordinary reply.
  stubFetch(t, () => reply({ ok: 1 }));
  await api("/api/rooms/ABCDEF");
  t.mock.restoreAll();
  const calls = stubFetch(t, (call) =>
    call.credentials === "omit" ? reply({ rescued: true }) : "hang",
  );
  const started = Date.now();
  const result = await api<{ rescued: boolean }>(
    "/api/rooms/ABCDEF",
    { action: "guess", word: "crane", requestId: "abcdefgh-1" },
    undefined,
    5000,
    { rescueAfterMs: 50 },
  );
  assert.deepEqual(result, { rescued: true });
  assert.ok(Date.now() - started >= 45, "waited before rescuing");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].credentials, "same-origin");
  assert.equal(calls[1].credentials, "omit");
  assert.ok(verifyAuth(calls[1].token!), "rescue carries a valid token");
  // Left open so the browser can notice the dead connection.
  assert.equal(calls[0].aborted(), false);
});

test("a dead connection fails over at once; a real server answer stands", async (t) => {
  stubFetch(t, () => reply({ ok: 1 }));
  await api("/api/rooms/ABCDEF");
  t.mock.restoreAll();
  // The main connection errors immediately: rescue without waiting.
  let calls = stubFetch(t, (call) =>
    call.credentials === "omit"
      ? reply({ via: "backup" })
      : Promise.reject(new TypeError("Failed to fetch")),
  );
  const started = Date.now();
  assert.deepEqual(
    await api("/api/rooms/ABCDEF", undefined, undefined, 5000, {
      rescueAfterMs: 2000,
    }),
    { via: "backup" },
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(calls.length, 2);
  t.mock.restoreAll();
  // The server rejected the guess: no rescue, the answer is final.
  calls = stubFetch(t, () =>
    reply({ error: "Not a word", code: "INVALID_GUESS" }, 400),
  );
  await assert.rejects(
    api("/api/rooms/ABCDEF", { action: "guess" }, undefined, 5000, {
      rescueAfterMs: 10,
    }),
    (e: unknown) => e instanceof ApiError && e.code === "INVALID_GUESS",
  );
  assert.equal(calls.length, 1);
});

test("requests that aren't safe to repeat are never rescued", async (t) => {
  stubFetch(t, () => reply({ ok: 1 }));
  await api("/api/rooms/ABCDEF");
  t.mock.restoreAll();
  const calls = stubFetch(t, () => "hang");
  await assert.rejects(
    api("/api/rooms/ABCDEF", { action: "start" }, undefined, 100),
    (e: unknown) => e instanceof ApiError && e.code === "REQUEST_TIMEOUT",
  );
  assert.equal(calls.length, 1);
});

test("one timed-out request stays open so the browser can spot a dead connection", async (t) => {
  stubFetch(t, () => reply({ ok: 1 }));
  await api("/api/rooms/ABCDEF");
  t.mock.restoreAll();
  let back = false;
  const calls = stubFetch(t, () => (back ? reply({ ok: 1 }) : "hang"));
  const attempt = () =>
    api("/api/rooms/ABCDEF", undefined, undefined, 60, { rescueAfterMs: 20 });
  const timedOut = (e: unknown) =>
    e instanceof ApiError && e.code === "REQUEST_TIMEOUT";
  await assert.rejects(attempt(), timedOut);
  await assert.rejects(attempt(), timedOut);
  // Two attempts, each with a backup: only the very first request survives.
  assert.deepEqual(
    calls.map((c) => c.aborted()),
    [false, true, true, true],
  );
  // The network answers again, so the leftover request is released.
  back = true;
  await attempt();
  assert.equal(calls[0].aborted(), true);
});

test("a timed-out request that isn't safe to repeat is cancelled", async (t) => {
  const calls = stubFetch(t, () => "hang");
  await assert.rejects(
    api("/api/rooms/ABCDEF", { action: "start" }, undefined, 40),
  );
  assert.equal(calls[0].aborted(), true);
});

// A stand-in for the browser's WebSocket that answers with `reply`.
function stubSocket(t: test.TestContext, reply: unknown | "fails" | "hangs") {
  const sent: { url: string; message: any }[] = [];
  class FakeSocket {
    onopen?: () => void;
    onerror?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(public url: string) {
      setTimeout(() => {
        if (reply === "fails") this.onerror?.();
        else this.onopen?.();
      }, 5);
    }
    send(message: string) {
      sent.push({ url: this.url, message: JSON.parse(message) });
      if (reply !== "hangs")
        setTimeout(() => this.onmessage?.({ data: JSON.stringify(reply) }), 5);
    }
    close() {}
  }
  const real = globalThis.WebSocket;
  Object.assign(globalThis, {
    WebSocket: FakeSocket,
    location: { origin: "https://rally.test" },
  });
  t.after(() => {
    globalThis.WebSocket = real;
    delete (globalThis as any).location;
  });
  return sent;
}
const guess = { action: "guess", word: "crane", requestId: "abcdefgh-2" };
async function prime(t: test.TestContext) {
  // An ordinary reply: supplies the token and marks the connection healthy.
  stubFetch(t, () => reply({ ok: 1 }));
  await api("/api/rooms/ABCDEF");
  t.mock.restoreAll();
}

test("a stalled guess goes out over a WebSocket, then skips the wait until the connection recovers", async (t) => {
  await prime(t);
  const sent = stubSocket(t, { status: 200, body: { via: "socket" } });
  let alive = false;
  const calls = stubFetch(t, () => (alive ? reply({ via: "main" }) : "hang"));
  const send = (rescueAfterMs: number) =>
    api("/api/rooms/ABCDEF", guess, undefined, 3000, { rescueAfterMs });
  assert.deepEqual(await send(40), { via: "socket" });
  assert.equal(sent[0].url, "wss://rally.test/api/live");
  assert.equal(sent[0].message.url, "/api/rooms/ABCDEF");
  assert.deepEqual(sent[0].message.data, guess);
  assert.equal(verifyAuth(sent[0].message.token), id);
  // Still stalled: the next request doesn't wait before using the socket.
  const started = Date.now();
  assert.deepEqual(await send(2000), { via: "socket" });
  assert.ok(Date.now() - started < 1000);
  // Only the shared connection was tried by fetch, never the cookie-free one.
  assert.ok(calls.every((c) => c.credentials === "same-origin"));
  // Once the shared connection answers, the socket is left alone again.
  alive = true;
  await send(2000);
  const before = sent.length;
  assert.deepEqual(await send(2000), { via: "main" });
  assert.equal(sent.length, before);
});

test("a rejected word over the WebSocket is final", async (t) => {
  await prime(t);
  stubSocket(t, {
    status: 400,
    body: { error: "Not a word", code: "INVALID_GUESS" },
  });
  const calls = stubFetch(t, () => "hang");
  await assert.rejects(
    api("/api/rooms/ABCDEF", guess, undefined, 3000, { rescueAfterMs: 10 }),
    (e: unknown) => e instanceof ApiError && e.code === "INVALID_GUESS",
  );
  assert.equal(calls.length, 1);
});

test("if WebSockets are blocked, the cookie-free request still goes out", async (t) => {
  await prime(t);
  stubSocket(t, "fails");
  stubFetch(t, (call) =>
    call.credentials === "omit" ? reply({ via: "plain" }) : "hang",
  );
  const started = Date.now();
  assert.deepEqual(
    await api("/api/rooms/ABCDEF", guess, undefined, 3000, {
      rescueAfterMs: 10,
    }),
    { via: "plain" },
  );
  assert.ok(Date.now() - started < 1000);
});

test("leaving the page cancels every route", async (t) => {
  await prime(t);
  stubSocket(t, "hangs");
  const calls = stubFetch(t, () => "hang");
  const leave = new AbortController();
  const pending = api("/api/rooms/ABCDEF", undefined, leave.signal, 3000, {
    rescueAfterMs: 5,
  });
  setTimeout(() => leave.abort(), 40);
  await assert.rejects(pending, (e: Error) => e.name === "AbortError");
  assert.ok(calls.every((c) => c.aborted()));
});

test("a button is sent once: over the WebSocket alone while the connection is dead", async (t) => {
  await prime(t);
  const sent = stubSocket(t, { status: 200, body: { via: "socket" } });
  let alive = false;
  const calls = stubFetch(t, () => (alive ? reply({ via: "main" }) : "hang"));
  const press = () =>
    api("/api/rooms/ABCDEF", { action: "next" }, undefined, 60);
  // First press: nothing has gone wrong yet, so it waits and then gives up.
  await assert.rejects(press());
  assert.equal(calls.length, 1);
  assert.equal(sent.length, 0);
  // Now the connection is known to be dead.
  assert.deepEqual(await press(), { via: "socket" });
  assert.equal(calls.length, 1);
  assert.equal(sent.length, 1);
  alive = true;
});

test("a button falls back to the usual connection only if the WebSocket never opened", async (t) => {
  await prime(t);
  stubSocket(t, "fails");
  let alive = false;
  stubFetch(t, () => (alive ? reply({ via: "main" }) : "hang"));
  const press = () =>
    api("/api/rooms/ABCDEF", { action: "next" }, undefined, 60);
  await assert.rejects(press());
  alive = true;
  assert.deepEqual(await press(), { via: "main" });
});
