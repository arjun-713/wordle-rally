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
  assert.ok(calls[0].aborted(), "the stalled request is cancelled");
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
