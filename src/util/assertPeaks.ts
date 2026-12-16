import type { Peak1D, PeakSeries } from '../types/Peaks1D.ts';

/**
 * Throws when peaks are neither an array nor an object with `x` and `y`
 * arrays of the same length.
 * @param peaks - The peaks to check.
 */
export function assertPeaks(peaks: Peak1D[] | PeakSeries) {
  if (
    !Array.isArray(peaks) &&
    (typeof peaks !== 'object' ||
      peaks.x === undefined ||
      peaks.y === undefined ||
      !Array.isArray(peaks.x) ||
      !Array.isArray(peaks.y) ||
      peaks.x.length !== peaks.y.length)
  ) {
    throw new TypeError(
      'peaks must be an array or an object containing x[] and y[]',
    );
  }
}

/**
 * Throws when a peak has no position or no intensity.
 * @param peak - The peak to check.
 */
export function assertPeak(peak: Peak1D) {
  if (
    Array.isArray(peak)
      ? peak.length < 2
      : peak.x === undefined || peak.y === undefined
  ) {
    throw new Error(
      'peak must be an array with two (or three) values or an object with {x,y,width?}',
    );
  }
}
