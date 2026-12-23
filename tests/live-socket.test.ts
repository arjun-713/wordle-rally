import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { GET } from "../app/api/live/route";
import { issueAuth, verifyAuth } from "../lib/http";
import { answerSocket } from "../lib/room-api";
import { read } from "../lib/store";
import type { PublicRoom, Room } from "../lib/types";
import { createRoom, roomAction } from "./room-client";

const player = () => randomBytes(16).toString("hex");
const ask = (id: string, url: string, data?: unknown) =>
  answerSocket(JSON.stringify({ url, data, token: issueAuth(id) }), "");
async function playing() {
  const ids = [player(), player()];
  const { code } = await createRoom(ids[0], {
    name: "Host",
    config: { mode: "duel", players: 2, rounds: 1, seconds: 0 },
  });
  await roomAction(code, ids[1], { action: "join", name: "Rival" });
  const view = await roomAction(code, ids[0], { action: "start" });
  return { code, ids, view, url: `/api/rooms/${code}` };
}
const saved = async (code: string): Promise<Room> =>
  JSON.parse((await read(`rally:room:${code}`))!);

test("a guess sent over the socket counts once, however often it is resent", async () => {
  const { code, ids, view, url } = await playing();
  const answer = (await saved(code)).rounds[0].answer;
  const word = answer === "crane" ? "slate" : "crane";
  const data = {
    action: "guess",
    word,
    round: 0,
    match: 0,
    matchId: view.matchId,
    requestId: randomUUID(),
  };
  const first = await ask(ids[0], url, data);
  assert.equal(first.status, 200);
  assert.equal(verifyAuth(first.auth!), ids[0]);
  // The same request again, over the socket and by the ordinary route.
  assert.equal((await ask(ids[0], url, data)).status, 200);
  await roomAction(code, ids[0], data);
  assert.equal((await saved(code)).rounds[0].guesses[ids[0]].length, 1);
});

test("the socket reads rooms like the ordinary route and hides rivals' words", async () => {
  const { code, ids, url } = await playing();
  const reply = await ask(ids[0], `${url}?fresh=1`);
  assert.equal(reply.status, 200);
  const room = reply.body as PublicRoom;
  assert.equal(room.me, ids[0]);
  assert.ok(
    !JSON.stringify(room).includes((await saved(code)).rounds[0].answer),
  );
  const same = await ask(ids[0], `${url}?revision=${room.revision}`);
  assert.equal((same.body as { unchanged?: boolean }).unchanged, true);
  // Someone who isn't in the room is refused, as usual.
  assert.equal((await ask(player(), `${url}?fresh=1`)).status, 403);
});

test("the socket refuses anything but signed, repeatable room requests", async () => {
  const { ids, url } = await playing();
  const status = async (message: string) =>
    (await answerSocket(message, "")).status;
  const token = issueAuth(ids[0]);
  assert.equal(await status("nonsense"), 400);
  assert.equal(await status("null"), 401);
  assert.equal(await status(JSON.stringify({ url })), 401);
  assert.equal(await status(JSON.stringify({ url, token: `${token}x` })), 401);
  assert.equal(await status(JSON.stringify({ url: "/api/solo", token })), 404);
  assert.equal(await status("x".repeat(5000)), 413);
  // Host controls and requests without an ID stay on the ordinary route.
  assert.equal((await ask(ids[0], url, { action: "next" })).status, 400);
  assert.equal(
    (await ask(ids[0], url, { action: "guess", word: "crane" })).status,
    400,
  );
  const bad = await ask(ids[0], url, {
    action: "guess",
    word: "qzxvk",
    requestId: randomUUID(),
  });
  assert.equal((bad.body as { code?: string }).code, "INVALID_GUESS");
});

test("the endpoint only accepts sockets opened by this site", async () => {
  const open = (headers: Record<string, string>) =>
    GET(new Request("https://rally.test/api/live", { headers }));
  assert.equal((await open({})).status, 426);
  assert.equal((await open({ upgrade: "websocket" })).status, 403);
  assert.equal(
    (await open({ upgrade: "websocket", origin: "https://evil.test" })).status,
    403,
  );
});
