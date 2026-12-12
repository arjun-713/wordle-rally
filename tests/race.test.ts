import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRoom, roomAction } from "./room-client";
import { read } from "../lib/store";
import { getStats } from "../lib/stats";
import type { Room } from "../lib/types";
import words from "../data/guesses.json";

test("Fast Fingers preserves independent words, penalises wasted words, combines points/time and rematches safely", async (t) => {
  let now = Date.now();
  const started = now;
  t.mock.method(Date, "now", () => now);
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const room = await createRoom(ids[0], {
    name: "Host",
    config: {
      mode: "race",
      players: 3,
      rounds: 2,
      seconds: 0,
      scoring: "bonus",
    },
  });
  for (const [i, id] of ids.slice(1).entries())
    await roomAction(room.code, id, { action: "join", name: `Friend ${i}` });
  const initial = await roomAction(room.code, ids[0], { action: "start" });
  const raw: Room = JSON.parse((await read(`rally:room:${room.code}`))!);
  const [a, b] = raw.rounds.map((round) => round.answer);
  const submit = (player: number, word: string, round: number) =>
    roomAction(room.code, ids[player], { action: "guess", word, round });
  now = started + 10000;
  await submit(1, b, 1); // Skip the first word without spending an attempt.
  const privateView = await roomAction(room.code, ids[0]);
  assert.ok(
    privateView.race!.words.every(
      (word) => word.guesses.length === 0 && word.answer === undefined,
    ),
  );
  assert.equal(
    privateView.race!.standings.find((p) => p.id === ids[1])!.solved,
    1,
  );
  now = started + 12000;
  await submit(
    0,
    words.find((word) => word !== a)!,
    0,
  );
  await submit(0, a, 0);
  now = started + 14000;
  await submit(0, b, 1);
  now = started + 20000;
  await submit(1, a, 0);
  for (const word of words.filter((word) => word !== a).slice(0, 6))
    await submit(2, word, 0);
  now = started + 30000;
  const final = await submit(2, b, 1);
  assert.equal(final.status, "finished");
  assert.equal(final.race!.endedAt, now);
  now += 1000;
  assert.equal(
    (await roomAction(room.code, ids[0])).race!.endedAt,
    final.race!.endedAt,
  );
  // Average of everyone with a solve: (14s + 20s + 30s) / 3.
  assert.equal(Math.round(final.race!.average!), 21333);
  assert.equal(final.race!.standings[0].id, ids[0]);
  assert.deepEqual(
    final.race!.standings.map((p) => [
      p.points,
      p.pointsScore,
      p.speedScore,
      p.total,
      p.missed,
    ]),
    // The third player wasted one of two words: no points for it, and half
    // their speed credit (10.4 of 20.8), but still a total and a rank.
    [
      [11, 45.8, 30.2, 76, 0],
      [12, 50, 25.8, 75.8, 0],
      [6, 25, 10.4, 35.4, 1],
    ],
  );
  assert.equal((await getStats(ids[0])).matchesWon, 1);
  assert.equal((await getStats(ids[2])).matchesWon, 0);
  const lobby = await roomAction(room.code, ids[0], { action: "replay" });
  assert.equal(lobby.race, undefined);
  await roomAction(room.code, ids[0], { action: "start" });
  await assert.rejects(
    roomAction(room.code, ids[0], {
      action: "guess",
      word: a,
      round: 0,
      matchId: initial.matchId,
    }),
    /match has changed/,
  );
  assert.ok(
    (JSON.parse((await read(`rally:room:${room.code}`))!) as Room).rounds.every(
      (round) => ![a, b].includes(round.answer),
    ),
  );
});

test("Fast Fingers closes a minute after the first complete run so idle players cannot stall it", async (t) => {
  let now = Date.now();
  const started = now;
  t.mock.method(Date, "now", () => now);
  const ids = [randomUUID(), randomUUID()];
  const room = await createRoom(ids[0], {
    name: "Host",
    config: { mode: "race", players: 2, rounds: 1, seconds: 0 },
  });
  await roomAction(room.code, ids[1], { action: "join", name: "Idle" });
  await roomAction(room.code, ids[0], { action: "start" });
  const raw: Room = JSON.parse((await read(`rally:room:${room.code}`))!);
  now = started + 5000;
  const solved = await roomAction(room.code, ids[0], {
    action: "guess",
    word: raw.rounds[0].answer,
    round: 0,
  });
  assert.equal(solved.status, "playing");
  now = started + 5000 + 59000;
  assert.equal((await roomAction(room.code, ids[1])).status, "playing");
  now = started + 5000 + 61000;
  const closed = await roomAction(room.code, ids[1]);
  assert.equal(closed.status, "finished");
  assert.equal(closed.race!.endedAt, started + 5000 + 60000);
  assert.equal(closed.race!.standings[0].id, ids[0]);
  // The idle player is scored at the close: nothing solved, so 0.
  assert.equal(closed.race!.standings[1].total, 0);
  assert.equal(closed.race!.standings[1].missed, 1);
});

test("rivals see Fast Fingers progress as word states only, never letters", async () => {
  const ids = [randomUUID(), randomUUID()];
  const room = await createRoom(ids[0], {
    name: "Host",
    config: { mode: "race", players: 2, rounds: 3, seconds: 0 },
  });
  await roomAction(room.code, ids[1], { action: "join", name: "Rival" });
  await roomAction(room.code, ids[0], { action: "start" });
  const raw: Room = JSON.parse((await read(`rally:room:${room.code}`))!);
  const miss = words.find((w) => !raw.rounds.some((r) => r.answer === w))!;
  await roomAction(room.code, ids[1], {
    action: "guess",
    word: miss,
    round: 1,
  });
  await roomAction(room.code, ids[1], {
    action: "guess",
    word: raw.rounds[2].answer,
    round: 2,
  });
  const view = await roomAction(room.code, ids[0]);
  assert.deepEqual(view.race!.progress[ids[1]], ["open", "started", "solved"]);
  assert.ok(view.race!.words.every((w) => w.guesses.length === 0));
  const text = JSON.stringify(view);
  assert.ok(!text.includes(`"${miss}"`), "rival guess leaked");
  assert.ok(
    raw.rounds.every((r) => !text.includes(`"${r.answer}"`)),
    "answer leaked mid-race",
  );
  await assert.rejects(
    roomAction(room.code, ids[0], { action: "voteSkip" }),
    /no rounds to skip/,
  );
});

test("Fast Fingers: 4 of 5 in half the time beats 5 of 5 slowly", async (t) => {
  let now = Date.now();
  const started = now;
  t.mock.method(Date, "now", () => now);
  const ids = [randomUUID(), randomUUID()];
  const room = await createRoom(ids[0], {
    name: "Quick",
    config: { mode: "race", players: 2, rounds: 5, seconds: 0 },
  });
  await roomAction(room.code, ids[1], { action: "join", name: "Steady" });
  await roomAction(room.code, ids[0], { action: "start" });
  const raw: Room = JSON.parse((await read(`rally:room:${room.code}`))!);
  const answers = raw.rounds.map((r) => r.answer);
  const wrong = words.filter((w) => !answers.includes(w));
  const guess = (p: number, word: string, round: number) =>
    roomAction(room.code, ids[p], { action: "guess", word, round });
  // Quick: words 1–4 in two guesses each, wastes word 5, done at 40s.
  now = started + 40000;
  for (let i = 0; i < 4; i++) {
    await guess(0, wrong[i], i);
    await guess(0, answers[i], i);
  }
  for (const w of wrong.slice(10, 16)) await guess(0, w, 4);
  // Steady: all five words in four guesses each, done at 90s (inside the
  // 60s window the race allows after the first finish).
  now = started + 90000;
  for (let i = 0; i < 5; i++) {
    for (const w of wrong.slice(30 + i * 3, 33 + i * 3)) await guess(1, w, i);
    await guess(1, answers[i], i);
  }
  const view = await roomAction(room.code, ids[0]);
  const [first, second] = view.race!.standings;
  assert.equal(view.status, "finished");
  assert.equal(first.name, "Quick", JSON.stringify(view.race!.standings));
  assert.equal(first.missed, 1);
  assert.ok(first.total! > second.total!);
});
