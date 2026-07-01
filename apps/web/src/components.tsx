import { useRef, useState } from "react";
import type { SeatView, TableView } from "@felt/protocol";
import { act, sit, startHand } from "./socket";
import { THEMES, type ThemeId } from "./themes";

const SUIT: Record<string, string> = { c: "♣", d: "♦", h: "♥", s: "♠" };
type CardSize = "sm" | "md" | "lg";
const DIMS: Record<CardSize, { w: number; h: number; r: number; rank: number; suit: number; pad: number }> = {
  sm: { w: 30, h: 42, r: 6, rank: 9, suit: 14, pad: 4 },
  md: { w: 46, h: 64, r: 7, rank: 12, suit: 23, pad: 6 },
  lg: { w: 64, h: 90, r: 9, rank: 16, suit: 32, pad: 8 },
};

// ---------------- cards ----------------

export function PlayingCard({
  card,
  size = "md",
  tilt = 0,
}: {
  card?: string | null | "back";
  size?: CardSize;
  tilt?: number;
}) {
  const d = DIMS[size];
  const base: React.CSSProperties = {
    width: d.w,
    height: d.h,
    borderRadius: d.r,
    flex: "0 0 auto",
    position: "relative",
    transform: tilt ? `rotate(${tilt}deg)` : undefined,
  };
  if (!card) return <div style={{ ...base, background: "var(--f-slot)", border: "1px dashed var(--f-slot-border)" }} />;
  if (card === "back")
    return <div style={{ ...base, background: "var(--f-back)", border: "1px solid var(--f-back-border)" }} />;

  const rank = card[0] === "T" ? "10" : card[0];
  const red = card[1] === "h" || card[1] === "d";
  const color = red ? "var(--f-card-red)" : "var(--f-card-ink)";
  return (
    <div
      style={{
        ...base,
        background: "var(--f-card-face)",
        border: "var(--f-card-border)",
        boxShadow: size === "lg" ? "var(--f-hero-shadow)" : "var(--f-card-shadow)",
        animation: "fDeal .45s both",
      }}
    >
      <span style={{ position: "absolute", top: d.pad - 2, left: d.pad, fontFamily: "var(--f-num-font)", fontWeight: 700, fontSize: d.rank, color }}>
        {rank}
      </span>
      <span style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: d.suit, color }}>
        {SUIT[card[1]!]}
      </span>
    </div>
  );
}

// ---------------- seat pods ----------------

export function SeatPod({ s }: { s: SeatView }) {
  const acting = s.isToAct;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 5, width: 66, opacity: s.status === "folded" ? 0.36 : 1 }}>
      <div style={{ position: "relative", display: "flex", gap: 3 }}>
        {s.hasCards ? (
          s.holeCards ? (
            <>
              <PlayingCard card={s.holeCards[0]} size="sm" />
              <PlayingCard card={s.holeCards[1]} size="sm" />
            </>
          ) : (
            <>
              <PlayingCard card="back" size="sm" />
              <PlayingCard card="back" size="sm" />
            </>
          )
        ) : (
          <div style={{ width: 63, height: 42 }} />
        )}
        {s.isButton && (
          <span style={{ position: "absolute", right: -7, bottom: -6, width: 17, height: 17, borderRadius: 99, background: "var(--f-chip)", color: "var(--f-chip-ink)", fontSize: 9, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center" }}>
            D
          </span>
        )}
      </div>
      <div style={{ fontSize: 11, fontWeight: 600, color: acting ? "var(--f-accent)" : "var(--f-robby-name)", maxWidth: 72, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {s.name}
      </div>
      <div
        style={{
          fontSize: 11,
          fontFamily: "var(--f-num-font)",
          color: acting ? "var(--f-accent)" : "var(--f-ink)",
          border: acting ? "1px solid var(--f-accent)" : "1px solid var(--f-surface-border)",
          borderRadius: 99,
          padding: "1px 9px",
          animation: acting ? "fPulse 1.6s ease-in-out infinite" : undefined,
        }}
      >
        {s.stack.toLocaleString()}
      </div>
      {s.committedThisRound > 0 && (
        <div style={{ fontSize: 10, fontWeight: 700, color: "var(--f-chip-ink)", background: "var(--f-chip)", borderRadius: 99, padding: "1px 7px" }}>
          {s.committedThisRound.toLocaleString()}
        </div>
      )}
    </div>
  );
}

// ---------------- board + pot ----------------

export function Board({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  const slots = [0, 1, 2, 3, 4].map((i) => view.board[i] ?? null);
  const pot = (
    <div style={{ fontSize: desktop ? 14 : 12, letterSpacing: 1.4, color: "var(--f-faint)", fontWeight: 600 }}>
      {desktop && "TOTAL POT "}
      {!desktop && "POT "}&nbsp;<span style={{ color: "var(--f-pot-num)", fontFamily: "var(--f-num-font)" }}>{view.pot.toLocaleString()}</span>
    </div>
  );
  const cards = (
    <div style={{ display: "flex", gap: desktop ? 9 : 7 }}>
      {slots.map((c, i) => (
        <PlayingCard key={i} card={c} size={desktop ? "lg" : "md"} />
      ))}
    </div>
  );
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: desktop ? 14 : 12 }}>
      {desktop ? (
        <>
          {pot}
          {cards}
        </>
      ) : (
        <>
          {cards}
          {pot}
        </>
      )}
    </div>
  );
}

// ---------------- oval table ----------------

/** Spread k opponents across the top arc of the ellipse (hero owns the bottom). */
function arcPos(i: number, k: number, desktop: boolean): React.CSSProperties {
  const cx = 50;
  const cy = desktop ? 50 : 43;
  const rx = desktop ? 42 : 52;
  const ry = desktop ? 44 : 46;
  const a = ((130 + ((i + 1) / (k + 1)) * 280) * Math.PI) / 180;
  return { left: `${cx + rx * Math.cos(a)}%`, top: `${cy + ry * Math.sin(a)}%`, transform: "translate(-50%,-50%)" };
}

function Felt({ desktop }: { desktop: boolean }) {
  const inset: React.CSSProperties = desktop
    ? { top: "9%", left: "12%", right: "12%", bottom: "9%" }
    : { top: "-7%", left: "-7%", right: "-7%", bottom: "-6%" };
  const radius = desktop ? 9999 : "50%"; // stadium/racetrack on desktop, ellipse on mobile
  return (
    <div style={{ position: "absolute", ...inset, borderRadius: radius, background: "var(--f-felt-bg)", border: desktop ? "2px solid var(--f-felt-border)" : "1px solid var(--f-felt-border)", boxShadow: desktop ? "inset 0 14px 70px rgba(0,0,0,.32), 0 30px 70px -24px rgba(0,0,0,.4)" : "inset 0 10px 46px rgba(0,0,0,.34)", zIndex: 0, pointerEvents: "none" }}>
      <div style={{ position: "absolute", inset: desktop ? 20 : 16, borderRadius: radius, border: "1px solid var(--f-felt-inner)" }} />
      <div style={{ position: "absolute", top: desktop ? "62%" : "33%", left: 0, right: 0, textAlign: "center", fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", fontSize: desktop ? 44 : 34, fontWeight: 700, letterSpacing: 1, color: "var(--f-felt-logo)" }}>
        Felt
      </div>
    </div>
  );
}

export function OvalTable({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  const heroSeat = view.youSeat ?? 0;
  const opponents = view.seats
    .filter((s) => s.seatNo !== view.youSeat)
    .sort((a, b) => ((a.seatNo - heroSeat + 9) % 9) - ((b.seatNo - heroSeat + 9) % 9));
  const hero = view.seats.find((s) => s.seatNo === view.youSeat) ?? null;

  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2 }}>
      <Felt desktop={desktop} />
      <div style={{ position: "absolute", inset: 0, zIndex: 1 }}>
        {opponents.length === 0 && (
          <div style={{ position: "absolute", top: desktop ? "18%" : "12%", left: 0, right: 0, textAlign: "center", fontSize: 12, color: "var(--f-faint)" }}>
            No one else here yet — share the table.
          </div>
        )}
        {opponents.map((s, i) => (
          <div key={s.seatNo} style={{ position: "absolute", ...arcPos(i, opponents.length, desktop) }}>
            <SeatPod s={s} />
          </div>
        ))}

        <div style={{ position: "absolute", top: desktop ? "40%" : "43%", left: "50%", transform: "translate(-50%,-50%)" }}>
          <Board view={view} desktop={desktop} />
        </div>

        {hero && (
          <div style={{ position: "absolute", bottom: desktop ? "3%" : 4, left: "50%", transform: "translateX(-50%)", display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
            <div style={{ display: "flex", gap: 10 }}>
              <PlayingCard card={hero.holeCards?.[0] ?? (hero.hasCards ? "back" : null)} size="lg" tilt={-4} />
              <PlayingCard card={hero.holeCards?.[1] ?? (hero.hasCards ? "back" : null)} size="lg" tilt={4} />
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                background: hero.isToAct ? "var(--f-acting-bg)" : "var(--f-surface)",
                border: hero.isToAct ? "var(--f-acting-border)" : "1px solid var(--f-surface-border)",
                borderRadius: 99,
                padding: "6px 15px",
                animation: hero.isToAct ? "fPulse 2s ease-in-out infinite" : undefined,
              }}
            >
              <span style={{ fontSize: 12, fontWeight: 600 }}>{hero.name}</span>
              <span style={{ fontSize: 13, fontWeight: 700, color: hero.isToAct ? "var(--f-accent)" : "var(--f-muted)", fontFamily: "var(--f-num-font)" }}>
                {hero.stack.toLocaleString()}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------- dock / controls ----------------

export function Dock({ view }: { view: TableView }) {
  const [raising, setRaising] = useState(false);
  const legal = view.legal;

  if (view.phase === "complete") {
    const winners = Object.entries(view.payouts ?? {});
    return (
      <DockWrap>
        <div style={{ textAlign: "center", fontSize: 14, color: "var(--f-muted)", marginBottom: 12 }}>
          {winners.length ? `Seat ${Number(winners[0]![0]) + 1} wins ${winners[0]![1].toLocaleString()}` : "Hand complete"}
        </div>
        {view.isHost && <PrimaryBtn label="Deal next hand" onClick={() => startHand()} />}
      </DockWrap>
    );
  }

  if (!legal) {
    return (
      <DockWrap>
        <div style={{ textAlign: "center", fontSize: 13, color: "var(--f-faint)", padding: "6px 0" }}>
          {view.phase === "playing" ? "Waiting for other players…" : "Waiting to start…"}
        </div>
        {view.phase === "waiting" && view.isHost && view.seats.length >= 2 && (
          <div style={{ marginTop: 8 }}>
            <PrimaryBtn label="Deal" onClick={() => startHand()} />
          </div>
        )}
      </DockWrap>
    );
  }

  if (raising) return <RaisePanel view={view} onClose={() => setRaising(false)} />;

  return (
    <DockWrap>
      <div style={{ display: "flex", gap: 10 }}>
        <SecondaryBtn label="Fold" onClick={() => act({ kind: "fold" })} />
        <SecondaryBtn label={legal.canCheck ? "Check" : `Call ${legal.callAmount.toLocaleString()}`} onClick={() => act(legal.canCheck ? { kind: "check" } : { kind: "call" })} />
        {legal.canRaise && <PrimaryBtn label={view.currentBet === 0 ? "Bet" : "Raise"} grow onClick={() => setRaising(true)} />}
      </div>
    </DockWrap>
  );
}

function RaisePanel({ view, onClose }: { view: TableView; onClose: () => void }) {
  const legal = view.legal!;
  const min = legal.minRaiseTo;
  const max = legal.maxRaiseTo;
  const [amt, setAmt] = useState(min);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const clamp = (v: number) => Math.max(min, Math.min(max, v));
  const fillPct = max > min ? ((amt - min) / (max - min)) * 100 : 0;

  const fromEvent = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pct = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    setAmt(clamp(Math.round((min + pct * (max - min)) / 20) * 20));
  };
  const dragging = useRef(false);

  return (
    <DockWrap>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
        <button onClick={onClose} style={{ background: "none", border: "none", color: "var(--f-muted)", fontSize: 13, cursor: "pointer" }}>
          ← back
        </button>
        <div style={{ fontSize: 22, fontWeight: 800, color: "var(--f-accent)", fontFamily: "var(--f-num-font)" }}>{amt.toLocaleString()}</div>
      </div>
      <div style={{ position: "relative", height: 60 }}>
        <div style={{ position: "absolute", top: 0, left: 3, fontSize: 11, color: "var(--f-faint)", fontWeight: 600 }}>Min</div>
        <div style={{ position: "absolute", top: 0, right: 3, fontSize: 11, color: "var(--f-faint)", fontWeight: 600 }}>All-in</div>
        <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 34, borderRadius: 13, background: "var(--f-slider-track)", border: "1px solid var(--f-surface-border)" }} />
        <div style={{ position: "absolute", left: 4, right: 4, bottom: 0, height: 34, borderRadius: 11, overflow: "hidden" }}>
          <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: `${fillPct}%`, background: "var(--f-slider-fill)", opacity: 0.5 }} />
        </div>
        <div
          ref={trackRef}
          style={{ position: "absolute", left: 16, right: 16, bottom: 0, height: 34, cursor: "pointer", touchAction: "none" }}
          onPointerDown={(e) => { dragging.current = true; e.currentTarget.setPointerCapture(e.pointerId); fromEvent(e.clientX); }}
          onPointerMove={(e) => dragging.current && fromEvent(e.clientX)}
          onPointerUp={(e) => { dragging.current = false; e.currentTarget.releasePointerCapture(e.pointerId); }}
        >
          <div style={{ position: "absolute", bottom: 42, left: `${fillPct}%`, transform: "translateX(-50%)", background: "var(--f-bubble-bg)", color: "var(--f-bubble-ink)", fontSize: 13, fontWeight: 700, fontFamily: "var(--f-num-font)", padding: "6px 11px", borderRadius: 10, whiteSpace: "nowrap", pointerEvents: "none" }}>
            {amt.toLocaleString()}
          </div>
          <div style={{ position: "absolute", bottom: 4, left: `${fillPct}%`, transform: "translateX(-50%)", width: 28, height: 26, borderRadius: 9, background: "var(--f-thumb)", boxShadow: "0 2px 8px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.4)", pointerEvents: "none" }} />
        </div>
      </div>
      <div style={{ display: "flex", gap: 7, marginTop: 12 }}>
        <Chip label="Min" onClick={() => setAmt(min)} />
        <Chip label="½ Pot" onClick={() => setAmt(clamp(view.currentBet + Math.round(view.pot / 2)))} />
        <Chip label="Pot" onClick={() => setAmt(clamp(view.currentBet + view.pot))} />
        <Chip label="All-in" onClick={() => setAmt(max)} />
      </div>
      <div style={{ marginTop: 12 }}>
        <PrimaryBtn label={`${view.currentBet === 0 ? "Bet" : "Raise to"} ${amt.toLocaleString()}`} onClick={() => { act({ kind: "raise", to: amt }); onClose(); }} />
      </div>
    </DockWrap>
  );
}

// ---------------- seat picker ----------------

export function SeatPicker({ view, desktop = false }: { view: TableView; desktop?: boolean }) {
  const [buyIn, setBuyIn] = useState(100);
  const cx = 50;
  const cy = desktop ? 50 : 46;
  const rx = desktop ? 42 : 54;
  const ry = desktop ? 44 : 48;
  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, display: "flex", flexDirection: "column" }}>
      <div style={{ flex: 1, position: "relative" }}>
        <Felt desktop={desktop} />
        <div style={{ position: "absolute", inset: 0, zIndex: 1 }}>
          {[0, 1, 2, 3, 4, 5, 6, 7, 8].map((seatNo) => {
            const a = ((90 + seatNo * (360 / 9)) * Math.PI) / 180;
            const pos: React.CSSProperties = { position: "absolute", left: `${cx + rx * Math.cos(a)}%`, top: `${cy + ry * Math.sin(a)}%`, transform: "translate(-50%,-50%)" };
            const occ = view.seats.find((s) => s.seatNo === seatNo);
            if (occ) return <div key={seatNo} style={pos}><SeatPod s={occ} /></div>;
            return (
              <button key={seatNo} onClick={() => sit(seatNo, buyIn)} style={{ ...pos, background: "none", border: "none", cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
                <div style={{ width: 46, height: 46, borderRadius: 99, border: "1.5px dashed var(--f-slot-border)", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--f-muted)", fontSize: 22 }}>+</div>
                <div style={{ fontSize: 10, color: "var(--f-muted)", fontWeight: 600 }}>Seat {seatNo + 1}</div>
              </button>
            );
          })}
        </div>
      </div>
      <div style={{ padding: "16px 16px 26px", background: "var(--f-dock-fade)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ fontSize: 13, color: "var(--f-faint)" }}>Buy-in</span>
            <input value={buyIn} onChange={(e) => setBuyIn(Math.max(1, Number(e.target.value.replace(/[^0-9]/g, "")) || 0))} style={{ width: 90, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", borderRadius: 11, color: "var(--f-ink)", padding: "9px 11px", fontSize: 14, fontFamily: "var(--f-num-font)", outline: "none" }} />
          </div>
          <div style={{ fontSize: 12, color: "var(--f-muted)", fontWeight: 600 }}>Tap an open seat to join</div>
        </div>
      </div>
    </div>
  );
}

// ---------------- settings / theme picker ----------------

export function Settings({ current, onPick, onClose }: { current: ThemeId; onPick: (id: ThemeId) => void; onClose: () => void }) {
  const swatch = (id: ThemeId): React.CSSProperties => {
    if (id === "neon") return { background: "radial-gradient(120% 90% at 50% 0%,#0d1a22,#05060a)", border: "1px solid rgba(34,211,238,.3)" };
    if (id === "luxe") return { background: "radial-gradient(120% 90% at 50% 20%,#15543f,#061a12)", border: "1px solid rgba(212,175,55,.35)" };
    return { background: "#f3f3f0", border: "1px solid #e3e3de" };
  };
  return (
    <div style={{ flex: 1, position: "relative", zIndex: 2, padding: "8px 20px 24px", overflowY: "auto" }}>
      <div style={{ fontSize: 26, fontWeight: 700, letterSpacing: -0.5, margin: "6px 0 4px", fontFamily: "var(--f-brand-font)", fontStyle: "var(--f-brand-style)", color: "var(--f-brand-color)" }}>
        Settings
      </div>
      <div style={{ fontSize: 12, color: "var(--f-muted)", marginBottom: 20 }}>Table theme</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {(Object.keys(THEMES) as ThemeId[]).map((id) => (
          <button key={id} onClick={() => onPick(id)} style={{ display: "flex", alignItems: "center", gap: 14, padding: 12, borderRadius: 16, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", cursor: "pointer", textAlign: "left" }}>
            <div style={{ width: 64, height: 48, borderRadius: 10, flex: "none", ...swatch(id) }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: "var(--f-ink)" }}>{THEMES[id].label}</div>
              <div style={{ fontSize: 11, color: "var(--f-muted)" }}>{THEMES[id].sub}</div>
            </div>
            {current === id && (
              <div style={{ width: 22, height: 22, borderRadius: 99, background: "var(--f-accent)", color: "var(--f-accent-ink)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 800 }}>✓</div>
            )}
          </button>
        ))}
      </div>
      <div style={{ marginTop: 26 }}>
        <PrimaryBtn label="Back to table" onClick={onClose} />
      </div>
    </div>
  );
}

// ---------------- primitives ----------------

function DockWrap({ children }: { children: React.ReactNode }) {
  return (
    <div className="felt-dock" style={{ position: "relative", zIndex: 3, padding: "14px 16px 24px", background: "var(--f-dock-fade)" }}>
      {children}
    </div>
  );
}

export function PrimaryBtn({ label, onClick, grow }: { label: string; onClick: () => void; grow?: boolean }) {
  return (
    <button onClick={onClick} style={{ width: grow ? undefined : "100%", flex: grow ? 1.2 : undefined, padding: "14px 0", borderRadius: 14, background: "var(--f-primary)", color: "var(--f-primary-ink)", border: "none", fontSize: 15, fontWeight: 700, cursor: "pointer", boxShadow: "var(--f-primary-shadow)" }}>
      {label}
    </button>
  );
}

function SecondaryBtn({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button onClick={onClick} style={{ flex: 1, padding: "14px 0", borderRadius: 13, background: "var(--f-surface)", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
      {label}
    </button>
  );
}

function Chip({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button onClick={onClick} style={{ flex: 1, padding: "9px 0", borderRadius: 9, background: "transparent", border: "1px solid var(--f-surface-border)", color: "var(--f-ink)", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
      {label}
    </button>
  );
}
