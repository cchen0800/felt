import { useEffect, useRef, useState } from "react";
import type { ServerMsg } from "@felt/protocol";

type Status = "connecting" | "online" | "offline";

/**
 * Phase 0 shell. Its job is to prove the realtime pipe end-to-end: it opens a
 * WebSocket to the Fastify echo channel and shows a live status dot + the
 * server's replies. The real black-felt table (docs/PLAN.md §9) replaces this.
 */
export function App() {
  const [status, setStatus] = useState<Status>("connecting");
  const [log, setLog] = useState<string[]>([]);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    wsRef.current = ws;
    ws.onopen = () => setStatus("online");
    ws.onclose = () => setStatus("offline");
    ws.onerror = () => setStatus("offline");
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data) as ServerMsg;
      if (m.t === "welcome") append("server: welcome 👋");
      else if (m.t === "pong") append(`pong: ${m.text}`);
      else if (m.t === "error") append(`error: ${m.msg}`);
    };
    return () => ws.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const append = (line: string) => setLog((l) => [...l.slice(-7), line]);

  const ping = () =>
    wsRef.current?.send(
      JSON.stringify({ t: "ping", text: `hello ${new Date().toLocaleTimeString()}` }),
    );

  const dot =
    status === "online" ? "#2dd4bf" : status === "connecting" ? "#d4af37" : "#e23636";

  return (
    <div style={S.wrap}>
      <header style={S.head}>
        <h1 style={S.brand}>Felt</h1>
        <span style={S.status}>
          <span style={{ ...S.dot, background: dot }} />
          {status}
        </span>
      </header>

      <p style={S.sub}>Phase 0 — realtime pipe proven end-to-end. The table comes next.</p>

      <button style={S.btn} onClick={ping}>
        Send ping →
      </button>

      <div style={S.logWrap}>
        {log.length === 0 ? (
          <div style={S.empty}>Waiting for the server…</div>
        ) : (
          log.map((line, i) => (
            <div key={i} style={S.line}>
              {line}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

const S: Record<string, React.CSSProperties> = {
  wrap: { maxWidth: 420, margin: "0 auto", padding: "48px 20px", minHeight: "100dvh" },
  head: { display: "flex", alignItems: "center", justifyContent: "space-between" },
  brand: { fontSize: 34, fontWeight: 800, letterSpacing: -0.5, margin: 0 },
  status: { display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13, opacity: 0.8 },
  dot: { width: 9, height: 9, borderRadius: 999 },
  sub: { opacity: 0.55, fontSize: 14, marginTop: 8 },
  btn: {
    marginTop: 24,
    width: "100%",
    padding: "16px 0",
    borderRadius: 14,
    background: "#141414",
    border: "1px solid #262626",
    color: "#fff",
    fontSize: 16,
    fontWeight: 600,
    cursor: "pointer",
  },
  logWrap: { marginTop: 20, display: "flex", flexDirection: "column", gap: 6 },
  empty: { fontSize: 13, opacity: 0.4 },
  line: {
    fontSize: 13,
    fontFamily: "ui-monospace, SFMono-Regular, monospace",
    opacity: 0.85,
    background: "#0d0d0d",
    border: "1px solid #1c1c1c",
    borderRadius: 10,
    padding: "8px 12px",
  },
};
