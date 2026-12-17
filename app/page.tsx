"use client";

import dynamic from "next/dynamic";
import { useSyncExternalStore } from "react";
import Home from "@/components/home";

const Room = dynamic(() => import("@/components/room"), {
  loading: () => (
    <div className="game-loading" role="status">
      Opening room…
    </div>
  ),
});

function subscribe(change: () => void) {
  window.addEventListener("hashchange", change);
  return () => window.removeEventListener("hashchange", change);
}

function roomCode() {
  const code = window.location.hash.slice(1).toUpperCase();
  return /^[A-Z2-9]{6}$/.test(code) ? code : "";
}

export default function Page() {
  // Fragments are only available in the browser. Remount on code changes so
  // one room's polling, draft guesses and chat never carry into another.
  const code = useSyncExternalStore(subscribe, roomCode, () => "");
  return code ? <Room key={code} code={code} /> : <Home />;
}
