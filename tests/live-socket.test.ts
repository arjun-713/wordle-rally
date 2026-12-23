import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { GET } from "../app/api/live/route";
import { issueAuth, verifyAuth } from "../lib/http";
import { answerSocket } from "../lib/api-handlers";
import { read } from "../lib/store";
import type { PublicRoom, PublicSoloGame, Room } from "../lib/types";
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

test("the socket needs a valid signature and applies the usual rules", async () => {
  const { ids, url } = await playing();
  const status = async (message: unknown) =>
    (
      await answerSocket(
        typeof message === "string" ? message : JSON.stringify(message),
        "",
      )
    ).status;
  const token = issueAuth(ids[0]);
  assert.equal(await status("nonsense"), 400);
  assert.equal(await status("null"), 401);
  assert.equal(await status({ url }), 401);
  assert.equal(await status({ url, token: `${token}x` }), 401);
  assert.equal(await status({ token }), 400);
  assert.equal(await status({ url, token, data: [] }), 400);
  assert.equal(await status({ url: "/api/live", token }), 404);
  assert.equal(await status("x".repeat(5000)), 413);
  // Host controls still belong to the host.
  const rival = await ask(ids[1], url, { action: "kick", target: ids[0] });
  assert.equal(rival.status, 403);
  const bad = await ask(ids[0], url, { action: "guess", word: "qzxvk" });
  assert.equal((bad.body as { code?: string }).code, "INVALID_GUESS");
});

for (const mode of ["solo", "daily"])
  test(`a resent ${mode} guess counts once, and a real repeat is still refused`, async () => {
    const id = player(),
      url = `/api/${mode}`;
    const game = (await ask(id, url, { action: "start" }))
      .body as PublicSoloGame;
    const [first, second] = ["crane", "slate", "pious"].filter(
      (word) => word !== game.answer,
    );
    const guess = (word: string, turn: number) =>
      ask(id, url, { action: "guess", word, gameId: game.id, turn });
    // Two copies at once, then a late one.
    const both = await Promise.all([guess(first, 0), guess(first, 0)]);
    assert.deepEqual(
      both.map((r) => r.status),
      [200, 200],
    );
    const late = (await guess(first, 0)).body as PublicSoloGame;
    assert.equal(late.guesses.length, 1);
    // The player typing the same word again is a different request.
    const again = await guess(first, 1);
    assert.equal((again.body as { code?: string }).code, "DUPLICATE_GUESS");
    const next = (await guess(second, 1)).body as PublicSoloGame;
    assert.equal(next.guesses.length, 2);
  });

test("every room button has the same effect when it arrives twice", async () => {
  const ids = [player(), player(), player()];
  const { code } = await createRoom(ids[0], {
    name: "Host",
    config: { mode: "free", players: 3, rounds: 2, seconds: 0 },
  });
  const url = `/api/rooms/${code}`;
  // Two copies at once. At least one is accepted; the other may be refused.
  const twice = async (id: string, data: object) => {
    const replies = await Promise.all([ask(id, url, data), ask(id, url, data)]);
    assert.ok(
      replies.some((r) => r.status === 200),
      JSON.stringify(replies.map((r) => r.body)),
    );
    return saved(code);
  };
  await twice(ids[1], { action: "join", name: "Two" });
  let room = await twice(ids[2], { action: "join", name: "Three" });
  assert.equal(room.players.length, 3);
  room = await twice(ids[0], { action: "start" });
  assert.equal(room.status, "playing");
  assert.equal(room.rounds.length, 2);
  const { matchId } = room;
  const skip = { action: "voteSkip", round: 0, match: 0, matchId };
  room = await twice(ids[0], skip);
  assert.deepEqual(room.rounds[0].skipVotes, [ids[0]]);
  room = await twice(ids[1], skip);
  assert.equal(room.rounds[0].ended, true);
  room = await twice(ids[0], { action: "next", round: 0, match: 0, matchId });
  assert.equal(room.round, 1);
  // A vote for the last round that turns up late doesn't touch this one.
  assert.equal((await ask(ids[1], url, skip)).status, 400);
  room = await saved(code);
  assert.deepEqual(room.rounds[1].skipVotes ?? [], []);
  room = await twice(ids[1], { action: "voteban", target: ids[2] });
  assert.deepEqual(room.banVotes?.[ids[2]], [ids[1]]);
  room = await twice(ids[0], { action: "kick", target: ids[2] });
  assert.equal(room.players.filter((p) => p.active).length, 2);
  for (const id of ids.slice(0, 2)) await twice(id, { ...skip, round: 1 });
  room = await twice(ids[0], { action: "replay" });
  assert.equal(room.status, "lobby");
  assert.equal(room.players.length, 2);
  room = await twice(ids[1], { action: "leave" });
  assert.equal(room.players.length, 1);
});

test("two copies of a create request make one room", async () => {
  const id = player(),
    data = {
      name: "Host",
      config: { mode: "duel", players: 2, rounds: 1, seconds: 0 },
      requestId: randomUUID(),
    };
  const [a, b] = await Promise.all([
    ask(id, "/api/rooms", data),
    ask(id, "/api/rooms", data),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal((a.body as PublicRoom).code, (b.body as PublicRoom).code);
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
