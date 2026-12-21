import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { HubConnection } from '@microsoft/signalr';
import { createGameConnection } from '../api/signalr';
import { API_BASE } from '../api/base';
import { getToken } from '../api/auth';
import { connectionLost, isOnline, onRecovered, recover, startConnectionGuard } from '../net/connectionGuard';
import {
  createMeterPairer,
  EGM_WS_URL,
  startEgmSocket,
  type CabinetState,
  type EgmEvent,
  type EgmSocket,
  type MeterChange,
} from '../net/egmSocket';
import { getEgmId, isRetailLaunch, setEgmIdFromFeed } from '../api/auth';
import { getLimits } from '../api/rest';
import { multiplierToMs, msToMultiplier } from './multiplier';
import {
  phaseFromWire,
  type BetAddedDto,
  type BetCashedOutDto,
  type BetDto,
  type BetPlacedDto,
  type CashOutResultDto,
  type ConnectedAsDto,
  type HistoryEntryDto,
  type LimitsDto,
  type Phase,
  type PlayerBetHistoryEntryDto,
  type RoundCrashedDto,
  type RoundStartedDto,
  type RoundStateDto,
} from '../api/types';

export type ConnStatus = 'connecting' | 'online' | 'reconnecting' | 'offline';

export interface MyBet {
  betId: string;
  amount: number;
  autoCashOut: number | null;
  cashedOutAt: number | null;
  winAmount: number | null;
  lost: boolean;
  /** Multiplier boost earned by eating fish (server-confirmed). */
  boost: number;
  /** True after hitting a mine — the mine cashed the bet out at the multiplier it hit. */
  dead: boolean;
  /** A promo free bet: a win pays only what's above the stake. */
  free?: boolean;
  /** Retail: cashed out, and the cabinet is being asked to pay it. The API reports the cash-out once it has answered. */
  paying?: boolean;
}

export interface Toast {
  id: number;
  kind: 'error' | 'win' | 'info';
  text: string;
}

export interface GameState {
  conn: ConnStatus;
  me: ConnectedAsDto | null;
  balance: number;
  phase: Phase;
  roundId: string | null;
  /** performance.now() when the waiting countdown ends. */
  waitingEndsAt: number | null;
  /** performance.now() at which the multiplier was 1.00 — drives the local animation clock. */
  flyingAnchor: number | null;
  lastCrash: { multiplier: number; roundId: string } | null;
  bets: BetDto[];
  history: HistoryEntryDto[];
  myBets: (MyBet | null)[];
  /** The calling player's persisted bet history (past sessions included) — from GameHub.GetMyBets. */
  betHistory: PlayerBetHistoryEntryDto[];
  /** Most recent win amount — persists across rounds for the HUD "Win Amount" readout. */
  lastWin: number;
  limits: LimitsDto | null;
  fairness: { serverSeedHash: string; clientSeed: string; nonce: number; serverSeed?: string } | null;
  /** Snapshot of the previous round's revealed fairness data — `fairness` itself gets
   *  overwritten as soon as the next round starts, so this is the only place the last
   *  crash's revealed server seed survives long enough for the Provably Fair menu to show it. */
  lastRoundFairness: {
    serverSeed: string;
    serverSeedHash: string;
    clientSeed: string;
    nonce: number;
    crashMultiplier: number;
  } | null;
  toasts: Toast[];
  /** Retail: whether the cabinet has confirmed everything so far. While `held`, no new bet is placed (net/egmSocket). */
  cabinet: CabinetState;
  /** Goes up each time auto-play must stop on every bet slot (the machine refused a stake). */
  autoplayStops: number;
}

// When the game isn't launched through the platform (no ?token= or ?egmid=), start from a
// demo balance so the HUD isn't stuck at 0 if the API is unreachable. A real
// launch starts at 0 and waits for the server's ConnectedAs balance instead.
const DEMO_BALANCE = Number(import.meta.env.VITE_DEMO_BALANCE ?? 10000) || 10000;
const launchedWithToken = new URLSearchParams(window.location.search).has('token') || isRetailLaunch;

/**
 * On a cabinet the meter on the EGM's websocket is the only balance shown. The API (RGS:Provider = Cabinet) books
 * every bet and win through this game and the websocket, so its own balance figures are at best a copy, and on
 * connect, before the cabinet has answered anything, they are 0. They are ignored here.
 */
const METER_FROM_CABINET = isRetailLaunch && !!EGM_WS_URL;
const apiBalance = (state: GameState, value: number) => (METER_FROM_CABINET ? state.balance : value);

const initialState: GameState = {
  conn: 'connecting',
  me: null,
  balance: launchedWithToken ? 0 : DEMO_BALANCE,
  phase: 'waiting',
  roundId: null,
  waitingEndsAt: null,
  flyingAnchor: null,
  lastCrash: null,
  bets: [],
  history: [],
  myBets: [null, null],
  betHistory: [],
  lastWin: 0,
  limits: null,
  fairness: null,
  lastRoundFairness: null,
  toasts: [],
  cabinet: { held: METER_FROM_CABINET, tilt: null },
  autoplayStops: 0,
};

type Action =
  | { type: 'conn'; status: ConnStatus }
  | { type: 'connectedAs'; dto: ConnectedAsDto }
  | { type: 'roundState'; dto: RoundStateDto; at: number }
  | { type: 'roundStarted'; dto: RoundStartedDto; at: number }
  | { type: 'multiplier'; value: number; at: number }
  | { type: 'roundCrashed'; dto: RoundCrashedDto }
  | { type: 'betAdded'; dto: BetAddedDto }
  | { type: 'betPlaced'; dto: BetPlacedDto }
  | { type: 'betCashedOut'; dto: BetCashedOutDto }
  | { type: 'cashOutResult'; dto: CashOutResultDto }
  | { type: 'fishEaten'; slot: number; boost: number }
  | { type: 'playerDied'; slot: number }
  | { type: 'history'; entries: HistoryEntryDto[] }
  | { type: 'myBets'; entries: PlayerBetHistoryEntryDto[] }
  | { type: 'limits'; dto: LimitsDto }
  | { type: 'toast'; kind: Toast['kind']; text: string }
  | { type: 'dismissToast'; id: number }
  | { type: 'balance'; value: number }
  | { type: 'cabinet'; cabinet: CabinetState }
  | { type: 'stopAutoplay'; text: string }
  | { type: 'paying'; betId: string };

let toastId = 0;

/** A request from the API's Cabinet wallet: a debit or credit for this cabinet's meter. Amount in cents. */
interface CabinetRequestDto {
  op: 'debit' | 'credit';
  requestId: string;
  roundId: string;
  amount: number;
  /** Credits: how the bet ended. Passed to the cabinet as is. */
  result?: unknown;
  /** Credits: the round's provably-fair data. Passed to the cabinet as is. */
  rng?: unknown;
}

/** The answer sent back. delivered = false: it never reached the cabinet (the API resends credits; debits fail). */
interface CabinetReplyDto {
  delivered: boolean;
  accepted: boolean;
  balance: number | null;
  reason: string | null;
}

/** Cabinet WebSocket events that put money on or take it off the meter without the game asking. */
const METER_CHANGES: Partial<Record<EgmEvent, MeterChange>> = {
  bill_inserted: 'bill',
  aft_transfer: 'aft',
  aft_cashout: 'cashout',
};

function pushToast(toasts: Toast[], kind: Toast['kind'], text: string): Toast[] {
  return [...toasts.slice(-4), { id: ++toastId, kind, text }];
}

function updateMyBet(
  myBets: (MyBet | null)[],
  slot: number,
  update: (bet: MyBet) => MyBet,
): (MyBet | null)[] {
  const next = [...myBets];
  const existing = next[slot];
  if (existing) next[slot] = update(existing);
  return next;
}

function reducer(state: GameState, action: Action): GameState {
  switch (action.type) {
    case 'conn':
      return { ...state, conn: action.status };

    case 'connectedAs':
      return { ...state, me: action.dto, balance: apiBalance(state, action.dto.balance) };

    case 'roundState': {
      // Sent on (re)connect — resync everything from the server's snapshot.
      const phase = phaseFromWire(action.dto.phase);
      const flyingAnchor =
        phase === 'flying' && action.dto.elapsedFlyingMs != null
          ? action.at - action.dto.elapsedFlyingMs
          : null;
      const myBets: (MyBet | null)[] = [null, null];
      if (state.me) {
        for (const bet of action.dto.bets) {
          if (bet.playerId === state.me.playerId && bet.slotIndex >= 0 && bet.slotIndex <= 1) {
            myBets[bet.slotIndex] = {
              betId: bet.betId,
              amount: bet.amount,
              autoCashOut: bet.autoCashOutAt,
              cashedOutAt: bet.cashedOutAt,
              winAmount: bet.winAmount,
              lost: false,
              boost: 0,
              dead: false,
            };
          }
        }
      }
      return {
        ...state,
        phase,
        roundId: action.dto.roundId,
        flyingAnchor,
        waitingEndsAt: phase === 'waiting' ? state.waitingEndsAt : null,
        bets: action.dto.bets,
        myBets,
        fairness: {
          serverSeedHash: action.dto.serverSeedHash,
          clientSeed: action.dto.clientSeed,
          nonce: action.dto.nonce,
        },
      };
    }

    case 'roundStarted':
      return {
        ...state,
        phase: 'waiting',
        roundId: action.dto.roundId,
        waitingEndsAt: action.at + action.dto.waitingSeconds * 1000,
        flyingAnchor: null,
        bets: [],
        myBets: [null, null],
        fairness: {
          serverSeedHash: action.dto.serverSeedHash,
          clientSeed: action.dto.clientSeed,
          nonce: action.dto.nonce,
        },
      };

    case 'multiplier': {
      // Authoritative tick: (re-)anchor the local animation clock.
      const impliedAnchor = action.at - multiplierToMs(action.value);
      if (state.phase !== 'flying' || state.flyingAnchor == null) {
        return { ...state, phase: 'flying', waitingEndsAt: null, flyingAnchor: impliedAnchor };
      }
      // Only correct on real drift so the animation stays silky.
      const local = msToMultiplier(action.at - state.flyingAnchor);
      if (Math.abs(local - action.value) > 0.03) {
        return { ...state, flyingAnchor: impliedAnchor };
      }
      return state;
    }

    case 'roundCrashed': {
      const myBets = state.myBets.map((bet) =>
        bet && bet.cashedOutAt == null && !bet.paying ? { ...bet, lost: true } : bet,
      );
      return {
        ...state,
        phase: 'crashed',
        flyingAnchor: null,
        lastCrash: { multiplier: action.dto.crashMultiplier, roundId: action.dto.roundId },
        bets: action.dto.bets,
        history: action.dto.history,
        myBets,
        fairness: {
          serverSeedHash: action.dto.serverSeedHash,
          clientSeed: action.dto.clientSeed,
          nonce: action.dto.nonce,
          serverSeed: action.dto.serverSeed,
        },
        lastRoundFairness: {
          serverSeed: action.dto.serverSeed,
          serverSeedHash: action.dto.serverSeedHash,
          clientSeed: action.dto.clientSeed,
          nonce: action.dto.nonce,
          crashMultiplier: action.dto.crashMultiplier,
        },
      };
    }

    case 'betAdded': {
      if (state.bets.some((b) => b.betId === action.dto.betId)) return state;
      const bets = [
        ...state.bets,
        { ...action.dto, cashedOutAt: null, winAmount: null } as BetDto,
      ];
      let myBets = state.myBets;
      if (state.me && action.dto.playerId === state.me.playerId) {
        myBets = [...state.myBets];
        myBets[action.dto.slotIndex] = {
          betId: action.dto.betId,
          amount: action.dto.amount,
          autoCashOut: action.dto.autoCashOutAt,
          cashedOutAt: null,
          winAmount: null,
          lost: false,
          boost: 0,
          dead: false,
        };
      }
      return { ...state, bets, myBets };
    }

    case 'betPlaced':
      return {
        ...state,
        balance: apiBalance(state, action.dto.balance),
        myBets: action.dto.freeBet
          ? updateMyBet(state.myBets, action.dto.slot, (bet) => ({ ...bet, free: true }))
          : state.myBets,
      };

    case 'betCashedOut': {
      const bets = state.bets.map((b) =>
        b.playerId === action.dto.playerId && b.slotIndex === action.dto.slotIndex
          ? { ...b, cashedOutAt: action.dto.cashedOutAt, winAmount: action.dto.winAmount }
          : b,
      );
      let myBets = state.myBets;
      let lastWin = state.lastWin;
      if (state.me && action.dto.playerId === state.me.playerId) {
        myBets = updateMyBet(state.myBets, action.dto.slotIndex, (bet) => ({
          ...bet,
          cashedOutAt: action.dto.cashedOutAt,
          winAmount: action.dto.winAmount,
        }));
        lastWin = action.dto.winAmount;
      }
      return { ...state, bets, myBets, lastWin };
    }

    case 'cashOutResult':
      return {
        ...state,
        balance: apiBalance(state, action.dto.balance),
        lastWin: action.dto.winAmount,
        myBets: updateMyBet(state.myBets, action.dto.slot, (bet) => ({
          ...bet,
          winAmount: action.dto.winAmount,
          cashedOutAt: bet.cashedOutAt ?? bet.autoCashOut ?? null,
        })),
        toasts: pushToast(state.toasts, 'win', `Cashed out: +${action.dto.winAmount.toFixed(2)}`),
      };

    case 'fishEaten':
      return {
        ...state,
        myBets: updateMyBet(state.myBets, action.slot, (bet) => ({ ...bet, boost: action.boost })),
      };

    case 'playerDied':
      return {
        ...state,
        myBets: updateMyBet(state.myBets, action.slot, (bet) => ({ ...bet, dead: true })),
        toasts: pushToast(state.toasts, 'error', '💥 BOOM! Your fish hit a mine — cashed out.'),
      };

    case 'history':
      return { ...state, history: action.entries };

    case 'myBets':
      return { ...state, betHistory: action.entries };

    case 'limits':
      return { ...state, limits: action.dto };

    case 'toast':
      return { ...state, toasts: pushToast(state.toasts, action.kind, action.text) };

    case 'dismissToast':
      return { ...state, toasts: state.toasts.filter((t) => t.id !== action.id) };

    case 'balance':
      return { ...state, balance: action.value };

    case 'cabinet':
      return { ...state, cabinet: action.cabinet };

    case 'stopAutoplay':
      return { ...state, autoplayStops: state.autoplayStops + 1, toasts: pushToast(state.toasts, 'info', action.text) };

    case 'paying':
      return { ...state, myBets: state.myBets.map((b) => (b?.betId === action.betId ? { ...b, paying: true } : b)) };

    default:
      return state;
  }
}

export interface GameActions {
  placeBet: (amount: number, slot: number, autoCashOut: number | null) => void;
  /** Bets one of the player's promo free bets (the server picks it; its value is the stake). */
  placeFreeBet: (slot: number, autoCashOut: number | null) => void;
  cashOut: (slot: number) => void;
  eatFish: (slot: number, fishId: number) => void;
  bombHit: (slot: number, bombId: number) => void;
  refreshMyBets: () => void;
  dismissToast: (id: number) => void;
  /** For promo awards: a toast, and the balance after a promo payout. */
  notify: (kind: Toast['kind'], text: string) => void;
  setBalance: (value: number) => void;
  /** A bet slot's auto-play started or stopped. On a cabinet it is reported as autoplay_status (net/egmSocket). */
  setAutoplay: (slot: number, on: boolean) => void;
}

export function useGameState(): { state: GameState; actions: GameActions } {
  const [state, dispatch] = useReducer(reducer, initialState);
  const connRef = useRef<HubConnection | null>(null);
  // The same as state.cabinet.held, but up to date between renders.
  const cabinetHeld = useRef(METER_FROM_CABINET);
  const egmRef = useRef<EgmSocket | null>(null);
  // Whether auto-play is on, per bet slot (actions.setAutoplay).
  const autoplaySlots = useRef([false, false]);

  useEffect(() => {
    const conn = createGameConnection();
    connRef.current = conn;

    conn.on('ConnectedAs', (dto: ConnectedAsDto) => dispatch({ type: 'connectedAs', dto }));
    // On a cabinet, every bet of a round that is over needs its credit confirmed before the next bet (egm.roundOver).
    conn.on('RoundState', (dto: RoundStateDto) => {
      egm?.roundOver(dto.bets.filter((b) => b.cashedOutAt == null).map((b) => b.betId));
      dispatch({ type: 'roundState', dto, at: performance.now() });
    });
    conn.on('RoundStarted', (dto: RoundStartedDto) => {
      egm?.roundOver();
      dispatch({ type: 'roundStarted', dto, at: performance.now() });
    });
    conn.on('MultiplierUpdated', (value: number) =>
      dispatch({ type: 'multiplier', value, at: performance.now() }),
    );
    conn.on('RoundCrashed', (dto: RoundCrashedDto) => {
      egm?.roundOver();
      dispatch({ type: 'roundCrashed', dto });
    });
    conn.on('BetAdded', (dto: BetAddedDto) => dispatch({ type: 'betAdded', dto }));
    conn.on('BetPlaced', (dto: BetPlacedDto) => dispatch({ type: 'betPlaced', dto }));
    conn.on('BetError', (error: string) => dispatch({ type: 'toast', kind: 'error', text: error }));
    conn.on('BetCashedOut', (dto: BetCashedOutDto) => dispatch({ type: 'betCashedOut', dto }));
    conn.on('CashOutResult', (dto: CashOutResultDto) => dispatch({ type: 'cashOutResult', dto }));
    conn.on('CashOutError', (error: string) =>
      dispatch({ type: 'toast', kind: 'error', text: error }),
    );
    conn.on('History', (entries: HistoryEntryDto[]) => dispatch({ type: 'history', entries }));
    conn.on('MyBets', (entries: PlayerBetHistoryEntryDto[]) =>
      dispatch({ type: 'myBets', entries }),
    );
    conn.on('FishEaten', (dto: { slot: number; fishId: number; boost: number }) =>
      dispatch({ type: 'fishEaten', slot: dto.slot, boost: dto.boost }),
    );
    conn.on('PlayerDied', (dto: { slot: number }) =>
      dispatch({ type: 'playerDied', slot: dto.slot }),
    );
    // Retail cabinets: the meter changed — a note inserted, an AFT transfer, a cash-out at the
    // machine, or a bet / win the server settled. The server's balance is always the truth.
    // The same note can also arrive on the EGM WebSocket below; `pairMeter` keeps it from being counted or announced twice.
    const pairMeter = createMeterPairer();
    const meterToast = (change: MeterChange) =>
      dispatch({ type: 'toast', kind: 'info', text: change === 'cashout' ? 'Cashed out at the machine' : 'Credits added' });
    conn.on('Balance', (dto: { balance: number; reason?: string }) => {
      dispatch({ type: 'balance', value: dto.balance });
      const change: MeterChange | null =
        dto.reason === 'BillInserted' ? 'bill' : dto.reason === 'AftDeposit' ? 'aft' : dto.reason === 'Cashout' ? 'cashout' : null;
      if (change && !pairMeter('api', change)) meterToast(change);
    });

    // Retail cabinets: the cabinet's own WebSocket (net/egmSocket): session_initialized, get_balance, debit, credit,
    // bill_inserted, aft_transfer, aft_cashout. Every message carries the whole meter, which is shown as it is.
    // Opened without ?egmid=, the cabinet learns its EGM id here too, and the API session waits for it (api/auth).
    const egm =
      isRetailLaunch && EGM_WS_URL
        ? startEgmSocket({
            url: EGM_WS_URL,
            getEgmId,
            onEgmId: setEgmIdFromFeed,
            onProblem: (text) => dispatch({ type: 'toast', kind: 'error', text }),
            onState: (cabinet) => {
              cabinetHeld.current = cabinet.held;
              dispatch({ type: 'cabinet', cabinet });
            },
            onMessage: (msg) => {
              if (msg.balance != null) dispatch({ type: 'balance', value: msg.balance });
              const change = METER_CHANGES[msg.event];
              // A re-sent note, or one the API's Balance push already announced, gets no second toast.
              if (change && !msg.repeat && !pairMeter('egm', change)) meterToast(change);
            },
          })
        : null;
    egmRef.current = egm;
    egm?.setAutoplay(autoplaySlots.current.some(Boolean));

    // The API's Cabinet wallet: every stake, win, refund and lost bet (credit 0) for this cabinet comes here and goes
    // on to the EGM's websocket. The answer goes back to the API, which only takes the bet once the debit is accepted.
    conn.on('Cabinet', async (req: CabinetRequestDto): Promise<CabinetReplyDto> => {
      if (!egm) return { delivered: false, accepted: false, balance: null, reason: 'This game has no cabinet connection.' };
      if (req.op === 'credit' && req.amount > 0) dispatch({ type: 'paying', betId: req.roundId });
      try {
        const answer = await egm.ask(req.op, {
          requestId: req.requestId,
          roundId: req.roundId,
          amount: req.amount,
          result: req.result,
          rng: req.rng,
        });
        // A refused stake (not enough credits, most often) stops auto-play: it would only be refused again. The API's
        // BetError says why; the cabinet is told auto-play is off (autoplay_status).
        if (req.op === 'debit' && !answer.accepted && autoplaySlots.current.some(Boolean))
          dispatch({ type: 'stopAutoplay', text: 'Auto-play stopped.' });
        return { delivered: true, accepted: answer.accepted, balance: answer.balanceCents, reason: answer.reason };
      } catch (err) {
        return { delivered: false, accepted: false, balance: null, reason: err instanceof Error ? err.message : String(err) };
      }
    });

    // Set when this effect is torn down (unmount, or React StrictMode's dev
    // double-mount) — a connection we stopped on purpose must not report
    // "offline" over the one that replaced it.
    let disposed = false;

    // Connection-loss safety (net/connectionGuard): while the hub is down a "Connecting to server…" panel blocks
    // play; when it is back the server refunds the bets the drop left open (the hub also refunds them itself the
    // moment it loses the connection) and the game re-reads its state: Resync re-sends ConnectedAs + RoundState.
    let retry: number | undefined;
    const guardReady = startConnectionGuard({
      apiBase: API_BASE,
      getToken,
      isHubConnected: () => conn.state === 'Connected',
    });
    const unsubscribe = onRecovered(() =>
      Promise.all([conn.invoke('Resync'), conn.invoke('GetMyBets')]).then(() => undefined, () => undefined),
    );
    const loadAfterConnect = () => {
      dispatch({ type: 'conn', status: 'online' });
      return Promise.all([conn.invoke('GetHistory'), conn.invoke('GetMyBets')]);
    };
    const restart = () => {
      if (disposed) return;
      conn
        .start()
        .then(async () => {
          if (disposed) return;
          await recover();
          await loadAfterConnect();
        })
        .catch(() => {
          if (!disposed) retry = window.setTimeout(restart, 2000);
        });
    };

    conn.onreconnecting(() => {
      if (disposed) return;
      connectionLost();
      dispatch({ type: 'conn', status: 'reconnecting' });
    });
    conn.onreconnected(() => {
      if (disposed) return;
      dispatch({ type: 'conn', status: 'online' });
      void recover();
    });
    conn.onclose(() => {
      if (disposed) return;
      connectionLost();
      dispatch({ type: 'conn', status: 'offline' });
      retry = window.setTimeout(restart, 2000);
    });

    // A bet a previous session left open is refunded before the first RoundState shows it.
    void guardReady.then(() => {
      if (disposed) return;
      conn
        .start()
        .then(() => {
          if (disposed) return;
          return loadAfterConnect();
        })
        .catch((err: unknown) => {
          if (disposed) return;
          dispatch({ type: 'conn', status: 'offline' });
          dispatch({ type: 'toast', kind: 'error', text: `Connection failed: ${String(err)}` });
          connectionLost();
          retry = window.setTimeout(restart, 2000);
        });
    });

    getLimits()
      .then((dto: LimitsDto) => dispatch({ type: 'limits', dto }))
      .catch(() => {
        /* limits are cosmetic — defaults are fine */
      });

    return () => {
      disposed = true;
      window.clearTimeout(retry);
      unsubscribe();
      egmRef.current = null;
      egm?.stop();
      conn.stop().catch(() => undefined);
    };
  }, []);

  const invoke = useCallback((method: string, ...args: unknown[]) => {
    // The "Connecting to server…" panel is up: nothing is bet, cashed out or claimed (fish, mines) until it is back.
    if (!isOnline()) return;
    const conn = connRef.current;
    if (!conn || conn.state !== 'Connected') {
      dispatch({ type: 'toast', kind: 'error', text: 'Not connected to game server' });
      return;
    }
    conn.invoke(method, ...args).catch((err: unknown) => {
      dispatch({ type: 'toast', kind: 'error', text: String(err) });
    });
  }, []);

  // Retail: no new bet until the cabinet has confirmed the last one. Cashing out a bet that is riding stays possible.
  const invokeBet = useCallback(
    (method: string, ...args: unknown[]) => {
      if (cabinetHeld.current) {
        dispatch({ type: 'toast', kind: 'error', text: 'Waiting for the machine to confirm your last bet.' });
        return;
      }
      invoke(method, ...args);
    },
    [invoke],
  );

  const actions: GameActions = {
    placeBet: useCallback(
      (amount, slot, autoCashOut) => invokeBet('PlaceBet', amount, slot, autoCashOut),
      [invokeBet],
    ),
    placeFreeBet: useCallback((slot, autoCashOut) => invokeBet('PlaceFreeBet', slot, autoCashOut), [invokeBet]),
    cashOut: useCallback((slot) => invoke('CashOut', slot), [invoke]),
    eatFish: useCallback((slot, fishId) => invoke('EatFish', slot, fishId), [invoke]),
    bombHit: useCallback((slot, bombId) => invoke('BombHit', slot, bombId), [invoke]),
    refreshMyBets: useCallback(() => invoke('GetMyBets'), [invoke]),
    dismissToast: useCallback((id) => dispatch({ type: 'dismissToast', id }), []),
    notify: useCallback((kind, text) => dispatch({ type: 'toast', kind, text }), []),
    setBalance: useCallback((value) => dispatch({ type: 'balance', value }), []),
    setAutoplay: useCallback((slot, on) => {
      autoplaySlots.current[slot] = on;
      egmRef.current?.setAutoplay(autoplaySlots.current.some(Boolean));
    }, []),
  };

  return { state, actions };
}
