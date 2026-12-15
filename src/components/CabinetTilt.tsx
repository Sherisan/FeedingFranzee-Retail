import { useEffect, useRef, useState } from 'react';
import { getEgmId } from '../api/auth';
import type { CabinetState } from '../net/egmSocket';

/** Most hiccups are over well before this. After it the player is told to call an attendant. */
const CALL_ATTENDANT_MS = 15_000;

/**
 * Retail: betting is stopped because the cabinet hasn't confirmed the last bet, isn't connected, or reported an error
 * (net/egmSocket decides). It covers the whole screen until that is over. There is no button to dismiss it.
 * An error shows the cabinet's own message and asks for an attendant at once.
 *
 * Not while a bet is still riding: covering CASH OUT would cost the player that bet. CabinetTiltBar is shown instead.
 */
export function CabinetTilt({ tilt }: { tilt: CabinetState['tilt'] }) {
  const [callAttendant, setCallAttendant] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const since = tilt?.since ?? null;
  const covered = tilt != null;

  useEffect(() => {
    setCallAttendant(false);
    if (since == null) return;
    const timer = setTimeout(() => setCallAttendant(true), Math.max(0, since + CALL_ATTENDANT_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [since]);

  // A focused stake box would otherwise still take typing behind the panel.
  useEffect(() => {
    if (covered) panel.current?.focus({ preventScroll: true });
  }, [covered]);

  if (!tilt) return null;

  const offline = tilt.kind === 'offline';
  const error = tilt.kind === 'error';
  const attendant = error || callAttendant;
  return (
    <div className="tilt" role="alertdialog" aria-live="assertive" aria-label="Betting is paused" tabIndex={-1} ref={panel}>
      <div className={`tilt-card ${attendant ? 'tilt-attendant' : ''}`}>
        {attendant ? <div className="tilt-mark" aria-hidden>!</div> : <div className="tilt-spin" aria-hidden />}
        <h2>{attendant ? 'Please call an attendant' : offline ? 'Connecting to the machine…' : 'Please wait…'}</h2>
        {error && <p className="tilt-message">{tilt.message}</p>}
        <p>
          {error
            ? 'Betting is paused until this is fixed.'
            : offline
              ? 'The game isn’t connected to this machine. Betting is paused until it is.'
              : 'The machine hasn’t confirmed your last bet yet. Betting is paused until it has.'}
        </p>
        <p className="tilt-detail">
          {getEgmId() ?? 'Machine not identified'} · since {new Date(tilt.since).toLocaleTimeString('en-GB')}
          <br />
          {tilt.detail}
        </p>
      </div>
    </div>
  );
}

/** The same news while a bet is riding, above the bet panel: no new bets, but that one can still be cashed out. */
export function CabinetTiltBar({ tilt }: { tilt: CabinetState['tilt'] }) {
  if (!tilt) return null;
  return (
    <div className="tilt-bar" role="status">
      <strong>New bets are paused.</strong>{' '}
      {tilt.kind === 'error'
        ? 'The machine has a problem.'
        : tilt.kind === 'offline'
          ? 'Reconnecting to the machine.'
          : 'Waiting for the machine.'}{' '}
      You can still cash out.
    </div>
  );
}
