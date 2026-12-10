/*
 * EGM WebSocket: the cabinet's own connection to the game. Used only for retail launches.
 *
 * Seven events, nothing else. Messages are flat JSON, { event, egmId, ...fields }. Amounts and balances are whole cents
 * on the wire; the game works in Rands.
 *
 *   event                 sent by                         fields
 *   session_initialized   cabinet, on every connection    egmId, balance, currency
 *   get_balance           game asks, cabinet answers      requestId  →  requestId, balance
 *   debit                 cabinet                         requestId or transactionId, roundId, amount, balance, accepted
 *   credit                cabinet                         requestId or transactionId, roundId, amount, balance, accepted
 *   bill_inserted         cabinet                         transactionId, amount, balance
 *   aft_transfer          cabinet                         transactionId, amount, balance
 *   aft_cashout           cabinet                         transactionId, amount, balance
 *
 * Every cabinet message carries `balance`: the meter after the event. The game shows it as it is and never adds or
 * subtracts, so a message that arrives twice, or a note the cabinet also reported to our API, can't be counted twice.
 * A message without a balance makes the game ask for one (get_balance). The game also asks on every new connection.
 *
 * debit and credit: the meter is only reachable through this socket, so the API's wallet (RGS:Provider = Cabinet) asks the
 * game over SignalR ("Cabinet") and the game asks the cabinet here (ask()), then hands the cabinet's answer back. A bet
 * counts only once its debit is accepted. Every debit gets exactly one credit: the win, 0 for a lost bet, or the stake
 * as a refund. requestId is the API's wallet reference, so a resend carries the same id and moves no money twice.
 * roundId is the bet id (two bets can share a round).
 *
 * Lenient on input: event names ignore case, `_` and `-` (BILL_INSERTED, bill-insert and session_initialize all work);
 * a Roulette-style { event, egmId, payload: {...} } envelope is read too; `availableCredits` is accepted for `balance`.
 *
 * Start-up: nothing is sent on a connection until session_initialized has arrived on it. Anything else the cabinet
 * sends first (notes, AFT and cashouts missed while disconnected) is held, then handled in order once it has.
 *
 * Which machine: the EGM id comes from session_initialized and is handed to the API session (api/auth). A later message
 * naming a different EGM is ignored, so a misconfigured cabinet can't show another machine's credits.
 *
 * The socket reconnects forever: 1 s, 2 s, 4 s … up to every 30 s, and at once when the browser comes back online. A
 * handshake that hangs is closed after 10 s and retried. While it is down no bet can be taken (its debit can't reach
 * the meter); wins and refunds owed meanwhile wait in the API and are sent again once it is back.
 */

export type EgmEvent =
  | 'session_initialized'
  | 'get_balance'
  | 'debit'
  | 'credit'
  | 'bill_inserted'
  | 'aft_transfer'
  | 'aft_cashout';

export interface EgmMessage {
  event: EgmEvent;
  /** The meter after this event, in Rands. Null when the cabinet left it out; the game has asked for it (get_balance). */
  balance: number | null;
  /** The money that moved, in Rands. Null for session_initialized and get_balance. */
  amount: number | null;
  /** The cabinet sent this note / AFT / cashout before (it re-sends after a reconnect). Show it once. */
  repeat: boolean;
}

/** The cabinet's answer to a debit or credit the game asked for. */
export interface EgmAnswer {
  accepted: boolean;
  /** The meter after it, in cents (null when the cabinet left it out). */
  balanceCents: number | null;
  reason: string | null;
}

/** What the game asks the cabinet. Amount in cents. */
export interface EgmAsk {
  requestId: string;
  roundId: string;
  amount: number;
  /** Credits: how the bet ended (outcome, multiplier, crashMultiplier, stake, gameRoundId). */
  result?: unknown;
  /** Credits: the round's provably-fair data (algorithm, seedHash, clientSeed, nonce, serverSeed once crashed). */
  rng?: unknown;
}

export interface EgmSocket {
  stop: () => void;
  isOpen: () => boolean;
  /** Sends a debit or credit and resolves with the cabinet's answer; rejects when it can't be sent or none comes. */
  ask: (event: 'debit' | 'credit', fields: EgmAsk) => Promise<EgmAnswer>;
}

export interface EgmSocketOptions {
  url: string;
  /** The cabinet this game runs on, or null until session_initialized names it. */
  getEgmId: () => string | null;
  /** The EGM named the cabinet while getEgmId() was null. */
  onEgmId?: (egmId: string) => void;
  onMessage: (message: EgmMessage) => void;
  onStatus?: (connected: boolean) => void;
  /** Something to show on screen. A terminal has no console. */
  onProblem?: (text: string) => void;
}

/** A parsed message: the event, the message as sent and its fields with any payload envelope flattened. */
interface Incoming {
  event: EgmEvent;
  msg: Record<string, unknown>;
  p: Record<string, unknown>;
}

/** Every spelling we accept, with case, `_` and `-` removed. */
const EVENT_NAMES: Record<string, EgmEvent> = {
  sessioninitialized: 'session_initialized',
  sessioninitialize: 'session_initialized',
  getbalance: 'get_balance',
  debit: 'debit',
  credit: 'credit',
  billinserted: 'bill_inserted',
  billinsert: 'bill_inserted',
  afttransfer: 'aft_transfer',
  aftcashout: 'aft_cashout',
};
/** Money that reaches the meter without the game asking. The cabinet re-sends these after a reconnect. */
const METER_EVENTS = new Set<EgmEvent>(['bill_inserted', 'aft_transfer', 'aft_cashout']);

const CONNECT_TIMEOUT_MS = 10_000;
/** Shorter than the API's own wait (RGS:Cabinet:TimeoutSeconds, 8 s), so the API always gets an answer from the game. */
const ASK_TIMEOUT_MS = 6000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const BALANCE_ASK_GAP_MS = 2000;
const SESSION_WARN_MS = 10_000;
const LOG = '[EGM WS]';

/** The URL from VITE_WEBSOCKET_URL (the variable the Roulette FE uses). Set it to an empty value to turn the socket off. */
export const EGM_WS_URL: string = import.meta.env.VITE_WEBSOCKET_URL ?? 'ws://localhost:5000/ws/roulette';

/** Connects and keeps the socket connected until stop() is called. */
export function startEgmSocket(opts: EgmSocketOptions): EgmSocket {
  let ws: WebSocket | null = null;
  let stopped = false;
  let attempts = 0;
  let retryTimer: number | undefined;
  let connectTimer: number | undefined;
  let lastBalanceAsk = 0;
  let ready = false; // session_initialized has arrived on this connection
  let sessionTimer: number | undefined;
  const held: Incoming[] = []; // received before session_initialized
  const seen = new Set<string>(); // "event:transactionId" of meter events already shown
  const warnedEgmIds = new Set<string>();
  // debit / credit asks waiting for the cabinet's answer, by requestId
  const waiting = new Map<string, { resolve: (a: EgmAnswer) => void; reject: (e: Error) => void; timer: number }>();

  const failWaiting = (why: string) => {
    for (const [id, w] of waiting) {
      window.clearTimeout(w.timer);
      w.reject(new Error(why));
      waiting.delete(id);
    }
  };

  const connect = () => {
    if (stopped) return;
    window.clearTimeout(retryTimer);
    let socket: WebSocket;
    try {
      socket = new WebSocket(opts.url);
    } catch (err) {
      // A malformed URL never gets better, so don't retry it.
      console.error(LOG, `can't open ${opts.url}`, err);
      return;
    }
    ws = socket;

    // close() on a socket still connecting fires onclose, which schedules the next try.
    connectTimer = window.setTimeout(() => {
      if (socket.readyState === WebSocket.CONNECTING) {
        console.warn(LOG, `no answer from ${opts.url} after ${CONNECT_TIMEOUT_MS / 1000} s`);
        socket.close();
      }
    }, CONNECT_TIMEOUT_MS);

    socket.onopen = () => {
      window.clearTimeout(connectTimer);
      attempts = 0;
      console.info(LOG, 'connected to', opts.url);
      ready = false;
      sessionTimer = window.setTimeout(() => {
        const text = 'Still waiting for the machine to send session_initialized.';
        console.warn(LOG, text);
        opts.onProblem?.(text);
      }, SESSION_WARN_MS);
    };
    socket.onmessage = (e: MessageEvent) => handleRaw(e.data);
    socket.onerror = () => {
      /* onclose follows and schedules the retry */
    };
    socket.onclose = (e: CloseEvent) => {
      window.clearTimeout(connectTimer);
      if (ws !== socket) return;
      window.clearTimeout(sessionTimer);
      ready = false;
      ws = null;
      if (stopped) return;
      if (attempts === 0) console.warn(LOG, `disconnected (code ${e.code}${e.reason ? `, ${e.reason}` : ''})`);
      // An answer can't come on a new connection. The API resends credits itself; a debit is simply not taken.
      failWaiting('The connection to the machine dropped.');
      opts.onStatus?.(false);
      scheduleRetry();
    };
  };

  const scheduleRetry = () => {
    const delay = Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts, 5), RETRY_MAX_MS);
    attempts++;
    retryTimer = window.setTimeout(connect, delay);
  };

  // Don't wait out a 30 s back-off once the network is back.
  const onOnline = () => {
    if (!stopped && !ws) {
      attempts = 0;
      connect();
    }
  };

  // ── Outbound ────────────────────────────────────────────────────────────

  const send = (event: EgmEvent, fields: Record<string, unknown>) => {
    if (!ready || !ws || ws.readyState !== WebSocket.OPEN) return;
    const egmId = opts.getEgmId();
    ws.send(JSON.stringify({ event, ...(egmId ? { egmId } : {}), ...fields }));
  };

  const ask = (event: 'debit' | 'credit', fields: EgmAsk): Promise<EgmAnswer> =>
    new Promise<EgmAnswer>((resolve, reject) => {
      if (!ready || !ws || ws.readyState !== WebSocket.OPEN) {
        reject(new Error("The machine's credit meter isn't connected."));
        return;
      }
      // The same request again (the API resending a credit): the newest wait gets the answer.
      const old = waiting.get(fields.requestId);
      if (old) {
        window.clearTimeout(old.timer);
        old.reject(new Error('Sent again.'));
      }
      const timer = window.setTimeout(() => {
        waiting.delete(fields.requestId);
        console.warn(LOG, `no answer to ${event} ${fields.requestId} after ${ASK_TIMEOUT_MS / 1000} s`);
        reject(new Error("The machine's credit meter didn't answer."));
      }, ASK_TIMEOUT_MS);
      waiting.set(fields.requestId, { resolve, reject, timer });
      console.info(LOG, `${event} ${fields.requestId} (${fields.amount / 100})`);
      send(event, {
        requestId: fields.requestId,
        roundId: fields.roundId,
        amount: fields.amount,
        ...(fields.result != null ? { result: fields.result } : {}),
        ...(fields.rng != null ? { rng: fields.rng } : {}),
      });
    });

  /** get_balance, at most once every 2 s. */
  const askBalance = () => {
    if (!ready) return;
    const now = Date.now();
    if (now - lastBalanceAsk < BALANCE_ASK_GAP_MS) return;
    lastBalanceAsk = now;
    send('get_balance', { requestId: newId() });
  };

  // ── Inbound ─────────────────────────────────────────────────────────────

  const handleRaw = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      console.warn(LOG, 'ignored a message that is not JSON', raw);
      return;
    }
    if (!isRecord(msg)) return;
    const event = typeof msg.event === 'string' ? EVENT_NAMES[msg.event.toLowerCase().replace(/[_\-\s]/g, '')] : undefined;
    if (!event) {
      console.warn(LOG, 'ignored a message with an unknown event', msg.event);
      return;
    }
    const p = isRecord(msg.payload) ? { ...msg, ...msg.payload } : msg;
    const incoming: Incoming = { event, msg, p };
    if (ready) {
      deliver(incoming);
      return;
    }

    if (event !== 'session_initialized') {
      console.info(LOG, `holding ${event} until session_initialized`);
      held.push(incoming);
      if (held.length > 200) held.shift();
      return;
    }
    if (!isForThisEgm(event, msg.egmId, p.egmId)) return;
    if (!opts.getEgmId()) {
      console.warn(LOG, 'ignored session_initialized without an egmId');
      return;
    }
    ready = true;
    window.clearTimeout(sessionTimer);
    opts.onStatus?.(true);
    lastBalanceAsk = 0;
    held.splice(0).forEach(deliver);
    deliver(incoming); // last, so its balance is the one that stays on screen
    askBalance();
  };

  const deliver = ({ event, msg, p }: Incoming) => {
    if (!isForThisEgm(event, msg.egmId, p.egmId)) return;

    if (p.accepted === false || p.success === false)
      console.warn(LOG, `${event} refused by the EGM`, p.reason ?? p.error ?? p.message ?? '');

    const balance = centsToRands(p.balance ?? p.availableCredits);
    const amount = event === 'session_initialized' || event === 'get_balance' ? null : centsToRands(p.amount);

    let repeat = false;
    const txn = asId(p.transactionId) ?? asId(p.requestId);
    if (METER_EVENTS.has(event) && txn) {
      const key = `${event}:${txn}`;
      repeat = seen.has(key);
      if (!repeat) {
        seen.add(key);
        if (seen.size > 200) seen.delete(seen.values().next().value as string);
      }
    }

    console.info(LOG, event, balance == null ? '(no balance)' : `= ${balance}`, amount == null ? '' : `(${amount})`);

    // The answer to a debit or credit this game asked for.
    const requestId = asId(p.requestId);
    const w = (event === 'debit' || event === 'credit') && requestId ? waiting.get(requestId) : undefined;
    if (w && requestId) {
      window.clearTimeout(w.timer);
      waiting.delete(requestId);
      const cents = Number(p.balance ?? p.availableCredits);
      w.resolve({
        accepted: p.accepted !== false && p.success !== false,
        balanceCents: balance == null || !Number.isFinite(cents) ? null : Math.round(cents),
        reason: typeof (p.reason ?? p.error ?? p.message) === 'string' ? String(p.reason ?? p.error ?? p.message) : null,
      });
    }
    // An answer to get_balance without one would only ask again.
    if (balance == null && event !== 'get_balance') askBalance();
    try {
      opts.onMessage({ event, balance, amount, repeat });
    } catch (err) {
      console.error(LOG, 'message handler failed', err);
    }
  };

  const isForThisEgm = (event: string, ...ids: unknown[]): boolean => {
    const named = ids.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim());
    let ours = opts.getEgmId();
    if (!ours) {
      if (named.length === 0) return true; // nothing to check against yet
      // A plain-URL launch: the EGM's first message says which machine this is.
      ours = named[0];
      console.info(LOG, `this cabinet is EGM "${ours}" (from ${event})`);
      opts.onEgmId?.(ours);
    }
    for (const id of named) {
      if (id.toLowerCase() === ours.toLowerCase()) continue;
      if (!warnedEgmIds.has(id)) {
        warnedEgmIds.add(id);
        const text = `The EGM feed is for machine "${id}", but this game is playing as "${ours}". Its credits are not shown.`;
        console.error(LOG, text, `(${opts.url})`);
        opts.onProblem?.(text);
      }
      console.warn(LOG, `ignored ${event} for EGM "${id}"`);
      return false;
    }
    return true;
  };

  window.addEventListener('online', onOnline);
  connect();

  return {
    isOpen: () => ready && !!ws && ws.readyState === WebSocket.OPEN,
    ask,
    stop: () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      window.clearTimeout(connectTimer);
      window.clearTimeout(sessionTimer);
      ready = false;
      window.removeEventListener('online', onOnline);
      failWaiting('The game closed.');
      const socket = ws;
      ws = null;
      if (socket) {
        socket.onclose = null;
        socket.close(1000, 'Game closed');
      }
    },
  };
}

// ── Pairing with the API's balance pushes ───────────────────────────────────

export type MeterChange = 'bill' | 'aft' | 'cashout';
type Channel = 'api' | 'egm';

const PAIR_WINDOW_MS = 8000;

/**
 * The cabinet can report the same note both here and to our API (POST api/retail/terminal), which pushes the meter to
 * the game as a SignalR Balance message. Both carry the whole meter, so the balance is right either way, but the player
 * should see one "Credits added", not two.
 *
 * Each channel reports what it saw. When the other channel reported the same kind of change in the last 8 s, the
 * pairer returns true (it's the same change) and uses up that report. The caller then skips the toast. Notes are
 * paired with notes and AFT with AFT, so a cabinet that sends notes one way and AFT the other never pairs.
 */
export function createMeterPairer(): (channel: Channel, change: MeterChange) => boolean {
  const seen: Record<Channel, { change: MeterChange; at: number }[]> = { api: [], egm: [] };
  return (channel, change) => {
    const now = Date.now();
    seen.api = seen.api.filter((e) => now - e.at < PAIR_WINDOW_MS);
    seen.egm = seen.egm.filter((e) => now - e.at < PAIR_WINDOW_MS);
    const other = seen[channel === 'api' ? 'egm' : 'api'];
    const i = other.findIndex((e) => e.change === change);
    if (i >= 0) {
      other.splice(i, 1);
      return true;
    }
    seen[channel].push({ change, at: now });
    return false;
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** crypto.randomUUID needs https or localhost; a cabinet may load the game over plain http. */
function newId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** EGM amounts are cents (number or numeric string); null when missing, negative or not a number. */
function centsToRands(cents: unknown): number | null {
  const n = typeof cents === 'string' && cents.trim() !== '' ? Number(cents) : cents;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  return Math.round(n) / 100;
}
