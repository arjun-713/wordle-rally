"use client";
import { useEffect, useState } from "react";
import {
  CalendarDays,
  Infinity as Unlimited,
  CircleHelp,
  Hash,
  Plus,
} from "lucide-react";
import Link from "next/link";
import type { Config, PublicRoom } from "@/lib/types";
import { api, Modal, Rules, savedName, saveName } from "./shared";
import { TopNav } from "./navigation";
import { defaultConfig, finalConfig, RoomConfigFields } from "./room-config";
import { isRetryableActionError, newRequestId, RESCUE } from "@/lib/client-api";

// One request ID for every attempt: if a reply is lost after the room was
// made, the retry returns that room instead of creating a second one.
async function createWithRetry(data: { name: string; config: unknown }) {
  const requestId = newRequestId();
  for (let attempt = 0; ; attempt++) {
    try {
      return await api<PublicRoom>(
        "/api/rooms",
        { ...data, requestId },
        undefined,
        8000,
        RESCUE,
      );
    } catch (error) {
      if (!isRetryableActionError(error) || attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }
}

const preview = [
  {
    word: "PLAYS",
    marks: ["absent", "present", "present", "present", "absent"],
  },
  {
    word: "PARTY",
    marks: ["absent", "correct", "present", "absent", "correct"],
  },
  {
    word: "RALLY",
    marks: ["correct", "correct", "correct", "correct", "correct"],
  },
];
export default function Home() {
  const [panel, setPanel] = useState<"create" | "join" | "rules" | null>(null);
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [config, setConfig] = useState<Config>(defaultConfig),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    setName(savedName());
    // Wake the room-creation function while the player reads the page, so
    // "Create room" doesn't wait on a cold start. It touches no storage.
    if (!window.location.hash)
      void fetch("/api/rooms", { cache: "no-store" }).catch(() => {});
  }, []);
  function open(next: typeof panel) {
    setError("");
    setPanel(next);
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError("");
    if (!name.trim()) {
      setError("Add your name first.");
      return;
    }
    setBusy(true);
    try {
      saveName(name);
      const room =
        panel === "create"
          ? await createWithRetry({ name, config: finalConfig(config) })
          : await api<PublicRoom>(`/api/rooms/${code.toUpperCase()}`, {
              action: "join",
              name,
            });
      window.location.hash = room.code;
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="app-shell home-shell">
      <TopNav
        home
        settings={
          <label className="setting-field">
            Your name
            <input
              autoComplete="nickname"
              maxLength={20}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                saveName(event.target.value);
              }}
            />
          </label>
        }
      >
        <button
          className="icon-button"
          aria-label="How to play"
          title="How to play"
          onClick={() => open("rules")}
        >
          <CircleHelp size={19} />
        </button>
      </TopNav>
      <main className="home-hub">
        <section className="hub-copy" aria-labelledby="home-title">
          <h1 id="home-title">Play with friends</h1>
          <div className="hub-actions">
            <button className="button primary" onClick={() => open("create")}>
              <Plus size={19} />
              Create room
            </button>
            <button className="button secondary" onClick={() => open("join")}>
              <Hash size={18} />
              Join room
            </button>
          </div>
          <h2>Play solo</h2>
          <div className="hub-solo">
            <Link className="button secondary" href="/daily">
              <CalendarDays size={18} />
              Daily
            </Link>
            <Link className="button secondary" href="/unlimited">
              <Unlimited size={20} />
              Unlimited
            </Link>
          </div>
        </section>
        <div className="match-preview" aria-hidden="true">
          <div className="preview-grid">
            {preview.map(({ word, marks }) => (
              <div className="tile-row" key={word}>
                {marks.map((mark, col) => (
                  <span key={col} className={`tile ${mark}`}>
                    {word[col]}
                  </span>
                ))}
              </div>
            ))}
          </div>
        </div>
      </main>
      {panel && (
        <Modal
          title={
            panel === "rules"
              ? "How to play"
              : panel === "create"
                ? "Create room"
                : "Join room"
          }
          close={() => !busy && setPanel(null)}
          wide={panel === "create"}
        >
          {panel === "rules" ? (
            <Rules />
          ) : (
            <form onSubmit={submit} className="setup-form">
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
              {panel === "join" ? (
                <label>
                  Room code
                  <input
                    className="code-input"
                    value={code}
                    onChange={(event) =>
                      setCode(
                        event.target.value
                          .replace(/[^a-zA-Z2-9]/g, "")
                          .toUpperCase(),
                      )
                    }
                    minLength={6}
                    maxLength={6}
                    autoComplete="off"
                    placeholder="6 characters"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                  />
                </label>
              ) : (
                <RoomConfigFields value={config} onChange={setConfig} />
              )}
              {error && (
                <p className="error-message" role="alert">
                  {error}
                </p>
              )}
              <button className="button primary full" disabled={busy}>
                {busy
                  ? "Opening…"
                  : panel === "create"
                    ? "Create room"
                    : "Join room"}
              </button>
            </form>
          )}
        </Modal>
      )}
    </div>
  );
}
