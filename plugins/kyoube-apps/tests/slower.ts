/**
 * Wall-clock bounds in these tests were measured on a 20-core workstation. A CI runner (GitHub's has four
 * slower cores, and sets CI) is given SLOWER times as long. What a test checks does not change, only how long
 * it may take, and no bound grows past the product's own limit where the test passes one as `cap`.
 */
export const SLOWER = process.env.CI ? 3 : 1;

/** `ms` here, SLOWER times as long on a CI runner, and never more than `cap`. */
export function within(ms: number, cap = Number.POSITIVE_INFINITY): number {
  return Math.min(ms * SLOWER, cap);
}
