import { useState } from "react";
import type { SeatView, TableView } from "@felt/protocol";
import { act, sit, startHand } from "./socket";

const GOLD = "#d4af37";
const TEAL = "#2dd4bf";

// ---------------- cards ----------------

const SUIT: Record<string, string> = { c: "♣", d: "♦", h: "♥", s: "♠" };

export function PlayingCard({
  card,
  size = "md",
}: {
  card?: string | null | "back";
  size?: "sm" | "md" | "lg";
}) {
  const d =
    size === "lg"
      ? { w: 60, h: 84, r: 12, rank: 30, suit: 17 }
      : size === "md"
        ? { w: 42, h: 60, r: 9, rank: 21, suit: 12 }
        : { w: 30, h: 42, r: 7, rank: 15, suit: 9 };

  const base: React.CSSProperties = {
    width: d.w,
    height: d.h,
    borderRadius: d.r,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    flex: "0 0 auto",
  };

  if (!card)
    return <div style={{ ...base, background: "#0c0c0c", border: "1px dashed #242424" }} />;
  if (card === "back")
    return (
      <div
        style={{
          ...base,
          background:
            "repeating-linear-gradient(-45deg,#1b1b1f 0 5px,#242430 5px 10px)",
          border: "1px solid #2c2c34",
        }}
      />
    );

  const rank = card[0] === "T" ? "10" : card[0];
  const suit = card[1]!;
  const red = suit === "h" || suit === "d";
  const color = red ? "#e23636" : "#111";
  return (
    <div style={{ ...base, background: "#fff" }}>
      <div style={{ fontSize: d.rank, fontWeight: 800, lineHeight: 1, color }}>{rank}</div>
      <div style={{ fontSize: d.suit, lineHeight: 1, marginTop: 2, color }}>{SUIT[suit]}</div>
    </div>
  );
}

// ---------------- seat pod ----------------

export function SeatPod({ s }: { s: SeatView }) {
  const dim = s.status === "folded" ? 0.4 : 1;
  const ring = s.isToAct ? GOLD : "rgba(255,255,255,.12)";
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, opacity: dim, minWidth: 62 }}>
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
          <div style={{ width: 30, height: 42 }} />
        )}
        {s.isButton && (
          <span style={{ position: "absolute", right: -8, bottom: -6, width: 16, height: 16, borderRadius: 999, background: "#fff", color: "#000", fontSize: 9, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center" }}>
            D
          </span>
        )}
      </div>
      <div style={{ fontSize: 11, fontWeight: 600, color: s.isToAct ? GOLD : "#f2f2f2", maxWidth: 70, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {s.name}
      </div>
      <div style={{ fontSize: 11, color: "#cfcfcf", border: `1px solid ${ring}`, borderRadius: 999, padding: "1px 8px" }}>
        {s.stack}
      </div>
      {s.committedThisRound > 0 && (
        <div style={{ fontSize: 10, fontWeight: 700, color: "#0a0a0a", background: GOLD, borderRadius: 999, padding: "1px 6px" }}>
          {s.committedThisRound}
        </div>
      )}
    </div>
  );
}

// ---------------- board + pot ----------------

export function Board({ view }: { view: TableView }) {
  const slots = [0, 1, 2, 3, 4].map((i) => view.board[i] ?? null);
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12, padding: "18px 0" }}>
      <div style={{ display: "flex", gap: 7 }}>
        {slots.map((c, i) => (
          <PlayingCard key={i} card={c} size="md" />
        ))}
      </div>
      <div style={{ fontSize: 13, color: "#9a9a9a", fontWeight: 600 }}>
        POT · <span style={{ color: "#f2f2f2" }}>{view.pot}</span>
      </div>
    </div>
  );
}

// ---------------- hero dock (actions) ----------------

export function Controls({ view }: { view: TableView }) {
  const [raising, setRaising] = useState(false);
  const legal = view.legal;

  if (view.phase === "complete") {
    const winners = Object.entries(view.payouts ?? {});
    return (
      <Dock>
        <div style={{ textAlign: "center", fontSize: 14, color: "#cfcfcf", paddingBottom: 10 }}>
          {winners.length ? `Seat ${winners[0]![0]} wins ${winners[0]![1]}` : "Hand complete"}
        </div>
        {view.isHost && <Btn label="Next hand" primary onClick={() => startHand()} />}
      </Dock>
    );
  }

  if (!legal) {
    return (
      <Dock>
        <div style={{ textAlign: "center", fontSize: 13, color: "#8a8a8a" }}>
          {view.phase === "playing" ? "Waiting for other players…" : "Waiting to start…"}
        </div>
        {view.phase === "waiting" && view.isHost && view.seats.length >= 2 && (
          <div style={{ marginTop: 10 }}>
            <Btn label="Deal" primary onClick={() => startHand()} />
          </div>
        )}
      </Dock>
    );
  }

  if (raising) return <RaisePanel view={view} onClose={() => setRaising(false)} />;

  const callLabel = legal.canCheck ? "Check" : `Call ${legal.callAmount}`;
  return (
    <Dock>
      <div style={{ display: "flex", gap: 10 }}>
        <Btn label="Fold" onClick={() => act({ kind: "fold" })} flex />
        <Btn
          label={callLabel}
          onClick={() => act(legal.canCheck ? { kind: "check" } : { kind: "call" })}
          flex
        />
        {legal.canRaise && (
          <Btn label={view.currentBet === 0 ? "Bet" : "Raise"} primary flex onClick={() => setRaising(true)} />
        )}
      </div>
    </Dock>
  );
}

function RaisePanel({ view, onClose }: { view: TableView; onClose: () => void }) {
  const legal = view.legal!;
  const min = legal.minRaiseTo;
  const max = legal.maxRaiseTo;
  const [amt, setAmt] = useState(min);
  const clamp = (v: number) => Math.max(min, Math.min(max, v));
  const quick = (to: number) => setAmt(clamp(to));

  return (
    <Dock>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
        <button onClick={onClose} style={{ ...linkBtn }}>
          ← back
        </button>
        <div style={{ fontSize: 20, fontWeight: 800, color: GOLD }}>{amt}</div>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        value={amt}
        onChange={(e) => setAmt(clamp(Number(e.target.value)))}
        style={{ width: "100%", accentColor: GOLD }}
      />
      <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
        <Chip label="Min" onClick={() => quick(min)} />
        <Chip label="½ Pot" onClick={() => quick(view.currentBet + Math.round(view.pot / 2))} />
        <Chip label="Pot" onClick={() => quick(view.currentBet + view.pot)} />
        <Chip label="All-in" onClick={() => quick(max)} />
      </div>
      <div style={{ marginTop: 12 }}>
        <Btn
          label={`${view.currentBet === 0 ? "Bet" : "Raise to"} ${amt}`}
          primary
          onClick={() => {
            act({ kind: "raise", to: amt });
            onClose();
          }}
        />
      </div>
    </Dock>
  );
}

// ---------------- seat picker ----------------

export function SeatPicker({ view }: { view: TableView }) {
  const [buyIn, setBuyIn] = useState(100);
  const taken = new Set(view.seats.map((s) => s.seatNo));
  const open = [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((n) => !taken.has(n));
  return (
    <Dock>
      <div style={{ fontSize: 14, color: "#cfcfcf", marginBottom: 10 }}>Take a seat</div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
        <span style={{ fontSize: 13, color: "#8a8a8a" }}>Buy-in</span>
        <input
          type="number"
          value={buyIn}
          min={1}
          onChange={(e) => setBuyIn(Math.max(1, Number(e.target.value)))}
          style={{ width: 90, background: "#0d0d0d", border: "1px solid #262626", borderRadius: 10, color: "#fff", padding: "8px 10px", fontSize: 14 }}
        />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 8 }}>
        {open.map((n) => (
          <button key={n} onClick={() => sit(n, buyIn)} style={{ ...pill, padding: "12px 0" }}>
            Seat {n + 1}
          </button>
        ))}
      </div>
    </Dock>
  );
}

// ---------------- small primitives ----------------

function Dock({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ position: "sticky", bottom: 0, padding: "14px 16px 22px", background: "linear-gradient(to top,#000 70%,transparent)" }}>
      {children}
    </div>
  );
}

const pill: React.CSSProperties = {
  background: "#141414",
  border: "1px solid #262626",
  borderRadius: 14,
  color: "#fff",
  fontSize: 15,
  fontWeight: 600,
  cursor: "pointer",
};
const linkBtn: React.CSSProperties = { background: "none", border: "none", color: "#8a8a8a", fontSize: 13, cursor: "pointer" };

function Btn({ label, onClick, primary, flex }: { label: string; onClick: () => void; primary?: boolean; flex?: boolean }) {
  return (
    <button
      onClick={onClick}
      style={{
        ...pill,
        flex: flex ? 1 : undefined,
        width: flex ? undefined : "100%",
        padding: "15px 0",
        background: primary ? GOLD : "#141414",
        color: primary ? "#0a0a0a" : "#fff",
        border: primary ? `1px solid ${GOLD}` : "1px solid #262626",
      }}
    >
      {label}
    </button>
  );
}

function Chip({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button onClick={onClick} style={{ ...pill, flex: 1, background: "transparent", fontSize: 12, padding: "8px 0" }}>
      {label}
    </button>
  );
}

export { TEAL, GOLD };
