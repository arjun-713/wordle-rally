"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Bell,
  BellOff,
  MessageCircle,
  PanelRightClose,
  Send,
  Smile,
} from "lucide-react";
import { createPortal } from "react-dom";
import { Modal } from "./shared";
import type { ChatMessage, PublicRoom } from "@/lib/types";

const MAX_LENGTH = 160; // matches CHAT_MAX_LENGTH on the server
const GROUP_MS = 3 * 60 * 1000;

function seenKey(code: string) {
  return `rally-chat-seen:${code}`;
}
function readSeen(code: string): number {
  try {
    return Number(sessionStorage.getItem(seenKey(code))) || 0;
  } catch {
    return 0;
  }
}
function writeSeen(code: string, at: number) {
  try {
    sessionStorage.setItem(seenKey(code), String(at));
  } catch {}
}

// Room chat for players and spectators. Messages arrive with the room polls
// that already run; sending is one request and never blocks a guess.
export function RoomChat({
  slot,
  room,
  onSend,
}: {
  slot: HTMLDivElement | null;
  room: PublicRoom;
  onSend: (text: string) => Promise<string | null>;
}) {
  const messages = room.chat ?? [];
  const [desktop, setDesktop] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [muted, setMuted] = useState(false);
  const [picker, setPicker] = useState(false);
  const open = desktop ? !collapsed && !!slot : sheet;
  useLayoutEffect(() => {
    const query = window.matchMedia("(min-width: 900px)");
    function resize() {
      setDesktop(query.matches);
      setSheet(false);
      setPicker(false);
    }
    resize();
    query.addEventListener("change", resize);
    return () => query.removeEventListener("change", resize);
  }, []);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  // Newest message time already seen. Messages before this screen opened
  // count as seen, so a reload doesn't flood the badge.
  const [seenAt, setSeenAt] = useState(() => {
    const stored = readSeen(room.code);
    return stored || (messages.at(-1)?.at ?? 0);
  });
  const [toast, setToast] = useState<ChatMessage | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const latest = messages.at(-1);
  const unread = messages.filter(
    (m) => m.at > seenAt && m.from !== room.me,
  ).length;

  // Opening the panel, or a new message while it's open, marks all as seen.
  useEffect(() => {
    if (!open || !latest) return;
    setSeenAt(latest.at);
    writeSeen(room.code, latest.at);
  }, [open, latest?.id]);

  // A brief preview of someone else's new message while the panel is closed.
  const previewed = useRef(latest?.id);
  useEffect(() => {
    if (!latest || latest.id === previewed.current) return;
    previewed.current = latest.id;
    if (muted || open || latest.from === room.me || latest.at <= seenAt) return;
    setToast(latest);
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [latest?.id, muted, open]);

  const following = useRef(true);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (open && list && (following.current || latest?.from === room.me))
      list.scrollTop = list.scrollHeight;
  }, [open, latest?.id, picker, room.me]);

  // Keep the sheet within the space above the phone's software keyboard.
  useEffect(() => {
    const viewport = window.visualViewport;
    const dialog = listRef.current?.closest("dialog");
    if (!sheet || !viewport || !dialog) return;
    function fit() {
      if (!dialog || !viewport) return;
      dialog.style.maxHeight = viewport.height + "px";
      dialog.style.bottom =
        Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) +
        "px";
      if (following.current && listRef.current)
        listRef.current.scrollTop = listRef.current.scrollHeight;
    }
    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
    };
  }, [sheet]);

  function close() {
    setPicker(false);
    following.current = true;
    if (desktop) setCollapsed(true);
    else setSheet(false);
  }
  function show() {
    setToast(null);
    if (desktop) setCollapsed(false);
    else setSheet(true);
  }
  async function send(reaction?: string) {
    const text = reaction ?? draft.trim();
    if (!text || sending) return;
    setSending(true);
    setError("");
    const problem = await onSend(text);
    setSending(false);
    if (problem) setError(problem);
    else if (!reaction)
      setDraft((current) => (current === draft ? "" : current));
  }

  const nameOf = (m: ChatMessage) =>
    m.from === room.me ? "You" : `${m.name}${m.spectator ? " · watching" : ""}`;
  const time = (at: number) =>
    new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  const mute = (
    <button
      className="icon-button"
      aria-label={muted ? "Unmute chat" : "Mute chat"}
      title={muted ? "Unmute chat" : "Mute chat"}
      onClick={() => {
        setMuted(!muted);
        setToast(null);
      }}
    >
      {muted ? <BellOff size={17} /> : <Bell size={17} />}
    </button>
  );
  const thread = (
    <section
      id="room-chat"
      className="chat-panel"
      aria-label="Room chat"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        if (picker) {
          event.preventDefault();
          setPicker(false);
          inputRef.current?.focus();
        } else if (desktop) (event.target as HTMLElement).blur();
      }}
    >
      {desktop && (
        <header>
          <h2>Chat</h2>
          {mute}
          <button
            className="icon-button"
            aria-label="Collapse chat"
            onClick={close}
          >
            <PanelRightClose size={18} />
          </button>
        </header>
      )}
      <ol
        ref={listRef}
        onScroll={(event) => {
          const list = event.currentTarget;
          following.current =
            list.scrollHeight - list.scrollTop - list.clientHeight < 24;
        }}
        className="chat-messages"
        aria-live={muted ? "off" : "polite"}
        aria-relevant="additions"
      >
        {messages.map((m, i) => {
          const mine = m.from === room.me;
          // Back-to-back messages from one person within a few minutes
          // share a single name-and-time header.
          const prev = messages[i - 1];
          const next = messages[i + 1];
          const continues =
            !!prev && prev.from === m.from && m.at - prev.at < GROUP_MS;
          const continued =
            !!next && next.from === m.from && next.at - m.at < GROUP_MS;
          return (
            <li
              key={m.id}
              className={[
                "chat-message",
                mine && "mine",
                continues && "continues",
                continued && "continued",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              {!continues && (
                <span className="chat-meta">
                  {!mine && <strong>{nameOf(m)}</strong>}
                  <time dateTime={new Date(m.at).toISOString()}>
                    {time(m.at)}
                  </time>
                </span>
              )}
              <p>
                {mine || !continues ? null : (
                  <span className="sr-only">{nameOf(m)}: </span>
                )}
                {m.text}
              </p>
            </li>
          );
        })}
      </ol>
      {error && (
        <p className="chat-error" role="alert">
          {error}
        </p>
      )}

      <div className="chat-tools">
        <div className="reactions">
          {!desktop && mute}
          {(picker
            ? ["😎", "🤔", "🥳", "🤯", "❤️", "👍", "👀", "🙌", "😅", "😈"]
            : ["😂", "🔥", "👏", "😭", "💀", "GG"]
          ).map((value) => (
            <button
              type="button"
              key={value}
              disabled={sending}
              aria-label={`Send ${value}`}
              onClick={() => {
                setPicker(false);
                void send(value);
              }}
            >
              {value}
            </button>
          ))}
          <button
            type="button"
            aria-label="More emoji"
            aria-expanded={picker}
            onClick={() => setPicker(!picker)}
          >
            <Smile size={18} />
          </button>
        </div>
        <form
          className="chat-form"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <input
            type="text"
            ref={inputRef}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value.slice(0, MAX_LENGTH));
              setError("");
            }}
            maxLength={MAX_LENGTH}
            placeholder="Message…"
            aria-label="Chat message"
            autoComplete="off"
            enterKeyHint="send"
          />
          <button
            className="button primary chat-send"
            disabled={!draft.trim() || sending}
            onMouseDown={(event) => event.preventDefault()}
            aria-label="Send message"
          >
            <Send size={17} />
          </button>
        </form>
      </div>
    </section>
  );
  if (desktop && slot && open) return createPortal(thread, slot);
  return (
    <>
      <button
        className="icon-button chat-toggle"
        aria-label={unread ? `Chat, ${unread} unread` : "Chat"}
        title="Chat"
        aria-expanded={open}
        onClick={show}
      >
        <MessageCircle size={19} />
        {unread > 0 && (
          <span className="chat-badge" aria-hidden="true">
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </button>
      {sheet && (
        <Modal title="Chat" close={close}>
          {thread}
        </Modal>
      )}
      {toast && !muted && !open && (
        <button className="chat-toast" onClick={show}>
          <MessageCircle size={15} aria-hidden="true" />
          <strong>{toast.name}</strong>
          <span>{toast.text}</span>
        </button>
      )}
    </>
  );
}
