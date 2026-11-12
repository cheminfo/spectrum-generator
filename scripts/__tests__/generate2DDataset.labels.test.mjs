import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Spectrum2DGenerator } from 'spectrum-generator';
import { auditLabels } from '../generate2DDataset.mjs';

/**
 * Test: "are the label=1 pixels really on top of the peaks?"
 *
 * Target membership is audited on the clean signal; label geometry then uses only
 * peak metadata (sub-pixel rule 0.25/0.75 per axis, cross product => 1/2/4 px).
 * These tests verify, against the actually rendered spectra, that:
 *
 *   1. labels/*.bin bytes match exactly the sub-pixel rule re-derived from each
 *      labelled manifest peak (no transposed row/col, no stale positions).
 *   2. For EVERY peak, the argmax of its own rendered profile (peak rendered
 *      alone) lies inside its label pixel set — the mathematical core of
 *      "label on top of the peak", immune to overlap contamination.
 *   3. For ISOLATED peaks whose ±2 px window is not contaminated >5 % by other
 *      peaks' tails, the argmax of the combined CLEAN render lies inside the
 *      label pixel set.
 *   4. For strong isolated peaks (A ≥ 20·SD), the stored NOISY spectrum still
 *      keeps the label pixel set at (≥ 50 % of) the local window maximum.
 *   5. Report per group how often the combined-render apex falls in the label
 *      set (overlapped shoulders/multiplets may legitimately shift the apex —
 *      docs/jres-dataset-plan.md §5/§8 — so this is reported, not asserted).
 *
 * Run: npx vitest run scripts/__tests__/generate2DDataset.labels.test.mjs
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const scriptPath = fileURLToPath(new URL('../generate2DDataset.mjs', import.meta.url));

const CLI_ARGS = [
  '--n', '2',
  '--peaks', '100',
  '--nb', '512x256',
  '--seed', '7',
];

let outDir;
let outDirNoNoise;
let dj;
let entries;
let entriesNoNoise;

function grid() {
  return { nx: dj.grid.x, ny: dj.grid.y, len: dj.grid.x * dj.grid.y };
}

beforeAll(() => {
  outDir = mkdtempSync(join(tmpdir(), 'jres-labels-'));
  let stdout;
  try {
    stdout = execFileSync('node', [scriptPath, ...CLI_ARGS, '--out', outDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
  } catch (error) {
    throw new Error(`generator failed:\n${error.stdout ?? ''}\n${error.stderr ?? error.message}`);
  }
  dj = JSON.parse(readFileSync(join(outDir, 'dataset.json'), 'utf8'));
  entries = readFileSync(join(outDir, 'manifest.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  outDirNoNoise = mkdtempSync(join(tmpdir(), 'jres-labels-no-noise-'));
  execFileSync('node', [scriptPath, ...CLI_ARGS, '--noise', 'off', '--out', outDirNoNoise], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  entriesNoNoise = readFileSync(join(outDirNoNoise, 'manifest.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}, 120_000);

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(outDirNoNoise, { recursive: true, force: true });
});

// ─────────────────────────── helpers ───────────────────────────
function padId(id) {
  return String(id).padStart(Math.max(4, String(dj.config.nSpectra - 1).length), '0');
}

function loadFloat32(path, len) {
  const buf = readFileSync(path);
  return new Float32Array(buf.buffer, buf.byteOffset, len);
}

function loadLabels(path, len) {
  const buf = readFileSync(path);
  return new Uint8Array(buf.buffer, buf.byteOffset, len);
}

/** Render peaks (manifest format) into a flat row-major Float64 grid. */
function render(paramsList, nx, ny) {
  const gen = new Spectrum2DGenerator({
    from: { x: 0, y: 0 },
    to: { x: nx - 1, y: ny - 1 },
    nbPoints: { x: nx, y: ny },
  });
  for (const p of paramsList) {
    gen.addPeak(
      {
        x: p.xPts,
        y: p.yPts,
        z: p.A,
        fwhm: { x: p.gammaX, y: p.gammaY },
        shape: { kind: 'gaussian' },
      },
      { factor: { x: p.factor.x, y: p.factor.y } },
    );
  }
  const { z } = gen.getSpectrum({ copy: false });
  const flat = new Float64Array(nx * ny);
  for (let row = 0; row < ny; row++) flat.set(z[row], row * nx);
  return flat;
}

/** Argmax of `flat` inside a ±r px box around (row, col). */
function apexInBox(flat, nx, ny, row, col, r = 2) {
  let best = -Infinity;
  let bestRow = -1;
  let bestCol = -1;
  for (let rr = Math.max(0, row - r); rr <= Math.min(ny - 1, row + r); rr++) {
    for (let cc = Math.max(0, col - r); cc <= Math.min(nx - 1, col + r); cc++) {
      const v = flat[rr * nx + cc];
      if (v > best) {
        best = v;
        bestRow = rr;
        bestCol = cc;
      }
    }
  }
  return { row: bestRow, col: bestCol, value: best };
}

function pixelSetKeys(peak) {
  return new Set(peak.pixelSet.map(([row, col]) => row * 1e6 + col));
}

function maxOverPixelSet(flat, nx, keys) {
  let best = -Infinity;
  for (const key of keys) {
    const row = Math.floor(key / 1e6);
    const col = key % 1e6;
    best = Math.max(best, flat[row * nx + col]);
  }
  return best;
}

// ─────────────────────────── tests ───────────────────────────
describe('generate2DDataset labels on top of peaks', () => {
  it('gives a shared maximum to the largest contributor, not to the nearest peak', () => {
    // El maximo esta en (4,4). El pico DEBIL esta mas cerca (0.8 px contra 2.26 px) pero
    // el FUERTE pone ~8x mas masa en ese pixel: exactamente la geometria que etiquetaba
    // mal el pico 1285 del lote b0 cuando la propiedad seguia la distancia al centro.
    const strong = { x: 2.4, y: 2.4, gx: 6, gy: 6, A: 1 };
    const weak = { x: 3.2, y: 4.0, gx: 3, gy: 3, A: 0.1 };
    const flat = new Float64Array(49);
    flat[4 * 7 + 4] = 10;
    expect([...auditLabels([strong, weak], flat, 7, 7, 1, 8)]).toEqual([strong]);
  });

  it('keeps labels and manifest audit flags independent of output noise', () => {
    for (const [i, entry] of entries.entries()) {
      const name = `${padId(entry.id)}.bin`;
      expect(readFileSync(join(outDirNoNoise, 'labels', name)))
        .toEqual(readFileSync(join(outDir, 'labels', name)));
      expect(entriesNoNoise[i].peaks.map((p) => p.labelled))
        .toEqual(entry.peaks.map((p) => p.labelled));
      expect(entriesNoNoise[i].peaks.map((p) => [p.xPts, p.yPts, p.A]))
        .toEqual(entry.peaks.map((p) => [p.xPts, p.yPts, p.A]));
    }
  });

  it('generates the dataset and re-derives labels byte-for-byte from the sub-pixel rule', () => {
    const { nx, ny, len } = grid();
    expect(entries.length).toBe(2);
    for (const e of entries) {
      const labels = loadLabels(join(outDir, 'labels', `${padId(e.id)}.bin`), len);
      const expected = new Uint8Array(len);
      for (const p of e.peaks) {
        if (p.labelled === false) continue;
        for (const [row, col] of p.pixelSet) {
          expect(row).toBeGreaterThanOrEqual(0);
          expect(row).toBeLessThan(ny);
          expect(col).toBeGreaterThanOrEqual(0);
          expect(col).toBeLessThan(nx);
          expected[row * nx + col] = 1;
        }
      }
      let mismatches = 0;
      for (let i = 0; i < len; i++) if (expected[i] !== labels[i]) mismatches++;
      expect(mismatches, `spectrum ${e.id}: label bytes differ from the sub-pixel rule`).toBe(0);
    }
  });

  it('every peak label set contains the argmax of its own rendered profile', () => {
    const { nx, ny } = grid();
    for (const e of entries) {
      for (const p of e.peaks) {
        const own = render([p], nx, ny);
        const keys = pixelSetKeys(p);
        const apex = apexInBox(own, nx, ny, Math.round(p.yPts), Math.round(p.xPts), 2);
        expect(
          keys.has(apex.row * 1e6 + apex.col),
          `spectrum ${e.id} peak (${p.xPts.toFixed(2)}, ${p.yPts.toFixed(2)}) group=${p.group}: ` +
            `own-profile apex at (${apex.row}, ${apex.col}) is outside its label pixel set ` +
            `[${p.pixelSet.map(([r, c]) => `${r},${c}`).join(' | ')}]`,
        ).toBe(true);
      }
    }
  });

  it('isolated uncontaminated peaks: combined clean-render apex lies in the label set', () => {
    const { nx, ny } = grid();
    const report = [];
    for (const e of entries) {
      const clean = render(e.peaks, nx, ny);
      // single-peak renders, cached: contamination of any window is additive
      const singles = new Map(e.peaks.map((p, i) => [i, render([p], nx, ny)]));
      let checked = 0;
      let skippedContaminated = 0;
      let apexInLabel = 0;
      for (const [i, p] of e.peaks.entries()) {
        if (p.group !== 'isolated') continue;
        const row = Math.round(p.yPts);
        const col = Math.round(p.xPts);
        const keys = pixelSetKeys(p);
        // contamination estimate: other peaks rendered alone, max inside p's window
        let contamination = 0;
        for (const [j, q] of e.peaks.entries()) {
          if (j === i) continue;
          contamination = Math.max(contamination, apexInBox(singles.get(j), nx, ny, row, col, 2).value);
        }
        const own = apexInBox(singles.get(i), nx, ny, row, col, 2).value;
        if (contamination > 0.05 * own) {
          skippedContaminated++;
          continue;
        }
        checked++;
        const apex = apexInBox(clean, nx, ny, row, col, 2);
        if (keys.has(apex.row * 1e6 + apex.col)) apexInLabel++;
        else {
          throw new Error(
            `spectrum ${e.id} isolated peak (${p.xPts.toFixed(2)}, ${p.yPts.toFixed(2)}): ` +
              `combined apex at (${apex.row}, ${apex.col}) outside label set ` +
              `[${p.pixelSet.map(([r, c]) => `${r},${c}`).join(' | ')}]`,
          );
        }
      }
      report.push({ id: e.id, checked, skippedContaminated, apexInLabel });
    }
    // eslint-disable-next-line no-console
    console.log('clean apex-in-label (isolated):', JSON.stringify(report));
    expect(report.length).toBe(2);
  });

  it('strong isolated peaks: stored noisy spectrum keeps the label at the local maximum', () => {
    const { nx, ny, len } = grid();
    for (const e of entries) {
      const specSd = e.noise ? e.noise.sd : 0;
      const spec = loadFloat32(join(outDir, 'spectra', `${padId(e.id)}.bin`), len);
      let checked = 0;
      for (const p of e.peaks) {
        if (p.labelled === false || p.group !== 'isolated' || p.A < 20 * specSd) continue;
        const row = Math.round(p.yPts);
        const col = Math.round(p.xPts);
        const keys = pixelSetKeys(p);
        const windowMax = apexInBox(spec, nx, ny, row, col, 2).value;
        const labelMax = maxOverPixelSet(spec, nx, keys);
        checked++;
        expect(
          labelMax,
          `spectrum ${e.id} isolated strong peak (${p.xPts.toFixed(2)}, ${p.yPts.toFixed(2)}): ` +
            `noisy label max ${labelMax.toExponential(3)} < 0.5 × window max ${windowMax.toExponential(3)}`,
        ).toBeGreaterThanOrEqual(0.5 * windowMax);
      }
      // eslint-disable-next-line no-console
      console.log(`spectrum ${e.id}: noisy label-on-max checked on ${checked} strong isolated peaks`);
      expect(checked).toBeGreaterThan(0);
    }
  });

  it('report: how often the combined-render apex falls inside the label set, per group', () => {
    const { nx, ny } = grid();
    const stats = new Map();
    for (const e of entries) {
      const clean = render(e.peaks, nx, ny);
      for (const p of e.peaks) {
        const s = stats.get(p.group) ?? { total: 0, apexInLabel: 0 };
        s.total++;
        const apex = apexInBox(clean, nx, ny, Math.round(p.yPts), Math.round(p.xPts), 2);
        if (pixelSetKeys(p).has(apex.row * 1e6 + apex.col)) s.apexInLabel++;
        stats.set(p.group, s);
      }
    }
    // eslint-disable-next-line no-console
    console.log(
      'combined apex-in-label by group:',
      [...stats.entries()]
        .map(([g, s]) => `${g} ${s.apexInLabel}/${s.total} (${((100 * s.apexInLabel) / s.total).toFixed(0)}%)`)
        .join(' · '),
    );
    expect(stats.size).toBeGreaterThan(0);
  });
});