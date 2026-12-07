import { FISH_TIERS, tierForMultiplier } from '../../game/fishTiers';
import { formatMultiplier } from '../../game/money';
import { TIER_BOOSTS } from '../../game/spawnSchedule';
import { Fish } from '../fish/Fish';
import { Mine } from '../Mine';
import seabedUrl from '../../assets/seabed.png';
import lightraysUrl from '../../assets/lightrays.png';
import { BetPractice, CrashPractice, PracticePond, TierLadder } from './practice';
import type { TutorialStep } from './Tutorial';

export const TUTORIAL_KEY = 'feedingfranzee:tutorial';

const Sea = () => (
  <div className="tp-sea" aria-hidden>
    <img className="tp-sea-rays" src={lightraysUrl} alt="" />
    <img className="tp-sea-bed" src={seabedUrl} alt="" />
  </div>
);

const franzee = <Fish species="clownfish" width={92} wagMs={420} />;
const sardine = { node: <Fish species="sardine" width={44} wagMs={360} />, size: 44, boost: TIER_BOOSTS[0] };
const mine = { node: <Mine width={40} />, size: 40 };

/** The launch tutorial for Feeding Franzee. */
export function feedingFranzeeSteps(currency: string): TutorialStep[] {
  const growth = FISH_TIERS.filter((t) => t.multiplier > 1);
  return [
    {
      key: 'bet',
      title: 'Place your bet',
      body: (
        <p>
          Every round opens with a short countdown. Pick an amount and tap <b>FEED</b> to join. You have two bet slots, so
          you can ride one or two bets on the same fish and cash each out on its own.
        </p>
      ),
      task: 'pick an amount and tap FEED',
      praise: 'Bet placed. Franzee is ready to swim!',
      demo: (complete) => <BetPractice currency={currency} verb="FEED" onPlaced={complete} />,
    },
    {
      key: 'steer',
      title: 'Steer Franzee',
      body: (
        <p>
          When the round starts, move your mouse or drag your finger and Franzee follows. Steering is optional: if you
          leave Franzee alone, nothing can hit it and you play a classic crash round.
        </p>
      ),
      task: 'move around the water',
      praise: 'Nice steering!',
      demo: (complete) => (
        <PracticePond
          backdrop={<Sea />}
          player={franzee}
          playerWidth={92}
          hitRadius={20}
          heading="side"
          hint="Move or drag here"
          onSteer={complete}
        />
      ),
    },
    {
      key: 'eat',
      title: 'Eat smaller fish',
      body: (
        <p>
          Fish smaller than you glow. Swim into them for a boost on your payout: <b>+0.1% to +0.5%</b> per fish, up to{' '}
          <b>+0.5%</b> per bet. As Franzee grows, bigger fish turn into food.
        </p>
      ),
      task: 'eat 3 fish',
      praise: 'Yum! Every bite adds to your payout.',
      demo: (complete) => (
        <PracticePond
          backdrop={<Sea />}
          player={franzee}
          playerWidth={92}
          hitRadius={20}
          heading="side"
          food={[sardine, sardine, sardine]}
          hint="Steer into the small fish"
          onEat={(n) => n >= 3 && complete()}
        />
      ),
    },
    {
      key: 'mines',
      title: 'Watch out for mines',
      body: (
        <p>
          Touching a mine ends Franzee’s swim. Every bet you still have riding is <b>cashed out at that moment’s
          multiplier</b>, so you keep the win, but your round is over.
        </p>
      ),
      task: 'eat 2 fish without touching a mine',
      praise: 'Smooth swimming!',
      demo: (complete) => (
        <PracticePond
          backdrop={<Sea />}
          player={franzee}
          playerWidth={92}
          hitRadius={20}
          heading="side"
          food={[sardine, sardine]}
          hazard={mine}
          hazards={2}
          hazardText={`💥 Mine! Your bets cash out at ${formatMultiplier(1.84)}`}
          hint="Eat the fish, dodge the mines"
          onEat={(n) => n >= 2 && complete()}
        />
      ),
    },
    {
      key: 'cashout',
      title: 'Cash out before a predator strikes',
      body: (
        <p>
          The multiplier climbs while Franzee swims. Tap <b>CASH OUT</b> to win your bet × the multiplier. A predator can
          strike at any moment, and any bet still riding when it does is lost.
        </p>
      ),
      task: 'cash out before the crash',
      praise: 'Winner! That’s the whole game.',
      demo: (complete) => (
        <CrashPractice
          currency={currency}
          verb="FEED"
          backdrop={<Sea />}
          sprite={(m) => <Fish species={tierForMultiplier(m).species} width={120} wagMs={420} />}
          crashFx={
            <div className="tp-lunge">
              <Fish species="shark" width={260} wagMs={260} className="flipped" />
            </div>
          }
          lostText="EATEN"
          onWin={complete}
        />
      ),
    },
    {
      key: 'grow',
      title: 'Grow bigger, win bigger',
      body: (
        <ul>
          <li>
            Franzee evolves as the multiplier passes {growth.map((t) => formatMultiplier(t.multiplier)).join(', ')}.
          </li>
          <li>
            <b>Auto</b> on a bet slot cashes out for you at a target, or bets for several rounds in a row.
          </li>
          <li>
            The <b>☰ Menu</b> has the Species Legend, My Bets, Game Rules, Provably Fair and this tutorial.
          </li>
        </ul>
      ),
      demo: () => (
        <TierLadder
          rows={FISH_TIERS.filter((t) => t.multiplier >= 1).map((t) => ({
            node: <Fish species={t.species} width={64} wagMs={700} />,
            name: t.name,
            multiplier: t.multiplier,
            color: t.multColor,
          }))}
        />
      ),
    },
  ];
}
