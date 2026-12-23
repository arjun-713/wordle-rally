"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  CircleHelp,
  Copy,
  Crown,
  Ellipsis,
  Link2,
  LoaderCircle,
  LogOut,
  Settings2,
  Share2,
  SkipForward,
  Trophy,
} from "lucide-react";
import { roomPollDelay } from "@/lib/room-polling";
import {
  ApiError,
  isDuplicateGuess,
  isGuessRejection,
  isRetryableActionError,
  newRequestId,
} from "@/lib/client-api";
import type { Config, Player, PublicRoom, RoomSyncReply } from "@/lib/types";
import { MODES } from "@/lib/types";
import { pointsForGuess } from "@/lib/scoring";
import {
  MatchBreakdown,
  ChampionshipStandings,
  tournamentTotals,
} from "./match-results";
import {
  canManage,
  FinalLeaderboard,
  kickVotes,
  ManagePlayer,
  PlayerAvatar,
  Standings,
  teamName,
} from "./room-players";
import { ChampionshipTrack, seriesLabel } from "./championship";
import { WordPlay } from "./word-play";
import { RacePlay } from "./race-play";
import { RoomChat } from "./room-chat";
import { TopNav } from "./navigation";
import { api, Modal, Rules, savedName, saveName } from "./shared";
import { finalConfig, RoomConfigFields, sameConfig } from "./room-config";
const ACTION_TIMEOUT_MS = 8000;
// A warm server answers in ~80ms. The first try allows for a cold start
// (~2s); later tries are short so a dead connection is retried quickly.
const GUESS_FIRST_TIMEOUT_MS = 6000;
const GUESS_TIMEOUT_MS = 4000;
const GUESS_RECOVERY_MS = 1500;
const POLL_TIMEOUT_MS = 6000;
// No reply this long (normal is ~80ms): also send it over a new connection.
const RESCUE_AFTER_MS = 1200;
const ACTION_RETRY_DELAYS = [250, 750, 1500];
const GUESS_RETRY_DELAYS = [250, 500, 1000, 1000];
// How long a guess keeps retrying by itself before handing back to the
// player. A dead connection takes a browser 12-66s to notice, so this
// outlasts one network blip even if every backup fails.
const GUESS_RETRY_WINDOW_MS = 90000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Wait before a retry, but go at once if the connection comes back.
function waitForNetwork(ms: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("online", done);
      resolve();
    };
    // Offline, check again every 2s: some phones never fire "online" when
    // they switch networks, and an offline attempt fails instantly without
    // reaching the server, so frequent checks cost nothing.
    const timer = setTimeout(done, navigator.onLine ? ms : Math.min(ms, 2000));
    window.addEventListener("online", done);
  });
}
// True as soon as the saved-board check gets a real answer, false if the pause
// runs out first.
function answersFirst(check: Promise<unknown>, pause: Promise<void>) {
  const paused = pause.then(() => false);
  return Promise.race([check.then((board) => (board ? true : paused)), paused]);
}
// A lost reply may still have been committed. These helpers read the durable
// room state so a retry can adopt the saved result instead of resubmitting.
function hasGuess(
  room: PublicRoom,
  word: string,
  round: number,
  attemptsBefore: number,
) {
  // Fast Fingers takes guesses on any word, so check that word's board.
  if (room.race) {
    const board = room.race.words[round]?.guesses ?? [];
    return (
      board.some((guess) => guess.word === word) ||
      board.length > attemptsBefore
    );
  }
  if (room.round === round && room.current) {
    if (room.current.guesses.some((guess) => guess.word === word)) return true;
    return (
      room.current.guesses.length > attemptsBefore &&
      room.current.guesses.at(-1)?.word === word
    );
  }
  const result = room.results[round];
  const player = result?.players.find((entry) => entry.id === room.me);
  return !!player && player.guesses > attemptsBefore;
}
function stateMoved(
  room: PublicRoom,
  round: number,
  matchId?: string,
  match = 0,
) {
  return (
    (!room.race && room.round !== round) ||
    room.matchId !== matchId ||
    (room.match ?? 0) !== match
  );
}
function actionApplied(room: PublicRoom, data: Record<string, unknown>) {
  switch (data.action) {
    case "join":
      return room.players.some(
        (player) => player.id === room.me && player.active,
      );
    case "start":
      return room.status !== "lobby";
    case "next":
      return room.status === "finished" || room.round > Number(data.round);
    case "nextMatch":
      return (room.match ?? 0) > Number(data.match ?? 0);
    case "replay":
      return room.status === "lobby" && (room.match ?? 0) === 0;
    case "team":
      return (
        room.players.find((player) => player.id === room.me)?.team === data.team
      );
    case "kick":
    case "kickout":
    case "remove":
    case "ban":
      return !room.players.some(
        (player) => player.id === String(data.target) && player.active,
      );
    case "voteban":
    case "voteBan":
    case "vote_ban":
    case "vote-ban":
      return (
        !room.players.some(
          (player) => player.id === String(data.target) && player.active,
        ) || !!room.banVotes?.[String(data.target)]?.includes(room.me)
      );
    case "configure":
      return sameConfig(room.config, data.config as Config);
    case "leave":
      return !room.players.some(
        (player) => player.id === room.me && player.active,
      );
    default:
      return false;
  }
}
function formatTime(seconds: number) {
  return `${Math.floor(seconds / 60)
    .toString()
    .padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}
export default function RoomClient({ code }: { code: string }) {
  const [chatSlot, setChatSlot] = useState<HTMLDivElement | null>(null);
  const [room, setRoom] = useState<PublicRoom | null>(null);
  const [loading, setLoading] = useState(true);
  const [needsJoin, setNeedsJoin] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [network, setNetwork] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [offset, setOffset] = useState(0);
  const [copied, setCopied] = useState("");
  const [showRules, setShowRules] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [showSeries, setShowSeries] = useState(false);
  const [managing, setManaging] = useState<Player | null>(null);
  const [settings, setSettings] = useState<Config | null>(null);
  const [removed, setRemoved] = useState(false);
  const busyRef = useRef(false);
  // Rounds whose start countdown has finished on this screen. Polls keep
  // re-estimating the server clock offset, and a few ms of drift must never
  // bring a finished countdown (and its board lock) back mid-round.
  const startedRounds = useRef(new Set<string>());
  const currentRef = useRef<PublicRoom | null>(null);
  const changedAt = useRef(Date.now());
  const clockOffset = useRef(0);
  const polling = useRef<{
    pause: () => void;
    resume: () => void;
    sync: () => void;
  } | null>(null);
  const apply = useCallback((next: PublicRoom) => {
    const prev = currentRef.current;
    if (prev && next.revision < prev.revision) return;
    if (
      prev &&
      (prev.round !== next.round ||
        (prev.status !== "lobby" && next.status === "lobby"))
    ) {
      setError("");
      setCopied("");
    }
    if (!prev || prev.revision !== next.revision)
      changedAt.current = Date.now();
    clockOffset.current = next.serverTime - Date.now();
    currentRef.current = next;
    setRoom(next);
    setOffset(next.serverTime - Date.now());
    setNetwork(false);
    setNeedsJoin(false);
  }, []);
  useEffect(() => {
    setName(savedName());
    let stopped = false,
      fatal = false,
      epoch = 0,
      failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    function pause() {
      epoch++;
      clearTimeout(timer);
      controller?.abort();
    }
    function schedule(delay?: number) {
      clearTimeout(timer);
      if (
        stopped ||
        fatal ||
        document.visibilityState === "hidden" ||
        busyRef.current
      )
        return;
      const wait =
        delay ??
        roomPollDelay(
          currentRef.current,
          Date.now() - changedAt.current,
          Date.now() + clockOffset.current,
          failures,
        );
      if (wait !== null) timer = setTimeout(poll, wait);
    }
    async function poll() {
      if (stopped || document.visibilityState === "hidden" || busyRef.current)
        return;
      const attempt = ++epoch;
      controller = new AbortController();
      const current = currentRef.current;
      try {
        const next = await api<RoomSyncReply>(
          `/api/rooms/${code}${current ? `?revision=${current.revision}` : ""}`,
          undefined,
          controller.signal,
          POLL_TIMEOUT_MS,
          { rescueAfterMs: RESCUE_AFTER_MS },
        );
        if (stopped || attempt !== epoch) return;
        failures = 0;
        if ("unchanged" in next) {
          clockOffset.current = next.serverTime - Date.now();
          setOffset(clockOffset.current);
          setNetwork(false);
        } else apply(next);
      } catch (e) {
        if (stopped || attempt !== epoch) return;
        const err = e as Error & { status?: number };
        fatal = err.status === 403 || err.status === 404;
        failures++;
        const wasPlaying = currentRef.current?.players.some(
          (p) => p.id === currentRef.current?.me,
        );
        if (err.status === 403 && wasPlaying) setRemoved(true);
        else if (err.status === 403) setNeedsJoin(true);
        else if (!currentRef.current) setError(err.message);
        // One missed poll is normal on mobile networks. Keep the board open
        // and only warn once repeated attempts have failed.
        else if (failures >= 2) setNetwork(true);
      } finally {
        if (!stopped && attempt === epoch) {
          setLoading(false);
          schedule();
        }
      }
    }
    function wake() {
      pause();
      if (document.visibilityState === "visible") {
        fatal = false;
        failures = 0;
        schedule(0);
      }
    }
    const controls = {
      pause,
      sync: wake,
      resume: () => {
        fatal = false;
        failures = 0;
        schedule();
      },
    };
    polling.current = controls;
    void poll();
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      stopped = true;
      pause();
      if (polling.current === controls) polling.current = null;
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [code, apply]);
  useEffect(() => {
    if (!room || room.status !== "playing" || room.current?.ended) return;
    // Timed rounds tick for the visible clock. Untimed rounds only need the
    // clock while the round-start countdown is running, otherwise a stale
    // `now` freezes the countdown and keeps the board locked forever. The
    // server schedules each round a few seconds ahead (startedAt).
    const countdownEnds = room.current?.startedAt ?? 0;
    // Tick now: a `now` left over from the last round would flash a wrong count.
    setNow(Date.now());
    const countdownRunning =
      room.config.seconds === 0 &&
      Date.now() + clockOffset.current < countdownEnds;
    if (room.config.seconds === 0 && !countdownRunning) return;
    const id = setInterval(() => {
      setNow(Date.now());
      if (
        room.config.seconds === 0 &&
        Date.now() + clockOffset.current >= countdownEnds
      )
        clearInterval(id);
    }, 250);
    return () => clearInterval(id);
  }, [
    room?.config.seconds,
    room?.status,
    room?.current?.ended,
    room?.current?.startedAt,
  ]);
  const freshRoom = useCallback(
    async (timeout = ACTION_TIMEOUT_MS) => {
      const next = await api<PublicRoom>(
        `/api/rooms/${code}?fresh=1`,
        undefined,
        undefined,
        timeout,
        { rescueAfterMs: Math.min(RESCUE_AFTER_MS, timeout / 2) },
      );
      apply(next);
      return currentRef.current ?? next;
    },
    [code, apply],
  );
  async function sendGuess(data: Record<string, unknown>) {
    const word = String(data.word),
      round = Number(data.round),
      attemptsBefore = currentRef.current?.race
        ? (currentRef.current.race.words[round]?.guesses.length ?? 0)
        : (currentRef.current?.current?.guesses.length ?? 0),
      matchId = currentRef.current?.matchId,
      match = currentRef.current?.match ?? 0,
      // Every attempt for this word reuses the ID. If an earlier attempt was
      // saved but its reply was lost, the server returns the saved board
      // instead of counting the guess twice, so resending is always safe.
      requestId = newRequestId(),
      deadline = Date.now() + GUESS_RETRY_WINDOW_MS;
    const remaining = () => Math.max(0, deadline - Date.now());
    let quickResend = true;
    for (let attempt = 0; remaining() > 0; attempt++) {
      try {
        const next = await api<PublicRoom>(
          `/api/rooms/${code}`,
          {
            ...data,
            matchId,
            match,
            requestId,
            revision: currentRef.current?.revision,
          },
          undefined,
          Math.min(
            attempt === 0 ? GUESS_FIRST_TIMEOUT_MS : GUESS_TIMEOUT_MS,
            remaining(),
          ),
          // Safe to send twice: the request ID makes the second a no-op.
          { rescueAfterMs: RESCUE_AFTER_MS },
        );
        apply(next);
        setRecovering(false);
        return next;
      } catch (error) {
        if (isGuessRejection(error) && !isDuplicateGuess(error)) throw error;
        const transient =
          !(error instanceof ApiError) ||
          error.status === 0 ||
          error.status >= 500 ||
          error.code === "ROOM_BUSY";
        if (!transient) {
          // A definite answer (round over, match changed, already guessed):
          // adopt the saved state rather than retrying.
          const fresh = await freshRoom(
            Math.min(GUESS_RECOVERY_MS, remaining()),
          ).catch(() => null);
          setRecovering(false);
          if (
            fresh &&
            (hasGuess(fresh, word, round, attemptsBefore) ||
              stateMoved(fresh, round, matchId, match) ||
              fresh.current?.ended)
          )
            return fresh;
          throw error;
        }
        // Slow or dropped connection: keep the word on the board and resend
        // the same request until it lands, with no reload needed. A resend
        // is also the check: if the guess was saved and only its reply got
        // lost, the server answers with the saved board. (A separate read
        // first would just queue behind the same dead connection.)
        setRecovering(true);
        // While waiting to resend, also check the saved board (with its own
        // rescue): if only the replies are being lost, this adopts the saved
        // guess. Running it alongside the wait adds no delay. Skip it when
        // storage itself is slow or busy.
        const storageTrouble =
          error instanceof ApiError &&
          (error.code === "STORAGE_SLOW" || error.code === "ROOM_BUSY");
        const check: Promise<PublicRoom | null> =
          storageTrouble || !navigator.onLine
            ? Promise.resolve(null)
            : freshRoom(Math.min(GUESS_RECOVERY_MS, remaining())).catch(
                () => null,
              );
        const pause = waitForNetwork(
          Math.min(
            remaining(),
            GUESS_RETRY_DELAYS[
              Math.min(attempt, GUESS_RETRY_DELAYS.length - 1)
            ],
          ),
        );
        // If the check gets through after a dropped connection, the network is
        // back: resend now. Once per guess, so failures can't become a loop.
        const dropped = error instanceof ApiError && error.status === 0;
        if (dropped && quickResend && (await answersFirst(check, pause)))
          quickResend = false;
        else await pause;
        const fresh = await check;
        if (
          fresh &&
          (hasGuess(fresh, word, round, attemptsBefore) ||
            stateMoved(fresh, round, matchId, match) ||
            fresh.current?.ended)
        ) {
          setRecovering(false);
          return fresh;
        }
      }
    }
    throw new ApiError(
      "Couldn’t send your guess. Press Enter to try again.",
      0,
      "NETWORK_ERROR",
    );
  }
  // Chat is separate from game actions: it never marks the board busy or
  // pauses polling, so a message can't hold up a guess. Returns an error
  // message to show in the chat panel, or null once sent.
  async function sendChat(text: string): Promise<string | null> {
    const requestId = newRequestId();
    for (let attempt = 0; ; attempt++) {
      try {
        const next = await api<PublicRoom>(
          `/api/rooms/${code}`,
          { action: "chat", text, requestId },
          undefined,
          ACTION_TIMEOUT_MS,
          { rescueAfterMs: RESCUE_AFTER_MS },
        );
        apply(next);
        return null;
      } catch (error) {
        // Resending is safe: the same request ID never posts twice.
        if (isRetryableActionError(error) && attempt < 2) {
          await waitForNetwork(600 * (attempt + 1));
          continue;
        }
        return error instanceof Error
          ? error.message
          : "Couldn’t send. Try again.";
      }
    }
  }
  async function sendAction(data: Record<string, unknown>) {
    for (let attempt = 0; ; attempt++) {
      try {
        const next = await api<PublicRoom>(
          `/api/rooms/${code}`,
          data,
          undefined,
          ACTION_TIMEOUT_MS,
        );
        apply(next);
        return next;
      } catch (error) {
        // Confirm whether the action committed even when its reply was lost.
        const fresh = await freshRoom().catch(() => null);
        if (fresh && actionApplied(fresh, data)) return fresh;
        if (
          data.action === "leave" &&
          error instanceof ApiError &&
          error.status === 403
        )
          return currentRef.current ?? undefined;
        if (
          !isRetryableActionError(error) ||
          attempt >= ACTION_RETRY_DELAYS.length
        )
          throw error;
        setRecovering(true);
        await wait(ACTION_RETRY_DELAYS[attempt]);
      }
    }
  }
  async function action(data: Record<string, unknown>) {
    if (busyRef.current) return;
    busyRef.current = true;
    polling.current?.pause();
    setBusy(true);
    setError("");
    setRecovering(false);
    try {
      return data.action === "guess"
        ? await sendGuess(data)
        : await sendAction(data);
    } catch (e) {
      if (data.action === "guess" && isGuessRejection(e)) throw e;
      setError((e as Error).message);
    } finally {
      setRecovering(false);
      busyRef.current = false;
      setBusy(false);
      polling.current?.resume();
    }
  }
  const current = room?.current;
  const me = room?.players.find((p) => p.id === room.me);
  const spectator = !!room?.spectators?.some((s) => s.id === room.me);
  const host = room?.host === room?.me;
  // Before a scheduled start the clock shows the full round length.
  const seconds = current
    ? Math.min(
        room?.config.seconds || Infinity,
        Math.max(0, Math.ceil((current.endsAt - now - offset) / 1000)),
      )
    : 0;
  const roundKey = `${room?.matchId}:${room?.round}`;
  let countdown =
    current?.startedAt &&
    room?.status === "playing" &&
    !current.ended &&
    !startedRounds.current.has(roundKey)
      ? Math.max(0, Math.ceil((current.startedAt - (now + offset)) / 1000))
      : 0;
  if (current?.startedAt && countdown === 0)
    startedRounds.current.add(roundKey);
  else if (countdown > 0 && now + offset >= current!.startedAt! - 250) {
    // Within a frame of the start: treat it as started.
    startedRounds.current.add(roundKey);
    countdown = 0;
  }
  const solved = !!(room && current?.solved.includes(room.me));
  const exhausted = (current?.guesses.length ?? 0) >= 6;
  const playable = !!(
    room?.status === "playing" &&
    current &&
    !current.ended &&
    !solved &&
    !exhausted &&
    (room.config.seconds === 0 || seconds > 0) &&
    countdown === 0 &&
    me?.active
  );
  async function copy(link = false) {
    const value = link ? `${location.origin}/#${code}` : code;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(link ? "link" : "code");
      setTimeout(() => setCopied(""), 2500);
    } catch {
      setError("Couldn’t copy. Share the code instead.");
    }
  }
  async function join(e: React.FormEvent) {
    e.preventDefault();
    saveName(name);
    await action({ action: "join", name });
  }
  async function leave() {
    const next = await action({ action: "leave" });
    if (next) window.location.replace("/");
  }
  const sorted = room
    ? [...room.players].sort((a, b) => b.score - a.score)
    : [];
  const teamScores = [0, 1].map(
    (t) =>
      room?.players
        .filter((p) => p.team === t)
        .reduce((a, p) => a + p.score, 0) ?? 0,
  );
  const championship = (room?.config.matches ?? 1) > 1;
  const blockedChampionship =
    championship &&
    (room?.match ?? 0) > 0 &&
    !!room?.players.some((p) => !p.active);
  const moreMatches = (room?.match ?? 0) + 1 < (room?.config.matches ?? 1);
  const championshipFinal =
    championship && !moreMatches && room?.status === "finished";
  const totals = tournamentTotals(room?.matches ?? []);
  const overallTeams = [0, 1].map((t) =>
    totals.filter((p) => p.team === t).reduce((sum, p) => sum + p.score, 0),
  );
  const overallTop = totals[0]?.score ?? 0;
  const overallWinners = totals.filter((p) => p.score === overallTop);
  const championText =
    room?.config.mode === "teams"
      ? overallTeams[0] === overallTeams[1]
        ? "A tied championship!"
        : `${overallTeams[0] > overallTeams[1] ? "Green" : "Gold"} wins!`
      : overallTop === 0
        ? "No points awarded"
        : overallWinners.length === 1
          ? `${overallWinners[0].name} wins!`
          : "A shared championship!";
  const topScore = sorted[0]?.score ?? 0;
  const winners = sorted.filter((p) => p.score === topScore);
  const winnerText =
    room?.config.mode === "teams"
      ? teamScores[0] === teamScores[1]
        ? "The teams are tied!"
        : `${teamName(teamScores[0] > teamScores[1] ? 0 : 1)} wins!`
      : winners.length === 1
        ? `${winners[0].name} wins!`
        : topScore === 0
          ? "No points awarded"
          : "A shared victory!";
  const roundDone = !!current?.ended || room?.status === "finished";
  const skipNeeded =
    Math.floor((room?.players.filter((p) => p.active).length ?? 0) / 2) + 1;
  function shareResult() {
    if (!room) return;
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 140 + sorted.length * 30;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#F6F3E9";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#17211D";
    ctx.font = "bold 28px sans-serif";
    ctx.fillText("Word Rally", 24, 42);
    ctx.font = "16px sans-serif";
    ctx.fillText(
      `Room ${room.code} · ${room.config.rounds} rounds · ${MODES[room.config.mode].label}`,
      24,
      70,
    );
    let y = 110;
    if (room.race)
      room.race.standings.forEach((p, i) => {
        ctx.fillText(
          `${i + 1}. ${p.name} — ${p.total !== null ? `${p.total}/100` : `${p.solved}/${room.race!.words.length} solved`}`,
          24,
          y,
        );
        y += 30;
      });
    else
      sorted.forEach((player, i) => {
        ctx.fillText(`${i + 1}. ${player.name} — ${player.score} pts`, 24, y);
        y += 30;
      });
    const link = document.createElement("a");
    link.download = `word-rally-${room.code}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
  }
  const earned =
    room && solved
      ? pointsForGuess(room.config, current?.guesses.length ?? 0)
      : 0;
  return (
    <div
      className={`app-shell room-page ${room?.status !== "lobby" && room ? "play-shell" : "room-shell"}`}
    >
      <TopNav>
        {room &&
          !removed &&
          (room.players.some((p) => p.id === room.me && p.active) ||
            room.spectators?.some((s) => s.id === room.me)) && (
            <RoomChat slot={chatSlot} room={room} onSend={sendChat} />
          )}
        {room && (
          <button
            className="icon-button leave-control"
            aria-label="Leave room"
            title="Leave room"
            onClick={() => setConfirmLeave(true)}
          >
            <LogOut size={18} />
          </button>
        )}
      </TopNav>
      <div className="room-workspace">
        <main
          className={
            room?.status === "lobby" || !room
              ? "room-main"
              : "play-main multiplayer-main"
          }
        >
          {loading ? (
            <div className="game-loading" role="status">
              <LoaderCircle className="spinner" size={22} />
              <h1>Opening room</h1>
              <span>{code}</span>
            </div>
          ) : removed ? (
            <section className="join-gate">
              <h1>You were removed</h1>
              <p>Room {code}</p>
              <a href="/" className="button primary">
                Home
                <ArrowRight size={18} />
              </a>
            </section>
          ) : !room ? (
            <section className="join-gate">
              <h1>{needsJoin ? "Join the room" : "Room unavailable"}</h1>
              <p>{needsJoin ? `Room ${code}` : error}</p>
              {needsJoin && (
                <form onSubmit={join} className="setup-form">
                  <label>
                    Your name
                    <input
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      maxLength={20}
                      autoComplete="nickname"
                      required
                    />
                  </label>
                  {error && (
                    <p role="alert" className="error-message">
                      {error}
                    </p>
                  )}
                  <button className="button primary" disabled={busy}>
                    {busy ? "Joining…" : "Join room"}
                    <ArrowRight size={18} />
                  </button>
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={() =>
                      void action({
                        action: "spectate",
                        ...(name ? { name } : {}),
                        match: 0,
                      })
                    }
                  >
                    Just watch
                  </button>
                </form>
              )}
              <a href="/" className="text-button">
                Home
              </a>
            </section>
          ) : !me?.active && !spectator ? (
            <section className="join-gate">
              <h1>You’re out of this match</h1>
              <p>Room {room.code}</p>
              <a href="/" className="button primary">
                Home
                <ArrowRight size={18} />
              </a>
            </section>
          ) : (
            <>
              {error && (
                <div className="game-error" role="alert">
                  {error}
                </div>
              )}
              {recovering ? (
                <div className="game-error reconnecting" role="status">
                  <span>Connection dropped — your guess will send itself.</span>
                </div>
              ) : network ? (
                <div className="game-error reconnecting" role="status">
                  <span>Reconnecting… your board is saved.</span>
                  <button onClick={() => polling.current?.sync()}>
                    Retry connection
                  </button>
                </div>
              ) : null}
              {room.status === "lobby" ? (
                <section className="lobby" aria-label="Room lobby">
                  <div className="lobby-title">
                    <h1>
                      {(room.match ?? 0) > 0
                        ? `Match ${(room.match ?? 0) + 1} lobby`
                        : MODES[room.config.mode].label}
                    </h1>
                    {(room.match ?? 0) > 0 && (
                      <span>{MODES[room.config.mode].label}</span>
                    )}
                  </div>
                  {championship && (room.match ?? 0) > 0 && (
                    <ChampionshipTrack room={room} />
                  )}
                  <div className="lobby-code">
                    <button
                      className="code-copy"
                      onClick={() => void copy()}
                      aria-label={`Copy room code ${room.code}`}
                    >
                      {room.code}
                      <Copy size={22} />
                    </button>
                    <button
                      className="text-button"
                      onClick={() => void copy(true)}
                    >
                      <Link2 size={17} />
                      {copied === "link" ? "Link copied" : "Copy link"}
                    </button>
                    <span className="sr-only" role="status">
                      {copied === "code" ? "Room code copied" : ""}
                    </span>
                  </div>
                  <div className="lobby-rules">
                    <span>
                      {room.config.rounds}{" "}
                      {room.config.mode === "race" ? "words" : "rounds"}
                    </span>
                    <span>
                      {room.config.mode === "race"
                        ? "Any order"
                        : room.config.seconds === 0
                          ? "No timer"
                          : room.config.seconds < 120
                            ? `${room.config.seconds}s timer`
                            : `${room.config.seconds / 60} min timer`}
                    </span>
                    <span>
                      {room.config.scoring === "bonus" ? "Bonus" : "Classic"}
                    </span>
                    <span className="lobby-difficulty">
                      {room.config.difficulty ?? "mixed"}
                    </span>
                    {championship && <span>{room.config.matches} matches</span>}
                    {room.config.autoAdvance && <span>Auto-advance</span>}
                    {host && (room.match ?? 0) === 0 && (
                      <button
                        className="icon-button lobby-edit"
                        title="Room settings"
                        disabled={busy}
                        onClick={() => {
                          setError("");
                          setSettings({ ...room.config });
                        }}
                      >
                        <Settings2 size={16} />
                        <span className="sr-only">Edit settings</span>
                      </button>
                    )}
                  </div>
                  {settings && (
                    <Modal
                      title="Room settings"
                      close={() => {
                        if (busy) return;
                        setSettings(null);
                        setError("");
                      }}
                      wide
                    >
                      <form
                        className="setup-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void action({
                            action: "configure",
                            config: finalConfig(settings),
                          }).then((next) => {
                            if (next) setSettings(null);
                          });
                        }}
                      >
                        <RoomConfigFields
                          value={settings}
                          onChange={setSettings}
                          minPlayers={room.players.length}
                        />
                        {error && (
                          <p className="error-message" role="alert">
                            {error}
                          </p>
                        )}
                        <button className="button primary full" disabled={busy}>
                          {busy ? "Saving…" : "Save settings"}
                        </button>
                      </form>
                    </Modal>
                  )}
                  <div className="lobby-roster-heading">
                    <h2>Players</h2>
                    <span>
                      {room.players.filter((player) => player.active).length}/
                      {room.config.players}
                    </span>
                  </div>
                  <ul className="lobby-roster">
                    {room.players.map((player, index) => (
                      <li key={player.id}>
                        <PlayerAvatar player={player} index={index} />
                        <div>
                          <strong>
                            {player.name}
                            {player.id === room.me && <small> · you</small>}
                          </strong>
                          <span>
                            {!player.active
                              ? "Left"
                              : room.config.mode === "teams"
                                ? `${teamName(player.team)} team`
                                : null}
                          </span>
                        </div>
                        {player.id === room.host && (
                          <span className="host-label">
                            <Crown size={15} />
                            Host
                          </span>
                        )}
                        {kickVotes(room, player.id).votes > 0 &&
                          player.active && (
                            <button
                              className="kick-chip"
                              disabled={!canManage(room, player)}
                              onClick={() => setManaging(player)}
                            >
                              Kick {kickVotes(room, player.id).votes}/
                              {kickVotes(room, player.id).needed}
                            </button>
                          )}
                        {canManage(room, player) && (
                          <button
                            className="icon-button standing-menu"
                            aria-label={`Manage ${player.name}`}
                            onClick={() => setManaging(player)}
                          >
                            <Ellipsis size={18} />
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                  {room.config.mode === "teams" && me && (
                    <div className="team-picker">
                      <span>Your team</span>
                      <div className="segmented">
                        {[0, 1].map((team) => (
                          <button
                            key={team}
                            aria-pressed={me.team === team}
                            disabled={
                              busy || me.team === team || (room.match ?? 0) > 0
                            }
                            onClick={() =>
                              void action({ action: "team", team })
                            }
                          >
                            {team === 0 ? "Green" : "Gold"}
                            {me.team === team && <Check size={15} />}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="lobby-start">
                    {blockedChampionship ? (
                      <>
                        <p>A player left, so this championship is over.</p>
                        <a href="/" className="button primary">
                          New room
                          <ArrowRight size={18} />
                        </a>
                      </>
                    ) : host ? (
                      <>
                        <button
                          className="button primary"
                          disabled={
                            busy ||
                            room.players.length !== room.config.players ||
                            room.players.some((player) => !player.active)
                          }
                          onClick={() =>
                            void action({
                              action: "start",
                              match: room.match ?? 0,
                            })
                          }
                        >
                          {busy ? "Starting…" : "Start match"}
                          <ArrowRight size={18} />
                        </button>
                        {room.players.length < room.config.players && (
                          <p>
                            Waiting for{" "}
                            {room.config.players - room.players.length} more…
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="waiting-host">Waiting for host</p>
                    )}
                  </div>
                </section>
              ) : (
                <section
                  className="game-stage multiplayer-stage"
                  aria-label="Multiplayer round"
                >
                  <div className="game-context">
                    <div>
                      <h1>{MODES[room.config.mode].label}</h1>
                      {spectator && (
                        <span className="context-meta">Spectating</span>
                      )}
                      {championship && (
                        <button
                          className="context-meta series-chip"
                          aria-haspopup="dialog"
                          onClick={() => setShowSeries(true)}
                        >
                          <Trophy size={13} aria-hidden="true" />
                          {seriesLabel(room)}
                        </button>
                      )}
                    </div>
                    <div>
                      <span
                        className={`connection-quality ${network ? "poor" : ""}`}
                      >
                        {network ? "Poor connection" : "Live"}
                      </span>
                      <button
                        className="text-button compact-room-code"
                        onClick={() => void copy(true)}
                        aria-label="Copy invite link"
                      >
                        {room.code}
                        <Link2 size={15} />
                      </button>
                      <button
                        className="icon-button"
                        aria-label="How to play"
                        onClick={() => setShowRules(true)}
                      >
                        <CircleHelp size={19} />
                      </button>
                    </div>
                  </div>
                  {room.config.mode === "race" && room.race ? (
                    <RacePlay
                      key={room.matchId}
                      room={room}
                      busy={busy}
                      network={network}
                      blocked={showRules || confirmLeave || !!managing}
                      onAction={action}
                      onError={setError}
                      onManage={setManaging}
                      onShare={shareResult}
                    />
                  ) : room.status === "finished" ? (
                    <>
                      <FinalLeaderboard
                        room={room}
                        title={championshipFinal ? championText : winnerText}
                        championship={championshipFinal}
                        matches={room.matches ?? []}
                      >
                        {host ? (
                          championship && moreMatches ? (
                            <button
                              className="button primary"
                              disabled={
                                busy ||
                                room.players.some((player) => !player.active)
                              }
                              onClick={() =>
                                void action({
                                  action: "nextMatch",
                                  match: room.match ?? 0,
                                })
                              }
                            >
                              Start match {(room.match ?? 0) + 2}
                              <ArrowRight size={18} />
                            </button>
                          ) : (
                            <button
                              className="button primary"
                              disabled={busy}
                              onClick={() => void action({ action: "replay" })}
                            >
                              Rematch
                              <ArrowRight size={18} />
                            </button>
                          )
                        ) : (
                          <span className="waiting-host">Waiting for host</span>
                        )}
                        <button
                          className="button secondary"
                          onClick={shareResult}
                        >
                          <Share2 size={17} />
                          Share
                        </button>
                      </FinalLeaderboard>
                      <details className="match-details">
                        <summary>
                          {championship ? "Matches & rounds" : "Rounds"}
                        </summary>
                        {championship && <ChampionshipTrack room={room} />}
                        <MatchBreakdown rounds={room.results} />
                        {championship && <ChampionshipStandings room={room} />}
                      </details>
                    </>
                  ) : (
                    <div className="match-layout">
                      <div className="play-column">
                        <div className="round-bar">
                          <span className="round-label">
                            Round <strong>{room.round + 1}</strong>/
                            {room.config.rounds}
                          </span>
                          <strong
                            className={`match-clock ${
                              !roundDone &&
                              room.config.seconds !== 0 &&
                              seconds <= 10
                                ? "urgent"
                                : ""
                            }`}
                            role="timer"
                            aria-label={
                              roundDone
                                ? "Round complete"
                                : room.config.seconds === 0
                                  ? "No time limit"
                                  : "Time remaining"
                            }
                          >
                            {current?.ended
                              ? "Done"
                              : room.config.seconds === 0
                                ? "∞"
                                : formatTime(seconds)}
                          </strong>
                          {!current?.ended && me?.active ? (
                            <button
                              className="text-button skip-vote"
                              disabled={
                                busy ||
                                network ||
                                !!current?.skipVotes?.includes(room.me)
                              }
                              onClick={() =>
                                void action({
                                  action: "voteSkip",
                                  match: room.match ?? 0,
                                  matchId: room.matchId,
                                })
                              }
                            >
                              <SkipForward size={15} />
                              Skip{" "}
                              {current?.skipVotes?.length
                                ? `${current.skipVotes.length}/${skipNeeded}`
                                : "round"}
                            </button>
                          ) : (
                            <span className="skip-vote" aria-hidden="true" />
                          )}
                        </div>
                        <div
                          className="game-status"
                          role="status"
                          aria-live="polite"
                        >
                          {current?.ended ? (
                            "Round complete"
                          ) : spectator ? (
                            "Spectating"
                          ) : solved ? (
                            `Solved in ${current?.guesses.length}/6 · +${earned} ${earned === 1 ? "point" : "points"}`
                          ) : exhausted ? (
                            "Out of guesses"
                          ) : room.config.seconds !== 0 && seconds === 0 ? (
                            "Time’s up"
                          ) : busy ? (
                            "Checking…"
                          ) : current?.firstSolve ? (
                            `${room.players.find((p) => p.id === current.firstSolve)?.name ?? "A player"} solved it first`
                          ) : (
                            <span className="sr-only">
                              Your turn. Six guesses.
                            </span>
                          )}
                        </div>
                        {countdown > 0 && (
                          <div className="round-countdown" role="status">
                            <span>Round {room.round + 1}</span>
                            <strong key={countdown}>{countdown}</strong>
                          </div>
                        )}
                        <WordPlay
                          key={`${room.match ?? 0}:${room.round}`}
                          guesses={current?.guesses ?? []}
                          playable={
                            playable &&
                            !showRules &&
                            !showSeries &&
                            !confirmLeave &&
                            !managing
                          }
                          busy={busy}
                          showLetters={!roundDone && !spectator}
                          onError={setError}
                          onGuess={async (word) =>
                            !!(await action({
                              action: "guess",
                              matchId: room.matchId,
                              word,
                              round: room.round,
                              match: room.match ?? 0,
                            }))
                          }
                        />
                        {roundDone && (
                          <section
                            className="result-panel"
                            aria-label="Round result"
                          >
                            <div className="result-word">
                              <span>The word</span>
                              <h2>{current?.answer?.toUpperCase()}</h2>
                              <span>
                                {solved
                                  ? `+${earned} ${earned === 1 ? "point" : "points"}`
                                  : "No points"}
                              </span>
                            </div>
                            <div className="result-actions">
                              {host ? (
                                <button
                                  className="button primary"
                                  disabled={busy}
                                  onClick={() =>
                                    void action({
                                      action: "next",
                                      round: room.round,
                                      match: room.match ?? 0,
                                      matchId: room.matchId,
                                    })
                                  }
                                >
                                  Next round
                                  <ArrowRight size={18} />
                                </button>
                              ) : (
                                <span className="waiting-host">
                                  {room.config.autoAdvance
                                    ? "Next round coming up…"
                                    : "Waiting for host"}
                                </span>
                              )}
                            </div>
                            <details className="match-details">
                              <summary>Rounds</summary>
                              <MatchBreakdown rounds={room.results} />
                            </details>
                          </section>
                        )}
                      </div>
                      <Standings room={room} onManage={setManaging} />
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </main>
        <div className="chat-slot" ref={setChatSlot} />
      </div>
      {showRules && (
        <Modal title="How to play" close={() => setShowRules(false)}>
          <Rules />
        </Modal>
      )}
      {showSeries && room && (
        <Modal title="Championship" close={() => setShowSeries(false)}>
          <ChampionshipTrack room={room} headless />
        </Modal>
      )}
      {managing && room && (
        <ManagePlayer
          room={room}
          player={managing}
          busy={busy}
          close={() => setManaging(null)}
          act={(kind) => {
            void action({
              action: kind,
              target: managing.id,
              match: room.match ?? 0,
            }).then((next) => {
              if (next) setManaging(null);
            });
          }}
        />
      )}
      {confirmLeave && (
        <Modal title="Leave this room?" close={() => setConfirmLeave(false)}>
          <p>Your turn ends if you go.</p>
          <div className="result-actions">
            <button
              className="button secondary"
              onClick={() => setConfirmLeave(false)}
            >
              Stay
            </button>
            <button
              className="button primary"
              disabled={busy}
              onClick={() => void leave()}
            >
              Leave
              <LogOut size={17} />
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
