# Word Rally

Play at **[wordle-rally.vercel.app](https://wordle-rally.vercel.app)**.

## How to play

1. Choose **Create room**, enter your player name, and select the game mode, player count, rounds, difficulty, and scoring. Pick a round timer or **No time limit**.
2. Share the six-character code or a link like `https://wordle-rally.vercel.app/#ABC234`. Friends can also enter the code through **Join room**.
3. Once everyone has joined, the host starts the match. Each player gets six attempts to solve the same five-letter word per round.
4. Use the tile feedback: **green** means the correct letter in the correct position, **gold** means the letter belongs elsewhere, and **gray** means it is absent.
5. Solving earns points. **Classic** awards one point per solve. **Guess bonus** awards 6, 5, 4, 3, 2, or 1 point according to the attempt that solves the word. Unsolved words earn zero points. Using all six attempts ends your turn while the others keep playing.
6. The host advances rounds. After the match, compare scores and the round breakdown, then set up a rematch.

## Game modes

| Mode                 | How it works                                                                                                                                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1 vs 1**           | Challenge a friend across the configured rounds.                                                                                                                                                                                                                                                                                  |
| **2 vs 2**           | Four players compete in two teams. Each player has their own board; teammates’ points add to the team total.                                                                                                                                                                                                                      |
| **1 vs all**         | A free-for-all for 2–16 players. Everyone competes for their own score.                                                                                                                                                                                                                                                           |
| **Fast Fingers**     | Everyone races through the same set of words for 2–16 players. Skip a word and come back to it; each solve earns 6–1 points. The final score out of 100 is half points and half speed; a missed word earns nothing and costs its share of the speed score. The race closes 60 seconds after the first player resolves every word. |
| **Championship**     | The same players or teams play several matches, with points carried into tournament standings. The host advances between matches; tied leaders share the title.                                                                                                                                                                   |
| **Daily challenge**  | Play one shared puzzle per day, with six guesses and saved progress.                                                                                                                                                                                                                                                              |
| **Wordle Unlimited** | Play solo at your own pace and start another puzzle whenever you finish.                                                                                                                                                                                                                                                          |

## Hosting on the free Redis tier

Rooms live in Upstash Redis, whose free tier allows 500,000 commands a month. The app is tuned for about 200 four-player games a month, with 500 as the worst case.

- **Guesses** cost about one command. A server instance starts a guess from its latest copy of the room, and the write only lands if that copy is still current. If it isn't, Redis returns the current room in the same reply, so retries need no extra read.
- **Polls** read Redis directly with a 2-second timeout. Players polling the same room on one server instance share a single read, reused for 1.5 seconds (`RALLY_ROOM_REUSE_MS`).
- **Poll timing** follows the game: every 3s in a live round (4s after 30 quiet seconds, 8s after 2 idle minutes) and every 2s between rounds. Lobbies poll every 4s while seats fill (10s and 20s when quiet) and every 3s once full, so everyone catches the 5-second start countdown. Hidden tabs stop polling. Values are in `lib/room-polling.ts`.
- **Chat** is stored in the room (the last 30 messages), so it arrives with the polls players already make. Each message is one write and no extra reads.
- **Network blips** can silently kill the one connection a browser uses for the whole site, and browsers are slow to notice: about 12 seconds in Safari, 21 in Chrome and 66 in Firefox and Zen. A request with no reply after 1.2 seconds is also sent over a new WebSocket (`/api/live`), which always opens a fresh connection. The first reply wins, so the server can see any request twice: request IDs, turn numbers and round numbers keep a copy from counting again. This needs Vercel's Fluid compute, which this project has on. `next start` can't answer WebSockets, so local runs fall back to a request without cookies.

| Month                                                    | Worst case (no shared reads) | Share of free tier |
| -------------------------------------------------------- | ---------------------------- | ------------------ |
| 1 four-player game (5 rounds, ~10 min, 30 chat messages) | ~965 commands                | —                  |
| 200 four-player + 10 six-player games                    | ~207,000                     | ~41%               |
| 500 four-player + 10 six-player games                    | ~496,000                     | ~99%               |

Real games use less, because players on the same server instance share reads. The model is in `lib/redis-budget.ts`, and `tests/redis-budget.test.ts` fails if a change pushes the worst month over the limit.
