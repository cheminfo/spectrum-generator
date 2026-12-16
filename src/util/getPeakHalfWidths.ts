import type { ResolvedPeak } from '../BaseSpectrumGenerator.ts';

import { computeHalfWidth } from './computeHalfWidth.ts';

/**
 * Returns how far a peak is drawn on each side of its centre.
 *
 * - By default, `factor` × the width on that side, divided by 2.
 * - Wider when needed, so that every point where the peak is at least
 *   `minHeight` is drawn.
 * @param peak - The resolved peak.
 * @param minHeight - The lowest absolute height to draw; 0 keeps the default.
 * @returns The half-widths on the left and on the right.
 */
export function getPeakHalfWidths(peak: ResolvedPeak, minHeight: number) {
  const { intensity, shapeLeft, shapeRight, widthLeft, widthRight, factor } =
    peak;
  let left = (widthLeft / 2) * factor;
  let right = (widthRight / 2) * factor;
  if (minHeight > 0 && intensity > minHeight) {
    const relativeHeight = minHeight / intensity;
    left = Math.max(left, computeHalfWidth(shapeLeft, relativeHeight));
    right = Math.max(right, computeHalfWidth(shapeRight, relativeHeight));
  }
  return { left, right };
}
