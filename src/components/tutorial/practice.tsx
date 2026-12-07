import { useEffect, useRef, useState, type ReactNode } from 'react';
import { formatMoney, formatMultiplier } from '../../game/money';

/*
 * Practice scenes for the launch tutorial. They copy how the real game feels
 * (same buttons, same spring steering, same "only while you steer" collisions)
 * but run entirely on the device and never touch the server or the balance.
 */

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

// ── Bet slot ───────────────────────────────────────────────────────────────

const CHIPS = [5, 10, 20, 50];
const COUNTDOWN_S = 6;

/** A working copy of a bet slot: pick an amount, tap the bet button during the countdown. */
export function BetPractice({ currency, verb, onPlaced }: { currency: string; verb: string; onPlaced: () => void }) {
  const [amount, setAmount] = useState(10);
  const [slot, setSlot] = useState(0);
  const [placed, setPlaced] = useState(false);
  const [left, setLeft] = useState(COUNTDOWN_S);
  const placedRef = useRef(placed);
  placedRef.current = placed;

  // A countdown that loops; at zero the round "launches" and a placed bet is in.
  useEffect(() => {
    const t = window.setInterval(() => {
      setLeft((s) => {
        if (s > 0) return s - 1;
        if (placedRef.current) setPlaced(false);
        return COUNTDOWN_S;
      });
    }, 1000);
    return () => window.clearInterval(t);
  }, []);

  const step = (dir: 1 | -1) => {
    const i = CHIPS.indexOf(amount);
    setAmount(CHIPS[Math.max(0, Math.min(CHIPS.length - 1, (i < 0 ? 1 : i) + dir))]);
  };

  return (
    <div className="tp-bet">
      <div className={`tp-countdown ${left === 0 ? 'go' : ''}`}>
        {left === 0 ? (placed ? 'Launched — your bet is in!' : 'Launched!') : `Next round in ${left}s`}
      </div>
      <div className="tp-tabs">
        {[0, 1].map((i) => (
          <button key={i} className={slot === i ? 'on' : ''} onClick={() => setSlot(i)}>
            BET {i + 1}
          </button>
        ))}
      </div>
      <div className={`bet-slot ${placed ? 'riding' : ''}`}>
        <div className="bet-slot-controls">
          <div className="bet-slot-row">
            <button className="step-btn" disabled={placed} onClick={() => step(-1)} aria-label="Decrease bet">
              −
            </button>
            <div className="bet-amount">{formatMoney(amount, currency)}</div>
            <button className="step-btn" disabled={placed} onClick={() => step(1)} aria-label="Increase bet">
              +
            </button>
          </div>
          <div className="chip-row quick">
            {CHIPS.map((v) => (
              <button key={v} className={`amt-chip ${amount === v ? 'on' : ''}`} disabled={placed} onClick={() => setAmount(v)}>
                {v}
              </button>
            ))}
          </div>
        </div>
        <div className="bet-slot-action">
          {placed ? (
            <button className="main-btn placed" disabled>
              <span className="main-btn-title">PLACED ✓</span>
              <span className="main-btn-meta">waiting for launch</span>
            </button>
          ) : (
            <button
              className={`main-btn feed ${left === 0 ? 'next' : 'tp-pulse'}`}
              onClick={() => {
                if (left === 0) return;
                setPlaced(true);
                onPlaced();
              }}
            >
              <span className="main-btn-title">{verb}</span>
              <span className="main-btn-amount">{formatMoney(amount, currency)}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Steering pond ──────────────────────────────────────────────────────────

export interface PondItem {
  node: ReactNode;
  /** Sprite box width in px; the hit radius is a third of it. */
  size: number;
  /** Payout boost for eating it, as a fraction (0.001 = +0.1%). */
  boost?: number;
}

interface Mover {
  x: number;
  y: number;
  baseY: number;
  vx: number;
  phase: number;
  alive: boolean;
  respawnAt: number;
}

const FOLLOW = 7.5; // spring stiffness, same as the arena
const TOUCH_LIFT = 34; // keep the sprite above the finger
const STEER_GOAL_PX = 260; // how far the player has to steer for the "steer" task

const boostText = (b: number) => `+${(b * 100).toFixed(1)}%`;

/**
 * A small arena with the player's sprite following the pointer. Food and
 * hazards swim across it; like the real game, they only collide while the
 * player is steering. Until the player touches it, a ghost hand shows how.
 */
export function PracticePond({
  player,
  playerWidth,
  hitRadius,
  heading,
  food = [],
  hazard,
  hazards = 0,
  hazardText,
  maxBoost = 0.005,
  hint,
  backdrop,
  onSteer,
  onEat,
  onHazard,
}: {
  player: ReactNode;
  playerWidth: number;
  hitRadius: number;
  /** 'side': flips to face where it swims (fish). 'up': stays nose-up and banks (ships). */
  heading: 'side' | 'up';
  food?: PondItem[];
  hazard?: PondItem;
  hazards?: number;
  hazardText?: string;
  maxBoost?: number;
  hint: string;
  backdrop?: ReactNode;
  onSteer?: () => void;
  /** Called with how many have been eaten since the last hazard hit. */
  onEat?: (streak: number) => void;
  onHazard?: () => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const handRef = useRef<HTMLDivElement>(null);
  const foodRefs = useRef<(HTMLDivElement | null)[]>([]);
  const hazardRefs = useRef<(HTMLDivElement | null)[]>([]);
  const [touched, setTouched] = useState(false);
  const [dead, setDead] = useState(false);
  const [boost, setBoost] = useState(0);
  const [pops, setPops] = useState<{ id: number; x: number; y: number; text?: string }[]>([]);
  const [banner, setBanner] = useState<string | null>(null);

  const cb = useRef({ onSteer, onEat, onHazard });
  cb.current = { onSteer, onEat, onHazard };

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let w = stage.clientWidth;
    let h = stage.clientHeight;
    const ro = new ResizeObserver(() => {
      w = stage.clientWidth;
      h = stage.clientHeight;
    });
    ro.observe(stage);

    const p = { x: w / 2, y: h / 2, vx: 0, vy: 0, face: 1, tilt: 0 };
    let target: { x: number; y: number } | null = null;
    let engaged = false;
    let steered = 0;
    let steerFired = false;
    let streak = 0;
    let total = 0;
    let deadUntil = 0;
    let popId = 0;
    const timers: number[] = [];

    const spawn = (i: number, n: number, speed: number, now: number): Mover => {
      const dir = i % 2 === 0 ? 1 : -1;
      const baseY = h * (0.22 + ((i * 0.37) % 0.6));
      return { x: w * ((i + 0.5) / n), y: baseY, baseY, vx: dir * speed, phase: i * 1.7, alive: true, respawnAt: now };
    };
    const now0 = performance.now();
    const foods = food.map((_, i) => spawn(i, food.length, 26 + i * 7, now0));
    const mines = Array.from({ length: hazards }, (_, i) => {
      const m = spawn(i + 1, hazards + 1, 18 + i * 6, now0);
      m.x = w * ((i + 1) / (hazards + 1));
      m.baseY = m.y = h * (i % 2 === 0 ? 0.32 : 0.7);
      return m;
    });

    const pop = (x: number, y: number, text?: string) => {
      const id = ++popId;
      setPops((ps) => [...ps.slice(-5), { id, x, y, text }]);
      timers.push(window.setTimeout(() => setPops((ps) => ps.filter((q) => q.id !== id)), 950));
    };

    const local = (e: PointerEvent) => {
      const r = stage.getBoundingClientRect();
      const lift = e.pointerType === 'touch' ? TOUCH_LIFT : 0;
      return {
        x: Math.max(12, Math.min(w - 12, e.clientX - r.left)),
        y: Math.max(12, Math.min(h - 12, e.clientY - r.top - lift)),
      };
    };
    const aim = (e: PointerEvent) => {
      if (e.pointerType === 'touch' && e.buttons === 0 && e.type !== 'pointerdown') return;
      const next = local(e);
      if (target && engaged) steered += Math.hypot(next.x - target.x, next.y - target.y);
      target = next;
      engaged = true;
      setTouched(true);
      if (!steerFired && steered > STEER_GOAL_PX) {
        steerFired = true;
        cb.current.onSteer?.();
      }
    };
    const down = (e: PointerEvent) => {
      if (e.pointerType === 'touch') stage.setPointerCapture?.(e.pointerId);
      aim(e);
    };
    const leave = () => {
      engaged = false;
    };
    const up = (e: PointerEvent) => {
      if (e.pointerType === 'touch') engaged = false;
    };
    stage.addEventListener('pointerdown', down);
    stage.addEventListener('pointermove', aim);
    stage.addEventListener('pointerleave', leave);
    stage.addEventListener('pointerup', up);
    stage.addEventListener('pointercancel', leave);

    const still = reducedMotion();
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const t = now / 1000;
      const alive = now >= deadUntil;

      // Where the sprite heads: the pointer while steering, else a lazy figure-of-eight (shown by the ghost hand).
      const ghost = { x: w / 2 + Math.sin(t * 0.9) * w * 0.3, y: h / 2 + Math.sin(t * 1.8) * h * 0.2 };
      const goal = engaged && target ? target : idleNear(target, w, h, t) ?? ghost;
      const dx = goal.x - p.x;
      const dy = goal.y - p.y;
      p.vx += (FOLLOW * FOLLOW * dx - 2 * FOLLOW * p.vx) * dt;
      p.vy += (FOLLOW * FOLLOW * dy - 2 * FOLLOW * p.vy) * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.vx > 25) p.face = 1;
      else if (p.vx < -25) p.face = -1;
      const pitch = (Math.atan2(p.vy, Math.max(Math.abs(p.vx), 160)) * 180) / Math.PI;
      p.tilt += (Math.max(-30, Math.min(30, pitch)) - p.tilt) * Math.min(1, dt * 8);

      const swim = (m: Mover, size: number) => {
        if (!m.alive) {
          if (now < m.respawnAt) return;
          m.alive = true;
          m.x = m.vx > 0 ? -size : w + size;
        }
        m.x += m.vx * dt * (still ? 0.4 : 1);
        m.y = m.baseY + Math.sin(t * 1.4 + m.phase) * 10;
        if (m.vx > 0 && m.x > w + size) m.x = -size;
        if (m.vx < 0 && m.x < -size) m.x = w + size;
      };
      foods.forEach((m, i) => swim(m, food[i].size));
      mines.forEach((m) => swim(m, hazard?.size ?? 40));

      // Collisions — only while the player is steering, exactly like the game.
      if (engaged && alive) {
        foods.forEach((m, i) => {
          if (!m.alive || Math.hypot(p.x - m.x, p.y - m.y) > hitRadius + food[i].size / 3) return;
          m.alive = false;
          m.respawnAt = now + 1300;
          streak += 1;
          const b = food[i].boost ?? 0;
          total = Math.min(maxBoost, total + b);
          setBoost(total);
          pop(m.x, m.y, b ? boostText(b) : undefined);
          cb.current.onEat?.(streak);
        });
        for (const m of mines) {
          if (!m.alive || Math.hypot(p.x - m.x, p.y - m.y) > hitRadius + (hazard?.size ?? 40) / 3) continue;
          m.alive = false;
          m.respawnAt = now + 2200;
          deadUntil = now + 1700;
          streak = 0;
          total = 0;
          setBoost(0);
          setDead(true);
          if (hazardText) setBanner(hazardText);
          pop(m.x, m.y);
          engaged = false;
          target = null;
          cb.current.onHazard?.();
          timers.push(
            window.setTimeout(() => {
              setDead(false);
              setBanner(null);
              p.x = w / 2;
              p.y = h / 2;
              p.vx = p.vy = 0;
            }, 1700),
          );
          break;
        }
      }

      if (playerRef.current) playerRef.current.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -50%)`;
      if (bodyRef.current) {
        bodyRef.current.style.transform =
          heading === 'side'
            ? `scaleX(${p.face}) rotate(${p.tilt.toFixed(1)}deg)`
            : `rotate(${Math.max(-22, Math.min(22, p.vx * 0.05)).toFixed(1)}deg)`;
      }
      if (handRef.current) handRef.current.style.transform = `translate(${ghost.x}px, ${ghost.y + 26}px)`;
      foods.forEach((m, i) => {
        const el = foodRefs.current[i];
        if (!el) return;
        el.style.opacity = m.alive ? '1' : '0';
        el.style.transform = `translate(${m.x}px, ${m.y}px) translate(-50%, -50%)${heading === 'side' && m.vx < 0 ? ' scaleX(-1)' : ''}`;
      });
      mines.forEach((m, i) => {
        const el = hazardRefs.current[i];
        if (!el) return;
        el.style.opacity = m.alive ? '1' : '0';
        el.style.transform = `translate(${m.x}px, ${m.y}px) translate(-50%, -50%)`;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      timers.forEach((id) => window.clearTimeout(id));
      stage.removeEventListener('pointerdown', down);
      stage.removeEventListener('pointermove', aim);
      stage.removeEventListener('pointerleave', leave);
      stage.removeEventListener('pointerup', up);
      stage.removeEventListener('pointercancel', leave);
    };
    // The scene is built once per step; the props are fixed for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div ref={stageRef} className="tp-pond">
      {backdrop}
      {food.map((f, i) => (
        <div key={`f${i}`} ref={(el) => (foodRefs.current[i] = el)} className="tp-mover tp-food" style={{ width: f.size }}>
          {f.node}
        </div>
      ))}
      {Array.from({ length: hazards }, (_, i) => (
        <div key={`h${i}`} ref={(el) => (hazardRefs.current[i] = el)} className="tp-mover tp-hazard" style={{ width: hazard?.size }}>
          {hazard?.node}
        </div>
      ))}
      <div ref={playerRef} className={`tp-mover tp-player ${dead ? 'gone' : ''}`} style={{ width: playerWidth }}>
        <div ref={bodyRef} className="tp-player-body">
          {player}
        </div>
      </div>
      {pops.map((q) =>
        q.text ? (
          <span key={q.id} className="floatie" style={{ left: q.x, top: q.y }}>
            {q.text}
          </span>
        ) : (
          <span key={q.id} className="boom" style={{ left: q.x, top: q.y }} />
        ),
      )}
      {food.some((f) => f.boost) && (
        <span className={`tp-boost ${boost > 0 ? 'on' : ''}`}>
          ⚡ Boost {boostText(boost)} <small>max {boostText(maxBoost)}</small>
        </span>
      )}
      {banner && <div className="tp-banner bad">{banner}</div>}
      {!touched && (
        <>
          <div ref={handRef} className="tp-hand" aria-hidden>
            👆
          </div>
          <div className="tp-hint">{hint}</div>
        </>
      )}
    </div>
  );
}

/** After the player lets go, the sprite idles where they left it instead of snapping back to the ghost path. */
function idleNear(target: { x: number; y: number } | null, w: number, h: number, t: number) {
  if (!target) return null;
  return {
    x: Math.max(20, Math.min(w - 20, target.x + Math.sin(t * 0.8) * 14)),
    y: Math.max(20, Math.min(h - 20, target.y + Math.sin(t * 1.6) * 6)),
  };
}

// ── Mini round ─────────────────────────────────────────────────────────────

/** Crash points the practice rounds cycle through — some early, some late, like real rounds. */
const PRACTICE_CRASHES = [3.4, 1.62, 4.85, 2.2, 1.18, 6.3, 2.75];
const PRACTICE_RATE = 0.3; // multiplier = e^(rate·t): ×2 at ~2.3 s, ×3 at ~3.7 s
const WAIT_MS = 1600;
const AFTER_MS = 2300;
const BET = 10;

type RoundPhase = 'wait' | 'fly' | 'crash';

/**
 * A practice round: the multiplier climbs, the player taps cash out, and
 * every so often the round crashes first. Wins only count as practice.
 */
export function CrashPractice({
  currency,
  verb,
  sprite,
  crashFx,
  lostText,
  backdrop,
  onWin,
}: {
  currency: string;
  /** The bet button's word: FEED, LAUNCH, DIVE. */
  verb: string;
  /** The player's sprite for the current multiplier. */
  sprite: (multiplier: number) => ReactNode;
  /** What happens on screen at the crash (a predator lunging, an explosion). */
  crashFx: ReactNode;
  /** Short word for a lost bet: EATEN, DESTROYED. */
  lostText: string;
  backdrop?: ReactNode;
  onWin: () => void;
}) {
  const [phase, setPhase] = useState<RoundPhase>('wait');
  const [m, setM] = useState(1);
  const [round, setRound] = useState(0);
  const [cashedAt, setCashedAt] = useState<number | null>(null);
  const crashAt = PRACTICE_CRASHES[round % PRACTICE_CRASHES.length];
  const live = useRef({ phase, m, cashedAt });
  live.current = { phase, m, cashedAt };

  useEffect(() => {
    let raf = 0;
    let timer = 0;
    setPhase('wait');
    setM(1);
    setCashedAt(null);
    timer = window.setTimeout(() => {
      setPhase('fly');
      const start = performance.now();
      const tick = (now: number) => {
        const next = Math.exp((PRACTICE_RATE * (now - start)) / 1000);
        if (next >= crashAt) {
          setM(crashAt);
          setPhase('crash');
          timer = window.setTimeout(() => setRound((r) => r + 1), AFTER_MS);
          return;
        }
        setM(next);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }, WAIT_MS);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [round, crashAt]);

  const cashOut = () => {
    if (live.current.phase !== 'fly' || live.current.cashedAt != null) return;
    setCashedAt(live.current.m);
    onWin();
  };

  const shown = phase === 'wait' ? 1 : m;
  const scale = Math.min(1.5, 0.75 + 0.3 * Math.log2(Math.max(1, shown)));

  return (
    <div className={`tp-round ${phase}`}>
      {backdrop}
      <div className="tp-round-mult" data-phase={phase}>
        {phase === 'wait' ? 'Next round…' : formatMultiplier(shown)}
      </div>
      {phase !== 'crash' || cashedAt != null ? (
        <div className="tp-round-sprite" style={{ transform: `scale(${scale})` }}>
          {sprite(shown)}
        </div>
      ) : null}
      {phase === 'crash' && cashedAt == null && <div className="tp-round-fx">{crashFx}</div>}

      <div className="tp-round-foot">
        {cashedAt != null ? (
          <div className="tp-result win">
            You won {formatMoney(BET * cashedAt, currency)} at {formatMultiplier(cashedAt)}
            {phase === 'crash' && <small>The round crashed at {formatMultiplier(crashAt)} — you were already out.</small>}
          </div>
        ) : phase === 'crash' ? (
          <div className="tp-result lose">
            {lostText} at {formatMultiplier(crashAt)} — the {formatMoney(BET, currency)} bet is lost
          </div>
        ) : phase === 'fly' ? (
          <button className="main-btn cashout tp-cash" onClick={cashOut}>
            <span className="main-btn-title">CASH OUT</span>
            <span className="main-btn-amount">{formatMoney(BET * m, currency)}</span>
          </button>
        ) : (
          <button className="main-btn placed tp-cash" disabled>
            <span className="main-btn-title">
              {verb} {formatMoney(BET, currency)} ✓
            </span>
            <span className="main-btn-meta">waiting for launch</span>
          </button>
        )}
      </div>
    </div>
  );
}

// ── Growth ladder ──────────────────────────────────────────────────────────

/** The sizes/classes the player grows through, with the multiplier each one starts at. */
export function TierLadder({ rows }: { rows: { node: ReactNode; name: string; multiplier: number; color: string }[] }) {
  return (
    <div className="tp-ladder">
      {rows.map((r, i) => (
        <div key={r.name} className="tp-rung" style={{ animationDelay: `${i * 0.12}s` }}>
          <div className="tp-rung-art">{r.node}</div>
          <span className="tp-rung-name">{r.name}</span>
          <div className="tp-rung-step" style={{ height: 26 + i * 16 }}>
            <span className="tp-rung-mult" style={{ color: r.color }}>
              {formatMultiplier(r.multiplier)}
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}
