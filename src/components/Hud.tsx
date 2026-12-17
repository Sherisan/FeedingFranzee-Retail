import { useState, type ReactNode } from 'react';
import { formatMoney, formatMultiplier } from '../game/money';
import type { GameActions, GameState } from '../game/useGameState';
import type { LiveClock } from '../game/useLiveClock';
import { BetSlot } from './BetSlot';
import type { FreeBet } from '../promo/promoApi';

/**
 * Bottom HUD — balance row + two independent bet slots.
 * On narrow screens only one slot renders at a time (BET 1 / BET 2 tabs) so
 * its action button is always fully on-screen instead of risking getting
 * clipped by a scrollable two-card stack; wide screens show both side by
 * side and the tabs disappear (see the bet-slot-hidden media query).
 *
 * Retail: the panel is always open, also while a round is running. With tabs,
 * a live bet on the tab you can't see gets its CASH OUT button in the balance
 * row, so both bets stay one tap away.
 */
export function Hud({
  state,
  live,
  actions,
  freeBets = [],
  notice,
}: {
  state: GameState;
  live: LiveClock;
  actions: GameActions;
  freeBets?: FreeBet[];
  /** Shown above the panel. */
  notice?: ReactNode;
}) {
  const [activeTab, setActiveTab] = useState(0);
  const currency = state.me?.currency ?? 'ZAR';

  const online = state.conn === 'online';
  const hiddenLiveBets = [0, 1].filter((i) => {
    const bet = state.myBets[i];
    return i !== activeTab && bet != null && state.phase === 'flying' && bet.cashedOutAt == null && !bet.lost && !bet.dead && !bet.paying;
  });

  return (
    <div className="hud-zone">
      {notice}
      <div className="hud-bar glass">
        <div className="hud-handle">
          <div className="hud-handle-stat">
            <span className="hud-label">Balance</span>
            <span className="hud-value">{formatMoney(state.balance, currency)}</span>
          </div>

          {hiddenLiveBets.length > 0 && (
            <div className="quick-cashouts">
              {hiddenLiveBets.map((i) => {
                const bet = state.myBets[i]!;
                const effective = live.multiplier * (1 + (bet.boost ?? 0));
                return (
                  <button
                    key={i}
                    className="main-btn cashout quick-cashout"
                    disabled={!online}
                    onClick={() => actions.cashOut(i)}
                  >
                    <span className="main-btn-sub">
                      CASH OUT BET {i + 1} {formatMultiplier(effective)}
                    </span>
                    <span>{formatMoney(bet.amount * effective - (bet.free ? bet.amount : 0), currency)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Both slots stay mounted — the tabs only hide one — so auto-play,
            auto-cashout and a queued bet survive switching tabs. */}
        <div className="bet-tabs">
          {[0, 1].map((i) => (
            <button
              key={i}
              className={`bet-tab ${activeTab === i ? 'active' : ''}`}
              onClick={() => setActiveTab(i)}
            >
              BET {i + 1}
              {state.myBets[i] && <span className="bet-tab-dot" aria-hidden />}
            </button>
          ))}
        </div>
        <div className="bet-slots-grid">
          <div className={activeTab === 0 ? 'bet-slot-visible' : 'bet-slot-hidden'}>
            <BetSlot slot={0} state={state} live={live} actions={actions} freeBet={freeBets[0]} />
          </div>
          <div className={activeTab === 1 ? 'bet-slot-visible' : 'bet-slot-hidden'}>
            <BetSlot slot={1} state={state} live={live} actions={actions} freeBet={freeBets[0]} />
          </div>
        </div>
      </div>
    </div>
  );
}
