import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * End-to-end regression test for scripts/generate2DDataset.mjs.
 *
 * Runs the FULL pipeline (geometry → SNR quotas → render → noise → labels →
 * disk → built-in --check) on a small fixed-seed dataset and pins the result,
 * so that moving or refactoring code in the script cannot silently change the
 * generated data.
 *
 * Layers of protection:
 *   1. exit code 0 + the generator's own `--check` reports "all checks passed"
 *   2. determinism: two runs with the same seed ⇒ byte-identical outputs
 *   3. golden snapshot: sha256 of manifest.jsonl (update intentionally with
 *      `npx vitest run scripts/__tests__/generate2DDataset.regression.test.mjs -u`
 *      after a deliberate behaviour change)
 *   4. dataset contract: files on disk, manifest schema, label rule, SNR band
 *      quotas, SD sentinel, guaranteed pair
 *
 * Run: npx vitest run scripts/__tests__/generate2DDataset.regression.test.mjs
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const scriptPath = fileURLToPath(new URL('../generate2DDataset.mjs', import.meta.url));

// Small but structurally complete: every group kind + multiplet + sentinel.
// Bump these numbers locally (e.g. --n 10) when debugging a failure.
const CLI_ARGS = ['--n', '2', '--peaks', '32', '--nb', '256x128', '--seed', '7'];

const REQUIRED_PEAK_FIELDS = [
  'xPts', 'yPts', 'col', 'row', 'A', 'gammaX', 'gammaY', 'etaX', 'etaY',
  'muXLib', 'muYLib', 'factor', 'group', 'clusterId', 'lineIdx', 'pixelSet',
];
const REQUIRED_OVERLAP_FIELDS = [
  'i', 'j', 'group', 'guaranteed', 'type', 'axis',
  'dxPts', 'dyPts', 'dFwhm', 'dVis', 'ratioA', 'ratioW', 'deltaEta',
];

let dirA;
let dirB;
let outA;
let outB;

function runGenerator(outDir) {
  return execFileSync('node', [scriptPath, ...CLI_ARGS, '--out', outDir], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

beforeAll(() => {
  dirA = mkdtempSync(join(tmpdir(), 'jres-regression-a-'));
  dirB = mkdtempSync(join(tmpdir(), 'jres-regression-b-'));
  try {
    outA = { stdout: runGenerator(dirA) };
    outB = { stdout: runGenerator(dirB) };
  } catch (error) {
    throw new Error(
      `generator failed:\n${error.stdout ?? ''}\n${error.stderr ?? error.message}`,
    );
  }
  outA.manifest = readFileSync(join(dirA, 'manifest.jsonl'));
  outB.manifest = readFileSync(join(dirB, 'manifest.jsonl'));
  outA.entries = outA.manifest.toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
  outA.dataset = JSON.parse(readFileSync(join(dirA, 'dataset.json'), 'utf8'));
}, 120_000);

afterAll(() => {
  rmSync(dirA, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });
});

// ─────────────────────────── helpers ───────────────────────────
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function padId(id, n) {
  return String(id).padStart(Math.max(4, String(n - 1).length), '0');
}

// mirrors the script's exact largest-remainder quota (regression guard)
function snrQuotas(n, bands) {
  const raw = bands.map((b) => n * b.p);
  const q = raw.map((v) => Math.floor(v));
  let rest = n - q.reduce((s, v) => s + v, 0);
  const order = raw
    .map((v, k) => [v - Math.floor(v), k])
    .sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let i = 0; rest > 0; i++, rest--) q[order[i % order.length][1]]++;
  return q;
}

function bandIndexOf(A, sd, bands) {
  const snr = A / sd;
  for (let k = 0; k < bands.length; k++) {
    const hi = bands[k].hi === null ? Infinity : bands[k].hi;
    if (snr >= bands[k].lo && snr < hi) return k;
  }
  return snr < bands[bands.length - 1].lo ? bands.length - 1 : 0;
}

function loadDataset(dir) {
  const dj = JSON.parse(readFileSync(join(dir, 'dataset.json'), 'utf8'));
  const nx = dj.grid.x;
  const ny = dj.grid.y;
  const len = nx * ny;
  const spectra = [];
  const labels = [];
  for (let id = 0; id < dj.config.nSpectra; id++) {
    const p = padId(id, dj.config.nSpectra);
    spectra.push(readFileSync(join(dir, 'spectra', `${p}.bin`)));
    labels.push(readFileSync(join(dir, 'labels', `${p}.bin`)));
  }
  return { dj, nx, ny, len, spectra, labels };
}

// ─────────────────────────── tests ───────────────────────────
describe('generate2DDataset end-to-end regression', () => {
  it('runs the full pipeline and its built-in --check passes', () => {
    expect(outA.stdout).toContain('✔ all checks passed');
    expect(outA.stdout).toContain('band quotas exact: 2/2 spectra (max deviation 0)');
    expect(outA.stdout).toContain('ghost overlaps: intra-unit 0 (must be 0)');
  });

  it('is deterministic: same seed ⇒ byte-identical manifest, spectra and labels', () => {
    expect(outA.manifest.equals(outB.manifest)).toBe(true);
    const a = loadDataset(dirA);
    const b = loadDataset(dirB);
    expect(a.spectra.map(sha256)).toEqual(b.spectra.map(sha256));
    expect(a.labels.map(sha256)).toEqual(b.labels.map(sha256));
    // dataset.json only differs in the generation timestamp and the output dir
    const strip = (d) => {
      const { generatedAt, config, ...rest } = d;
      const { outDir, ...configRest } = config;
      return { ...rest, config: configRest };
    };
    expect(strip(a.dj)).toEqual(strip(b.dj));
  });

  it('golden: manifest digest is unchanged (update with `vitest -u` on purpose)', () => {
    expect(sha256(outA.manifest)).toMatchSnapshot();
  });

  it('dataset contract: files, schema and invariants hold', () => {
    const { dj, nx, ny, len, spectra, labels } = loadDataset(dirA);
    const n = dj.config.nSpectra;
    // files on disk with the documented shapes
    expect(readdirSync(join(dirA, 'spectra')).sort()).toEqual(
      Array.from({ length: n }, (_, i) => `${padId(i, n)}.bin`).sort(),
    );
    for (const buf of spectra) expect(buf.length).toBe(len * 4); // float32
    for (const buf of labels) expect(buf.length).toBe(len); // uint8

    // dataset.json contract
    expect(dj.kind).toBe('jres-peak-picking-2d');
    expect(dj.storage.spectra).toMatchObject({ dtype: 'float32', shape: [ny, nx], rowMajor: true });
    expect(dj.storage.labels).toMatchObject({ dtype: 'uint8', shape: [ny, nx], rowMajor: true });
    expect(dj.split.nTrain + dj.split.nVal).toBe(n);
    const trainSet = new Set(dj.split.train);
    for (const v of dj.split.val) expect(trainSet.has(v)).toBe(false);

    const bands = dj.config.snr.bands;
    for (const e of outA.entries) {
      // manifest schema
      for (const p of e.peaks) {
        for (const field of REQUIRED_PEAK_FIELDS) {
          expect(p, `spectrum ${e.id} peak missing field ${field}`).toHaveProperty(field);
        }
        expect(p.pixelSet.length).toBeGreaterThan(0);
      }
      for (const o of e.overlaps) {
        for (const field of REQUIRED_OVERLAP_FIELDS) {
          expect(o, `spectrum ${e.id} overlap missing field ${field}`).toHaveProperty(field);
        }
      }
      // peak count within target ±2 (J-multiplet shifts it)
      expect(Math.abs(e.peaks.length - dj.config.peaksTarget)).toBeLessThanOrEqual(2);
      // groups are from the known set and composition families are present
      const groups = new Set(e.peaks.map((p) => p.group));
      for (const g of groups) {
        expect(['isolated', 'pair', 'shoulder', 'triple', 'multiplet', 'demoted']).toContain(g);
      }
      expect(groups.has('isolated')).toBe(true);
      expect(groups.has('pair')).toBe(true);
      // labels: byte-exact sub-pixel rule
      const expected = new Uint8Array(len);
      for (const p of e.peaks) {
        for (const [row, col] of p.pixelSet) expected[row * nx + col] = 1;
      }
      const lab = new Uint8Array(
        labels[e.id].buffer,
        labels[e.id].byteOffset,
        len,
      );
      let mismatches = 0;
      for (let i = 0; i < len; i++) if (expected[i] !== lab[i]) mismatches++;
      expect(mismatches, `spectrum ${e.id} label bytes`).toBe(0);
      // SNR band quotas exact per spectrum
      const quota = snrQuotas(e.peaks.length, bands);
      const counts = new Array(bands.length).fill(0);
      for (const p of e.peaks) {
        counts[bandIndexOf(p.A, e.noise.sd, bands)]++;
      }
      expect(counts, `spectrum ${e.id} SNR band counts`).toEqual(quota);
      // SD sentinel: min(A) === aMin exactly
      const minA = Math.min(...e.peaks.map((p) => p.A));
      expect(minA).toBe(dj.config.aMin);
      // guaranteed heterogeneity pair present and visible
      const g = e.overlaps.find((o) => o.guaranteed);
      expect(g, `spectrum ${e.id} guaranteed pair`).toBeDefined();
      expect(g.ratioA).toBeGreaterThanOrEqual(dj.config.overlap.hetero.ratioA);
      expect(g.ratioW).toBeGreaterThanOrEqual(dj.config.overlap.hetero.ratioW);
      expect(e.ghostAccidental).toBe(0);
    }
  });
});
