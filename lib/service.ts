import { kickVoteTally } from "./scoring";
import { randomInt, randomUUID } from "node:crypto";
import { pools } from "./words";
import { parseStats, recordPuzzle, statsKey } from "./stats";
import guesses from "@/data/guesses.json";
import {
  MODES,
  type PublicRoom,
  type Room,
  type RoundResult,
  type StatsBook,
} from "./types";
import {
  begin,
  cleanName,
  cleanRequestId,
  GameError,
  requireGame,
  scheduleRound,
  selectWords,
  submitGuess,
  validateConfig,
  pointsForGuess,
} from "./engine";
import {
  compareAndSet,
  forgetRoom,
  read,
  readMany,
  recentRoom,
  storageMode,
} from "./store";
import {
  raceDeadline,
  raceProgress,
  raceStandings,
  settleRoom,
  submitRaceGuess,
} from "./race";
const valid = new Set(guesses);
const roomKey = (code: string) => `rally:room:${code}`;
const historyKey = (id: string) => `rally:history:${id}`;
const TTL = 60 * 60 * 24 * 7;
// Chat is kept small: it rides along with every room poll.
export const CHAT_LIMIT = 30;
export const CHAT_MAX_LENGTH = 160;
const CHAT_GAP_MS = 700;
function cleanChat(value: unknown): string {
  requireGame(typeof value === "string", "Type a message.");
  const text = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  requireGame(text.length >= 1, "Type a message.");
  requireGame(
    [...text].length <= CHAT_MAX_LENGTH,
    `Keep messages under ${CHAT_MAX_LENGTH} characters.`,
  );
  return text;
}
export function publicRoom(
  room: Room,
  me: string,
  now = Date.now(),
): PublicRoom {
  const current = room.rounds[room.round];
  // IPs and ban lists are moderation data for the server only; never send them
  // to players or spectators.
  const {
    rounds,
    race,
    ips: _ips,
    bannedIps: _bannedIps,
    banned: _banned,
    inviteToken: _legacyInvite,
    ...rest
  } = room;
  return {
    ...rest,
    ...(room.config.mode === "race" && race
      ? {
          race: {
            startedAt: race.startedAt,
            endedAt: race.endedAt,
            ...raceStandings(room),
            progress: raceProgress(room),
            words: rounds.map((round) => ({
              guesses: round.guesses[me] ?? [],
              solved: round.solved.includes(me),
              exhausted:
                (round.guesses[me]?.length ?? 0) >= 6 &&
                !round.solved.includes(me),
              ...(room.status === "finished" ? { answer: round.answer } : {}),
            })),
          },
        }
      : {}),
    me,
    serverTime: now,
    storage: storageMode(),
    current: current
      ? {
          guesses: current.guesses[me] ?? [],
          solved: current.solved,
          attempts: Object.fromEntries(
            room.players.map((p) => [p.id, current.guesses[p.id]?.length ?? 0]),
          ),
          endsAt: current.endsAt,
          ended: current.ended,
          startedAt: current.startedAt,
          firstSolve: current.firstSolve,
          skipVotes: current.skipVotes,
          // Rivals' boards as colour marks only. Their words are never sent;
          // spectators see every player's ghost board.
          ghosts: Object.fromEntries(
            room.players
              .filter((p) => p.id !== me)
              .map((p) => [
                p.id,
                (current.guesses[p.id] ?? []).map((g) => ({ marks: g.marks })),
              ]),
          ),
          ...(current.ended ? { answer: current.answer } : {}),
        }
      : null,
    results: rounds.filter((r) => r.ended).map((r) => roundResult(room, r)),
  };
}
export async function roomSnapshot(
  code: string,
  id: string,
  load: () => Promise<string | null>,
  minimumRevision = 0,
  now?: number,
): Promise<{ view: PublicRoom; fresh: boolean }> {
  requireGame(
    /^[A-Z2-9]{6}$/.test(code),
    "Enter a valid six-character room code.",
  );
  requireGame(
    Number.isSafeInteger(minimumRevision) && minimumRevision >= 0,
    "Invalid room revision.",
  );
  const raw = await load();
  const checkedAt = now ?? Date.now();
  requireGame(
    raw,
    "Room not found. Check the code or ask your host to create a new room.",
    404,
  );
  const room: Room = JSON.parse(raw),
    round = room.rounds[room.round];
  // Writes and deadline settlement always use fresh Redis data and CAS. A just
  // joined player can also bypass an older cached membership list immediately.
  if (
    !(
      room.players.some((p) => p.id === id) ||
      room.spectators?.some((s) => s.id === id)
    ) ||
    room.revision < minimumRevision ||
    (room.status !== "lobby" && !room.matchId) ||
    (room.status === "playing" &&
      round &&
      !round.ended &&
      room.config.seconds !== 0 &&
      checkedAt >= round.endsAt) ||
    (room.status === "playing" &&
      room.config.mode === "race" &&
      checkedAt >= (raceDeadline(room) ?? Infinity))
  ) {
    return { view: await roomAction(code, id), fresh: true };
  }
  return { view: publicRoom(room, id, checkedAt), fresh: false };
}
export async function createRoom(
  id: string,
  input: Record<string, unknown>,
): Promise<PublicRoom> {
  const config = validateConfig(input.config),
    name = cleanName(input.name);
  // A retried create (its reply was lost) carries the same request ID and
  // gets the room it already made, instead of a second empty room.
  const requestId = cleanRequestId(input.requestId);
  const createdKey = requestId ? `rally:create:${id}:${requestId}` : null;
  const alreadyMade = async () => {
    const existing = createdKey && (await read(createdKey));
    const raw = existing && (await read(roomKey(existing)));
    return raw ? publicRoom(JSON.parse(raw), id) : null;
  };
  const made = await alreadyMade();
  if (made) return made;
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let i = 0; i < 10; i++) {
    const code = Array.from(
      { length: 6 },
      () => alphabet[randomInt(alphabet.length)],
    ).join("");
    const room: Room = {
      code,
      config,
      host: id,
      players: [{ id, name, team: 0, score: 0, active: true }],
      status: "lobby",
      round: 0,
      rounds: [],
      createdAt: Date.now(),
      revision: 0,
      banned: [],
      banVotes: {},
      ips: { [id]: "" },
      bannedIps: [],
      spectators: [],
    };
    if (
      await compareAndSet([
        {
          key: roomKey(code),
          expected: null,
          value: JSON.stringify(room),
          ttl: TTL,
        },
        ...(createdKey
          ? [{ key: createdKey, expected: null, value: code, ttl: 600 }]
          : []),
      ])
    )
      return publicRoom(room, id);
    // Either the code is taken, or a copy of this request got here first.
    const twin = await alreadyMade();
    if (twin) return twin;
  }
  throw new GameError("Could not create a room. Please try again.", 503);
}
export async function roomAction(
  code: string,
  id: string,
  input: Record<string, unknown> = { action: "read" },
): Promise<PublicRoom> {
  requireGame(
    /^[A-Z2-9]{6}$/.test(code),
    "Enter a valid six-character room code.",
  );
  // Set when a write is rejected: the room's current value, from the same
  // Redis call, so the retry needs no extra read.
  let conflictValue: string | null | undefined;
  for (let retry = 0; retry < 12; retry++) {
    const key = roomKey(code);
    // Never start behind the board the player already saw. The revision is
    // only a cache hint; Redis still checks the entire room on every write.
    const recent =
      retry === 0 && input.action === "guess" ? recentRoom(code) : null;
    const cached =
      recent && JSON.parse(recent).revision === input.revision ? recent : null;
    const original =
      conflictValue !== undefined
        ? conflictValue
        : (cached ?? (await read(key)));
    conflictValue = undefined;
    try {
      requireGame(
        original,
        "Room not found. Check the code or ask your host to create a new room.",
        404,
      );
      const room: Room = JSON.parse(original);
      room.banned ??= [];
      room.banVotes ??= {};
      room.spectators ??= [];
      const before = JSON.stringify(room),
        now = Date.now();
      if (!room.matchId && room.status !== "lobby") room.matchId = randomUUID();
      const action = input.action;
      requireGame(
        typeof action === "string" &&
          [
            "read",
            "join",
            "start",
            "guess",
            "next",
            "leave",
            "team",
            "replay",
            "nextMatch",
            "kick",
            "kickout",
            "remove",
            "ban",
            "voteban",
            "voteBan",
            "vote_ban",
            "vote-ban",
            "voteSkip",
            "vote-skip",
            "skip",
            "spectate",
            "spectator",
            "watch",
            "configure",
            "chat",
          ].includes(action),
        "Unknown room action.",
      );
      let player = room.players.find((p) => p.id === id);
      const targetId = String(
        input.target ??
          input.targetId ??
          input.playerId ??
          input.player ??
          input.userId ??
          "",
      ).trim();
      if (action === "join") {
        const ip = typeof input.ip === "string" ? input.ip : "";
        requireGame(
          !room.banned?.includes(id),
          "You are banned from this room.",
          403,
        );
        requireGame(
          !(ip && room.bannedIps?.includes(ip)),
          "You are banned from this room.",
          403,
        );
        const name = cleanName(input.name);
        if (player) {
          requireGame(
            player.active,
            "You have left this match. Join a new room.",
          );
          player.name = name;
          if (typeof input.ip === "string" && input.ip)
            (room.ips ??= {})[id] = input.ip;
        } else {
          requireGame(
            room.status === "lobby",
            "This match has already started. Join the next one.",
          );
          requireGame(
            (room.match ?? 0) === 0,
            "This championship’s roster is locked. Create a new room to play with a different group.",
            403,
          );
          requireGame(
            room.players.length < room.config.players,
            "This room is full.",
          );
          const team =
            room.players.filter((p) => p.team === 0).length <=
            room.players.filter((p) => p.team === 1).length
              ? 0
              : 1;
          player = { id, name, team, score: 0, active: true };
          room.players.push(player);
          if (typeof input.ip === "string" && input.ip)
            (room.ips ??= {})[id] = input.ip;
        }
      }
      const spectator = (room.spectators ?? []).some((s) => s.id === id);
      const spectatingAction =
        action === "spectate" || action === "spectator" || action === "watch";
      requireGame(
        player || spectator || spectatingAction,
        "Join this room before opening the match.",
        403,
      );
      if (
        spectator &&
        ["guess", "next", "start", "team"].includes(String(action))
      )
        requireGame(false, "Spectators cannot play.", 403);
      if (
        (room.config.matches ?? 1) > 1 &&
        ["guess", "next", "start"].includes(String(action))
      )
        requireGame(
          input.match === (room.match ?? 0),
          "This championship has moved to another match. Refresh to continue.",
          409,
          "MATCH_CHANGED",
        );
      if (["guess", "next"].includes(String(action)))
        requireGame(
          !!room.matchId && input.matchId === room.matchId,
          "This match has changed. Refresh before playing again.",
          409,
          "MATCH_CHANGED",
        );
      settleRoom(room, now);
      if (
        room.config.autoAdvance &&
        room.config.mode !== "race" &&
        room.status === "playing" &&
        room.rounds[room.round]?.ended &&
        room.round < room.config.rounds - 1
      ) {
        room.round++;
        scheduleRound(room, room.round, now);
      }
      const extra: { key: string; expected: string | null; value: string }[] =
        [];
      const books = new Map<string, { raw: string | null; book: StatsBook }>();
      const bookFor = async (playerId: string) => {
        let entry = books.get(playerId);
        if (!entry) {
          const raw = await read(statsKey(playerId));
          entry = { raw, book: parseStats(raw) };
          books.set(playerId, entry);
        }
        return entry.book;
      };
      const recordFinished = async () => {
        if (
          room.rounds.some((r) => r.ended && !r.recorded) ||
          (room.status === "finished" &&
            !(room.matches ?? []).some(
              (m) => m.number === (room.match ?? 0) + 1,
            ))
        ) {
          const missing = room.players.filter((p) => !books.has(p.id));
          const raws = await readMany(missing.map((p) => statsKey(p.id)));
          missing.forEach((p, i) =>
            books.set(p.id, { raw: raws[i], book: parseStats(raws[i]) }),
          );
        }
        for (const r of room.rounds) {
          if (!r.ended || r.recorded) continue;
          for (const p of room.players) {
            const book = await bookFor(p.id),
              won = r.solved.includes(p.id),
              attempts = r.guesses[p.id]?.length ?? 0;
            recordPuzzle(book.multiplayer, won, attempts);
            if (won) book.points += pointsForGuess(room.config, attempts);
          }
          r.recorded = true;
        }
        if (
          room.status === "finished" &&
          !(room.matches ?? []).some((m) => m.number === (room.match ?? 0) + 1)
        ) {
          const teamTotals = [0, 1].map((team) =>
            room.players
              .filter((p) => p.team === team)
              .reduce((sum, p) => sum + p.score, 0),
          );
          const top = Math.max(...room.players.map((p) => p.score));
          const raceResults =
            room.config.mode === "race" ? raceStandings(room).standings : [];
          for (const p of room.players) {
            const book = await bookFor(p.id);
            book.matchesPlayed++;
            if (
              room.config.mode === "race"
                ? raceResults.some(
                    (s) =>
                      s.id === p.id &&
                      s.total !== null &&
                      s.total === raceResults[0].total,
                  )
                : room.config.mode === "teams"
                  ? teamTotals[p.team] > 0 &&
                    teamTotals[p.team] === Math.max(...teamTotals)
                  : p.score > 0 && p.score === top
            )
              book.matchesWon++;
          }
          (room.matches ??= []).push({
            number: (room.match ?? 0) + 1,
            scores: room.players.map(({ id, name, team, score }) => ({
              id,
              name,
              team,
              score,
            })),
            rounds: room.rounds
              .filter((r) => r.ended)
              .map((r) => roundResult(room, r)),
          });
        }
      };
      await recordFinished();
      if (action === "configure") {
        requireGame(
          room.host === id,
          "Only the host can change settings.",
          403,
        );
        requireGame(
          room.status === "lobby" && (room.match ?? 0) === 0,
          "Settings are locked once the game starts",
          409,
        );
        // No revision check: the host is the only editor, so a join while the
        // form is open must not block the save.
        const config = validateConfig(input.config);
        const joined = room.players.length;
        if (config.mode === "duel" || config.mode === "teams")
          requireGame(
            joined <= config.players,
            `${joined} players have joined. ${MODES[config.mode].label} is for ${config.players}.`,
          );
        requireGame(
          joined <= config.players,
          `${joined} players have joined. Keep at least ${joined} seats.`,
        );
        if (config.mode === "teams" && room.config.mode !== "teams")
          room.players.forEach((p, index) => {
            p.team = index % 2;
          });
        room.config = config;
      } else if (action === "start") {
        requireGame(
          room.host === id,
          "Only the host can start the match.",
          403,
        );
        requireGame(room.status === "lobby", "This match has already started.");
        if (room.config.mode === "teams")
          requireGame(
            room.players.filter((p) => p.team === 0).length === 2 &&
              room.players.filter((p) => p.team === 1).length === 2,
            "Each team needs exactly two players.",
          );
        const historyKeys = room.players.map((p) => historyKey(p.id));
        const historyValues = await readMany(historyKeys);
        const histories = historyKeys.map((key, i) => ({
          key,
          raw: historyValues[i],
        }));
        const excluded = new Set<string>(
          histories.flatMap((h) =>
            h.raw ? (JSON.parse(h.raw) as string[]) : [],
          ),
        );
        const words = selectWords(
          pools[room.config.difficulty ?? "mixed"],
          excluded,
          room.config.rounds,
        );
        begin(room, words, now);
        if (room.config.mode === "race") {
          // begin() scheduled the first round; the whole race shares it.
          const start = room.rounds[0].startedAt!;
          room.race = { startedAt: start, finishedAt: {} };
          room.rounds.forEach((round) => {
            round.startedAt = start;
          });
        }
        for (const h of histories)
          extra.push({
            key: h.key,
            expected: h.raw,
            value: JSON.stringify([
              ...new Set([
                ...(h.raw ? (JSON.parse(h.raw) as string[]) : []),
                ...words,
              ]),
            ]),
          });
      } else if (action === "guess") {
        requireGame(player, "Spectators cannot play.", 403);
        requireGame(
          typeof input.word === "string",
          "Enter a five-letter word.",
        );
        const word = input.word.toLowerCase(),
          roundIndex = Number(input.round),
          requestId = cleanRequestId(input.requestId),
          round = Number.isInteger(roundIndex)
            ? room.rounds[roundIndex]
            : undefined,
          alreadySaved =
            !!requestId &&
            round?.guessRequests?.[player.id] === requestId &&
            round?.guesses[player.id]?.at(-1)?.word === word;
        // A lost reply may be retried with the same request ID. Return the saved
        // board rather than treating the retry as a second or duplicate guess.
        if (!alreadySaved) {
          if (room.config.mode === "race")
            submitRaceGuess(room, player, word, roundIndex, valid, now);
          else submitGuess(room, player, word, roundIndex, valid, now);
          // Races take guesses on any word; rounds only on the current one.
          const saved =
            room.config.mode === "race" ? round : room.rounds[room.round];
          if (requestId && saved)
            (saved.guessRequests ??= {})[player.id] = requestId;
        }
      } else if (action === "next") {
        requireGame(
          room.config.mode !== "race",
          "Fast Fingers words advance independently.",
        );
        requireGame(room.host === id, "Only the host can advance rounds.", 403);
        requireGame(
          room.status === "playing" && room.rounds[room.round].ended,
          "Wait for this round to finish.",
        );
        requireGame(
          input.round === room.round,
          "The next round has already started.",
        );
        room.round++;
        scheduleRound(room, room.round, now);
      } else if (action === "team") {
        requireGame(
          room.status === "lobby" && room.config.mode === "teams",
          "Teams can only change in a team lobby.",
        );
        requireGame(
          (room.match ?? 0) === 0,
          "Teams stay fixed throughout a championship.",
        );
        requireGame(
          input.team === 0 || input.team === 1,
          "Choose a valid team.",
        );
        requireGame(
          room.players.filter((p) => p.id !== id && p.team === input.team)
            .length < 2,
          "That team is full.",
        );
        if (player) player.team = input.team;
      } else if (
        action === "kick" ||
        action === "kickout" ||
        action === "remove"
      ) {
        requireGame(room.host === id, "Only the host can kick players.", 403);
        requireGame(targetId, "Choose a player to kick.");
        requireGame(targetId !== id, "You cannot kick yourself.");
        requireGame(targetId !== room.host, "You cannot kick the host.");
        const targetPlayer = room.players.find((p) => p.id === targetId);
        requireGame(targetPlayer, "Player not found.");
        requireGame(targetPlayer?.active, "That player has already left.");
        if (room.status === "lobby" && (room.match ?? 0) === 0)
          room.players = room.players.filter((p) => p.id !== targetId);
        else {
          const tp = room.players.find((p) => p.id === targetId);
          if (tp) tp.active = false;
        }
        settleRoom(room, now);
      } else if (action === "ban") {
        requireGame(room.host === id, "Only the host can ban players.", 403);
        requireGame(targetId, "Choose a player to ban.");
        requireGame(targetId !== id, "You cannot ban yourself.");
        requireGame(targetId !== room.host, "You cannot ban the host.");
        const targetPlayer = room.players.find((p) => p.id === targetId);
        requireGame(targetPlayer, "Player not found.");
        requireGame(targetPlayer?.active, "That player has already left.");
        if (!room.banned?.includes(targetId))
          room.banned = [...(room.banned ?? []), targetId];
        const targetIp = room.ips?.[targetId];
        if (targetIp && !room.bannedIps?.includes(targetIp))
          room.bannedIps = [...(room.bannedIps ?? []), targetIp];
        delete (room.banVotes ?? {})[targetId];
        if (room.status === "lobby" && (room.match ?? 0) === 0)
          room.players = room.players.filter((p) => p.id !== targetId);
        else {
          const tp = room.players.find((p) => p.id === targetId);
          if (tp) tp.active = false;
        }
        settleRoom(room, now);
      } else if (
        action === "voteban" ||
        action === "voteBan" ||
        action === "vote_ban" ||
        action === "vote-ban"
      ) {
        requireGame(player?.active, "Join this room before voting.", 403);
        requireGame(targetId, "Choose a player to vote to ban.");
        requireGame(targetId !== id, "You cannot vote to ban yourself.");
        requireGame(targetId !== room.host, "You cannot vote to ban the host.");
        const targetPlayer = room.players.find((p) => p.id === targetId);
        requireGame(targetPlayer, "Player not found.");
        requireGame(targetPlayer?.active, "That player has already left.");
        room.banVotes ??= {};
        room.banVotes[targetId] ??= [];
        if (!room.banVotes[targetId].includes(id))
          room.banVotes[targetId].push(id);
        const tally = kickVoteTally(
          room.players,
          room.banVotes[targetId],
          targetId,
        );
        if (tally.votes >= tally.needed) {
          if (!room.banned?.includes(targetId))
            room.banned = [...(room.banned ?? []), targetId];
          const targetIp = room.ips?.[targetId];
          if (targetIp && !room.bannedIps?.includes(targetIp))
            room.bannedIps = [...(room.bannedIps ?? []), targetIp];
          delete room.banVotes[targetId];
          if (room.status === "lobby" && (room.match ?? 0) === 0)
            room.players = room.players.filter((p) => p.id !== targetId);
          else {
            const tp = room.players.find((p) => p.id === targetId);
            if (tp) tp.active = false;
          }
          settleRoom(room, now);
        }
      } else if (
        action === "voteSkip" ||
        action === "vote-skip" ||
        action === "skip"
      ) {
        requireGame(player?.active, "Join this room before voting.", 403);
        requireGame(
          room.config.mode !== "race",
          "Fast Fingers has no rounds to skip.",
        );
        const round = room.rounds[room.round];
        // A late copy of a vote must not count towards the next round.
        requireGame(
          round &&
            !round.ended &&
            (input.round === undefined || input.round === room.round),
          "This round has already ended.",
        );
        round.skipVotes ??= [];
        if (!round.skipVotes.includes(id)) round.skipVotes.push(id);
        const activePlayers = room.players.filter((p) => p.active);
        const threshold = Math.floor(activePlayers.length / 2) + 1;
        if (round.skipVotes.length >= threshold) {
          round.ended = true;
          if (room.round === room.config.rounds - 1) room.status = "finished";
        }
        settleRoom(room, now);
      } else if (
        action === "spectate" ||
        action === "spectator" ||
        action === "watch"
      ) {
        const ip = typeof input.ip === "string" ? input.ip : "";
        requireGame(
          !room.banned?.includes(id),
          "You are banned from this room.",
          403,
        );
        requireGame(
          !(ip && room.bannedIps?.includes(ip)),
          "You are banned from this room.",
          403,
        );
        room.spectators ??= [];
        const existing = room.spectators.find((s) => s.id === id);
        const name =
          typeof input.name === "string"
            ? cleanName(input.name)
            : (existing?.name ?? "Spectator");
        if (existing) existing.name = name;
        else room.spectators.push({ id, name });
      } else if (action === "chat") {
        // Chat lives in the room, so it reaches everyone through the polls
        // they already make: a message costs one write and no extra reads.
        const member = player?.active ? player : undefined;
        const watcher = (room.spectators ?? []).find((s) => s.id === id);
        requireGame(member || watcher, "Join this room to chat.", 403);
        const text = cleanChat(input.text);
        const messageId = cleanRequestId(input.requestId) ?? randomUUID();
        room.chat ??= [];
        // A resent message (its reply was lost) is already here: no-op.
        if (!room.chat.some((m) => m.id === messageId)) {
          const last = room.chat.findLast((m) => m.from === id);
          requireGame(
            !last || now - last.at >= CHAT_GAP_MS,
            "Slow down a little.",
            429,
            "CHAT_TOO_FAST",
          );
          room.chat.push({
            id: messageId,
            from: id,
            name: (member ?? watcher)!.name,
            text,
            at: now,
            ...(member ? {} : { spectator: true }),
          });
          room.chat = room.chat.slice(-CHAT_LIMIT);
        }
      } else if (action === "leave") {
        if (!player && (room.spectators ?? []).some((s) => s.id === id)) {
          room.spectators = (room.spectators ?? []).filter((s) => s.id !== id);
        } else if (room.status === "lobby" && (room.match ?? 0) === 0)
          room.players = room.players.filter((p) => p.id !== id);
        else if (player) player.active = false;
        if (room.host === id)
          room.host =
            room.players.find((p) => p.active && p.id !== id)?.id ?? "";
        settleRoom(room, now);
      } else if (action === "nextMatch") {
        requireGame(
          room.host === id && room.status === "finished",
          "Only the host can advance the championship after a match.",
          403,
        );
        requireGame(
          input.match === (room.match ?? 0),
          "The next match has already been set up.",
          409,
        );
        requireGame(
          (room.match ?? 0) + 1 < (room.config.matches ?? 1),
          "This championship is complete.",
        );
        requireGame(
          room.players.every((p) => p.active),
          "A player has left. Set up a new championship with a full group.",
        );
        room.match = (room.match ?? 0) + 1;
        room.players = room.players.map((p) => ({ ...p, score: 0 }));
        room.status = "lobby";
        room.round = 0;
        room.rounds = [];
        delete room.race;
      } else if (action === "replay") {
        requireGame(
          room.host === id && room.status === "finished",
          "Only the host can set up a rematch after the final round.",
          403,
        );
        requireGame(
          (room.config.matches ?? 1) <= (room.match ?? 0) + 1,
          "Finish the championship before setting up a rematch.",
        );
        room.match = 0;
        room.matches = [];
        room.players = room.players
          .filter((p) => p.active)
          .map((p) => ({ ...p, score: 0 }));
        room.status = "lobby";
        room.round = 0;
        room.rounds = [];
        delete room.race;
      }
      await recordFinished();
      for (const [playerId, { raw, book }] of books)
        extra.push({
          key: statsKey(playerId),
          expected: raw,
          value: JSON.stringify(book),
        });
      if (JSON.stringify(room) === before) return publicRoom(room, id, now);
      room.revision++;
      if (
        await compareAndSet(
          [
            { key, expected: original, value: JSON.stringify(room), ttl: TTL },
            ...extra,
          ],
          (current) => {
            conflictValue = current;
          },
        )
      )
        return publicRoom(room, id, now);
    } catch (error) {
      // A stale local copy can make a valid guess look invalid (say, a round
      // that already advanced). Recheck against Redis before rejecting it.
      if (!cached || !(error instanceof GameError) || error.status >= 500)
        throw error;
      forgetRoom(code);
      continue;
    }
    await new Promise((r) => setTimeout(r, randomInt(5, 25)));
  }
  throw new GameError(
    "The room is busy. Your action is being retried automatically.",
    409,
    "ROOM_BUSY",
  );
}

// Old /room/<token> links remain usable until their original mappings expire.
export async function resolveInvite(token: string): Promise<string | null> {
  if (!/^[a-f0-9]{32}$/.test(token)) return null;
  const code = await read(`rally:invite:${token}`);
  return code && /^[A-Z2-9]{6}$/.test(code) ? code : null;
}

function roundResult(room: Room, r: Room["rounds"][number]): RoundResult {
  return {
    answer: r.answer,
    solved: r.solved,
    players: room.players.map((p) => {
      const won = r.solved.includes(p.id),
        attempts = r.guesses[p.id]?.length ?? 0;
      return {
        id: p.id,
        name: p.name,
        guesses: attempts,
        solved: won,
        points: won ? pointsForGuess(room.config, attempts) : 0,
        elapsed:
          won && r.startedAt && r.solvedAt?.[p.id]
            ? Math.max(0, r.solvedAt[p.id] - r.startedAt)
            : null,
      };
    }),
  };
}
