// The "working" mark: six dots in two columns and three rows, a light running round them in six even steps.
// All marks on screen share one timer, so a step changes the dots only, never the member list.

export const STEPS = 6, ROUND_MS = 900;
/** Dots in row-major order (0 1 / 2 3 / 4 5), in the order the light visits them: clockwise. */
export const PATH = [0, 1, 3, 5, 4, 2];
/** Brightness by distance behind the light: the head, three fading, two off. */
const FADE = [1, 0.7, 0.45, 0.2, 0, 0];

export const brightness = (step: number): number[] => {
  const out = new Array<number>(STEPS).fill(0);
  PATH.forEach((dot, at) => { out[dot] = FADE[(((step - at) % STEPS) + STEPS) % STEPS]; });
  return out;
};

type Timers = { set(f: () => void, ms: number): unknown; clear(h: unknown): void };
const real: Timers = { set: (f, ms) => setInterval(f, ms), clear: (h) => clearInterval(h as ReturnType<typeof setInterval>) };

export class Ticker {
  step = 0;
  private listeners = new Set<(step: number) => void>();
  private handle: unknown;
  private timers: Timers;
  constructor(timers: Timers = real) { this.timers = timers; }
  get running() { return this.handle !== undefined; }
  get count() { return this.listeners.size; }
  /** Returns the way to stop listening. The timer runs only while someone listens. */
  subscribe(listener: (step: number) => void) {
    this.listeners.add(listener);
    if (this.handle === undefined) this.handle = this.timers.set(() => { this.step = (this.step + 1) % STEPS; this.listeners.forEach((l) => l(this.step)); }, ROUND_MS / STEPS);
    listener(this.step);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size && this.handle !== undefined) { this.timers.clear(this.handle); this.handle = undefined; }
    };
  }
}

export const shared = new Ticker();
