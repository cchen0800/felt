import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { claimUsername, fetchMe, GOOGLE_LOGIN_URL } from "./api";
import { Avatar, CreateForm, Dock, Home, HostControls, OvalTable, PrimaryBtn, SeatPicker, SessionSummary, Settings, Settle, TableChat } from "./components";
import { connect, deleteTable, enterLobby, landing } from "./socket";
import { useStore } from "./store";
import { itemV, screenV, staggerV, tap, toastV } from "./motion";
import { loadThemeId, setTheme, type ThemeId } from "./themes";

/** The overlay screens layered on top of the lobby/table. */
type Screen = "table" | "settings" | "settle" | "host" | "summary" | "config";

export function App() {
  const { view, me, mode, watching } = useStore();
  const [booted, setBooted] = useState(false);
  const [screen, setScreen] = useState<Screen>("table");
  const [theme, setThemeState] = useState<ThemeId>(loadThemeId());
  const desktop = useIsDesktop();

  // Resolve the signed-in user on boot (session cookie → /auth/me).
  useEffect(() => {
    fetchMe().then((m) => {
      useStore.setState({ me: m });
      setBooted(true);
    });
  }, []);

  // Once signed in AND named, open the socket and land (lobby or ?t= invite).
  const authedAndNamed = !!me && !me.needsUsername;
  useEffect(() => {
    if (authedAndNamed) {
      connect();
      landing();
    }
  }, [authedAndNamed]);

  // Returning to the lobby (left/closed table, invite miss) clears any overlay
  // screen — otherwise a stale "settle"/"summary" would hijack the next table you
  // join (its content ternary matches before the seat picker / table).
  useEffect(() => {
    if (mode === "lobby") setScreen("table");
  }, [mode]);

  const pickTheme = (id: ThemeId) => {
    setTheme(id);
    setThemeState(id);
  };

  // Plain early-returns for the top-level splash → login → username → app states.
  // (A root AnimatePresence mode="wait" here froze mid-exit under React 19
  // StrictMode — see HANDOFF.md. The transitions that matter live in AppShell.)
  if (!booted) return <Splash>Loading…</Splash>;
  if (!me) return <LoginScreen />;
  if (me.needsUsername) return <UsernameClaim />;
  return <AppShell desktop={desktop} screen={screen} setScreen={setScreen} theme={theme} pickTheme={pickTheme} view={view} mode={mode} watching={watching} />;
}

function AppShell({
  desktop,
  screen,
  setScreen,
  theme,
  pickTheme,
  view,
  mode,
  watching,
}: {
  desktop: boolean;
  screen: Screen;
  setScreen: React.Dispatch<React.SetStateAction<Screen>>;
  theme: ThemeId;
  pickTheme: (id: ThemeId) => void;
  view: ReturnType<typeof useStore.getState>["view"];
  mode: ReturnType<typeof useStore.getState>["mode"];
  watching: boolean;
}) {
  const inLobby = mode === "lobby";
  const seated = !!view && view.youSeat !== null;
  const subScreen = screen === "settings" || screen === "host" || screen === "summary" || screen === "settle" || screen === "config";

  // "Done — close session" ends the table. The host deletes it — the server then
  // pushes {t:"closed"} to everyone, bouncing all seated players to the lobby — and
  // a guest just leaves. Reaching this button (via "Close table & settle up") is an
  // explicit intent to end, so it no longer waits on sessionEnded; the ‹ back arrow
  // is how you peek the ledger and return to the still-live table without closing.
  const closeSettle = () => {
    if (view?.isHost) deleteTable();
    else enterLobby();
    setScreen("table");
  };

  const screenKey =
    screen === "settings"
      ? "settings"
      : screen === "config"
        ? "config"
        : screen === "summary"
          ? "summary"
          : screen === "settle"
            ? "settle"
            : screen === "host"
              ? "host"
              : inLobby
              ? "lobby"
              : !view
                ? "connecting"
                : view.youSeat === null
                  ? watching
                    ? "watch"
                    : "seatpicker"
                  : "table";

  const content =
    screen === "settings" ? (
      <Settings current={theme} onPick={pickTheme} view={view} desktop={desktop} />
    ) : screen === "config" ? (
      <CreateForm desktop={desktop} onDone={() => setScreen("table")} />
    ) : screen === "summary" && view ? (
      <SessionSummary view={view} desktop={desktop} onSettle={() => setScreen("settle")} />
    ) : screen === "settle" && view ? (
      <Settle view={view} desktop={desktop} onClose={closeSettle} />
    ) : screen === "host" && view && view.isHost ? (
      <HostControls view={view} desktop={desktop} onSettle={() => setScreen("summary")} />
    ) : inLobby ? (
      <Home desktop={desktop} onCreate={() => setScreen("config")} />
    ) : !view ? (
      <Center>Connecting to the table…</Center>
    ) : view.youSeat === null && !watching ? (
      <SeatPicker view={view} desktop={desktop} />
    ) : view.youSeat === null ? (
      <>
        <OvalTable view={view} desktop={desktop} />
        <WatchBar onTakeSeat={() => useStore.setState({ watching: false })} />
      </>
    ) : (
      <>
        <OvalTable view={view} desktop={desktop} />
        <Dock view={view} desktop={desktop} onSettle={() => setScreen("settle")} onSummary={() => setScreen("summary")} />
      </>
    );

  return (
    <motion.div className={desktop ? "felt-desk" : "felt-frame"} style={desktop ? undefined : { overflow: "hidden" }} variants={screenV} initial="initial" animate="animate" exit="exit">
      <div className="felt-blob" />
      <TopBar
        subScreen={subScreen}
        onExit={() => setScreen("table")}
        onOpenSettings={() => setScreen("settings")}
        onHost={!subScreen && seated && view?.isHost ? () => setScreen("host") : undefined}
        tableLabel={inLobby ? "Lobby" : (view?.name ?? "Table")}
        onBackToLobby={inLobby || subScreen ? undefined : () => enterLobby()}
      />
      <ErrorToast />
      {/* Screen swaps lobby ↔ seat picker ↔ table ↔ settings. The keyed child still
          fades/slides IN, but we drop the exit animation + AnimatePresence: mode="wait"
          waited on an exit promise that orphans under React 19 StrictMode, freezing the
          screen blank (e.g. table → settings showed a black screen). Keying the div
          remounts it on screen change, so the enter animation still plays. */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, position: "relative" }}>
        <motion.div
          key={screenKey}
          variants={screenV}
          initial="initial"
          animate="animate"
          style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, position: "relative" }}
        >
          {content}
        </motion.div>
      </div>
      {/* Table chat overlays the table (seated or watching) — not the lobby or a sub-screen. */}
      {view && !inLobby && !subScreen && (seated || watching) && <TableChat view={view} desktop={desktop} />}
    </motion.div>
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
  subScreen,
  onExit,
  onOpenSettings,
  onHost,
  tableLabel,
  onBackToLobby,
}: {
  subScreen: boolean;
  onExit: () => void;
  onOpenSettings: () => void;
  onHost?: () => void;
  tableLabel: string;
  onBackToLobby?: () => void;
}) {
  const status = useStore((s) => s.status);
  const dot = status === "online" ? "var(--f-status)" : status === "connecting" ? "var(--f-accent)" : "#e2726b";
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "calc(20px + env(safe-area-inset-top)) 22px 8px", position: "relative", zIndex: 6, flex: "none" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <AnimatePresence>
          {onBackToLobby && (
            <motion.button
              key="back"
              onClick={onBackToLobby}
              aria-label="Back to lobby"
              initial={{ opacity: 0, x: -6 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -6 }}
              whileTap={tap}
              style={{ display: "flex", alignItems: "center", gap: 4, height: 30, flex: "none", borderRadius: 99, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", cursor: "pointer", fontSize: 13, fontWeight: 600, padding: "0 12px 0 9px", whiteSpace: "nowrap" }}
            >
              <span style={{ fontSize: 18, lineHeight: 1, marginTop: -2 }}>‹</span> Lobby
            </motion.button>
          )}
        </AnimatePresence>
        <div style={{ display: "flex", alignItems: "baseline", gap: 9 }}>
          <span style={{ fontSize: 23, fontWeight: 700, letterSpacing: -0.4, fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>Kig</span>
          <AnimatePresence mode="wait">
            <motion.span key={tableLabel} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} style={{ fontSize: 11, color: "var(--f-faint)", fontFamily: "var(--f-num-font)", maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{tableLabel}</motion.span>
          </AnimatePresence>
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        {onHost && (
          <motion.button whileTap={tap} onClick={onHost} aria-label="Host controls" style={{ height: 30, borderRadius: 99, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-accent)", cursor: "pointer", fontSize: 11, fontWeight: 800, letterSpacing: 0.5, padding: "0 12px", whiteSpace: "nowrap" }}>
            HOST
          </motion.button>
        )}
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 11, color: "var(--f-muted)" }}>
          <motion.span animate={{ boxShadow: [`0 0 4px ${dot}`, `0 0 9px ${dot}`, `0 0 4px ${dot}`] }} transition={{ duration: 2.4, repeat: Infinity, ease: "easeInOut" }} style={{ width: 7, height: 7, borderRadius: 99, background: dot }} />
          {status}
        </span>
        <motion.button whileTap={tap} onClick={subScreen ? onExit : onOpenSettings} aria-label={subScreen ? "Back" : "Settings"} style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 32, height: 32, borderRadius: 99, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", cursor: "pointer", fontSize: 16 }}>
          {subScreen ? "‹" : "⚙"}
        </motion.button>
      </div>
    </div>
  );
}

/** Spectator action bar: watching a table without a seat — jump into the buy-in. */
function WatchBar({ onTakeSeat }: { onTakeSeat: () => void }) {
  return (
    <motion.div className="felt-dock" variants={screenV} initial="initial" animate="animate" style={{ position: "relative", zIndex: 3, padding: "14px 16px calc(24px + env(safe-area-inset-bottom))", background: "var(--f-dock-fade)" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <span style={{ fontSize: 13, color: "var(--f-muted)", fontWeight: 600 }}>Watching</span>
        <div style={{ flex: "0 1 260px" }}>
          <PrimaryBtn label="Take a seat →" onClick={onTakeSeat} />
        </div>
      </div>
    </motion.div>
  );
}

/** The Google "G" mark (brand-colored), inline so it needs no external asset. */
function GoogleG() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden style={{ flex: "none" }}>
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

/** Front door: sign in with Google (a top-level navigation to the server route). */
function LoginScreen() {
  return (
    <Gate>
      <motion.div variants={itemV} style={{ fontSize: 46, fontWeight: 700, letterSpacing: -1.2, fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>Kig</motion.div>
      <motion.div variants={itemV} style={{ fontSize: 14, color: "var(--f-muted)", textAlign: "center", maxWidth: 250, lineHeight: 1.5, marginBottom: 6 }}>Private No-Limit Hold'em with friends.</motion.div>
      <motion.a
        variants={itemV}
        href={GOOGLE_LOGIN_URL}
        style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10, width: "100%", maxWidth: 320, padding: 15, borderRadius: 16, background: "#fff", color: "#1f1f1f", border: "none", fontSize: 15, fontWeight: 600, textDecoration: "none", boxShadow: "0 4px 14px rgba(0,0,0,.25)" }}
      >
        <GoogleG /> Continue with Google
      </motion.a>
      <motion.div variants={itemV} style={{ fontSize: 11, color: "var(--f-faint)", textAlign: "center", maxWidth: 260, lineHeight: 1.5 }}>
        We use your Google account only to sign you in and set up your profile.
      </motion.div>
    </Gate>
  );
}

/** First-run (or forced) handle claim: pick a unique username before entering. */
function UsernameClaim() {
  const me = useStore((s) => s.me);
  const [value, setValue] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const go = async () => {
    const u = value.trim();
    if (!u || busy) return;
    setBusy(true);
    setErr("");
    const r = await claimUsername(u);
    setBusy(false);
    if (r.ok) useStore.setState({ me: r.me }); // needsUsername now false → App advances
    else setErr(r.error);
  };

  const ready = value.trim().length >= 3 && !busy;
  const input: React.CSSProperties = { width: "100%", maxWidth: 300, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 16, color: "var(--f-ink)", padding: 16, fontSize: 16, textAlign: "center", outline: "none" };

  return (
    <Gate>
      <motion.div variants={itemV}>{me?.avatarUrl ? <Avatar name={value || "?"} url={me.avatarUrl} size={64} ring /> : null}</motion.div>
      <motion.div variants={itemV} style={{ fontSize: 26, fontWeight: 700, letterSpacing: -0.6, fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>Pick a username</motion.div>
      <motion.div variants={itemV} style={{ fontSize: 13, color: "var(--f-muted)", textAlign: "center", maxWidth: 260, lineHeight: 1.5 }}>This is how you'll show up at the table. 3–20 letters, numbers or underscores.</motion.div>
      <motion.input variants={itemV} autoFocus value={value} placeholder="username" maxLength={20} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === "Enter" && go()} style={input} />
      <AnimatePresence>{err && <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} style={{ color: "#e2726b", fontSize: 13 }}>{err}</motion.div>}</AnimatePresence>
      <motion.button variants={itemV} whileTap={ready ? tap : undefined} disabled={!ready} onClick={go} style={{ width: "100%", maxWidth: 300, padding: 16, borderRadius: 16, background: ready ? "var(--f-primary)" : "var(--f-surface)", color: ready ? "var(--f-primary-ink)" : "var(--f-faint)", border: "none", fontSize: 15, fontWeight: 700, cursor: ready ? "pointer" : "default", boxShadow: ready ? "var(--f-primary-shadow)" : "none" }}>
        {busy ? "Claiming…" : "Claim & play →"}
      </motion.button>
    </Gate>
  );
}

function Gate({ children }: { children: React.ReactNode }) {
  return (
    // Front door: render at the final (visible) state, not an entrance animation.
    // An opacity:0→1 entrance here orphans under React 19 StrictMode (the checkGate
    // state-flip remounts mid-animation and nothing re-renders to finish it), which
    // froze the gate invisible. The transitions that matter live in AppShell.
    <motion.div className="felt-frame" style={{ overflow: "hidden" }} variants={screenV} initial={false} animate="animate" exit="exit">
      <div className="felt-blob" />
      <motion.div variants={staggerV} initial={false} animate="animate" style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 18, padding: 24, position: "relative", zIndex: 2 }}>
        {children}
      </motion.div>
    </motion.div>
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
  return (
    <AnimatePresence>
      {error && (
        <motion.div
          variants={toastV}
          initial="initial"
          animate="animate"
          exit="exit"
          onClick={() => useStore.setState({ error: null })}
          style={{ position: "fixed", top: 68, left: "50%", x: "-50%", zIndex: 30, maxWidth: "90%", background: "var(--f-surface)", border: "1px solid #e2726b", color: "var(--f-ink)", borderRadius: 12, padding: "10px 16px", fontSize: 13, fontWeight: 600, boxShadow: "0 10px 28px rgba(0,0,0,.45)", cursor: "pointer" }}
        >
          {error}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function Center({ children }: { children: React.ReactNode }) {
  return <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--f-faint)", fontSize: 14, position: "relative", zIndex: 2 }}>{children}</div>;
}

function Splash({ children }: { children: React.ReactNode }) {
  return (
    <motion.div variants={screenV} initial={false} animate="animate" exit="exit" style={{ minHeight: "100dvh", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--f-faint)", fontSize: 14 }}>
      {children}
    </motion.div>
  );
}
