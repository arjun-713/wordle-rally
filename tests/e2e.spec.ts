import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { PublicRoom, PublicSoloGame } from "../lib/types";
import {
  finalSolo,
  friends,
  guess,
  roomAction,
  roomSecret,
  screenshot,
  shortenRound,
  soloSecret,
  start,
  wrongWords,
} from "./browser-helpers";

async function accessible(page: import("@playwright/test").Page) {
  expect(
    (
      await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
        .analyze()
    ).violations,
  ).toEqual([]);
}

test("play hub, real room creation, invites, independent turns and rematch", async ({
  page,
  browser,
}) => {
  test.setTimeout(90000);
  await page.goto("/");
  for (const [width, height] of [
    [1440, 900],
    [1366, 768],
    [390, 844],
    [320, 700],
  ])
    await screenshot(page, `home-${width}`, width, height);
  await accessible(page);
  const create = page.getByRole("button", {
    name: "Create room",
    exact: true,
  });
  await create.click();
  const dialog = page.getByRole("dialog", {
    name: "Create room",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Your name").fill("Arjun");
  await dialog.getByRole("combobox", { name: /^Rounds/ }).selectOption("2");
  await dialog.getByLabel("Timer").selectOption("0");
  await screenshot(page, "create-small", 320, 700);
  await accessible(page);
  await dialog
    .getByRole("button", { name: "Create room", exact: true })
    .click();
  await expect(page).toHaveURL(/\/#[A-Z2-9]{6}$/);
  const code = new URL(page.url()).hash.slice(1);
  await expect(
    page.getByRole("button", { name: "Start match" }),
  ).toBeDisabled();
  await screenshot(page, "lobby-mobile", 390, 844);
  const context = await browser.newContext(),
    guest = await context.newPage();
  try {
    await guest.goto(`/#${code}`);
    await guest.getByLabel("Your name").fill("Maya");
    await guest.getByRole("button", { name: "Join room", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Start match" }),
    ).toBeEnabled();
    await screenshot(page, "lobby-desktop");
    await page.getByRole("button", { name: "Start match" }).click();
    await expect(
      guest.getByRole("table", { name: "Your word board" }),
    ).toBeVisible();
    const answer = (await roomSecret(code)).rounds[0].answer;
    expect(
      (await (await guest.request.get(`/api/rooms/${code}`)).json()).current
        .answer,
    ).toBeUndefined();
    for (const word of wrongWords(answer)) await guess(page, word);
    await expect(page.locator(".game-status")).toContainText("Out of guesses");
    await guess(guest, answer);
    await expect(
      page.getByRole("button", { name: "Next round" }),
    ).toBeVisible();
    expect(
      (await (await page.request.get(`/api/rooms/${code}`)).json()).players.map(
        (p: any) => p.score,
      ),
    ).toEqual([0, 1]);
    await page.getByRole("button", { name: "Next round" }).click();
    await expect(guest.locator(".round-label")).toContainText("Round 2/2");
    await context.setOffline(true);
    await guest.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(
      guest.getByRole("button", { name: "Retry connection" }),
    ).toBeVisible({ timeout: 16000 });
    await context.setOffline(false);
    await expect(guest.getByLabel("Type your five-letter guess")).toBeEnabled();
    const next = (await roomSecret(code)).rounds[1].answer;
    expect(next).not.toBe(answer);
    for (const [width, height] of [
      [1440, 900],
      [1366, 768],
      [390, 844],
      [320, 700],
      // Visible area inside phone browsers once their toolbars take space.
      [390, 664],
      [375, 553],
    ]) {
      await screenshot(page, `duel-${width}`, width, height);
      expect(
        await page
          .locator(".keyboard")
          .evaluate((el) => el.getBoundingClientRect().bottom),
      ).toBeLessThanOrEqual(height);
    }
    await Promise.all([guess(page, next), guess(guest, next)]);
    await expect(
      page.getByRole("button", { name: "Rematch", exact: true }),
    ).toBeVisible();
    await screenshot(page, "match-result-mobile", 390, 844);
    await guest.getByRole("button", { name: "Send GG", exact: true }).click();
    await page.getByRole("button", { name: /^Chat/ }).click();
    await expect(page.locator(".chat-message")).toContainText("GG", {
      timeout: 15000,
    });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Rematch", exact: true }).click();
    await expect(guest.getByLabel("Room lobby")).toBeVisible();
    expect(
      (await (await page.request.get(`/api/rooms/${code}`)).json()).players.map(
        (p: any) => p.score,
      ),
    ).toEqual([0, 0]);
  } finally {
    await context.close();
  }
});

test("Unlimited keyboard input, row rejection, modal isolation, sixth-guess win and next puzzle", async ({
  page,
}) => {
  const { answer, game } = await finalSolo(page);
  const input = page.getByLabel("Type your five-letter guess");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await input.fill("ZZZZZ");
  await input.press("Enter");
  await expect(page.locator(".rejected-row")).toHaveCount(1);
  await expect(input).toHaveValue("ZZZZZ");
  await expect(page.locator(".guess-count")).toHaveText("5 / 6");
  await expect(page.locator(".game-error")).toHaveCount(0);
  await input.fill("");
  await expect(page.locator(".rejected-row")).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await input.fill("ZZZZZ");
  await input.press("Enter");
  // Wait for the rejection before inspecting the board: typing is ignored
  // while the guess is in flight, so clearing it any earlier is a no-op.
  await expect(page.locator(".rejected-row")).toHaveCount(1);
  await expect(input).toBeEnabled();
  expect(
    await page
      .locator(".word-board")
      .evaluate((el) => el.getAnimations({ subtree: true }).length),
  ).toBe(0);
  await input.fill("");
  const help = page.getByRole("button", { name: "How to play" });
  await help.click();
  await expect(page.getByRole("dialog", { name: "How to play" })).toBeVisible();
  await page.keyboard.type("CRANE");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "Close dialog" }),
  ).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(
    page.getByRole("button", { name: "Close dialog" }),
  ).toBeFocused();
  await accessible(page);
  await page.keyboard.press("Escape");
  await expect(help).toBeFocused();
  await expect(input).toHaveValue("");
  await page.keyboard.type(answer.slice(0, 4));
  await page.keyboard.press("Backspace");
  await page.keyboard.type(answer.slice(3));
  await expect(input).toHaveValue(answer.toUpperCase());
  await page.keyboard.press("Enter");
  await expect(page.locator(".game-status")).toHaveText("Solved in 6/6");
  await expect(page.locator(".result-word h2")).toHaveText(
    answer.toUpperCase(),
  );
  await screenshot(page, "solo-win");
  await page.getByRole("button", { name: "Next word", exact: true }).click();
  await expect(page.locator(".guess-count")).toHaveText("0 / 6");
  const next: PublicSoloGame = await (
    await page.request.get("/api/solo")
  ).json();
  expect(next.id).not.toBe(game.id);
  expect((await soloSecret(next.id)).answer).not.toBe(answer);
  await page.reload();
  await expect(page.locator(".guess-count")).toHaveText("0 / 6");
  await page.getByRole("button", { name: "Game settings" }).click();
  await page.getByLabel("Next puzzle difficulty").selectOption("challenging");
  await screenshot(page, "settings-mobile", 390, 844);
  await accessible(page);
  await page.keyboard.press("Escape");
  expect((await (await page.request.get("/api/solo")).json()).id).toBe(next.id);
  const word = (await soloSecret(next.id)).answer;
  await page.keyboard.type(word.toUpperCase());
  await page.keyboard.press("Enter");
  await expect(page.locator(".game-status")).toHaveText("Solved in 1/6");
  await page.getByRole("button", { name: "Next word", exact: true }).click();
  await expect(page.locator(".guess-count")).toHaveText("0 / 6");
  expect((await (await page.request.get("/api/solo")).json()).difficulty).toBe(
    "challenging",
  );
  await page.getByRole("link", { name: "Modes", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/");
  await page.goto("/stats");
  await expect(page.locator(".stats-metrics")).toContainText("Played");
  await screenshot(page, "stats-mobile", 390, 844);
  await accessible(page);
});

test("tapping the on-screen keyboard types, deletes and submits a guess", async ({
  page,
}) => {
  await page.goto("/unlimited");
  const game: PublicSoloGame = await (
    await page.request.post("/api/solo", { data: { action: "start" } })
  ).json();
  const answer = (await soloSecret(game.id)).answer;
  const word = wrongWords(answer, 1)[0].toUpperCase();
  await page.reload();
  const key = (name: string) =>
    page.getByRole("group", { name: "Keyboard" }).getByRole("button", {
      name: new RegExp(`^${name}(,|$)`),
    });
  for (const letter of word) await key(letter).click();
  await key("Delete letter").click();
  await key(word.at(-1)!).click();
  await key("Submit guess").click();
  await expect(
    page.getByRole("row", { name: `Guess 1: ${word}` }),
  ).toBeVisible();
  // The first letter's key now shows what the guess revealed about it.
  await expect(key(word[0])).toHaveClass(/correct|present|absent/);
  // With the device keyboard open the on-screen keys hide, but a rejection
  // message must still be visible on the board.
  await page.evaluate(() =>
    document.documentElement.setAttribute("data-keyboard", ""),
  );
  await expect(page.locator(".keyboard")).toBeHidden();
  const input = page.getByLabel("Type your five-letter guess");
  await input.fill("AB");
  await input.press("Enter");
  await expect(page.locator(".row-message")).toBeVisible();
  await input.fill("");
  await page.evaluate(() =>
    document.documentElement.removeAttribute("data-keyboard"),
  );
  // The whole keyboard stays on screen inside a small phone browser.
  for (const [width, height] of [
    [375, 553],
    [390, 664],
  ]) {
    await page.setViewportSize({ width, height });
    expect(
      await page
        .locator(".keyboard")
        .evaluate((el) => el.getBoundingClientRect().bottom),
    ).toBeLessThanOrEqual(height);
  }
});

test("players chat in a room: a new message shows a badge, then the thread", async ({
  browser,
}) => {
  const f = await friends(browser, {
    mode: "duel",
    players: 2,
    rounds: 1,
    seconds: 0,
  });
  try {
    const [host, guest] = f.pages;
    await Promise.all(f.pages.map((p) => p.goto(`/room/${f.code}`)));
    await guest.setViewportSize({ width: 390, height: 844 });
    await expect(host.getByLabel("Chat message")).toBeVisible();
    await expect(host.getByLabel("Chat message")).not.toBeFocused();
    await host.getByLabel("Chat message").fill("good luck!");
    await host.getByRole("button", { name: "Send message" }).click();
    await expect(host.locator(".chat-message.mine")).toContainText(
      "good luck!",
    );
    // The guest's next poll brings the message: badge first, then the thread.
    const toggle = guest.getByRole("button", { name: /^Chat, 1 unread$/ });
    await expect(toggle).toBeVisible({ timeout: 15000 });
    await toggle.click();
    await expect(guest.locator(".chat-message")).toContainText("good luck!");
    await expect(guest.getByRole("dialog")).toHaveCSS("opacity", "1");
    await screenshot(guest, "chat-mobile", 390, 844);
    await guest.getByRole("button", { name: "Close dialog" }).click();
    // Reading the thread clears the unread badge.
    await expect(
      guest.getByRole("button", { name: "Chat", exact: true }),
    ).toBeVisible();
    await accessible(guest);
  } finally {
    await f.close();
  }
});

test("room layout keeps chat and guesses independent across screen sizes", async ({
  browser,
}) => {
  const f = await friends(browser, {
    mode: "duel",
    players: 2,
    rounds: 1,
    seconds: 0,
  });
  try {
    const [host, guest] = f.pages;
    await start(f.pages, f.code);
    const draft = host.getByLabel("Chat message");
    const guessInput = host.getByLabel("Type your five-letter guess");
    await host.keyboard.type("ab");
    await expect(guessInput).toHaveValue("AB");
    await draft.fill("hello");
    await draft.press("Enter");
    await expect(draft).toHaveValue("");
    await expect(guessInput).toHaveValue("AB");
    await draft.press("Escape");
    await host.keyboard.type("c");
    await expect(guessInput).toHaveValue("ABC");
    await guest.getByRole("button", { name: "Send 🔥" }).click();
    await expect(host.locator(".chat-message").last()).toContainText("🔥");
    await expect(guessInput).toBeFocused();
    await draft.fill("unsent");
    await host.getByRole("button", { name: "Collapse chat" }).click();
    await host.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(draft).toHaveValue("unsent");
    for (const width of [1440, 1100, 1024, 900]) {
      await screenshot(host, "chat-" + width, width, 800);
      const board = (await host.locator(".keyboard").boundingBox())!;
      const chat = (await host.locator(".chat-panel").boundingBox())!;
      expect(chat.x).toBeGreaterThan(board.x + board.width);
      if (width >= 1100) {
        const standings = (await host.locator(".standings").boundingBox())!;
        expect(standings.x + standings.width).toBeLessThan(board.x);
        expect(Math.abs(board.x + board.width / 2 - width / 2)).toBeLessThan(1);
      }
    }
    await host.setViewportSize({ width: 320, height: 700 });
    await host.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(draft).toHaveValue("unsent");
    await draft.press("Escape");
    await expect(guessInput).toHaveValue("ABC");
  } finally {
    await f.close();
  }
});

test("a lost sixth-guess response recovers the saved loss once; an unsaved request remains retryable", async ({
  page,
}) => {
  const fixture = await finalSolo(page);
  let committed!: () => void,
    release!: () => void,
    posts = 0;
  const saved = new Promise<void>((resolve) => (committed = resolve)),
    held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/solo", async (route) => {
    if (
      route.request().method() === "POST" &&
      route.request().postDataJSON()?.action === "guess"
    ) {
      posts++;
      const response = await route.fetch();
      committed();
      await held;
      await route.fulfill({ response }).catch(() => {});
    } else await route.continue();
  });
  try {
    await page.clock.install();
    await page.getByLabel("Type your five-letter guess").fill(fixture.wrong);
    await page.getByLabel("Type your five-letter guess").press("Enter");
    await saved;
    await page.clock.fastForward(12001);
    await expect(page.locator(".game-status")).toHaveText("Out of guesses");
    await expect(page.locator(".result-word h2")).toHaveText(
      fixture.answer.toUpperCase(),
    );
    // The original, plus at most one backup copy; "played" below proves they
    // counted once.
    expect(posts).toBeLessThanOrEqual(2);
    expect(
      (await (await page.request.get("/api/solo")).json()).stats.played,
    ).toBe(1);
    await screenshot(page, "solo-loss-mobile", 390, 844);
  } finally {
    release();
    await page.unroute("**/api/solo");
    await page.clock.resume();
  }
  await page.getByRole("button", { name: "Next word", exact: true }).click();
  await expect(page.locator(".guess-count")).toHaveText("0 / 6");
  const game: PublicSoloGame = await (
    await page.request.get("/api/solo")
  ).json();
  const word = (await soloSecret(game.id)).answer;
  await page.route("**/api/solo", (route) =>
    route.abort("internetdisconnected"),
  );
  await page.getByLabel("Type your five-letter guess").fill(word);
  await page.getByLabel("Type your five-letter guess").press("Enter");
  await expect(page.locator(".game-error")).toBeVisible();
  await expect(page.getByLabel("Type your five-letter guess")).toHaveValue(
    word.toUpperCase(),
  );
  await page.unroute("**/api/solo");
  await page.getByLabel("Type your five-letter guess").press("Enter");
  await expect(page.locator(".game-status")).toHaveText("Solved in 1/6");
});

test("a lost multiplayer guess reply recovers the saved board without resubmitting", async ({
  browser,
}) => {
  test.setTimeout(90000);
  const f = await friends(browser, {
    mode: "duel",
    players: 2,
    rounds: 1,
    seconds: 0,
  });
  const page = f.pages[0];
  let release!: () => void,
    posts = 0;
  const held = new Promise<void>((resolve) => (release = resolve));
  try {
    await start(f.pages, f.code);
    const answer = (await roomSecret(f.code)).rounds[0].answer;
    await page.route("**/api/rooms/*", async (route) => {
      const request = route.request();
      if (
        request.method() === "POST" &&
        request.postDataJSON()?.action === "guess"
      ) {
        posts++;
        const response = await route.fetch();
        await held;
        await route.fulfill({ response }).catch(() => {});
      } else await route.continue();
    });
    await page.getByLabel("Type your five-letter guess").fill(answer);
    await page.getByLabel("Type your five-letter guess").press("Enter");
    // The client times out the withheld reply, reads the durable board, and
    // adopts the saved guess instead of asking the player to submit again.
    await expect(page.locator(".game-status")).toContainText("Solved in 1/6", {
      timeout: 20000,
    });
    // The original and, after 2s, its backup-connection copy: never more,
    // and the request ID makes the copy a no-op (checked below).
    expect(posts).toBeLessThanOrEqual(2);
    const view: PublicRoom = await (
      await page.request.get(`/api/rooms/${f.code}?fresh=1`)
    ).json();
    const mine = view.players.find((player) => player.id === view.me)!;
    expect(mine.score).toBe(1);
    expect((await roomSecret(f.code)).rounds[0].guesses[view.me]).toHaveLength(
      1,
    );
  } finally {
    release();
    await page.unroute("**/api/rooms/*");
    await f.close();
  }
});

test("a guess stuck on a dead connection lands through the backup within seconds", async ({
  browser,
}) => {
  test.setTimeout(60000);
  const f = await friends(browser, {
    mode: "duel",
    players: 2,
    rounds: 1,
    seconds: 0,
  });
  const page = f.pages[0];
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const backup: { cookie: boolean; token: boolean }[] = [];
  try {
    await start(f.pages, f.code);
    const answer = (await roomSecret(f.code)).rounds[0].answer;
    // The main (cookie) connection is dead: its guesses never get a reply.
    // Requests on the separate cookie-free connection get through.
    await page.route("**/api/rooms/*", async (route) => {
      const request = route.request();
      const headers = await request.allHeaders();
      const isGuess =
        request.method() === "POST" &&
        request.postDataJSON()?.action === "guess";
      if (isGuess && headers["x-rally-auth"]) {
        backup.push({ cookie: !!headers.cookie, token: true });
        await route.continue();
      } else if (isGuess) {
        await held;
        await route.abort().catch(() => {});
      } else await route.continue();
    });
    const sent = Date.now();
    await page.getByLabel("Type your five-letter guess").fill(answer);
    await page.getByLabel("Type your five-letter guess").press("Enter");
    await expect(page.locator(".game-status")).toContainText("Solved in 1/6", {
      timeout: 8000,
    });
    expect(Date.now() - sent).toBeLessThan(5000);
    // It went out without the cookie, proving identity with the signed token.
    expect(backup.length).toBeGreaterThanOrEqual(1);
    expect(backup[0]).toEqual({ cookie: false, token: true });
    const view: PublicRoom = await (
      await page.request.get(`/api/rooms/${f.code}?fresh=1`)
    ).json();
    expect(view.players.find((p) => p.id === view.me)!.score).toBe(1);
    expect((await roomSecret(f.code)).rounds[0].guesses[view.me]).toHaveLength(
      1,
    );
  } finally {
    release();
    await page.unroute("**/api/rooms/*");
    await f.close();
  }
});

test("Daily loss resumes without another attempt and stats remain separate", async ({
  page,
}) => {
  await page.goto("/daily");
  await expect(
    page.getByRole("heading", { name: "Daily", exact: true }),
  ).toBeVisible();
  const game: PublicSoloGame = await (
      await page.request.get("/api/daily")
    ).json(),
    answer = (await soloSecret(game.id)).answer;
  for (const word of wrongWords(answer)) await guess(page, word);
  await expect(page.locator(".game-status")).toHaveText("Out of guesses");
  await expect(page.getByText(/Next word in/)).toBeVisible();
  await page.reload();
  await expect(page.locator(".game-status")).toHaveText("Out of guesses");
  await expect(page.getByRole("button", { name: "Next word" })).toHaveCount(0);
  await screenshot(page, "daily-exhausted", 320, 700);
  const stats = await (await page.request.get("/api/stats")).json();
  expect(stats.daily.played).toBe(1);
  expect(stats.unlimited.played).toBe(0);
});

test("four real clients play a team championship with bonus scores and fixed teams", async ({
  browser,
}) => {
  const f = await friends(browser, {
    mode: "teams",
    players: 4,
    rounds: 1,
    seconds: 0,
    scoring: "bonus",
    matches: 2,
  });
  try {
    await start(f.pages, f.code);
    await screenshot(f.pages[0], "teams-mobile", 390, 844);
    for (let match = 0; match < 2; match++) {
      const answer = (await roomSecret(f.code)).rounds[0].answer;
      for (const [index, page] of f.pages.entries()) {
        if (index === 1) await guess(page, wrongWords(answer, 1)[0]);
        await guess(page, answer);
      }
      // A one-round match ends on the final leaderboard.
      await expect(f.pages[0].locator(".final-board")).toBeVisible();
      const view: PublicRoom = await (
        await f.pages[0].request.get(`/api/rooms/${f.code}`)
      ).json();
      expect(view.players.map((p) => p.score)).toEqual([6, 5, 6, 6]);
      expect(view.current!.ended).toBe(true);
      if (!match) {
        await f.pages[0].getByRole("button", { name: "Start match 2" }).click();
        await expect(
          f.pages[0].getByRole("button", { name: "Green", exact: true }),
        ).toBeDisabled();
        await f.pages[0].getByRole("button", { name: "Start match" }).click();
        for (const page of f.pages)
          await expect(
            page.getByLabel("Type your five-letter guess"),
          ).toBeEnabled();
      }
    }
    await f.pages[0].getByText("Matches & rounds", { exact: true }).click();
    await expect(
      f.pages[0].getByRole("button", { name: "Rematch", exact: true }),
    ).toBeVisible();
    await screenshot(f.pages[0], "championship-results");
    await screenshot(f.pages[0], "championship-results-small", 320, 700);
    await accessible(f.pages[0]);
  } finally {
    await f.close();
  }
});

test("free-for-all timer and server results stay consistent across three clients", async ({
  browser,
}) => {
  const f = await friends(browser, {
    mode: "free",
    players: 3,
    rounds: 1,
    seconds: 30,
  });
  try {
    await roomAction(f.pages[0], f.code, "start");
    await shortenRound(f.code);
    await Promise.all(f.pages.map((p) => p.goto(`/room/${f.code}`)));
    for (const page of f.pages)
      await expect(page.locator("#final-title")).toContainText(
        "No points awarded",
        { timeout: 10000 },
      );
    // No winner: no podium and no "You finished first".
    await expect(f.pages[0].locator(".podium")).toHaveCount(0);
    await expect(f.pages[0].locator(".final-head p")).toContainText(
      "Nobody solved a word",
    );
    const views: PublicRoom[] = await Promise.all(
      f.pages.map(async (p) =>
        (await p.request.get(`/api/rooms/${f.code}`)).json(),
      ),
    );
    expect(new Set(views.map((v) => v.current?.endsAt)).size).toBe(1);
    expect(
      views.every(
        (v) =>
          v.status === "finished" &&
          v.current?.ended &&
          v.players.every((p) => p.score === 0),
      ),
    ).toBeTruthy();
    await screenshot(f.pages[0], "free-for-all-result", 320, 700);
  } finally {
    await f.close();
  }
});

test("invalid codes and room/API boundaries fail clearly without exposing another player's board", async ({
  page,
  browser,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Join room" }).click();
  await page.getByLabel("Your name").fill("Guest");
  await page.getByLabel("Room code", { exact: true }).fill("ZZZZZZ");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Join room", exact: true })
    .click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    /not found|expired/i,
  );
  await page.keyboard.press("Escape");
  expect(
    (
      await page.request.post("/api/rooms", {
        data: {
          name: "Guest",
          config: { mode: "duel", players: 3, rounds: 1, seconds: 0 },
        },
      })
    ).status(),
  ).toBe(400);
  expect(
    (
      await page.request.post("/api/rooms", {
        headers: { Origin: "https://untrusted.example" },
        data: {},
      })
    ).status(),
  ).toBe(403);
  const f = await friends(browser, {
    mode: "duel",
    players: 2,
    rounds: 1,
    seconds: 0,
  });
  try {
    await start(f.pages, f.code);
    const answer = (await roomSecret(f.code)).rounds[0].answer;
    await guess(f.pages[0], answer);
    const rival: PublicRoom = await (
      await f.pages[1].request.get(`/api/rooms/${f.code}`)
    ).json();
    expect(rival.current?.guesses).toEqual([]);
    expect(rival.current?.answer).toBeUndefined();
    expect(rival.results).toEqual([]);
    expect("rounds" in rival).toBeFalsy();
    expect((await page.request.get(`/api/rooms/${f.code}`)).status()).toBe(403);
    await accessible(f.pages[1]);
  } finally {
    await f.close();
  }
});

test("Fast Fingers keeps progress and chat accessible in a full room", async ({
  page,
  playwright,
  baseURL,
}) => {
  const response = await page.request.post("/api/rooms", {
    data: {
      name: "Host",
      config: { mode: "race", players: 16, rounds: 20, seconds: 0 },
    },
  });
  expect(response.ok()).toBeTruthy();
  const { code } = await response.json();
  for (let i = 1; i < 16; i++) {
    const guest = await playwright.request.newContext({ baseURL });
    try {
      const joined = await guest.post(`/api/rooms/${code}`, {
        data: { action: "join", name: `Player ${i}` },
      });
      expect(joined.ok()).toBeTruthy();
    } finally {
      await guest.dispose();
    }
  }
  await start([page], code);
  await expect(page.locator(".race-progress")).toHaveCount(16);
  await expect(page.locator(".race-words button")).toHaveCount(20);
  await screenshot(page, "race-full", 1100, 768);
  const list = page.locator(".standings-list");
  await expect(page.locator(".keyboard")).toBeInViewport({ ratio: 1 });
  expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
    true,
  );
  await expect(page.getByLabel("Chat message")).toBeInViewport();
  await screenshot(page, "race-full-mobile", 390, 844);
  await expect(page.locator(".keyboard")).toBeInViewport({ ratio: 1 });
  expect(
    await page.evaluate(() => document.documentElement.scrollHeight),
  ).toBeLessThan(944);
  expect(await list.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
    true,
  );
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await expect(page.getByLabel("Chat message")).toBeInViewport();
});

test("short invites support copy, refresh, history and legacy paths", async ({
  page,
  browser,
}) => {
  const f = await friends(browser, {
    mode: "duel",
    players: 2,
    rounds: 1,
    seconds: 0,
  });
  try {
    const host = f.pages[0];
    await host.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text: string) =>
            sessionStorage.setItem("test-copy", text),
        },
      });
    });
    await host.goto(`/room/${f.code}`);
    await expect(host).toHaveURL(`/#${f.code}`);
    await host.getByRole("button", { name: "Copy link" }).click();
    const link = await host.evaluate(
      () => sessionStorage.getItem("test-copy") ?? "",
    );
    expect(link).toBe(host.url());
    await page.goto(link.toLowerCase());
    await expect(
      page.getByRole("heading", { name: "Join the room" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Home", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Create room" }),
    ).toBeVisible();
    await page.goBack();
    await expect(
      page.getByRole("heading", { name: "Join the room" }),
    ).toBeVisible();
    await host.reload();
    await expect(host.getByLabel("Room lobby")).toBeVisible();
    await host.getByRole("link", { name: "Modes" }).click();
    await expect(host.getByRole("button", { name: "Join room" })).toBeVisible();
  } finally {
    await f.close();
  }
});

test("a storage failure and a stalled recovery read don't block a multiplayer guess", async ({
  browser,
}) => {
  const f = await friends(browser, {
    mode: "duel",
    players: 2,
    rounds: 1,
    seconds: 0,
  });
  const [host] = f.pages;
  const ids: string[] = [];
  let checks = 0;
  try {
    await start(f.pages, f.code);
    const answer = (await roomSecret(f.code)).rounds[0].answer;
    await host.route("**/api/rooms/*", async (route) => {
      const request = route.request();
      if (request.url().includes("fresh=1")) {
        checks++;
        // No response. The guess must still retry without a reload.
        return;
      }
      if (
        request.method() === "POST" &&
        request.postDataJSON().action === "guess"
      ) {
        ids.push(request.postDataJSON().requestId);
        if (ids.length === 1)
          return route.fulfill({
            status: 503,
            json: { code: "STORAGE_SLOW", error: "Storage timed out" },
          });
        if (ids.length === 2) return route.abort("connectionreset");
      }
      await route.continue();
    });
    const input = host.getByLabel("Type your five-letter guess");
    await input.fill(answer);
    await input.press("Enter");
    await expect(host.locator(".game-status")).toContainText("Solved in 1/6", {
      timeout: 6500,
    });
    // The dropped connection fails over to the backup at once, so the
    // recovery read may not be needed at all; it never runs twice.
    expect(checks).toBeLessThanOrEqual(1);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    const view: PublicRoom = await (
      await host.request.get(`/api/rooms/${f.code}?fresh=1`)
    ).json();
    expect(view.current?.guesses).toHaveLength(1);
    expect(view.players.find((p) => p.id === view.me)?.score).toBe(1);
  } finally {
    await f.close();
  }
});
