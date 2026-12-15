import { useEffect, useMemo, useState } from 'react';
import { useGameState } from './game/useGameState';
import { useLiveClock } from './game/useLiveClock';
import { generateSchedule, type SpawnEvent } from './game/spawnSchedule';
import { GameArena } from './components/GameArena';
import { MultiplierPill } from './components/MultiplierPill';
import { SizeIndicator } from './components/SizeIndicator';
import { GrowthBar } from './components/GrowthBar';
import { HistoryStrip } from './components/HistoryStrip';
import { LiveBets } from './components/LiveBets';
import { Hud } from './components/Hud';
import { GameMenu } from './components/GameMenu';
import { Toasts } from './components/Toasts';
import { SplashScreen } from './components/SplashScreen';
import { CabinetTilt, CabinetTiltBar } from './components/CabinetTilt';
import { usePromos } from './promo/usePromos';
import { PromoBanner, PromoButton, PromoPanel } from './promo/PromoCenter';
import { formatMoney } from './game/money';
import { Tutorial, tutorialAtLaunch } from './components/tutorial/Tutorial';
import { feedingFranzeeSteps, TUTORIAL_KEY } from './components/tutorial/steps';

export default function App() {
  const { state, actions } = useGameState();
  const live = useLiveClock(state);
  const currency = state.me?.currency ?? 'ZAR';
  const [promoOpen, setPromoOpen] = useState(false);
  const { promos, announcement, dismissAnnouncement } = usePromos({
    onAward: (a) => {
      actions.notify(
        'win',
        a.kind === 'FreeBet'
          ? `🎁 ${a.promotion}: you got a ${formatMoney(a.amount, currency)} free bet!`
          : `🎉 ${a.promotion}: +${formatMoney(a.amount, currency)}`,
      );
      if (a.balance != null) actions.setBalance(a.balance);
    },
  });
  // The side legend only opens by default when there's room for it beside
  // the arena; on phones it's a bottom sheet that would cover everything.
  const [legendOpen, setLegendOpen] = useState(() => window.innerWidth > 1100);

  // The tutorial opens once the splash has faded, unless the player turned it off.
  const [splashDone, setSplashDone] = useState(false);
  const [tutorialOpen, setTutorialOpen] = useState(() => tutorialAtLaunch(TUTORIAL_KEY));
  const tutorialSteps = useMemo(() => feedingFranzeeSteps(currency), [currency]);
  const openTutorial = () => {
    if (window.innerWidth <= 1100) setLegendOpen(false);
    setTutorialOpen(true);
  };

  // Deterministic swimmer schedule for the current round, derived from the
  // public fairness data — identical to the server's copy.
  const [schedule, setSchedule] = useState<SpawnEvent[] | null>(null);
  const fairness = state.fairness;
  useEffect(() => {
    if (!state.roundId || !fairness) {
      setSchedule(null);
      return;
    }
    let alive = true;
    generateSchedule(fairness.serverSeedHash, fairness.clientSeed, fairness.nonce).then((s) => {
      if (alive) setSchedule(s);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.roundId]);

  // Both slots ride the same shared fish, so their boosts track together —
  // take whichever is present in case only one slot has an active bet.
  const boost = Math.max(state.myBets[0]?.boost ?? 0, state.myBets[1]?.boost ?? 0);

  // Retail: a bet that can still be cashed out.
  const riding =
    state.phase !== 'crashed' &&
    state.myBets.some((bet) => bet != null && bet.cashedOutAt == null && !bet.lost && !bet.dead && !bet.paying);

  return (
    <div className="game-root">
      <GameArena state={state} live={live} schedule={schedule} actions={actions} />

      <header className="top-bar">
        <button
          className={`paytable-btn glass ${legendOpen ? 'open' : ''}`}
          onClick={() => setLegendOpen((open) => !open)}
          aria-label="Menu"
          aria-expanded={legendOpen}
        >
          <span className="paytable-icon" aria-hidden>
            <span /><span /><span />
          </span>
          <span className="paytable-label">Menu</span>
        </button>

        <HistoryStrip state={state} />

        <div className="top-right">
          <PromoButton promos={promos} open={promoOpen} onToggle={() => setPromoOpen((o) => !o)} />
          <SizeIndicator state={state} live={live} />
          <div className="conn-badge" title={`connection: ${state.conn}`}>
            <span className={`conn conn-${state.conn}`} />
            {state.me && <span className="conn-user">{state.me.username}</span>}
          </div>
        </div>
      </header>

      {legendOpen && (
        <>
          <div className="sheet-backdrop" onClick={() => setLegendOpen(false)} />
          <GameMenu state={state} actions={actions} onTutorial={openTutorial} />
        </>
      )}

      <div className="center-stack">
        <MultiplierPill state={state} live={live} boost={boost} />
        <GrowthBar state={state} live={live} />
      </div>

      {promoOpen && promos && <PromoPanel promos={promos} currency={currency} onClose={() => setPromoOpen(false)} />}
      <PromoBanner event={announcement} onDone={dismissAnnouncement} />

      <LiveBets state={state} />
      <Hud
        state={state}
        live={live}
        actions={actions}
        freeBets={promos?.freeBets}
        notice={riding ? <CabinetTiltBar tilt={state.cabinet.tilt} /> : null}
      />
      <Toasts toasts={state.toasts} actions={actions} />
      {splashDone && tutorialOpen && (
        <Tutorial
          steps={tutorialSteps}
          storageKey={TUTORIAL_KEY}
          finishLabel="Let’s feed!"
          onClose={() => setTutorialOpen(false)}
        />
      )}
      <SplashScreen state={state} onDone={() => setSplashDone(true)} />
      {!riding && <CabinetTilt tilt={state.cabinet.tilt} />}
    </div>
  );
}
