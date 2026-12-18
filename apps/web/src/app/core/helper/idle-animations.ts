/**
 * Pauses CSS animations while nobody is using the app.
 *
 * Status indicators, spinners and pane borders use infinite animations:
 * each one forces the browser to compose a frame 60 times a second, even
 * with every agent stopped. On an integrated GPU with large monitors that is
 * a constant load that slows down other apps.
 *
 * After `IDLE_MS` without input, or as soon as the window is hidden, the html
 * element gets the `po-anim-idle` class (styles.scss pauses every animation).
 * The first mouse move or key press removes it: animations resume from where
 * they were.
 */
const IDLE_MS = 3 * 60 * 1000;
const CHECK_MS = 30 * 1000;
const IDLE_CLASS = 'po-anim-idle';
const ACTIVITY_EVENTS = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'focus'] as const;

/** Installs the check; returns the function that removes it. */
export function installIdleAnimationPause(
  runOutside: (fn: () => void) => void = (fn) => fn(),
  idleMs: number = IDLE_MS,
): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
  const root = document.documentElement;
  let lastActivity = Date.now();
  let idle = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const apply = (next: boolean) => {
    if (next === idle) return;
    idle = next;
    root.classList.toggle(IDLE_CLASS, next);
  };
  const onActivity = () => {
    lastActivity = Date.now();
    if (idle && !document.hidden) apply(false);
  };
  const evaluate = () => apply(document.hidden || Date.now() - lastActivity >= idleMs);

  runOutside(() => {
    for (const ev of ACTIVITY_EVENTS) {
      window.addEventListener(ev, onActivity, { passive: true, capture: true });
    }
    document.addEventListener('visibilitychange', evaluate);
    timer = setInterval(evaluate, CHECK_MS);
  });

  return () => {
    for (const ev of ACTIVITY_EVENTS) {
      window.removeEventListener(ev, onActivity, { capture: true });
    }
    document.removeEventListener('visibilitychange', evaluate);
    if (timer !== null) clearInterval(timer);
    root.classList.remove(IDLE_CLASS);
  };
}
