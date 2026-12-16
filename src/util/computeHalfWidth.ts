import type { Shape1DInstance } from 'ml-peak-shape-generator';

/**
 * Finds the distance from the centre at which a shape falls to a given height.
 *
 * - The height is relative to the shape, which is 1 at its centre.
 * - Uses a bisection, so it works for any shape that decreases from its centre.
 * @param shape - The peak shape.
 * @param threshold - The relative height to reach.
 * @returns The half-width; `Infinity` when `threshold` is not positive.
 */
export function computeHalfWidth(
  shape: Shape1DInstance,
  threshold: number,
): number {
  if (threshold <= 0) return Infinity;
  if (shape.fct(0) <= threshold) return 0;
  let high = shape.fwhm;
  while (shape.fct(high) > threshold) {
    high *= 2;
  }
  let low = 0;
  for (let i = 0; i < 64; i++) {
    const mid = (low + high) / 2;
    if (shape.fct(mid) > threshold) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return (low + high) / 2;
}
