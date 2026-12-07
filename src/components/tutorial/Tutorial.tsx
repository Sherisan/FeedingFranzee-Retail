import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * The launch tutorial: a short run of cards, each with a small practice scene
 * where the player tries the real controls (no money involved). It opens after
 * the loading splash every launch until the player ticks "Don't show at launch",
 * and the menu can replay it at any time.
 */

export interface TutorialStep {
  key: string;
  title: string;
  body: ReactNode;
  /** The practice scene. Call `complete` once the player has done the step's task. */
  demo: (complete: () => void) => ReactNode;
  /** A short "Try it" task; leave out for steps that only show something. */
  task?: string;
  /** Shown in place of the task once it's done. */
  praise?: string;
}

const OFF = 'off';

/** Whether the tutorial should open at launch on this device. */
export function tutorialAtLaunch(storageKey: string): boolean {
  try {
    return localStorage.getItem(storageKey) !== OFF;
  } catch {
    return true; // storage blocked (private mode, sandboxed iframe): show it
  }
}

function saveAtLaunch(storageKey: string, on: boolean) {
  try {
    if (on) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, OFF);
  } catch {
    /* storage blocked: nothing to remember */
  }
}

export function Tutorial({
  steps,
  storageKey,
  heading = 'How to play',
  finishLabel,
  onClose,
}: {
  steps: TutorialStep[];
  storageKey: string;
  heading?: string;
  finishLabel: string;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set());
  const [hideAtLaunch, setHideAtLaunch] = useState(() => !tutorialAtLaunch(storageKey));
  const nextRef = useRef<HTMLButtonElement>(null);
  const step = steps[index];
  const last = index === steps.length - 1;
  const stepDone = done.has(step.key);

  const close = useCallback(() => {
    saveAtLaunch(storageKey, !hideAtLaunch);
    onClose();
  }, [storageKey, hideAtLaunch, onClose]);

  const go = useCallback(
    (to: number) => setIndex(Math.max(0, Math.min(steps.length - 1, to))),
    [steps.length],
  );
  const next = useCallback(() => (last ? close() : go(index + 1)), [last, close, go, index]);

  const complete = useCallback(() => {
    setDone((d) => (d.has(step.key) ? d : new Set(d).add(step.key)));
  }, [step.key]);

  // Esc skips, Enter moves on. Arrow keys and Space are left to the practice scenes.
  const latest = useRef({ close, next });
  latest.current = { close, next };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        latest.current.close();
      } else if (e.key === 'Enter' && !(e.target instanceof HTMLInputElement)) {
        e.preventDefault();
        latest.current.next();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    nextRef.current?.focus({ preventScroll: true });
  }, [index]);

  return (
    <div className="tut" role="dialog" aria-modal="true" aria-labelledby="tut-title">
      <div className="tut-card">
        <header className="tut-head">
          <span className="tut-kicker">{heading}</span>
          <span className="tut-count">
            {index + 1} / {steps.length}
          </span>
          <button className="tut-skip" onClick={close}>
            {last ? 'Close' : 'Skip'}
          </button>
        </header>

        <div className="tut-scroll">
          <div className="tut-stage" key={step.key}>
            {step.demo(complete)}
            <span className="tut-practice">Practice · no money</span>
          </div>

          {step.task && (
            <div className={`tut-task ${stepDone ? 'done' : ''}`} aria-live="polite">
              {stepDone ? `✓ ${step.praise ?? 'Nice!'}` : `Try it: ${step.task}`}
            </div>
          )}

          <h2 id="tut-title" className="tut-title">
            {step.title}
          </h2>
          <div className="tut-body">{step.body}</div>
        </div>

        <footer className="tut-foot">
          <div className="tut-dots" role="tablist" aria-label="Tutorial steps">
            {steps.map((s, i) => (
              <button
                key={s.key}
                role="tab"
                aria-selected={i === index}
                aria-label={`Step ${i + 1}: ${s.title}`}
                className={`tut-dot ${i === index ? 'on' : ''} ${done.has(s.key) ? 'done' : ''}`}
                onClick={() => go(i)}
              />
            ))}
          </div>
          <div className="tut-foot-row">
            <label className="tut-hide">
              <input type="checkbox" checked={hideAtLaunch} onChange={(e) => setHideAtLaunch(e.target.checked)} />
              <span>Don’t show at launch</span>
            </label>
            <div className="tut-nav">
              {index > 0 && (
                <button className="tut-btn ghost" onClick={() => go(index - 1)}>
                  Back
                </button>
              )}
              <button ref={nextRef} className="tut-btn primary" onClick={next}>
                {last ? finishLabel : 'Next'}
              </button>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
