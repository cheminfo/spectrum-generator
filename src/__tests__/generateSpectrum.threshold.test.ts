import { expect, test } from 'vitest';

import { generateSpectrum } from '../generateSpectrum.ts';

const generator = { from: 0, to: 100, nbPoints: 1001, peakWidthFct: () => 1 };

test('a gaussian is kept down to the threshold', () => {
  // A gaussian falls to 1e-5 of its height at ±2.04 fwhm.
  const spectrum = generateSpectrum([[50, 1]], { generator, threshold: 1e-5 });

  expect(spectrum.x).toHaveLength(41);
  expect(spectrum.x[0]).toBeCloseTo(48, 10);
  expect(spectrum.x.at(-1)).toBeCloseTo(52, 10);
  expect(spectrum.y[0]).toBeCloseTo(2 ** -16, 10);
});

test('the threshold is relative to the highest peak', () => {
  const spectrum = generateSpectrum(
    [
      [30, 2],
      [70, 1],
    ],
    { generator, threshold: 1e-5 },
  );

  // The highest peak goes to ±2.04 fwhm, the other one to ±1.95 fwhm.
  expect(spectrum.x).toHaveLength(80);
  expect(spectrum.x[0]).toBeCloseTo(28, 10);
  expect(spectrum.x.at(-1)).toBeCloseTo(71.9, 10);
});

test('a high threshold keeps the default window', () => {
  const spectrum = generateSpectrum([[50, 1]], { generator, threshold: 1e-2 });

  // A gaussian falls to 1e-2 of its height at ±1.29 fwhm.
  expect(spectrum.x).toHaveLength(25);
  expect(spectrum.x[0]).toBeCloseTo(48.8, 10);
});

test('an explicit factor is kept', () => {
  const spectrum = generateSpectrum([[50, 1]], {
    generator,
    threshold: 1e-5,
    peakOptions: { factor: 3.1 },
  });

  expect(spectrum.x).toHaveLength(33);
  expect(spectrum.x[0]).toBeCloseTo(48.4, 10);
});
