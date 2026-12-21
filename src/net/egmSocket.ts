/*
 * EGM WebSocket: the cabinet's own connection to the game. Used only for retail launches.
 * Follows GameOn's "Cabinet WebSocket Events", version 2 (14 December 2026).
 *
 * Messages are flat JSON, { event, egmId, ...fields }. Amounts and balances are whole cents
 * on the wire; the game works in Rands.
 *
 *   event                 sent by                         fields
 *   session_initialized   cabinet, on every connection    egmId, balance, currency
 *   get_balance           game asks, cabinet answers      requestId  →  requestId, balance
 *   debit                 game asks, cabinet answers      requestId, roundId, amount  →  the same + accepted, balance, reason
 *   credit                game asks, cabinet answers      requestId, roundId, amount  →  the same + accepted, balance, reason
 *   bill_inserted         cabinet                         transactionId, amount, balance
 *   aft_transfer          cabinet                         transactionId, amount, balance
 *   aft_cashout           cabinet                         transactionId, amount, balance
 *   cash_ack              game, for each of those three   transactionId
 *   ping                  cabinet                         anything  →  pong, with the same fields
 *   autoplay_status       game                            enabled
 *   autoplay_status_ack   cabinet, for autoplay_status    enabled (receipt only)
 *   error                 cabinet                         message, code (optional)
 *   error_cleared         cabinet                         -
 *
 * UI_DISCONNECTED goes from the cabinet websocket to the EGM, not to the game. If one arrives here it is ignored.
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
 * Unanswered credits: a credit is resent every 2 s, with the same requestId, until the cabinet answers it (accepted true or
 * false). The API's own call gives up sooner and asks again later; it then gets the answer that has come meanwhile.
 *
 * Betting stops while the cabinet owes an answer (onState → held): a credit it hasn't answered, a debit it never
 * answered, or a round that is over while its debit has had no credit. After 2 s without the answer, or while the
 * connection is down, it is a tilt: the game covers the screen until the cabinet answers (components/CabinetTilt). There is
 * no time limit on the round itself, because a crash round has no fixed length.
 *
 * cash_ack: sent for a bill_inserted, aft_transfer or aft_cashout once the game has recorded it: shown its balance and
 * toast, and kept its transactionId (in localStorage, per machine, so a reload doesn't forget it). A replay of one already
 * recorded is acknowledged again but not handled again. If handling fails, no cash_ack is sent: the cabinet replays the
 * event and the EGM stays in tilt until it is acknowledged. One that is for another machine isn't acknowledged.
 *
 * autoplay_status: { enabled } whenever auto-play starts or stops (enabled = auto-play is on for either bet slot), and
 * again after every session_initialized so the cabinet has the current state. The ack only confirms receipt. When
 * auto-play can't cover the next bet, or the cabinet refuses a debit, auto-play stops (components/BetSlot) and this
 * reports it. It never starts again by itself.
 *
 * error: the EGM is disconnected or the cabinet has a fault. It is a tilt at once, with the cabinet's own message on screen
 * for the attendant, until error_cleared or a session_initialized arrives. It answers no debit or credit, even when it
 * carries a requestId: the money may have moved, so those still wait for their own answer.
 *
 * Lenient on input: event names ignore case, `_` and `-` (BILL_INSERTED, bill-insert and session_initialize all work);
 * a Roulette-style { event, egmId, payload: {...} } envelope is read too; `availableCredits` is accepted for `balance`.
 *
 * Start-up and reconnects: session_initialized comes first on every connection, with the meter as it was before the cash
 * events the game hasn't acknowledged. Those are then replayed oldest first, each with its own balance, so the screen ends
 * on the last one. Nothing is sent on a connection until session_initialized has arrived on it, except pong. An error is
 * shown at once (the EGM may be off, so session_initialized isn't coming). A cash event that comes before
 * session_initialized anyway is held and handled straight after it. Then the game resends the credits it is still owed
 * an answer for and its autoplay status, and asks for the balance.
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

/** Whether the cabinet is keeping up. `held` stops new bets; `tilt` also covers the screen. */
export interface CabinetState {
  /** An answer is outstanding or the cabinet is disconnected: take no new bet. */
  held: boolean;
  /**
   * Held for too long, or the cabinet reported an error: tell the player. `since` is when it started (Date.now());
   * `detail` is for the attendant; `message` is the cabinet's own text (kind 'error' only).
   */
  tilt: { kind: 'offline' | 'answer' | 'error'; since: number; detail: string; message?: string } | null;
}

export interface EgmSocket {
  stop: () => void;
  isOpen: () => boolean;
  /** Sends a debit or credit and resolves with the cabinet's answer; rejects when it can't be sent or none comes. */
  ask: (event: 'debit' | 'credit', fields: EgmAsk) => Promise<EgmAnswer>;
  /** The round is over: every debit needs its credit now, except those of bets still riding (by roundId). */
  roundOver: (stillRiding?: string[]) => void;
  /** Auto-play is on (for either bet slot) or off. The cabinet is told when it changes (autoplay_status). */
  setAutoplay: (enabled: boolean) => void;
}

export interface EgmSocketOptions {
  url: string;
  /** The cabinet this game runs on, or null until session_initialized names it. */
  getEgmId: () => string | null;
  /** The EGM named the cabinet while getEgmId() was null. */
  onEgmId?: (egmId: string) => void;
  onMessage: (message: EgmMessage) => void;
  /** Called at the start and whenever it changes. */
  onState?: (state: CabinetState) => void;
  /** Something to show on screen. A terminal has no console. */
  onProblem?: (text: string) => void;
}

/** A debit or credit the cabinet hasn't answered. */
interface Ask {
  event: 'debit' | 'credit';
  fields: EgmAsk;
  since: number;
  resendTimer?: number;
  /** The API's call waiting for the answer. Null once that has given up; a credit is still resent. */
  waiter: { resolve: (a: EgmAnswer) => void; reject: (e: Error) => void; timer: number } | null;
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
/** Control messages that need nothing from the game (spelled as in EVENT_NAMES). */
const NOT_FOR_THE_GAME = new Set(['uidisconnected', 'pong', 'cashack', 'autoplaystatus']);
/** The transactionIds of the cash events recorded last, per machine, so a replay is never handled twice. */
const RECORDED_KEY = 'feedingfranzee:egm-cash:';
const RECORDED_MAX = 500;

const CONNECT_TIMEOUT_MS = 10_000;
/** Shorter than the API's own wait (RGS:Cabinet:TimeoutSeconds, 8 s), so the API always gets an answer from the game. */
const ASK_TIMEOUT_MS = 6000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const BALANCE_ASK_GAP_MS = 2000;
/** An unanswered credit is sent again this often. */
const RESEND_MS = 2000;
/** No answer, or no connection, for this long is a tilt. At start-up the cabinet gets longer (the splash is still up). */
const TILT_AFTER_MS = 2000;
const FIRST_CONNECT_MS = 10_000;
/** An error message longer than this is cut, so it can't push the rest off the screen. */
const ERROR_TEXT_MAX = 300;
const LOG = '[EGM WS]';

/** The URL from VITE_WEBSOCKET_URL (the variable the Roulette FE uses). Set it to an empty value to turn the socket off. */
export const EGM_WS_URL: string = import.meta.env.VITE_WEBSOCKET_URL ?? 'ws://localhost:5000/ws/crashgames';

/** Connects and keeps the socket connected until stop() is called. */
export function startEgmSocket(opts: EgmSocketOptions): EgmSocket {
  let ws: WebSocket | null = null;
  let stopped = false;
  let attempts = 0;
  let retryTimer: number | undefined;
  let connectTimer: number | undefined;
  let lastBalanceAsk = 0;
  let ready = false; // session_initialized has arrived on this connection
  let downSince = Date.now(); // when `ready` was last lost
  let everReady = false;
  let problem: string | null = null; // why session_initialized was not accepted
  let fault: { message: string; code: string | null; since: number } | null = null; // the cabinet's last error
  const early: Incoming[] = []; // received before session_initialized
  let recorded: { egmId: string; ids: string[]; set: Set<string> } | null = null; // see recordedIds()
  let autoplay = false; // auto-play is on (setAutoplay)
  const warnedEgmIds = new Set<string>();
  const asks = new Map<string, Ask>(); // by requestId
  const answered = new Map<string, EgmAnswer>(); // the last credits answered, by requestId
  // Debits the cabinet took, or may have taken, with no answered credit yet, by roundId.
  // The value is when the credit became due; null while the bet is still riding.
  const open = new Map<string, number | null>();
  let stateTimer: number | undefined;
  let lastState = '';

  const isOpen = () => ready && !!ws && ws.readyState === WebSocket.OPEN;

  // ── What the cabinet still owes us ──────────────────────────────────────

  /** Works out held / tilt, reports it when it changed, and looks again when something is due to become a tilt. */
  const refresh = () => {
    window.clearTimeout(stateTimer);
    if (stopped) return;
    const now = Date.now();
    const late: { since: number; detail: string }[] = [];
    let next = Infinity;
    const track = (since: number, detail: string) => {
      if (now - since >= TILT_AFTER_MS) late.push({ since, detail });
      else next = Math.min(next, since + TILT_AFTER_MS);
    };

    const owed = new Set<string>(); // bets that are over and not confirmed, by roundId
    for (const a of asks.values()) {
      track(a.since, `No answer to ${a.event} ${a.fields.requestId}`);
      if (a.event === 'credit') owed.add(a.fields.roundId);
    }
    for (const [roundId, since] of open) {
      if (since == null || owed.has(roundId)) continue;
      track(since, `No result confirmed for bet ${roundId}`);
      owed.add(roundId);
    }
    late.sort((a, b) => a.since - b.since);

    let offline = false;
    if (!ready) {
      const due = downSince + (everReady ? TILT_AFTER_MS : FIRST_CONNECT_MS);
      offline = now >= due;
      if (!offline) next = Math.min(next, due);
    }

    const unanswered = late.map((l) => l.detail);
    const offlineDetail =
      problem ??
      (ws?.readyState === WebSocket.OPEN
        ? `Connected to ${opts.url}, waiting for session_initialized`
        : `No connection to ${opts.url}`);
    const tilt: CabinetState['tilt'] = fault
      ? {
          kind: 'error',
          since: fault.since,
          message: fault.message,
          detail: [...(fault.code ? [`Error ${fault.code}`] : []), ...(offline ? [offlineDetail] : []), ...unanswered].join(' · '),
        }
      : offline
        ? { kind: 'offline', since: Math.min(downSince, late[0]?.since ?? Infinity), detail: offlineDetail }
        : late.length > 0
          ? { kind: 'answer', since: late[0].since, detail: unanswered.join(' · ') }
          : null;

    if (next !== Infinity) stateTimer = window.setTimeout(refresh, Math.max(next - now, 0) + 10);

    const state: CabinetState = { held: !ready || owed.size > 0 || tilt != null, tilt };
    const key = JSON.stringify(state);
    if (key === lastState) return;
    lastState = key;
    if (tilt) console.warn(LOG, 'betting stopped:', tilt.message ?? '', tilt.detail);
    opts.onState?.(state);
  };

  const roundOver = (stillRiding: string[] = []) => {
    const now = Date.now();
    for (const [roundId, since] of open) if (since == null && !stillRiding.includes(roundId)) open.set(roundId, now);
    refresh();
  };

  /** Nobody is waiting for this answer any more. A credit stays and is resent; a debit may have moved money. */
  const giveUp = (a: Ask, why: string) => {
    const waiter = a.waiter;
    a.waiter = null;
    if (waiter) window.clearTimeout(waiter.timer);
    if (a.event === 'debit') {
      asks.delete(a.fields.requestId);
      // The API sends the stake back as a credit. Betting stays stopped until the cabinet has answered that.
      open.set(a.fields.roundId, a.since);
    }
    waiter?.reject(new Error(why));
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
      refresh();
    };
    socket.onmessage = (e: MessageEvent) => handleRaw(e.data);
    socket.onerror = () => {
      /* onclose follows and schedules the retry */
    };
    socket.onclose = (e: CloseEvent) => {
      window.clearTimeout(connectTimer);
      if (ws !== socket) return;
      if (ready) downSince = Date.now();
      ready = false;
      ws = null;
      if (stopped) return;
      if (attempts === 0) console.warn(LOG, `disconnected (code ${e.code}${e.reason ? `, ${e.reason}` : ''})`);
      // An answer can't come any more. Credits are sent again on the next connection.
      for (const a of [...asks.values()]) {
        window.clearTimeout(a.resendTimer);
        giveUp(a, 'The connection to the machine dropped.');
      }
      refresh();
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

  const send = (event: EgmEvent | 'cash_ack' | 'autoplay_status', fields: Record<string, unknown>) => {
    if (!isOpen()) return;
    const egmId = opts.getEgmId();
    ws!.send(JSON.stringify({ event, ...(egmId ? { egmId } : {}), ...fields }));
  };

  /** Sent on every change, and after each session_initialized. send() drops it while not connected. */
  const sendAutoplay = () => send('autoplay_status', { enabled: autoplay });

  const setAutoplay = (enabled: boolean) => {
    if (enabled === autoplay) return;
    autoplay = enabled;
    console.info(LOG, `autoplay_status ${enabled}`);
    sendAutoplay();
  };

  // ── Cash events this machine has recorded ───────────────────────────────

  /** The transactionIds recorded for this machine, oldest first. Read from localStorage on first use. */
  const recordedIds = () => {
    const egmId = (opts.getEgmId() ?? '').toLowerCase();
    if (recorded?.egmId !== egmId) {
      let ids: string[] = [];
      try {
        const saved: unknown = JSON.parse(localStorage.getItem(RECORDED_KEY + egmId) ?? '[]');
        if (Array.isArray(saved)) ids = saved.filter((id): id is string => typeof id === 'string');
      } catch {
        /* nothing saved, or storage is off: start empty */
      }
      recorded = { egmId, ids, set: new Set(ids) };
    }
    return recorded;
  };

  const record = (txn: string) => {
    const r = recordedIds();
    r.ids.push(txn);
    r.set.add(txn);
    while (r.ids.length > RECORDED_MAX) r.set.delete(r.ids.shift()!);
    try {
      localStorage.setItem(RECORDED_KEY + r.egmId, JSON.stringify(r.ids));
    } catch (err) {
      // Still recorded for as long as the page is open; only a reload would forget it.
      console.warn(LOG, "couldn't save the cash events recorded so far", err);
    }
  };

  const transmit = (a: Ask) => {
    const { requestId, roundId, amount, result, rng } = a.fields;
    console.info(LOG, `${a.event} ${requestId} (${amount / 100})`);
    send(a.event, {
      requestId,
      roundId,
      amount,
      ...(result != null ? { result } : {}),
      ...(rng != null ? { rng } : {}),
    });
    window.clearTimeout(a.resendTimer);
    if (a.event === 'credit') a.resendTimer = window.setTimeout(() => isOpen() && transmit(a), RESEND_MS);
  };

  const ask = (event: 'debit' | 'credit', fields: EgmAsk): Promise<EgmAnswer> =>
    new Promise<EgmAnswer>((resolve, reject) => {
      const { requestId } = fields;
      // The API asking again for a credit the cabinet answered after the API had stopped waiting.
      const done = answered.get(requestId);
      if (done) {
        resolve(done);
        return;
      }
      if (event === 'debit' && !isOpen()) {
        reject(new Error("The machine's credit meter isn't connected."));
        return;
      }
      let a = asks.get(requestId);
      if (a) {
        // Asked again while it is still being resent: the newest wait gets the answer.
        if (a.waiter) {
          window.clearTimeout(a.waiter.timer);
          a.waiter.reject(new Error('Sent again.'));
          a.waiter = null;
        }
      } else {
        // The refund of a debit that got no answer, or a credit that is already overdue, has been waiting since then.
        const since = (event === 'credit' ? open.get(fields.roundId) : null) ?? Date.now();
        a = { event, fields, since, waiter: null };
        asks.set(requestId, a);
        if (isOpen()) transmit(a);
      }
      if (isOpen()) {
        const asked = a;
        const timer = window.setTimeout(() => {
          console.warn(LOG, `no answer to ${event} ${requestId} after ${ASK_TIMEOUT_MS / 1000} s`);
          giveUp(asked, "The machine's credit meter didn't answer.");
          refresh();
        }, ASK_TIMEOUT_MS);
        a.waiter = { resolve, reject, timer };
      } else {
        // A credit with the cabinet away: it goes out on the next connection.
        reject(new Error("The machine's credit meter isn't connected."));
      }
      refresh();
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
    const name = typeof msg.event === 'string' ? msg.event.toLowerCase().replace(/[_\-\s]/g, '') : '';
    if (name === 'ping') {
      // "Is the game still there?" Answered at any time, with the ping's own fields, so the cabinet can match the two.
      // PING gets PONG: an answer the cabinet doesn't recognise would make it report the game as gone.
      if (ws?.readyState === WebSocket.OPEN)
        ws.send(
          JSON.stringify({ ...msg, event: msg.event === 'PING' ? 'PONG' : 'pong', egmId: msg.egmId ?? opts.getEgmId() ?? undefined }),
        );
      return;
    }
    if (name === 'error' || name === 'errorcleared') {
      handleError(name === 'errorcleared', isRecord(msg.payload) ? { ...msg, ...msg.payload } : msg);
      return;
    }
    if (name === 'autoplaystatusack') {
      const p = isRecord(msg.payload) ? { ...msg, ...msg.payload } : msg;
      console.info(LOG, `autoplay_status_ack ${String(p.enabled)}`);
      return;
    }
    if (NOT_FOR_THE_GAME.has(name)) {
      console.info(LOG, `ignored ${String(msg.event)}: nothing for the game to do`);
      return;
    }
    const event = EVENT_NAMES[name];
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
      early.push(incoming);
      if (early.length > 200) early.shift(); // not acknowledged, so the EGM sends it again
      return;
    }
    if (!isForThisEgm(event, msg.egmId, p.egmId)) return;
    if (!opts.getEgmId()) {
      console.warn(LOG, 'ignored session_initialized without an egmId');
      return;
    }
    ready = true;
    everReady = true;
    problem = null;
    lastBalanceAsk = 0;
    deliver(incoming); // first: its balance is the meter before the cash events replayed after it
    early.splice(0).forEach(deliver);
    asks.forEach(transmit); // only credits outlive a connection
    sendAutoplay();
    askBalance();
    refresh();
  };

  /** The cabinet's error event, or the end of it. It never says which machine this is: only session_initialized does. */
  const handleError = (cleared: boolean, p: Record<string, unknown>) => {
    const from = asId(p.egmId);
    const ours = opts.getEgmId();
    if (from && ours && from.toLowerCase() !== ours.toLowerCase()) {
      console.warn(LOG, `ignored an error for EGM "${from}"`);
      return;
    }
    if (cleared) fault = null;
    else {
      const text = asId(p.message) ?? asId(p.errorMessage) ?? asId(p.error) ?? asId(p.reason);
      const message = (text ?? 'The machine reported an error.').slice(0, ERROR_TEXT_MAX);
      const code = asId(p.code) ?? asId(p.errorCode);
      // The same error sent again keeps the time it started.
      const since = fault?.message === message && fault.code === code ? fault.since : Date.now();
      fault = { message, code, since };
    }
    refresh();
  };

  const deliver = ({ event, msg, p }: Incoming) => {
    if (!isForThisEgm(event, msg.egmId, p.egmId)) return;

    // The cabinet starts afresh, so its last error is over. One that isn't is sent again after this.
    if (event === 'session_initialized' && fault) {
      fault = null;
      refresh();
    }

    if (p.accepted === false || p.success === false)
      console.warn(LOG, `${event} refused by the EGM`, p.reason ?? p.error ?? p.message ?? '');

    const balance = centsToRands(p.balance ?? p.availableCredits);
    const amount = event === 'session_initialized' || event === 'get_balance' ? null : centsToRands(p.amount);

    // A cash event is handled once per transactionId, also across reloads.
    const txn = METER_EVENTS.has(event) ? (asId(p.transactionId) ?? asId(p.requestId)) : null;
    const repeat = txn != null && recordedIds().set.has(txn);

    console.info(LOG, event, balance == null ? '(no balance)' : `= ${balance}`, amount == null ? '' : `(${amount})`, repeat ? 'again' : '');

    // The answer to a debit or credit this game asked for.
    const a = event === 'debit' || event === 'credit' ? findAsk(event, p) : undefined;
    if (a) {
      const { requestId, roundId } = a.fields;
      const cents = Number(p.balance ?? p.availableCredits);
      const answer: EgmAnswer = {
        accepted: p.accepted !== false && p.success !== false,
        balanceCents: balance == null || !Number.isFinite(cents) ? null : Math.round(cents),
        reason: typeof (p.reason ?? p.error ?? p.message) === 'string' ? String(p.reason ?? p.error ?? p.message) : null,
      };
      window.clearTimeout(a.resendTimer);
      asks.delete(requestId);
      if (a.event === 'credit') {
        open.delete(roundId);
        answered.set(requestId, answer);
        if (answered.size > 200) answered.delete(answered.keys().next().value as string);
      } else if (answer.accepted) open.set(roundId, null);
      if (a.waiter) {
        window.clearTimeout(a.waiter.timer);
        a.waiter.resolve(answer);
      }
      refresh();
    }
    // An answer to get_balance without one would only ask again. A replay carries the meter as it was then, which may
    // be out of date by now (a bet since), so the current one is asked for too.
    if ((balance == null && event !== 'get_balance') || repeat) askBalance();
    try {
      opts.onMessage({ event, balance, amount, repeat });
    } catch (err) {
      // Not recorded, so not acknowledged: the cabinet sends it again, and the EGM stays in tilt until it is.
      if (METER_EVENTS.has(event)) console.error(LOG, `${event} ${txn ?? ''} couldn't be handled, so it isn't acknowledged`, err);
      else console.error(LOG, 'message handler failed', err);
      return;
    }
    if (METER_EVENTS.has(event)) {
      if (txn && !repeat) record(txn);
      if (asId(p.transactionId)) send('cash_ack', { transactionId: p.transactionId });
      else console.warn(LOG, `${event} has no transactionId, so it can't be acknowledged`);
    }
  };

  /** The request an answer belongs to: by requestId, or by transactionId or roundId when the answer has no requestId. */
  const findAsk = (event: 'debit' | 'credit', p: Record<string, unknown>): Ask | undefined => {
    const requestId = asId(p.requestId);
    const byId = asks.get(requestId ?? asId(p.transactionId) ?? '');
    if (byId?.event === event) return byId;
    const roundId = asId(p.roundId);
    if (requestId || !roundId) return undefined;
    return [...asks.values()].find((a) => a.event === event && a.fields.roundId === roundId);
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
      if (!ready) {
        problem = `The feed is for machine "${id}", this game is playing as "${ours}"`;
        refresh();
      }
      console.warn(LOG, `ignored ${event} for EGM "${id}"`);
      return false;
    }
    return true;
  };

  window.addEventListener('online', onOnline);
  refresh();
  connect();

  return {
    isOpen,
    ask,
    roundOver,
    setAutoplay,
    stop: () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      window.clearTimeout(connectTimer);
      window.clearTimeout(stateTimer);
      ready = false;
      window.removeEventListener('online', onOnline);
      for (const a of [...asks.values()]) {
        window.clearTimeout(a.resendTimer);
        giveUp(a, 'The game closed.');
      }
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
