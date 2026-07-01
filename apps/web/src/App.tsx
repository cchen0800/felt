import { useEffect, useState } from "react";
import { checkGate, gateLogin } from "./api";
import { Board, Controls, GOLD, PlayingCard, SeatPicker, SeatPod, TEAL } from "./components";
import { connect, join } from "./socket";
import { useStore } from "./store";

export function App() {
  const { status, view, name, gated } = useStore();

  useEffect(() => {
    // Connect only once gated, so the WS handshake carries the gate cookie.
    checkGate().then((ok) => {
      useStore.setState({ gated: ok });
      if (ok) {
        connect();
        const nm = useStore.getState().name;
        if (nm) join(nm); // returning player: straight back to the table
      }
    });
  }, []);

  if (gated === null) return <Splash>Loading…</Splash>;
  if (!gated) return <GateScreen />;
  if (!name) return <NameGate />;

  return (
    <div style={{ maxWidth: 460, margin: "0 auto", minHeight: "100dvh", display: "flex", flexDirection: "column" }}>
      <TopBar status={status} tableId={view?.tableId ?? "main"} pot={view?.pot ?? 0} />
      {!view ? (
        <Center>Connecting to the table…</Center>
      ) : (
        <Table />
      )}
    </div>
  );
}

function GateScreen() {
  const [name, setName] = useState(localStorage.getItem("felt.name") ?? "");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!name.trim() || !pw || busy) return;
    setBusy(true);
    setErr("");
    const ok = await gateLogin(pw);
    setBusy(false);
    if (!ok) return setErr("Wrong password");
    useStore.setState({ gated: true });
    connect(); // open the WS now that we hold the gate cookie
    join(name.trim());
  };

  const ready = !!name.trim() && !!pw && !busy;
  const input: React.CSSProperties = {
    width: "100%",
    maxWidth: 320,
    background: "#0d0d0d",
    border: "1px solid #262626",
    borderRadius: 14,
    color: "#fff",
    padding: "16px",
    fontSize: 16,
    textAlign: "center",
  };

  return (
    <div style={{ maxWidth: 460, margin: "0 auto", minHeight: "100dvh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 14, padding: 24 }}>
      <div style={{ fontSize: 40, fontWeight: 800, letterSpacing: -1 }}>Felt</div>
      <div style={{ fontSize: 14, color: "#8a8a8a", textAlign: "center", marginBottom: 4 }}>
        Private No-Limit Hold'em with friends.
      </div>
      <input autoFocus value={name} placeholder="Your name" maxLength={24} onChange={(e) => setName(e.target.value)} style={input} />
      <input
        type="password"
        value={pw}
        placeholder="Table password"
        onChange={(e) => setPw(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && submit()}
        style={input}
      />
      {err && <div style={{ color: "#e2726b", fontSize: 13 }}>{err}</div>}
      <button
        disabled={!ready}
        onClick={submit}
        style={{ width: "100%", maxWidth: 320, padding: "16px 0", borderRadius: 14, background: ready ? GOLD : "#1a1a1a", color: ready ? "#0a0a0a" : "#555", border: "none", fontSize: 16, fontWeight: 700, cursor: ready ? "pointer" : "default" }}
      >
        {busy ? "Checking…" : "Sit down →"}
      </button>
    </div>
  );
}

function Splash({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ minHeight: "100dvh", display: "flex", alignItems: "center", justifyContent: "center", color: "#6a6a6a", fontSize: 14 }}>
      {children}
    </div>
  );
}

function Table() {
  const view = useStore((s) => s.view)!;
  const error = useStore((s) => s.error);
  const youSeat = view.youSeat;
  const opponents = view.seats.filter((s) => s.seatNo !== youSeat);
  const hero = view.seats.find((s) => s.seatNo === youSeat) ?? null;

  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column" }}>
      {/* opponents */}
      <div style={{ display: "flex", gap: 10, overflowX: "auto", padding: "16px 16px 0", justifyContent: opponents.length <= 4 ? "center" : "flex-start" }}>
        {opponents.length === 0 ? (
          <div style={{ fontSize: 13, color: "#6a6a6a", padding: "20px 0" }}>No one else here yet — share the table.</div>
        ) : (
          opponents.map((s) => <SeatPod key={s.seatNo} s={s} />)
        )}
      </div>

      <Board view={view} />

      {/* hero */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "flex-end", gap: 8, paddingBottom: 6 }}>
        {hero ? (
          <>
            <div style={{ display: "flex", gap: 8 }}>
              <PlayingCard card={hero.holeCards?.[0] ?? (hero.hasCards ? "back" : null)} size="lg" />
              <PlayingCard card={hero.holeCards?.[1] ?? (hero.hasCards ? "back" : null)} size="lg" />
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, background: "#111", border: `1px solid ${hero.isToAct ? GOLD : "#242424"}`, borderRadius: 999, padding: "4px 12px" }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>{hero.name}</span>
              <span style={{ fontSize: 12, fontWeight: 700, color: GOLD }}>{hero.stack}</span>
            </div>
          </>
        ) : (
          <div style={{ fontSize: 13, color: "#6a6a6a", paddingBottom: 12 }}>You're watching. Take a seat to play.</div>
        )}
      </div>

      {error && (
        <div style={{ textAlign: "center", fontSize: 12, color: "#e2726b", paddingBottom: 6 }}>{error}</div>
      )}

      {youSeat === null ? <SeatPicker view={view} /> : <Controls view={view} />}
    </div>
  );
}

function TopBar({ status, tableId, pot }: { status: string; tableId: string; pot: number }) {
  const dot = status === "online" ? TEAL : status === "connecting" ? GOLD : "#e23636";
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "16px 18px 4px" }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
        <span style={{ fontSize: 22, fontWeight: 800, letterSpacing: -0.5 }}>Felt</span>
        <span style={{ fontSize: 12, color: "#6a6a6a" }}>#{tableId}</span>
      </div>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12, color: "#9a9a9a" }}>
        <span style={{ width: 8, height: 8, borderRadius: 999, background: dot }} />
        {status}
      </span>
    </div>
  );
}

function Center({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "#6a6a6a", fontSize: 14 }}>
      {children}
    </div>
  );
}

function NameGate() {
  const [value, setValue] = useState("");
  return (
    <div style={{ maxWidth: 460, margin: "0 auto", minHeight: "100dvh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 18, padding: 24 }}>
      <div style={{ fontSize: 40, fontWeight: 800, letterSpacing: -1 }}>Felt</div>
      <div style={{ fontSize: 14, color: "#8a8a8a", textAlign: "center" }}>
        Private No-Limit Hold'em with friends.
      </div>
      <input
        autoFocus
        value={value}
        placeholder="Your name"
        maxLength={24}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && value.trim() && join(value.trim())}
        style={{ width: "100%", maxWidth: 300, background: "#0d0d0d", border: "1px solid #262626", borderRadius: 14, color: "#fff", padding: "16px 16px", fontSize: 16, textAlign: "center" }}
      />
      <button
        disabled={!value.trim()}
        onClick={() => value.trim() && join(value.trim())}
        style={{ width: "100%", maxWidth: 300, padding: "16px 0", borderRadius: 14, background: value.trim() ? GOLD : "#1a1a1a", color: value.trim() ? "#0a0a0a" : "#555", border: "none", fontSize: 16, fontWeight: 700, cursor: value.trim() ? "pointer" : "default" }}
      >
        Sit down →
      </button>
    </div>
  );
}
