import { useEffect, useState } from "react";
import { checkGate, gateLogin } from "./api";
import { Dock, Home, OvalTable, PrimaryBtn, SeatPicker, Settings } from "./components";
import { connect, enterLobby, setName } from "./socket";
import { useStore } from "./store";
import { loadThemeId, setTheme, type ThemeId } from "./themes";

export function App() {
  const { view, name, gated, mode } = useStore();
  const [screen, setScreen] = useState<"table" | "settings">("table");
  const [theme, setThemeState] = useState<ThemeId>(loadThemeId());
  const desktop = useIsDesktop();

  useEffect(() => {
    checkGate().then((ok) => {
      useStore.setState({ gated: ok });
      if (ok) {
        connect();
        if (useStore.getState().name) enterLobby(); // land in the lobby, not a table
      }
    });
  }, []);

  const pickTheme = (id: ThemeId) => {
    setTheme(id);
    setThemeState(id);
  };

  if (gated === null) return <Splash>Loading…</Splash>;
  if (!gated) return <GateScreen />;
  if (!name) return <NameGate />;

  const inLobby = mode === "lobby";
  const content =
    screen === "settings" ? (
      <Settings current={theme} onPick={pickTheme} onClose={() => setScreen("table")} />
    ) : inLobby ? (
      <Home desktop={desktop} />
    ) : !view ? (
      <Center>Connecting to the table…</Center>
    ) : view.youSeat === null ? (
      <SeatPicker view={view} desktop={desktop} />
    ) : (
      <>
        <OvalTable view={view} desktop={desktop} />
        <Dock view={view} />
      </>
    );

  const inner = (
    <>
      <div className="felt-blob" />
      <TopBar
        inSettings={screen === "settings"}
        onToggleSettings={() => setScreen((s) => (s === "settings" ? "table" : "settings"))}
        tableLabel={inLobby ? "Lobby" : (view?.name ?? "Table")}
        onBackToLobby={inLobby || screen === "settings" ? undefined : () => enterLobby()}
      />
      <ErrorToast />
      {content}
    </>
  );

  return desktop ? (
    <div className="felt-desk">{inner}</div>
  ) : (
    <div className="felt-frame" style={{ overflow: "hidden" }}>{inner}</div>
  );
}

function useIsDesktop(): boolean {
  const q = "(min-width: 900px)";
  const [is, setIs] = useState(() => (typeof window !== "undefined" ? window.matchMedia(q).matches : false));
  useEffect(() => {
    const m = window.matchMedia(q);
    const h = () => setIs(m.matches);
    m.addEventListener("change", h);
    return () => m.removeEventListener("change", h);
  }, []);
  return is;
}

function TopBar({
  inSettings,
  onToggleSettings,
  tableLabel,
  onBackToLobby,
}: {
  inSettings: boolean;
  onToggleSettings: () => void;
  tableLabel: string;
  onBackToLobby?: () => void;
}) {
  const status = useStore((s) => s.status);
  const dot = status === "online" ? "var(--f-status)" : status === "connecting" ? "var(--f-accent)" : "#e2726b";
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "20px 22px 8px", position: "relative", zIndex: 6, flex: "none" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        {onBackToLobby && (
          <button onClick={onBackToLobby} aria-label="Back to lobby" style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 30, height: 30, borderRadius: 99, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", cursor: "pointer", fontSize: 17 }}>
            ‹
          </button>
        )}
        <div style={{ display: "flex", alignItems: "baseline", gap: 9 }}>
          <span style={{ fontSize: 23, fontWeight: 700, letterSpacing: -0.4, fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>Felt</span>
          <span style={{ fontSize: 11, color: "var(--f-faint)", fontFamily: "var(--f-num-font)", maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{tableLabel}</span>
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 11, color: "var(--f-muted)" }}>
          <span style={{ width: 7, height: 7, borderRadius: 99, background: dot, boxShadow: `0 0 8px ${dot}` }} />
          {status}
        </span>
        <button onClick={onToggleSettings} aria-label="Settings" style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 32, height: 32, borderRadius: 99, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", cursor: "pointer", fontSize: 16 }}>
          {inSettings ? "‹" : "⚙"}
        </button>
      </div>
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
    setName(name.trim());
    connect();
    enterLobby();
  };

  const ready = !!name.trim() && !!pw && !busy;
  const input: React.CSSProperties = { width: "100%", maxWidth: 320, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 16, color: "var(--f-ink)", padding: 16, fontSize: 16, textAlign: "center", outline: "none" };

  return (
    <Gate>
      <div style={{ fontSize: 46, fontWeight: 700, letterSpacing: -1.2, fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>Felt</div>
      <div style={{ fontSize: 14, color: "var(--f-muted)", textAlign: "center", maxWidth: 250, lineHeight: 1.5, marginBottom: 2 }}>Private No-Limit Hold'em with friends.</div>
      <input autoFocus value={name} placeholder="Your name" maxLength={24} onChange={(e) => setName(e.target.value)} style={input} />
      <input type="password" value={pw} placeholder="Table password" onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submit()} style={input} />
      {err && <div style={{ color: "#e2726b", fontSize: 13 }}>{err}</div>}
      <button disabled={!ready} onClick={submit} style={{ width: "100%", maxWidth: 320, padding: 16, borderRadius: 16, background: ready ? "var(--f-primary)" : "var(--f-surface)", color: ready ? "var(--f-primary-ink)" : "var(--f-faint)", border: "none", fontSize: 15, fontWeight: 700, cursor: ready ? "pointer" : "default", boxShadow: ready ? "var(--f-primary-shadow)" : "none" }}>
        {busy ? "Checking…" : "Enter lobby →"}
      </button>
    </Gate>
  );
}

function NameGate() {
  const [value, setValue] = useState("");
  const go = () => {
    if (!value.trim()) return;
    setName(value.trim());
    enterLobby();
  };
  const input: React.CSSProperties = { width: "100%", maxWidth: 300, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 16, color: "var(--f-ink)", padding: 16, fontSize: 16, textAlign: "center", outline: "none" };
  return (
    <Gate>
      <div style={{ fontSize: 46, fontWeight: 700, letterSpacing: -1.2, fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>Felt</div>
      <input autoFocus value={value} placeholder="Your name" maxLength={24} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === "Enter" && go()} style={input} />
      <div style={{ width: "100%", maxWidth: 300 }}>
        <PrimaryBtn label="Enter lobby →" onClick={go} />
      </div>
    </Gate>
  );
}

function Gate({ children }: { children: React.ReactNode }) {
  return (
    <div className="felt-frame" style={{ overflow: "hidden" }}>
      <div className="felt-blob" />
      <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 18, padding: 24, position: "relative", zIndex: 2 }}>
        {children}
      </div>
    </div>
  );
}

/** Surfaces server rejections (bad join, out-of-range sit, wrong gate, …) that
 * would otherwise fail silently. Auto-dismisses; tap to clear. */
function ErrorToast() {
  const error = useStore((s) => s.error);
  useEffect(() => {
    if (!error) return;
    const id = setTimeout(() => useStore.setState({ error: null }), 4000);
    return () => clearTimeout(id);
  }, [error]);
  if (!error) return null;
  return (
    <div
      onClick={() => useStore.setState({ error: null })}
      style={{ position: "fixed", top: 68, left: "50%", transform: "translateX(-50%)", zIndex: 30, maxWidth: "90%", background: "var(--f-surface)", border: "1px solid #e2726b", color: "var(--f-ink)", borderRadius: 12, padding: "10px 16px", fontSize: 13, fontWeight: 600, boxShadow: "0 10px 28px rgba(0,0,0,.45)", cursor: "pointer" }}
    >
      {error}
    </div>
  );
}

function Center({ children }: { children: React.ReactNode }) {
  return <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--f-faint)", fontSize: 14, position: "relative", zIndex: 2 }}>{children}</div>;
}

function Splash({ children }: { children: React.ReactNode }) {
  return <div style={{ minHeight: "100dvh", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--f-faint)", fontSize: 14 }}>{children}</div>;
}
