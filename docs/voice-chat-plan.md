# Voice chat plan

Status: planned, not built. This is how to add voice to rooms (lobby, rounds, Fast Fingers, championships) without leaving the free tiers the app runs on.

## What players get

- A **mic button** in the room nav next to Chat. Tap to join voice, tap again to mute; long-press or a small menu to leave voice.
- **Who's in voice** on the standings cards and lobby seats: a small mic icon, a slash when muted, and a ring that lights up while someone is talking.
- Voice is **opt-in per player**. Joining the room never turns on the mic; the browser asks for microphone permission the first time.
- Spectators can listen. Whether they can talk is a host setting (default: listen only).
- Works in every room mode. Solo and Daily have no voice.

## Options considered

| Option                                     | How it works                                                                                                                             | Free-tier fit                                                                                                                                                                                                                                                                                                     | Verdict                                      |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **Peer-to-peer WebRTC + Cloudflare TURN**  | Each player's browser streams audio directly to every other player. A relay (TURN) is used only when two devices can't connect directly. | Cloudflare TURN includes 1,000 GB a month free; STUN is free and unlimited ([Cloudflare Realtime pricing](https://developers.cloudflare.com/realtime/pricing/), [TURN FAQ](https://developers.cloudflare.com/realtime/turn/faq/)). Voice for 200 games a month is a few GB even if every connection were relayed. | **Recommended**                              |
| Hosted voice (LiveKit Cloud, Daily, Agora) | A provider's server mixes and forwards audio; we call their SDK.                                                                         | LiveKit's free Build plan has about 5,000 participant-minutes a month as a hard cap ([LiveKit quotas](https://docs.livekit.io/deploy/admin/quotas-and-limits/), [pricing](https://livekit.com/pricing)). 200 four-player, 10-minute games is ~8,000, so voice would stop mid-month.                               | Too small for our usage on free plans        |
| Cloudflare Realtime SFU                    | Cloudflare forwards audio; each player sends one stream instead of one per peer.                                                         | Shares the same 1,000 GB allowance.                                                                                                                                                                                                                                                                               | Good upgrade path for rooms above ~6 talkers |
| WebSockets audio through our own server    | Stream audio through Vercel functions.                                                                                                   | Vercel functions aren't built for long-lived audio streams.                                                                                                                                                                                                                                                       | Not viable                                   |

## Recommended design

### Media: peer-to-peer mesh

- Audio only, Opus at about 24–32 kbps per stream, echo cancellation and noise suppression on (`getUserMedia({ audio: { echoCancellation, noiseSuppression, autoGainControl } })`).
- Every pair of players in voice has one `RTCPeerConnection`. With N talkers, each phone sends N−1 streams: 4 players → 3 streams (~100 kbps up), 7 players → 6 streams (~200 kbps up). That's fine on mobile data.
- **Cap mesh voice at 8 people** in a room. Above that, the extra people listen only, or we move that room to the Cloudflare SFU later.

### Connectivity: STUN + TURN

- STUN: `stun:stun.cloudflare.com:3478` (free, no account needed).
- TURN: Cloudflare TURN. Needs a Cloudflare account and a TURN key; credentials are short-lived and minted by our server, never shipped in the page.
  - New route `GET /api/voice/ice?room=CODE`: checks the caller is in the room, then asks Cloudflare for credentials valid ~10 minutes and returns `iceServers`.
  - New env vars on Vercel: `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_KEY_API_TOKEN`.
- Without TURN, voice still works for most home Wi-Fi, but often fails on Indian mobile networks (carrier-grade NAT). TURN is what makes it reliable.

### Signalling: Redis, without making polls dearer

WebRTC needs each pair to swap an _offer_ and an _answer_ once when they connect. That must go through our server, and it must not add a Redis read to every poll.

- **Voice presence in the room** (small, rides along with existing polls): `room.voice = { [playerId]: { muted, since } }` plus `room.voicePending = { [playerId]: counter }`. Joining, leaving and muting are one room write each.
- **Signals in a separate key**, `rally:voice:CODE`, holding the latest offer/answer per (from → to) pair with a 2-minute TTL. A client only reads it when `voicePending[me]` changed, so steady-state polls cost nothing extra.
- **Non-trickle ICE**: wait for candidate gathering to finish (cap ~2 s) and send one complete SDP. That's exactly one offer and one answer per pair.
- **Who offers:** the player with the lower id offers, so two people joining at once never both offer.
- While a client is waiting for an answer, it polls every 1 s for up to ~10 s, then falls back to normal polling.
- **Reconnects:** on `iceconnectionstate === "failed"` or a network change, do an ICE restart (one more offer/answer). A player who leaves voice is dropped from `room.voice`, and everyone closes that connection on the next poll.

New room actions (same retry-safe request IDs as chat): `voiceJoin`, `voiceLeave`, `voiceMute`, `voiceSignal { to, kind: "offer" | "answer", sdp }`.

### Redis budget

Per 4-player game where everyone joins voice: presence ~8 writes, 6 pairs × (offer + answer) = 12 writes and ~12 reads, a few reconnects. **About 40 commands a game**, roughly 4% of the ~965-command worst-case budget. Add it to `lib/redis-budget.ts` (as `voiceCommands`) so the guardrail test still proves 500 games fit; live polling may need to move from 3.0 s to ~3.1 s to make room.

## Phone and browser details to handle

- **Permissions:** ask for the mic only when the player taps the mic button, with a one-line explanation if they've denied it ("Allow microphone in your browser settings").
- **iOS Safari:** audio playback needs a user gesture, so the mic tap also unlocks playback. Audio pauses when the screen locks or Safari goes to the background; show "Voice paused" and reconnect on return.
- **Android Chrome:** keeps audio in the background for a while, but may still drop it; same reconnect path.
- **Echo/feedback:** recommend headphones in the voice menu; rely on browser echo cancellation.
- **Speaking indicator:** a Web Audio `AnalyserNode` on each incoming stream; light the ring above a volume threshold. No server traffic.
- **Accessibility:** mic button has a clear label and pressed state; speaking state is visual only, with mute state announced.

## Moderation

- Kicked or banned players are removed from `room.voice`, and peers close their connections on the next poll.
- Host can mute anyone in voice (sets `muted` for that player; their client stops sending until they unmute).
- Per-listener "mute this person" is local only.

## Build phases

1. **Voice presence + mic button** (no audio yet): actions, room fields, UI states, tests. ~0.5 day.
2. **Two-player audio over STUN**: peer connection, offer/answer via `rally:voice:CODE`, playback, mute. Test on two phones on the same Wi-Fi and across Wi-Fi/mobile data. ~1 day.
3. **TURN**: Cloudflare account + key, `/api/voice/ice`, credential refresh. Retest phone-on-mobile-data to phone-on-Wi-Fi. ~0.5 day.
4. **Mesh for 3–8 players**, speaking indicators, reconnects, host mute, kick/ban cleanup. ~1 day.
5. **Budget + tests**: unit tests for signalling rules (only room members, pairs, TTL), budget model update, a Playwright test with fake media devices (`--use-fake-device-for-media-stream`). ~0.5 day.

## What you'd need to do

- Create a free Cloudflare account, enable Realtime → TURN, and create a TURN key.
- Add `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_KEY_API_TOKEN` to the Vercel project's environment variables.
- Test on real phones (iPhone + Android, Wi-Fi and mobile data); automated tests can't cover real microphones and carrier networks.

## Risks

- **Mobile background audio** is the biggest UX risk; browsers limit it and it can't be fully fixed on the web.
- **Large rooms** (9–16 players) need the SFU; mesh upload would get too heavy.
- **Free-tier changes:** recheck the Cloudflare and Upstash limits before building.
