# Wordrally — Editorial Arcade

The board is the product. Home is an expressive play hub; active rounds use a centred board with a multiplayer standings panel. No personal stats rail, browser-storage notices, marketing sections or simulated production players.

## Tokens

| Role                    | Value     |
| ----------------------- | --------- |
| Canvas                  | `#F6F3E9` |
| Ink                     | `#17211D` |
| Deep                    | `#111A16` |
| Paper                   | `#FFFDF6` |
| Lime action / brand     | `#D8EE81` |
| Coral supporting accent | `#EE8063` |
| Correct                 | `#4E805B` |
| Present                 | `#BC9449` |
| Absent                  | `#78817B` |
| Lines                   | `#DCDED2` |
| Muted text              | `#586159` |
| Error ink               | `#8B3927` |
| Absent-key text         | `#080E0A` |
| Unused key              | `#E5E6DC` |
| Control border          | `#879180` |

Lime is a brand/action colour, never correct-letter feedback. Tile text uses ink or paper according to measured contrast. A dark bottom edge gives the flat tiles tactile depth; panels remain flat. Radius: tiles 4px, controls 6px, preview/dialog 10px. Spacing: 4/8/12/16/24/32/48px.

## Type

Use the existing locally hosted Manrope variable face throughout, with system sans fallbacks. Tight, heavy wordmark and home headline; ordinary clear sans for all game letters and labels. No Fredoka, ornamental lettering or tracked micro-labels. Body 14–16px; buttons 13–15px; game titles 18–24px; tile letters 25–30px; score/time 18–24px with tabular figures. The home heading scales from 32px to 46px.

## Frame and hierarchy

Home puts Create room and Join room first, with Daily and Unlimited beneath. Three decorative rows of tiles appear beside the actions on desktop. The room dialog shows only applicable controls, with scoring, difficulty, format and auto-advance under More settings.

Keep the 5×6 grid and QWERTY keyboard together. Tapping the board opens the device keyboard and hides the on-screen keys. The letter legend lives in Help. Solo games stay vertically centred on desktop.

In multiplayer, the board sits between equal-width panels on screens at least 1100px wide. Standings on the left show ranks, points, colour-only ghost boards and moderation controls. Duels get larger ghost boards. Teams stay grouped, and Fast Fingers uses word progress. Below 1100px, standings scroll horizontally above the round bar.

Room chat stays open on the right from lobby through results at widths of 900px and up. Players can collapse it. Narrower screens show a chat button with unread count and a bottom sheet. Incoming messages leave game focus alone. Escape exits the chat input. Reactions send immediately and preserve message drafts.

Show the winner, last word, leaderboard and rematch actions together. Reserve podiums for larger matches. Average guesses, best solve times and championship history are expandable. Personal statistics stay on /stats.

Solo tiles are 62px at 1440×900 and about 61px at 1366×768; multiplayer uses smaller height-aware tiles to leave space for its match strip. At 320×700 and 390×844 the grid and on-screen keyboard fit the viewport where browser chrome permits. While the device keyboard is open, tiles shrink to fit the visible viewport and the board scrolls into view. Phone gutters are 16px; touch targets at least 44px. Respect safe-area padding. No fixed-height clipping.

## Interaction and motion

On-screen keys, physical keys and the device keyboard share one WordPlay input. On-screen keys never take focus, so tapping them doesn't open the device keyboard. Tapping the board opens the device keyboard, which stays open between guesses (and across Fast Fingers words) only if the player was already using it. Input focus is indicated on the current row with a caret. Absent keys are a darker grey than absent tiles so white letters stay readable. Modal/text-input focus never causes global gameplay keystrokes. Tile entry 120ms, acknowledgement flip 340ms with a short stagger, invalid-row wiggle 240ms. Only acknowledged guesses change evaluations or scores. Reduced motion retains state/outline/announcements with no travel.

Native dialogs retain focus trapping, Escape, backdrop dismissal and return focus. Visible, ink-colour focus rings. Dictionary rejections stay on the row, preserve the word and do not display an alert panel. Network failures show a compact retry error; a 12-second request deadline and saved-puzzle reconciliation prevent a permanently locked final guess.

## Product truth

Supported: duel, 2v2, 2–16 free-for-all; classic/bonus; 1–20 rounds; optional timers; three difficulty pools drawn from 2,315 curated Wordle answers (2,085 available to random games after reserving Daily); championships; Daily; Unlimited; persisted names/history/stats; sound and supported-device haptics.
Not implemented: live online presence, player-ready acknowledgements, accounts, theme/contrast settings or team chat. The host starts matches and advances rounds unless auto-advance is enabled.
