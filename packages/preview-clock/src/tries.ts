/** How long to wait after each of the first failures, and after all that follow. */
const QUICK_MS = [250, 500, 1000];
const THEN_MS = 4000;

/** Says when to try again what has failed: three times quickly, and then on and on. */
export class Tries {
  #failures = 0;
  #next = Number.POSITIVE_INFINITY;

  failed(now: number): void {
    this.#next = now + (QUICK_MS[this.#failures] ?? THEN_MS);
    this.#failures++;
  }

  worked(): void {
    this.#failures = 0;
    this.#next = Number.POSITIVE_INFINITY;
  }

  /** True once after each failure, when its time has come. */
  mustTry(now: number): boolean {
    if (now < this.#next) return false;
    this.#next = Number.POSITIVE_INFINITY;
    return true;
  }

  /** The quick tries have failed too, so the user should know. */
  get isBroken(): boolean {
    return this.#failures > QUICK_MS.length;
  }
}
