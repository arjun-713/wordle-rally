import type { Player, Room, RaceStanding, RaceWordState } from "./types";
import { evaluateGuess, requireGame, settle } from "./engine";
const rounded = (value: number) => Math.round(value * 10) / 10;
export const resolvedWord = (room: Room, index: number, id: string) =>
  room.rounds[index].solved.includes(id) ||
  (room.rounds[index].guesses[id]?.length ?? 0) >= 6;
// Scoring, out of 100: up to 50 for bonus points (6–1 per solve) and up to 50
// for speed against the average finishing time. A missed word (six wrong
// guesses, or still open when the race closes) earns no points and also
// removes its share of the speed score: miss 1 of 5 and you keep 80% of your
// speed credit. Everyone who finishes, or is still racing when it closes, gets
// a total; nobody is disqualified for a single miss.
export function raceStandings(room: Room): {
  standings: RaceStanding[];
  average: number | null;
} {
  const race = room.race;
  const words = room.rounds.length;
  const ended = room.status === "finished" && race?.endedAt !== undefined;
  const solvedBy = (id: string) =>
    room.rounds.filter((r) => r.solved.includes(id)).length;
  // A run's time: when its last word was resolved, or the close of the race
  // for anyone still going then. Null while still racing.
  const timeFor = (id: string): number | null => {
    if (!race) return null;
    const finish = race.finishedAt[id];
    if (finish !== undefined) return Math.max(1, finish - race.startedAt);
    if (ended) return Math.max(1, race.endedAt! - race.startedAt);
    return null;
  };
  // Runs with no solves at all don't set the pace for everyone else.
  const times = room.players
    .filter((p) => solvedBy(p.id) > 0)
    .map((p) => timeFor(p.id))
    .filter((t): t is number => t !== null);
  const average = times.length
    ? times.reduce((sum, time) => sum + time, 0) / times.length
    : null;
  const standings = room.players
    .map((player) => {
      const solved = solvedBy(player.id);
      const elapsed = timeFor(player.id);
      const pointsScore = rounded((50 * player.score) / (6 * words));
      const share = words ? solved / words : 0;
      const speedScore =
        elapsed !== null && average !== null
          ? rounded(((50 * average) / (average + elapsed)) * share)
          : 0;
      return {
        id: player.id,
        name: player.name,
        points: player.score,
        solved,
        missed: words - solved,
        resolved:
          words > 0 &&
          room.rounds.every((_, index) => resolvedWord(room, index, player.id)),
        elapsed,
        pointsScore,
        speedScore,
        total: elapsed !== null ? rounded(pointsScore + speedScore) : null,
      };
    })
    .sort(
      (a, b) =>
        (b.total ?? -1) - (a.total ?? -1) ||
        b.points - a.points ||
        a.name.localeCompare(b.name),
    );
  return { standings, average };
}
// Once someone resolves every word, the rest get a bounded window to finish.
// Without it, one idle player who never leaves would hold the race open forever.
export const RACE_GRACE_MS = 60000;
export function raceDeadline(room: Room): number | null {
  const finishes = Object.values(room.race?.finishedAt ?? {});
  return finishes.length ? Math.min(...finishes) + RACE_GRACE_MS : null;
}
export function settleRace(room: Room, now = Date.now()) {
  if (room.status !== "playing" || !room.race) return;
  const active = room.players.filter((player) => player.active);
  const deadline = raceDeadline(room);
  if (
    (deadline !== null && now >= deadline) ||
    active.every((player) =>
      room.rounds.every((_, index) => resolvedWord(room, index, player.id)),
    )
  ) {
    room.status = "finished";
    room.race.endedAt = deadline !== null && now >= deadline ? deadline : now;
    room.rounds.forEach((round) => {
      round.ended = true;
    });
  }
}
export function submitRaceGuess(
  room: Room,
  player: Player,
  word: string,
  index: number,
  valid: Set<string>,
  now: number,
) {
  settleRace(room, now);
  requireGame(room.status === "playing" && room.race, "This race has ended.");
  requireGame(
    now >= room.race.startedAt - 300,
    "The race hasn't started yet.",
    409,
    "NOT_STARTED",
  );
  requireGame(player.active, "You have left this race.");
  requireGame(
    Number.isInteger(index) && index >= 0 && index < room.rounds.length,
    "Choose a word in this race.",
  );
  const round = room.rounds[index];
  requireGame(
    !round.solved.includes(player.id),
    "You already solved this word.",
  );
  const guesses = (round.guesses[player.id] ??= []);
  requireGame(
    guesses.length < 6,
    "This word is exhausted. It earns no points.",
  );
  guesses.push(evaluateGuess(guesses, word, round.answer, valid));
  if (word === round.answer) {
    round.solved.push(player.id);
    player.score += 7 - guesses.length;
    (round.solvedAt ??= {})[player.id] = now;
  }
  // Finished once every word is resolved, solved or wasted.
  if (room.rounds.every((_, i) => resolvedWord(room, i, player.id)))
    room.race.finishedAt[player.id] ??= now;
  settleRace(room, now);
}

// Each player's state per word, without letters, for rivals' progress strips.
export function raceProgress(room: Room): Record<string, RaceWordState[]> {
  return Object.fromEntries(
    room.players.map((p) => [
      p.id,
      room.rounds.map((round) =>
        round.solved.includes(p.id)
          ? "solved"
          : (round.guesses[p.id]?.length ?? 0) >= 6
            ? "wasted"
            : round.guesses[p.id]?.length
              ? "started"
              : "open",
      ),
    ]),
  );
}
// Round-based modes end one round at a time; a race ends as a whole.
export function settleRoom(room: Room, now: number) {
  if (room.config.mode === "race") settleRace(room, now);
  else settle(room, now);
}
