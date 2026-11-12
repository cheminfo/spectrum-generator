#!/usr/bin/env node
/**
 * scripts/generate2DDataset.mjs
 *
 * Definitive JRES 2D synthetic dataset generator for peak-picking training.
 * Design: docs/jres-dataset-plan.md — spectrum-generator/JRES plan merged with
 * the MR-Ai P3 "2D-US elongated in F1" training-dataset requirements.
 *
 * Nomenclature (mandatory in code and docs):
 *   Γ (gammaX / gammaY) = FWHM in grid points, per axis
 *   η (etaX / etaY)      = Lorentzian fraction (shape / tails), per axis
 *                          (η=0 gaussian, η=1 lorentzian; controls ONLY the tails)
 *   r                    = Γ_F1 / Γ_F2 — drawn per peak, median reported per spectrum
 * Axes (NMR convention): x = F2 (direct, narrow) · y = F1 (indirect, elongated).
 *
 * Key invariants:
 *   - grid from=0 → to=nb-1 ⇒ 1 data unit = 1 grid point ⇒ fwhm passed in points
 *   - single library-convention boundary: toLibMu(η) = 1 − η (lib μ = gaussian ratio)
 *   - amplitudes: 4 orders of magnitude + EXACT per-spectrum SNR quotas (CONFIG.snr)
 *     ⇒ the configured distribution (84/15/1 by default) holds by construction
 *   - noise: gaussian, SD = min(A) = aMin (sentinel peak), added after clean render
 *   - intended overlaps satisfy ratioA ≤ 1/ratioFloor; accidental overlaps are
 *     valid only when their weaker peak is not a training target (no ghost labels)
 *   - labels combine clean-render maximum ownership with metadata-only sub-pixel
 *     geometry (0.25–0.75 per axis), never the noisy signal
 *
 * Examples:
 *   node scripts/generate2DDataset.mjs --n 5 --out dataset-smoke
 *   node scripts/generate2DDataset.mjs --n 1000
 *   node scripts/generate2DDataset.mjs --check            # validate existing ./dataset
 * (run with -h for all options)
 */

import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { Spectrum2DGenerator } from 'spectrum-generator';
import { createRandomArray } from 'ml-spectra-processing';

// ─────────────────── CONFIG (every value CLI-overridable) ───────────────────
const CONFIG = {
  nSpectra: 1000,
  peaksTarget: 2700, // target peaks/spectrum (J-multiplet shifts it by ±1)
  // x = F2 (direct) · y = F1 (indirect, elongated). Matches the native processed
  // Bruker grid of the intersalt J-resolved cohort (300/300 spectra are 256x16384),
  // so inference needs no resampling of the experimental data.
  nbPoints: { x: 16384, y: 256 },
  // Renderer shape. gaussian2D is what the dependency actually provides; the
  // η (Lorentzian fraction) of every peak is still generated and recorded in
  // the labels, so switching to pseudo-Voigt later does not change the labels.
  // FWHM — the geometry under test — is identical either way.
  peakShape: 'gaussian',
  aMin: 1e-4, // amplitude floor → log-uniform A ⇒ 4 orders of dynamic range
  aMax: 1,
  // Calibrated on 300 real spectra, pooled over ~574k peaks:
  // Γ_F1 5.99/7.75/9.80 and Γ_F2 5.44/6.70/9.26 (p25/p50/p75), r 0.74/1.17/1.52.
  rRange: [0.6, 2.0], // r = Γ_F1/Γ_F2, truncation bounds around the measured p25-p75
  gammaXRange: [4, 11], // Γ_F2 in grid points (Γ_F1 = r · Γ_F2)
  // Sampling laws fitted to the pooled distribution of ~574k peaks measured on 300
  // real J-resolved spectra. Two things make this a CALIBRATION, not a copy:
  //  1. the real laws are right-skewed (mass at narrow widths, long tail of wide
  //     peaks), so a uniform cannot match p25/p50/p75 at once;
  //  2. the estimator (8-sigma local maxima + contiguous FWHM on a rendered profile)
  //     is COMPRESSIVE: pixel quantisation widens narrow peaks and neighbour overlap
  //     truncates wide ones, so nominal Γ never equals the measured Γ. The `mu`/`sigma`
  //     below are the nominal parameters that reproduce the measured percentiles after
  //     that estimator runs — they are deliberately not the measured percentiles.
  // gammaXRange and rRange stay as the truncation bounds the checks honour.
  //
  // These are the first fitted values and they are the best measured so far. A
  // second iteration that widened rRange to [0.2,3.5] and raised sigma at the same
  // time made things WORSE (F1 p75 +39.9%, amplitude median 0.0115): rRange couples
  // strongly into Γ_F1 p75 through r·Γ_F2, so the correction is not separable and
  // must be fitted one parameter at a time over more spectra than the 3 used here
  // (3 spectra put ~2-3% of sampling noise on every percentile, which is the same
  // order as the residual error being chased).
  distributions: {
    // measured p25/p50/p75 = 5.44/6.70/9.26 px
    gammaX: { mu: Math.log(6.7), sigma: 0.394 },
    // measured p25/p50/p75 = 0.74/1.17/1.52; r < 1 means Γ_F1 < Γ_F2, which is
    // real: 25% of peaks sit below r = 0.74
    r: { mu: Math.log(1.174), sigma: 0.533 },
    // measured median 0.1% of the maximum, 0.4% of peaks above 10%
    amplitude: { mu: Math.log(1e-3), sigma: 1.741 },
  },
  // Label audit threshold in noise sigmas: a rendered peak only becomes a training
  // target if it owns a local maximum of the rendered profile at or above this
  // multiple of SD. 8 matches the estimator used on the real spectra; lowering it
  // labels more peaks but re-admits peaks that only fuse into a neighbour's maximum,
  // which is the false negative the audit exists to remove. See auditLabels() and
  // scripts/reauditDataset.mjs, which rewrites labels without re-rendering.
  auditSigma: 8,
  classes: { PG: 0.15, PL: 0.15, MIX: 0.7 }, // fixed counts, seed-shuffled order
  composition: { isolated: 0.4, pairs: 0.4, triples: 0.1, shoulders: 0.1 },
  overlap: {
    dEmphasisProb: 0.7, // P(separation drawn from the emphasis band)
    dEmphasis: [0.5, 2.5], // resolved/unresolved transition zone (MR-Ai Fig. 8)
    dFull: [0.3, 5],
    dShoulder: [0.3, 1.0], // fused maxima ("hombros extremos", MR-Ai §5.1)
    dCluster: [0.8, 2.0], // triple/cluster member distances
    orientation: { y: 0.5, x: 0.25, diag: 0.25 }, // y = separation only in F1
    alignJitterPts: [0.5, 2], // aligned-axis offset for one-axis overlaps
    ratioWeakProb: 0.5, // P(weak/strong amplitude ratio drawn from ratioWeak)
    ratioWeak: [0.05, 0.3],
    ratioFull: [0.05, 1],
    // visibility invariant (v3): peaks closer than dVisible (in FWHM of the LARGER Γ per
    // axis) must satisfy ratioA ≤ 1/ratioFloor ⇒ the strong peak is always visibly deformed
    // and the weak label is never a ghost. Scope 'overlapping' = only for dVis < dVisible.
    ratioFloor: 0.2,
    dVisible: 2.0,
    ratioFloorScope: 'overlapping', // 'overlapping' | 'always'
    hetero: {
      ratioA: 1.5, // guaranteed pair: A_max/A_min ≥ 1.5 (upper bound 1/ratioFloor = 5)
      ratioW: 1.5, // guaranteed pair: Γ ratio ≥ 1.5 (same on both axes)
      deltaEta: 0.3, // guaranteed pair (MIX): |Δη| ≥ 0.3 in some axis
      softRatioW: 1.2, // secondary overlaps: must differ in width …
      softDeltaEta: 0.2, // … or in shape
    },
  },
  multiplet: {
    pMix: 0.3, // fraction of MIX spectra with one J-multiplet
    jRangePts: [1, 5], // line separation in F1, grid points
    patterns: [[1, 1], [1, 2, 1], [1, 3, 3, 1]],
  },
  noise: { on: true, distribution: 'normal', edgeFraction: 0.5 },
  // SNR band plan (v3). A log-uniform amplitude law can only produce
  // p₂/p₃ = log₁₀(10/3)/log₁₀(3) ≈ 1.096, so the target distribution is imposed with EXACT
  // per-spectrum quotas instead of being expected from the sampling.
  // Bands are in SNR units (A/SD), ordered strongest → weakest; p must sum to 1.
  snr: {
    bands: [
      { name: 'solid', lo: 10, hi: null, p: 0.84 }, // SNR > 10
      { name: 'gray', lo: 3, hi: 10, p: 0.15 }, // 3 < SNR < 10
      // The 1-3σ band exists to host the sentinel peak that pins SD = aMin (and for
      // realism: real spectra are full of sub-threshold bumps). It used to pollute the
      // labels, but the label audit now drops every peak without its own 8σ maximum,
      // so none of these ever becomes a training target. 1% keeps enough candidates
      // for the sentinel to find an isolated one.
      { name: 'detect', lo: 1, hi: 3, p: 0.01 }, // sentinel + sub-threshold realism
    ],
    pinSd: true, // sentinel peak ⇒ min(A) === aMin ⇒ SD exact (do not disable in v3)
  },
  split: { trainFraction: 0.8 }, // 4:1
  isolatedFwhm: 4, // isolated: > 4·FWHM from every peak in BOTH axes
  seed: 42,
  outDir: 'dataset',
};

// ─────────────────────────────────── CLI ───────────────────────────────────
function usage() {
  console.log(`Usage: node scripts/generate2DDataset.mjs [options]
  --n <int>        number of spectra            (default 1000)
  --nb <WxH>       grid, x=F2 y=F1              (default ${CONFIG.nbPoints.x}x${CONFIG.nbPoints.y})
  --peaks <int>    peaks per spectrum (target)  (default ${CONFIG.peaksTarget})
  --seed <int>     master RNG seed              (default 42)
  --out <dir>      output directory             (default dataset)
  --noise <on|off> gaussian noise SD = A_min    (default on)
  --a-min <f>      amplitude floor              (default ${CONFIG.aMin})
  --a-max <f>      amplitude ceiling            (default 1)
  --r-min <f>      elongation r minimum         (default ${CONFIG.rRange[0]})
  --r-max <f>      elongation r maximum         (default ${CONFIG.rRange[1]})
  --snr <a/b/c>    SNR band quotas in %         (default ${CONFIG.snr.bands.map((b) => 100 * b.p).join('/')})
  --snr-scope <s>  ratioFloor scope: overlapping|always (default overlapping)
  --ratio-floor <f> weak/strong ratio floor for overlaps (default 0.2)
  --d-visible <f>  overlap threshold in FWHM   (default 2)
  --split <f>      train fraction (4:1 => 0.8)  (default 0.8)
  --audit-sigma <f> label audit threshold in noise sigmas (default ${CONFIG.auditSigma})
  --check          with --n: generate then validate; alone: validate existing dataset
  -h, --help       show this help`);
}
function parseCLI(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--n': out.n = Number(next()); break;
      case '--nb': {
        const m = String(next()).split('x');
        out.nb = { x: Number(m[0]), y: Number(m[1]) };
        break;
      }
      case '--peaks': out.peaks = Number(next()); break;
      case '--seed': out.seed = Number(next()); break;
      case '--out': out.outDir = String(next()); break;
      case '--noise': out.noise = String(next()); break;
      case '--a-min': out.aMin = Number(next()); break;
      case '--a-max': out.aMax = Number(next()); break;
      case '--r-min': out.rMin = Number(next()); break;
      case '--r-max': out.rMax = Number(next()); break;
      case '--shape': out.peakShape = String(next()); break;
      case '--snr': out.snr = String(next()); break;
      case '--snr-scope': out.snrScope = String(next()); break;
      case '--ratio-floor': out.ratioFloor = Number(next()); break;
      case '--d-visible': out.dVisible = Number(next()); break;
      case '--split': out.trainFraction = Number(next()); break;
      case '--audit-sigma': out.auditSigma = Number(next()); break;
      case '--check': out.check = true; break;
      case '--help': case '-h': out.help = true; break;
      default: throw new Error(`unknown option: ${a}`);
    }
  }
  return out;
}
function buildConfig(cli) {
  const c = JSON.parse(JSON.stringify(CONFIG));
  if (cli.n !== undefined) c.nSpectra = cli.n;
  if (cli.nb) c.nbPoints = cli.nb;
  if (cli.peaks !== undefined) c.peaksTarget = cli.peaks;
  if (cli.seed !== undefined) c.seed = cli.seed;
  if (cli.outDir) c.outDir = cli.outDir;
  if (cli.noise) {
    if (cli.noise !== 'on' && cli.noise !== 'off') throw new Error('--noise must be on|off');
    c.noise.on = cli.noise === 'on';
  }
  if (cli.aMin !== undefined) c.aMin = cli.aMin;
  if (cli.aMax !== undefined) c.aMax = cli.aMax;
  if (cli.rMin !== undefined) c.rRange[0] = cli.rMin;
  if (cli.rMax !== undefined) c.rRange[1] = cli.rMax;
  if (cli.peakShape !== undefined) c.peakShape = cli.peakShape;
  // ml-peak-shape-generator@5.6.0 ships only gaussian2D, so asking for a
  // pseudo-Voigt fails deep inside the renderer. Fail loudly here instead.
  if (c.peakShape !== 'gaussian') {
    throw new Error(
      `peakShape '${c.peakShape}' is not renderable: the installed ` +
        'ml-peak-shape-generator only provides gaussian2D',
    );
  }
  if (cli.trainFraction !== undefined) c.split.trainFraction = cli.trainFraction;
  if (cli.ratioFloor !== undefined) c.overlap.ratioFloor = cli.ratioFloor;
  if (cli.dVisible !== undefined) c.overlap.dVisible = cli.dVisible;
  if (cli.auditSigma !== undefined) c.auditSigma = cli.auditSigma;
  if (cli.snrScope !== undefined) {
    if (cli.snrScope !== 'overlapping' && cli.snrScope !== 'always') {
      throw new Error('--snr-scope must be overlapping|always');
    }
    c.overlap.ratioFloorScope = cli.snrScope;
  }
  if (cli.snr !== undefined) {
    const p = String(cli.snr).split('/').map(Number);
    if (p.length !== c.snr.bands.length || p.some((v) => !Number.isFinite(v) || v < 0)) {
      throw new Error(`--snr must be ${c.snr.bands.length} non-negative numbers (e.g. 70/25/5)`);
    }
    const sum = p.reduce((s, v) => s + v, 0);
    if (Math.abs(sum - 100) > 1e-9) throw new Error(`--snr percentages must sum to 100 (got ${sum})`);
    p.forEach((v, k) => {
      c.snr.bands[k].p = v / 100;
    });
  }
  if (!Number.isInteger(c.nSpectra) || c.nSpectra < 1) throw new Error('--n must be a positive integer');
  if (!Number.isInteger(c.nbPoints.x) || !Number.isInteger(c.nbPoints.y) ||
      c.nbPoints.x < 16 || c.nbPoints.y < 16) {
    throw new Error('grid dimensions must be integers >= 16');
  }
  if (!Number.isFinite(c.split.trainFraction) ||
      c.split.trainFraction < 0 || c.split.trainFraction > 1) {
    throw new Error('--split must be a finite number in [0, 1]');
  }
  if (!(c.aMin > 0 && c.aMax > c.aMin)) throw new Error('require 0 < a-min < a-max');
  // r < 1 (Γ_F1 narrower than Γ_F2) is physically real: across 300 intersalt J-resolved
  // spectra, 25% of peaks sit below r = 0.74, so the old "F1 is always the elongated
  // axis" assumption does not hold on real data. Only positivity and ordering required.
  if (!(c.rRange[0] > 0 && c.rRange[1] > c.rRange[0])) throw new Error('require 0 < r-min < r-max');
  if (!Number.isInteger(c.peaksTarget) || c.peaksTarget < 6) {
    throw new Error('--peaks must be an integer >= 6');
  }
  // ── SNR band plan sanity (v3) ──
  const B = c.snr.bands;
  const pSum = B.reduce((s, b) => s + b.p, 0);
  if (Math.abs(pSum - 1) > 1e-9) throw new Error(`snr.bands p must sum to 1 (got ${pSum})`);
  if (B[0].hi !== null) throw new Error('snr.bands[0].hi must be null (open top band)');
  if (B[B.length - 1].lo !== 1) throw new Error('snr.bands[last].lo must be 1 (SD anchored at aMin)');
  for (let k = 0; k < B.length; k++) {
    const hiK = B[k].hi === null ? Infinity : B[k].hi;
    if (!(B[k].lo < hiK)) throw new Error(`snr.bands[${k}] must have lo < hi`);
  }
  for (let k = 1; k < B.length; k++) {
    if (B[k].hi !== B[k - 1].lo) {
      throw new Error(`snr.bands must be contiguous (band ${k} hi ≠ band ${k - 1} lo)`);
    }
  }
  const O = c.overlap;
  if (!(O.ratioFloor > 0 && O.ratioFloor <= 1)) throw new Error('require 0 < ratio-floor ≤ 1');
  if (!(O.dVisible > 0)) throw new Error('require d-visible > 0');
  if (!Number.isFinite(c.auditSigma) || c.auditSigma <= 0) {
    throw new Error('require audit-sigma > 0');
  }
  if (O.hetero.ratioA < 1) throw new Error('require hetero.ratioA ≥ 1');
  if (O.hetero.ratioA > 1 / O.ratioFloor + 1e-9) {
    throw new Error('hetero.ratioA must be ≤ 1/ratioFloor so the guaranteed pair is visible');
  }
  if (!c.snr.pinSd) throw new Error('snr.pinSd = false is not supported (SD is pinned by the sentinel)');
  // feasibility: the weakest band must fit in the free (isolated) peaks ⇒ SD sentinel exists
  const quota = snrQuotas(c.peaksTarget, B);
  const pairGroups = Math.max(1, Math.round((c.peaksTarget * c.composition.pairs) / 2));
  const shoulderGroups = Math.max(1, Math.round((c.peaksTarget * c.composition.shoulders) / 2));
  const tripleGroups = Math.max(1, Math.round((c.peaksTarget * c.composition.triples) / 3));
  const weakMembers = pairGroups + shoulderGroups;
  const freePeaks = c.peaksTarget - (2 * weakMembers + 3 * tripleGroups);
  if (freePeaks < 1) throw new Error('composition/peaks inconsistent (no free peaks)');
  if (quota[quota.length - 1] < 1) {
    throw new Error('snr.pinSd requires a weakest-band quota of at least one peak');
  }
  if (quota[quota.length - 1] > freePeaks) {
    throw new Error(
      `snr quota of the weakest band (${quota[quota.length - 1]}) exceeds the free peaks (${freePeaks})`,
    );
  }
  if (weakMembers < 1) throw new Error('composition/pairs inconsistent');
  c.spectraDir = join(c.outDir, 'spectra');
  c.labelsDir = join(c.outDir, 'labels');
  const [r0, r1] = c.rRange;
  c.rBins = [0, 1, 2, 3].map((k) => [r0 + ((r1 - r0) * k) / 4, r0 + ((r1 - r0) * (k + 1)) / 4]);
  c.padId = (id) => String(id).padStart(Math.max(4, String(c.nSpectra - 1).length), '0');
  return c;
}

// ─────────────────────────────────── utils ──────────────────────────────────
const SUBPIX = { lo: 0.25, hi: 0.75 }; // MR-Ai §7.1 sub-pixel label rule
const toLibMu = (eta) => 1 - eta; // lib μ = gaussian ratio (single boundary)
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const uniform = (rng, lo, hi) => lo + (hi - lo) * rng();
const logUniform = (rng, lo, hi) => Math.exp(uniform(rng, Math.log(lo), Math.log(hi)));
function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
const clampCoord = (v, nb) => Math.min(Math.max(v, 1), nb - 2);
// ─────────────── edge margin ───────────────
// Experimental spectra never contain a peak truncated by the acquisition window. With
// Γ_F1 up to r_max · Γ_F2,max ≈ 18 px on a 256-row axis, a fixed 1 px (or 2%) margin
// leaves peaks half outside the window, so the margin is proportional to each peak's Γ.
const EDGE_MARGIN_K = 1.5;
function edgeMargin(n, gamma) {
  return Math.min(Math.floor(EDGE_MARGIN_K * gamma), Math.floor((n - 1) / 3));
}
function placeAxis(rng, n, gamma) {
  const m = edgeMargin(n, gamma);
  return uniform(rng, m, n - 1 - m);
}
// same as clampCoord, but keeps the peak inside its own Γ-margin instead of parking it
// at 1 / n-2 — that is what left cluster members glued to the acquisition edge.
function clampCoordMargin(x, n, gamma) {
  const m = edgeMargin(n, gamma);
  const hi = Math.max(n - 1 - m, m);
  return Math.min(Math.max(x, m), hi);
}

// Label audit: a rendered peak is only a training target if it produces its own local
// maximum at or above cfg.auditSigma (default 8σ) on a 5×5 maximum filter, the same
// estimator used to measure the real spectra.
// Fused peaks stay in the spectrum — their mass is what deforms the visible peak — but
// labelling them would guarantee a false negative.
//
// Ownership of a maximum: the clean render is the SUM of the peaks' own profiles, so a
// maximum belongs to whichever peak put the most mass on that pixel; distance only
// breaks exact ties. NOT the nearest peak centre (the first implementation): in a fused
// pair the maximum can sit closer to the WEAK peak's centre than to the strong one's,
// and the nearest rule then hands it to a peak contributing a fraction of the height
// there (measured on the real cohort: 11.6× less than the peak that owns it). That both
// labels a false target and leaves the true owner unlabelled.
function ownershipMap(peaks, flat, nx, ny, sd, sigma = cfg?.auditSigma ?? 8) {
  const thr = sigma * sd;
  const isMax = new Uint8Array(nx * ny);
  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < nx; j++) {
      const v = flat[i * nx + j];
      if (v < thr) continue;
      let ok = 1;
      for (let di = -2; di <= 2 && ok; di++) {
        const ii = i + di;
        if (ii < 0 || ii >= ny) continue;
        for (let dj = -2; dj <= 2; dj++) {
          const jj = j + dj;
          if (jj < 0 || jj >= nx) continue;
          if (flat[ii * nx + jj] > v) { ok = 0; break; }
        }
      }
      if (ok) isMax[i * nx + j] = 1;
    }
  }
  // Candidates: every peak whose own reach covers the maximum pixel. Two Γ keeps the
  // truncated tail below ~1e-5·A, so nothing that could win a maximum is skipped.
  const owners = new Map();
  for (const [index, p] of peaks.entries()) {
    const rx = Math.max(2, Math.ceil(2 * p.gx));
    const ry = Math.max(2, Math.ceil(2 * p.gy));
    const c0 = Math.round(p.x), r0 = Math.round(p.y);
    for (let di = -ry; di <= ry; di++) {
      const ii = r0 + di;
      if (ii < 0 || ii >= ny) continue;
      for (let dj = -rx; dj <= rx; dj++) {
        const jj = c0 + dj;
        if (jj < 0 || jj >= nx) continue;
        const key = ii * nx + jj;
        if (!isMax[key]) continue;
        const dx = (p.x - jj) / p.gx;
        const dy = (p.y - ii) / p.gy;
        const value = p.A * Math.exp(-4 * Math.LN2 * (dx * dx + dy * dy));
        const distance = Math.hypot(p.x - jj, p.y - ii);
        const current = owners.get(key);
        if (
          !current || value > current.value ||
          (value === current.value && distance < current.distance)
        ) {
          owners.set(key, { index, value, distance });
        }
      }
    }
  }
  return owners;
}

function auditLabels(peaks, flat, nx, ny, sd, sigma = cfg?.auditSigma ?? 8) {
  const owners = ownershipMap(peaks, flat, nx, ny, sd, sigma);
  return new Set([...owners.values()].map(({ index }) => peaks[index]));
}

function axisPixelSet(center) {
  const i0 = Math.floor(center);
  const f = center - i0;
  if (f < SUBPIX.lo) return [i0]; // maximum on a defined point
  if (f > SUBPIX.hi) return [i0 + 1];
  return [i0, i0 + 1]; // maximum between two points ⇒ both adjacent pixels = 1
}
function pickOrientation(rng) {
  const o = cfg.overlap.orientation;
  const u = rng();
  if (u < o.y) return 'y'; // separation mainly along F1 (JRES: same F2, split F1)
  if (u < o.y + o.x) return 'x';
  return 'diag';
}
function axisFactor(eta, A, aMinSpec) {
  // painting window such that the truncated tail stays ≤ edgeFraction·A_min/A
  const v = Math.min(0.5, (cfg.noise.edgeFraction * aMinSpec) / A);
  const xg = Math.sqrt(Math.log(1 / v) / (4 * Math.LN2)); // gaussian reach (Γ units)
  const xl = eta > v ? 0.5 * Math.sqrt(eta / v - 1) : 0; // lorentzian-tail reach (η ≤ v ⇒ never reaches v)
  return 2 * Math.max(xg, xl, 1.2) * 1.15; // factor = 2·halfWidth/Γ, +15% margin
}
const streamSeed = (seed, id) => (seed + id * 1013904223) >>> 0;
function sampleEtaAxis(rng) {
  const p = rng();
  if (p < 0.15) return 0; // pure gaussian on this axis
  if (p < 0.3) return 1; // pure lorentzian on this axis
  return rng();
}

// ────────────── spatial hash (efficient isolation placement) ──────────────
const CELL_X = 32;
const CELL_Y = 64;
class SpatialHash {
  constructor() { this.cells = new Map(); }
  insert(idx, p) {
    const k = `${Math.floor(p.x / CELL_X)},${Math.floor(p.y / CELL_Y)}`;
    let arr = this.cells.get(k);
    if (!arr) this.cells.set(k, (arr = []));
    arr.push(idx);
  }
  forEachNear(x, y, rx, ry, cb) {
    const cx0 = Math.floor((x - rx) / CELL_X), cx1 = Math.floor((x + rx) / CELL_X);
    const cy0 = Math.floor((y - ry) / CELL_Y), cy1 = Math.floor((y + ry) / CELL_Y);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const arr = this.cells.get(`${cx},${cy}`);
        if (arr) for (const idx of arr) cb(idx);
      }
    }
  }
}
// number of peaks inside the candidate's isolation box (both axes ≤ 4·FWHM)
function violationCount(peak, peaks, hash) {
  const F = cfg.isolatedFwhm;
  const rx = F * Math.max(peak.gx, cfg.gammaXRange[1]);
  const ry = F * Math.max(peak.gy, cfg.gammaXRange[1] * cfg.rRange[1]);
  let n = 0;
  hash.forEachNear(peak.x, peak.y, rx, ry, (idx) => {
    const q = peaks[idx];
    const mX = F * Math.max(peak.gx, q.gx);
    const mY = F * Math.max(peak.gy, q.gy);
    if (Math.abs(peak.x - q.x) <= mX && Math.abs(peak.y - q.y) <= mY) n++;
  });
  return n;
}
function bruteIsolated(p, peaks) {
  const F = cfg.isolatedFwhm;
  for (const q of peaks) {
    if (q === p) continue;
    const mX = F * Math.max(p.gx, q.gx);
    const mY = F * Math.max(p.gy, q.gy);
    if (Math.abs(p.x - q.x) <= mX && Math.abs(p.y - q.y) <= mY) return false;
  }
  return true;
}

// ───────────────────────── peak parameter sampling ─────────────────────────
function samplePeakParams(rng, cls, nextR) {
  const gx = sampleGx(rng, cfg.gammaXRange[0], cfg.gammaXRange[1]);
  const gy = gx * nextR(); // r = Γ_F1 / Γ_F2, freshly drawn for this peak
  let ex = 0, ey = 0;
  if (cls === 'MIX') { ex = sampleEtaAxis(rng); ey = sampleEtaAxis(rng); }
  else if (cls === 'PL') { ex = 1; ey = 1; } // PG ⇒ 0/0
  return { gx, gy, ex, ey, A: logUniform(rng, cfg.aMin, cfg.aMax) };
}

// controlled pair / shoulder. kind: 'pair' | 'shoulder'. The FIRST pair of every
// spectrum is the GUARANTEED heterogeneity pair (A + width and, in MIX, shape).
function buildPairGroup(rng, cls, nextR, kind, guaranteed) {
  const O = cfg.overlap, H = O.hetero;
  const base = samplePeakParams(rng, cls, nextR);
  if (guaranteed) {
    // keep the weak partner ≥ aMin while ratio ≤ 1/ratioA
    base.A = logUniform(rng, cfg.aMin * H.ratioA, cfg.aMax);
  }
  base.x = placeAxis(rng, cfg.nbPoints.x, base.gx);
  base.y = placeAxis(rng, cfg.nbPoints.y, base.gy);
  let partner = null;
  if (guaranteed) {
    // NOTE: with Γ_F2 ∈ [gxLo, gxHi] the largest possible ratio is gxHi/gxLo ≈ 1.67,
    // so "ratioW ≥ 1.5" is only feasible at the edges of the range — plain rejection
    // sampling has a ~58% dead zone (base Γ in the middle: no partner can comply).
    // => sample the pair's Γ JOINTLY, by construction:
    const gxLo = cfg.gammaXRange[0], gxHi = cfg.gammaXRange[1];
    partner = samplePeakParams(rng, cls, nextR);
    if (rng() < 0.5) { // base = narrow member
      base.gx = sampleGx(rng, gxLo, gxHi / H.ratioW);
      partner.gx = sampleGx(rng, H.ratioW * base.gx, gxHi);
    } else { // base = wide member
      base.gx = sampleGx(rng, gxLo * H.ratioW, gxHi);
      partner.gx = sampleGx(rng, gxLo, base.gx / H.ratioW);
    }
    base.gy = base.gx * nextR(); // each member draws its own r
    partner.gy = partner.gx * nextR();
    if (cls === 'MIX') { // |Δη| ≥ 0.3 in some axis — resample η only (keep Γ)
      for (let t = 0; t < 200; t++) {
        const dEta = Math.max(Math.abs(base.ex - partner.ex), Math.abs(base.ey - partner.ey));
        if (dEta >= H.deltaEta) break;
        partner.ex = sampleEtaAxis(rng);
        partner.ey = sampleEtaAxis(rng);
      }
    }
  } else {
    // secondary overlaps: must differ in width or shape (rejection; always feasible)
    for (let t = 0; t < 400; t++) {
      const cand = samplePeakParams(rng, cls, nextR);
      const ratioW = Math.max(base.gx, cand.gx) / Math.min(base.gx, cand.gx);
      const dEta = Math.max(Math.abs(base.ex - cand.ex), Math.abs(base.ey - cand.ey));
      if (ratioW >= H.softRatioW || dEta >= H.softDeltaEta) { partner = cand; break; }
    }
    if (!partner) partner = samplePeakParams(rng, cls, nextR); // practically unreachable
  }
  let ratio; // weak/strong (base is the strong member)
  if (guaranteed) ratio = logUniform(rng, O.ratioFull[0], 1 / H.ratioA);
  else {
    ratio = rng() < O.ratioWeakProb
      ? logUniform(rng, O.ratioWeak[0], O.ratioWeak[1])
      : logUniform(rng, O.ratioFull[0], O.ratioFull[1]);
  }
  const hi = guaranteed ? 1 / H.ratioA : 1;
  const lo = Math.max(O.ratioFull[0], cfg.aMin / base.A);
  if (ratio < lo) ratio = logUniform(rng, lo, hi); // never below aMin (resample, no clamp)
  partner.A = base.A * ratio;
  // separation, in FWHM units of the pair mean per axis (MR-Ai §5.2)
  const d = kind === 'shoulder'
    ? logUniform(rng, O.dShoulder[0], O.dShoulder[1])
    : (rng() < O.dEmphasisProb
        ? logUniform(rng, O.dEmphasis[0], O.dEmphasis[1])
        : logUniform(rng, O.dFull[0], O.dFull[1]));
  const gxb = (base.gx + partner.gx) / 2;
  const gyb = (base.gy + partner.gy) / 2;
  const orient = pickOrientation(rng);
  let dx, dy;
  if (orient === 'y') { dy = d * gyb; dx = uniform(rng, O.alignJitterPts[0], O.alignJitterPts[1]); }
  else if (orient === 'x') { dx = d * gxb; dy = uniform(rng, O.alignJitterPts[0], O.alignJitterPts[1]); }
  else { dx = (d * gxb) / Math.SQRT2; dy = (d * gyb) / Math.SQRT2; }
  const sx = rng() < 0.5 ? 1 : -1;
  const sy = rng() < 0.5 ? 1 : -1;
  let px = base.x + dx * sx;
  let py = base.y + dy * sy;
  const mxP = edgeMargin(cfg.nbPoints.x, partner.gx);
  const myP = edgeMargin(cfg.nbPoints.y, partner.gy);
  if (px < mxP || px > cfg.nbPoints.x - 1 - mxP) px = base.x - dx * sx;
  if (py < myP || py > cfg.nbPoints.y - 1 - myP) py = base.y - dy * sy;
  partner.x = clampCoordMargin(px, cfg.nbPoints.x, partner.gx);
  partner.y = clampCoordMargin(py, cfg.nbPoints.y, partner.gy);
  return [base, partner];
}

// triple / cluster; may be built as a J-multiplet instead (same F2, split in F1)
function buildTripleGroup(rng, cls, nextR, asMultiplet) {
  if (asMultiplet) return buildMultiplet(rng, cls, nextR);
  const base = samplePeakParams(rng, cls, nextR);
  base.x = placeAxis(rng, cfg.nbPoints.x, base.gx);
  base.y = placeAxis(rng, cfg.nbPoints.y, base.gy);
  const members = [base];
  for (let k = 0; k < 2; k++) {
    const p = samplePeakParams(rng, cls, nextR);
    const d = logUniform(rng, cfg.overlap.dCluster[0], cfg.overlap.dCluster[1]);
    const gxb = (base.gx + p.gx) / 2, gyb = (base.gy + p.gy) / 2;
    const th = uniform(rng, 0, 2 * Math.PI);
    p.x = clampCoordMargin(base.x + d * gxb * Math.cos(th), cfg.nbPoints.x, p.gx);
    p.y = clampCoordMargin(base.y + d * gyb * Math.sin(th), cfg.nbPoints.y, p.gy);
    members.push(p);
  }
  return members;
}
// J-multiplet: lines share F2 (same chemistry), split along F1 (J, in points)
function buildMultiplet(rng, cls, nextR) {
  const M = cfg.multiplet;
  const pattern = M.patterns[Math.floor(rng() * M.patterns.length)];
  const L = pattern.length;
  const pmax = Math.max(...pattern);
  const pmin = Math.min(...pattern);
  const J = logUniform(rng, M.jRangePts[0], M.jRangePts[1]);
  const proto = samplePeakParams(rng, cls, nextR);
  proto.A = logUniform(rng, (cfg.aMin * pmax) / pmin, cfg.aMax); // weakest line ≥ aMin
  const yMargin = ((L - 1) / 2) * J + 2;
  const x0 = uniform(rng, 2, cfg.nbPoints.x - 3);
  const yM = Math.max(yMargin, edgeMargin(cfg.nbPoints.y, proto.gy));
  const y0 = uniform(rng, 1 + yM, cfg.nbPoints.y - 2 - yM);
  return pattern.map((w, k) => ({
    ...proto,
    A: (proto.A * w) / pmax,
    x: x0,
    y: y0 + (k - (L - 1) / 2) * J,
  }));
}
// isolated peaks: > isolatedFwhm·FWHM from every peak in BOTH axes
function buildIsolated(rng, cls, nextR, peaks, hash) {
  let best = null, bestViol = Infinity;
  for (let t = 0; t < 400; t++) {
    const p = samplePeakParams(rng, cls, nextR);
    p.x = placeAxis(rng, cfg.nbPoints.x, p.gx);
    p.y = placeAxis(rng, cfg.nbPoints.y, p.gy);
    const v = violationCount(p, peaks, hash);
    if (v === 0) return { peak: p, isolated: true };
    if (v < bestViol) { bestViol = v; best = p; }
  }
  return { peak: best, isolated: false }; // demoted (best effort), reported + checked
}
// ─────────────── SNR band plan (v3): exact quotas + overlap visibility ───────────────
// Why quotas: with A ~ log-U and SD = A_min the band fractions are locked to
// p₂/p₃ = log₁₀(10/3)/log₁₀(3) ≈ 1.096, so the target 70/25/5 can NOT be produced by
// sampling. Instead every spectrum gets EXACT quotas (largest remainder) and each amplitude
// is drawn inside its assigned band. SD is pinned to aMin by a sentinel peak.
function snrBands() {
  return cfg.snr.bands;
}
function bandIndexOf(A, sd, bands) {
  const snr = A / sd;
  for (let k = 0; k < bands.length; k++) {
    const hi = bands[k].hi === null ? Infinity : bands[k].hi;
    if (snr >= bands[k].lo && snr < hi) return k;
  }
  return snr < bands[bands.length - 1].lo ? bands.length - 1 : 0;
}
function bandBounds(k, bands) {
  const b = bands[k];
  const hi = b.hi === null ? cfg.aMax : Math.min(b.hi * cfg.aMin, cfg.aMax);
  return [b.lo * cfg.aMin, hi];
}
// Truncated log-normal. Bounds are the ranges the generator already validates, so a
// sampled value never leaves a legal window; the geometric mean of the bounds is the
// last-resort fallback if the truncation is too tight to hit in 1000 draws.
function truncatedLogNormal(rng, mu, sigma, lo, hi) {
  for (let t = 0; t < 1000; t++) {
    const u1 = Math.max(rng(), 1e-12);
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * rng());
    const v = Math.exp(mu + sigma * z);
    if (v >= lo && v <= hi) return v;
  }
  return Math.sqrt(lo * hi);
}
// Γ_F2 inside an arbitrary window, never outside gammaXRange
function sampleGx(rng, lo, hi) {
  const G = cfg.distributions.gammaX;
  return truncatedLogNormal(rng, G.mu, G.sigma, lo, hi);
}

function sampleInBand(rng, k, bands) {
  const [lo, hi] = bandBounds(k, bands);
  if (hi <= lo) return lo;
  const A = cfg.distributions.amplitude;
  return truncatedLogNormal(rng, A.mu, A.sigma, lo, hi);
}
// exact per-spectrum quota: largest-remainder rounding so Σ q_k = n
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
// conservative, amplitude-independent overlap metric: the LARGER Γ per axis
function visDistance(a, b) {
  return Math.hypot(
    (a.x - b.x) / Math.max(a.gx, b.gx),
    (a.y - b.y) / Math.max(a.gy, b.gy),
  );
}
const overlapping = (a, b) => visDistance(a, b) < cfg.overlap.dVisible;

// Assigns the amplitudes of ONE spectrum: exact SNR band quotas + visibility invariant.
// Geometry (x, y, Γ, η) is never touched; factor / aMinSpec / overlaps are derived afterwards.
function applySnrPlan(peaks, overlapsInfo, rng) {
  const O = cfg.overlap;
  const bands = snrBands();
  const K = bands.length;
  const n = peaks.length;
  const lowest = K - 1;
  const quota = snrQuotas(n, bands);
  const avail = quota.slice();
  const bandOf = new Array(n).fill(-1);
  const fits = (need, av) => {
    const c = new Map();
    for (const b of need) c.set(b, (c.get(b) || 0) + 1);
    for (const [b, k] of c) if (av[b] < k) return false;
    return true;
  };

  // units = clusters (pairs / shoulders / triples / multiplets). A member is never stronger
  // than its anchor, so its band index is always ≥ the anchor's.
  const byCluster = new Map();
  peaks.forEach((p, i) => {
    if (p.clusterId < 0) return;
    let u = byCluster.get(p.clusterId);
    if (!u) byCluster.set(p.clusterId, (u = { group: p.group, members: [] }));
    u.members.push(i);
  });
  const units = [...byCluster.values()];
  const guaranteed = new Set();
  for (const o of overlapsInfo) if (o.guaranteed) guaranteed.add(peaks[o.i0].clusterId);
  const inUnit = new Array(n).fill(false);
  for (const u of units) {
    u.members.sort((a, b) => a - b);
    for (const i of u.members) inUnit[i] = true;
    if (u.group === 'multiplet') {
      // fixed J pattern A_k = A_anchor·w_k/pmax: recover rel from the provisional amplitudes
      u.anchor = u.members.reduce((b, i) => (peaks[i].A > peaks[b].A ? i : b), u.members[0]);
      u.rel = u.members.map((i) => peaks[i].A / peaks[u.anchor].A);
    } else {
      u.anchor = u.members[0]; // pairs/shoulders: base (i0) · triples: base (first member)
    }
    u.guaranteed = u.group === 'pair' && guaranteed.has(peaks[u.members[0]].clusterId);
  }
  const free = [];
  for (let i = 0; i < n; i++) if (!inUnit[i]) free.push(i);
  const freeOrder = shuffleInPlace([...free], rng);

  // 1) the weakest band is absorbed by free peaks first: they sit > 4·FWHM from everything
  //    (they never overlap) ⇒ the detection-limit labels do not ghost on top of another peak
  //    and one of them becomes the SD sentinel.
  let fi = 0;
  while (avail[lowest] > 0 && fi < freeOrder.length) {
    bandOf[freeOrder[fi++]] = lowest;
    avail[lowest]--;
  }

  // 2) units: anchor band b0 and member bands ≥ b0; A is drawn inside the assigned bands
  const ratioRangeOf = (u, i) => {
    let lo;
    let hi;
    if (u.guaranteed) [lo, hi] = [O.ratioFull[0], 1 / O.hetero.ratioA];
    else if (u.group === 'triple') [lo, hi] = [O.ratioFloor, 1]; // members tied to the base
    else [lo, hi] = rng() < O.ratioWeakProb ? O.ratioWeak : O.ratioFull;
    if (O.ratioFloorScope === 'always' || overlapping(peaks[u.anchor], peaks[i])) {
      lo = Math.max(lo, O.ratioFloor);
    }
    return [lo, Math.min(hi, 1)];
  };
  for (const u of shuffleInPlace([...units], rng)) {
    const idx = u.members;
    const isMult = u.group === 'multiplet';
    const combos = [];
    if (isMult) {
      for (let b = 0; b < K; b++) combos.push([b]);
    } else if (idx.length === 2) {
      for (let a = 0; a < K; a++) for (let b = a; b < K; b++) combos.push([a, b]);
    } else {
      for (let a = 0; a < K; a++)
        for (let b = a; b < K; b++) for (let c = a; c < K; c++) combos.push([a, b, c]);
    }
    shuffleInPlace(combos, rng);
    const pos = idx.indexOf(u.anchor);
    let placed = false;
    for (const combo of combos) {
      if (!fits(combo, avail)) continue;
      for (let t = 0; t < 40 && !placed; t++) {
        const A0 = sampleInBand(rng, combo[0], bands);
        const As = new Array(idx.length);
        const bs = new Array(idx.length);
        As[pos] = A0;
        bs[pos] = bandIndexOf(A0, cfg.aMin, bands);
        let ok = true;
        if (isMult) {
          for (let m = 0; m < idx.length && ok; m++) {
            if (m === pos) continue;
            As[m] = A0 * u.rel[m];
            bs[m] = bandIndexOf(As[m], cfg.aMin, bands);
            ok = As[m] >= cfg.aMin * (1 - 1e-12) && As[m] <= cfg.aMax * (1 + 1e-12);
          }
          if (ok && !fits(bs, avail)) ok = false;
        } else {
          for (let m = 0; m < idx.length && ok; m++) {
            if (m === pos) continue;
            const [rLo, rHi] = ratioRangeOf(u, idx[m]);
            const [bLo, bHi] = bandBounds(combo[m], bands);
            const lo = Math.max(rLo, bLo / A0);
            const hi = Math.min(rHi, bHi / A0);
            if (lo > hi) {
              ok = false;
              break;
            }
            As[m] = A0 * logUniform(rng, lo, hi);
            bs[m] = bandIndexOf(As[m], cfg.aMin, bands);
            ok = bs[m] === combo[m];
          }
        }
        if (!ok) continue;
        for (const b of bs) avail[b]--;
        idx.forEach((i, m) => {
          bandOf[i] = bs[m];
          peaks[i].A = Math.min(As[m], cfg.aMax);
        });
        placed = true;
      }
      if (placed) break;
    }
    if (!placed) throw new Error('SNR plan: no feasible band combination for a cluster');
  }

  // 3) remaining free peaks take whatever capacity is left
  for (const i of freeOrder) {
    if (bandOf[i] < 0) {
      let b = 0;
      while (b < K && avail[b] <= 0) b++;
      if (b >= K) throw new Error('SNR plan: no band capacity left for free peaks');
      bandOf[i] = b;
      avail[b]--;
    }
    peaks[i].A = sampleInBand(rng, bandOf[i], bands);
  }

  // 4) SD sentinel: pin min(A) === aMin on a free peak of the weakest band. It has no
  //    visibility neighbour, so lowering it can not break the invariant.
  let sentinel = -1;
  if (cfg.snr.pinSd) {
    let bestScore = Infinity;
    for (const i of freeOrder) {
      if (bandOf[i] !== lowest) continue;
      let neigh = 0;
      for (let j = 0; j < n; j++) if (j !== i && overlapping(peaks[i], peaks[j])) neigh++;
      const score = neigh * 1e6 + peaks[i].A;
      if (score < bestScore) {
        bestScore = score;
        sentinel = i;
      }
    }
    if (sentinel < 0 || bestScore >= 1e6) {
      throw new Error('SNR plan: no isolated free peak in the weakest band for the SD sentinel');
    }
    peaks[sentinel].A = cfg.aMin;
  }

  // 5) visibility repair for accidental overlaps between different units
  const isFree = inUnit.map((v) => !v);
  const residual = repairVisibility(peaks, bandOf, bands, rng, sentinel, isFree);

  // 6) self-check: the repair swaps preserve the exact quotas
  const counts = new Array(K).fill(0);
  for (let i = 0; i < n; i++) counts[bandOf[i]]++;
  for (let k = 0; k < K; k++) {
    if (counts[k] !== quota[k]) {
      throw new Error(`SNR plan: band ${k} count ${counts[k]} ≠ quota ${quota[k]}`);
    }
  }
  return residual;
}

// Last resort for accidental overlaps between two different units: translate the weaker
// unit as a RIGID BODY. Internal geometry, amplitudes, bands and quotas stay untouched; only
// the positions (and therefore the labels) move. Returns true if a clean spot was found.
function translateUnitAway(peaks, members, sIdx, rng) {
  const { x: nx, y: ny } = cfg.nbPoints;
  const F = cfg.isolatedFwhm;
  const n = peaks.length;
  const memberSet = new Set(members);
  const base = members.map((i) => ({ x: peaks[i].x, y: peaks[i].y }));
  let cx = 0;
  let cy = 0;
  for (const i of members) {
    cx += peaks[i].x / members.length;
    cy += peaks[i].y / members.length;
  }
  let vx = cx - peaks[sIdx].x;
  let vy = cy - peaks[sIdx].y;
  const norm = Math.hypot(vx, vy) || 1;
  vx /= norm;
  vy /= norm;
  const violates = () => {
    // never translate a unit into the acquisition edge (see edgeMargin)
    for (const i of members) {
      const mX = edgeMargin(nx, peaks[i].gx);
      const mY = edgeMargin(ny, peaks[i].gy);
      if (
        peaks[i].x < mX || peaks[i].x > nx - 1 - mX ||
        peaks[i].y < mY || peaks[i].y > ny - 1 - mY
      ) return true;
    }
    for (const i of members) {
      for (let j = 0; j < n; j++) {
        if (j === i || memberSet.has(j) || !overlapping(peaks[i], peaks[j])) continue;
        const r = Math.max(peaks[i].A, peaks[j].A) / Math.min(peaks[i].A, peaks[j].A);
        if (r > 1 / cfg.overlap.ratioFloor + 1e-9) return true;
      }
    }
    return false;
  };
  const breaksIsolation = () => {
    for (let q = 0; q < n; q++) {
      if (peaks[q].group !== 'isolated' || memberSet.has(q)) continue;
      for (const i of members) {
        const mX = F * Math.max(peaks[q].gx, peaks[i].gx);
        const mY = F * Math.max(peaks[q].gy, peaks[i].gy);
        if (Math.abs(peaks[q].x - peaks[i].x) <= mX && Math.abs(peaks[q].y - peaks[i].y) <= mY) {
          return true;
        }
      }
    }
    return false;
  };
  const pixelsClash = () => {
    const seen = new Set();
    for (const p of peaks) {
      const k = Math.round(p.y) * nx + Math.round(p.x);
      if (seen.has(k)) return true;
      seen.add(k);
    }
    return false;
  };
  const dirs = [
    [vx, vy],
    [-vx, -vy],
  ];
  for (let d = 0; d < 6; d++) {
    const th = uniform(rng, 0, 2 * Math.PI);
    dirs.push([Math.cos(th), Math.sin(th) * 0.4]);
  }
  for (const [ux, uy] of dirs) {
    for (let t = 1; t <= 40; t++) {
      const step = 1 + t * 1.2;
      const ox = ux * step;
      const oy = uy * step;
      let inGrid = true;
      members.forEach((i, k) => {
        const x = base[k].x + ox;
        const y = base[k].y + oy;
        if (x < 1 || x > nx - 2 || y < 1 || y > ny - 2) inGrid = false;
      });
      if (!inGrid) continue;
      members.forEach((i, k) => {
        peaks[i].x = base[k].x + ox;
        peaks[i].y = base[k].y + oy;
      });
      if (!violates() && !breaksIsolation() && !pixelsClash()) return true;
      members.forEach((i, k) => {
        peaks[i].x = base[k].x;
        peaks[i].y = base[k].y;
      });
    }
  }
  return false;
}

// Enforces ratioA ≤ 1/ratioFloor for pairs closer than dVisible. ONLY free peaks (isolated,
// no unit) are ever moved, so a unit's internal ratio laws can never be broken by the repair.
// Returns the residual count (accidental unit↔unit overlaps that cannot be fixed safely).
function repairVisibility(peaks, bandOf, bands, rng, sentinel, isFree) {
  const n = peaks.length;
  const floorRatio = cfg.overlap.ratioFloor;
  const findDonor = (bTo, skip) => {
    for (let d = 0; d < n; d++) {
      if (d !== skip && d !== sentinel && isFree[d] && bandOf[d] === bTo) return d;
    }
    return -1;
  };
  const moveTo = (i, target) => {
    // put peak i as close as possible to `target`, keeping the band counts exact
    const bTo = bandIndexOf(target, cfg.aMin, bands);
    const bFrom = bandOf[i];
    if (bTo !== bFrom) {
      const donor = findDonor(bTo, i);
      if (donor < 0) return false;
      bandOf[donor] = bFrom;
      peaks[donor].A = sampleInBand(rng, bFrom, bands);
      bandOf[i] = bTo;
    }
    const [lo, hi] = bandBounds(bTo, bands);
    peaks[i].A = Math.min(Math.max(target, lo), hi);
    return true;
  };
  for (let iter = 0; iter < 40; iter++) {
    const viol = ghostPairs(peaks);
    if (viol.length === 0) return 0;
    let fixed = 0;
    for (const [i, j] of viol) {
      const w = peaks[i].A <= peaks[j].A ? i : j;
      const s = w === i ? j : i;
      if (isFree[w]) {
        if (moveTo(w, Math.min(peaks[s].A * floorRatio, cfg.aMax))) fixed++;
      } else if (isFree[s]) {
        if (moveTo(s, Math.max(peaks[w].A / floorRatio, cfg.aMin))) fixed++;
      } else if (peaks[w].clusterId >= 0) {
        // both sides belong to units: move the weaker unit as a rigid body (no amplitude,
        // band or quota is touched), then the stronger one as a last resort
        const move = (cid) => {
          const members = [];
          for (let k = 0; k < n; k++) if (peaks[k].clusterId === cid) members.push(k);
          return translateUnitAway(peaks, members, s, rng);
        };
        if (move(peaks[w].clusterId)) fixed++;
        else if (peaks[s].clusterId >= 0 && move(peaks[s].clusterId)) fixed++;
      }
    }
    if (fixed === 0) break;
  }
  return ghostPairs(peaks).length;
}

// ───────────────────────── per-spectrum assembly ─────────────────────────
function buildSpectrumMeta(id, cls, rngS) {
  // r is drawn PER PEAK, not per spectrum: across 300 real J-resolved spectra the
  // per-peak ratio spans 0.68-1.61 WITHIN a single spectrum while the spectrum
  // median moves only 1.9% between samples.
  const nextR = () => {
    const R = cfg.distributions.r;
    return truncatedLogNormal(rngS, R.mu, R.sigma, cfg.rRange[0], cfg.rRange[1]);
  };
  const peaks = [];
  const overlapsInfo = [];
  const hash = new SpatialHash();
  let clusterId = 0;
  const push = (p, group, cid, lineIdx = null) => {
    p.group = group; p.clusterId = cid; p.lineIdx = lineIdx;
    peaks.push(p);
    hash.insert(peaks.length - 1, p);
    return peaks.length - 1;
  };
  const N = cfg.peaksTarget;
  const pairGroups = Math.max(1, Math.round((N * cfg.composition.pairs) / 2));
  const shoulderGroups = Math.max(1, Math.round((N * cfg.composition.shoulders) / 2));
  const tripleGroups = Math.max(1, Math.round((N * cfg.composition.triples) / 3));
  const multipletActive = cls === 'MIX' && rngS() < cfg.multiplet.pMix;

  // 1) controlled pairs — pairs[0] is the guaranteed heterogeneity pair
  for (let g = 0; g < pairGroups; g++) {
    const [b, p] = buildPairGroup(rngS, cls, nextR, 'pair', g === 0);
    const i0 = push(b, 'pair', clusterId);
    const i1 = push(p, 'pair', clusterId);
    overlapsInfo.push({ i0, i1, kind: 'pair', guaranteed: g === 0 });
    clusterId++;
  }
  // 2) extreme shoulders — fused maxima, d < 1·FWHM (MR-Ai §5.1)
  for (let g = 0; g < shoulderGroups; g++) {
    const [b, p] = buildPairGroup(rngS, cls, nextR, 'shoulder', false);
    const i0 = push(b, 'shoulder', clusterId);
    const i1 = push(p, 'shoulder', clusterId);
    overlapsInfo.push({ i0, i1, kind: 'shoulder', guaranteed: false });
    clusterId++;
  }
  // 3) triples / clusters (+ J-multiplet replacing the first triple in ~30% MIX)
  for (let g = 0; g < tripleGroups; g++) {
    const asMult = multipletActive && g === 0;
    const members = buildTripleGroup(rngS, cls, nextR, asMult);
    const first = peaks.length;
    for (let m = 0; m < members.length; m++) {
      push(members[m], asMult ? 'multiplet' : 'triple', clusterId, asMult ? m : null);
    }
    if (asMult) {
      for (let m = 0; m + 1 < members.length; m++) {
        overlapsInfo.push({ i0: first + m, i1: first + m + 1, kind: 'multiplet', guaranteed: false });
      }
    } else {
      overlapsInfo.push({ i0: first, i1: first + 1, kind: 'triple', guaranteed: false });
      overlapsInfo.push({ i0: first, i1: first + 2, kind: 'triple', guaranteed: false });
    }
    clusterId++;
  }
  // 4) isolated peaks fill the target count
  const isoTarget = Math.max(0, N - peaks.length);
  for (let g = 0; g < isoTarget; g++) {
    const { peak, isolated } = buildIsolated(rngS, cls, nextR, peaks, hash);
    push(peak, isolated ? 'isolated' : 'demoted', -1);
  }

  // primary-pixel uniqueness (two peaks never round to the same pixel)
  const primKey = (p) => Math.round(p.y) * cfg.nbPoints.x + Math.round(p.x);
  const taken = new Set();
  for (const p of peaks) {
    let tries = 0;
    while (taken.has(primKey(p))) {
      if (++tries > 400) throw new Error(`spectrum ${id}: primary-pixel collision unresolved`);
      p.x = clampCoord(p.x + uniform(rngS, -0.45, 0.45), cfg.nbPoints.x);
      p.y = clampCoord(p.y + uniform(rngS, -0.45, 0.45), cfg.nbPoints.y);
    }
    taken.add(primKey(p));
  }
  // safety net for anything the movers still left inside its own Γ-margin. It runs
  // BEFORE applySnrPlan on purpose: repairVisibility translates whole units and would
  // invalidate any later correction (and break the ghost/isolation invariants).
  for (const p of peaks) {
    const mx = edgeMargin(cfg.nbPoints.x, p.gx);
    const my = edgeMargin(cfg.nbPoints.y, p.gy);
    const hiX = cfg.nbPoints.x - 1 - mx, hiY = cfg.nbPoints.y - 1 - my;
    if (p.x < mx) p.x = Math.min(2 * mx - p.x, hiX);
    else if (p.x > hiX) p.x = Math.max(2 * hiX - p.x, mx);
    if (p.y < my) p.y = Math.min(2 * my - p.y, hiY);
    else if (p.y > hiY) p.y = Math.max(2 * hiY - p.y, my);
  }
  // re-verify isolation after the jitter pass
  for (const p of peaks) {
    if (p.group === 'isolated' && !bruteIsolated(p, peaks)) p.group = 'demoted';
  }
  const demoted = peaks.reduce((s, p) => s + (p.group === 'demoted' ? 1 : 0), 0);

  // SNR band quotas + overlap visibility invariant (v3): assigns every A from the band
  // plan. Must run AFTER the geometry is final (jitter pass) and BEFORE aMinSpec/factor.
  const ghostAccidental = applySnrPlan(peaks, overlapsInfo, rngS);


  // finalize: primary pixel + label pixel set (sub-pixel rule, cross product)
  for (const p of peaks) {
    p.col = Math.round(p.x);
    p.row = Math.round(p.y);
    const cols = axisPixelSet(p.x);
    const rows = axisPixelSet(p.y);
    p.pixelSet = [];
    for (const row of rows) for (const col of cols) p.pixelSet.push([row, col]);
  }
  // noise level SD = min(A) of THIS spectrum (MR-Ai §6), pinned to aMin by the sentinel;
  // factor bounds the tails below half a SD
  const aMinSpec = Math.min(...peaks.map((p) => p.A));
  for (const p of peaks) {
    const fx = Math.min(axisFactor(p.ex, p.A, aMinSpec), 80, (2 * (cfg.nbPoints.x - 1)) / p.gx);
    const fy = Math.min(axisFactor(p.ey, p.A, aMinSpec), 80, (2 * (cfg.nbPoints.y - 1)) / p.gy);
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) {
      throw new Error(`spectrum ${id}: non-finite painting factor (internal error)`);
    }
    p.factor = { x: fx, y: fy };
  }
  // overlap records (from FINAL positions)
  const overlaps = overlapsInfo.map((o) => {
    const a = peaks[o.i0], b = peaks[o.i1];
    const dx = Math.abs(a.x - b.x), dy = Math.abs(a.y - b.y);
    const gxb = (a.gx + b.gx) / 2, gyb = (a.gy + b.gy) / 2;
    const d1 = dy / gyb, d2 = dx / gxb; // normalized per axis (F1, F2)
    const dFwhm = Math.hypot(d1, d2);
    const dVis = visDistance(a, b); // visibility metric (LARGER Γ per axis, amplitude-free)
    const type = dFwhm < 0.3 ? 'coincident' : dFwhm < 0.8 ? 'strong' : dFwhm < 1.5 ? 'partial' : 'far';
    return {
      i: o.i0, j: o.i1, group: o.kind, guaranteed: o.guaranteed,
      type, axis: d1 >= d2 ? 'y' : 'x',
      dxPts: +dx.toFixed(3), dyPts: +dy.toFixed(3), dFwhm: +dFwhm.toFixed(3), dVis: +dVis.toFixed(3),
      ratioA: +(Math.max(a.A, b.A) / Math.min(a.A, b.A)).toFixed(3),
      ratioW: +(Math.max(a.gx, b.gx) / Math.min(a.gx, b.gx)).toFixed(3),
      deltaEta: +Math.max(Math.abs(a.ex - b.ex), Math.abs(a.ey - b.ey)).toFixed(3),
    };
  });
  // spectrum-level r reported in the manifest/checks is now the MEDIAN of the
  // per-peak ratios; it stays inside rRange by construction.
  const rSorted = peaks.map((p) => p.gy / p.gx).sort((a, b) => a - b);
  const rMedian = rSorted[Math.floor(rSorted.length / 2)];
  return { r: rMedian, peaks, overlaps, aMinSpec, demoted, ghostAccidental };
}

// ─────────────────────────────── rendering ───────────────────────────────
// Renders the CLEAN spectrum (deterministic given peak params + factor).
function renderZ(peakList) {
  const { x: nx, y: ny } = cfg.nbPoints;
  const gen = new Spectrum2DGenerator({
    from: { x: 0, y: 0 },
    to: { x: nx - 1, y: ny - 1 },
    nbPoints: { x: nx, y: ny },
  });
  for (const p of peakList) {
    gen.addPeak(
      {
        x: p.x, y: p.y, z: p.A,
        fwhm: { x: p.gx, y: p.gy },
        // η (p.ex/p.ey) is generated and recorded in the labels, but cannot be
        // rendered until a 2D pseudo-Voigt exists (see cfg.peakShape).
        shape:
          cfg.peakShape === 'pseudoVoigt'
            ? { kind: 'pseudoVoigt', mu: { x: toLibMu(p.ex), y: toLibMu(p.ey) } }
            : { kind: cfg.peakShape },
      },
      { factor: { x: p.factor.x, y: p.factor.y } },
    );
  }
  const { z } = gen.getSpectrum({ copy: false });
  const flat = new Float64Array(nx * ny);
  let zMax = 0;
  for (let row = 0; row < ny; row++) {
    const zr = z[row];
    const off = row * nx;
    for (let col = 0; col < nx; col++) {
      const v = zr[col];
      flat[off + col] = v;
      if (v > zMax) zMax = v;
    }
  }
  return { flat, zMax };
}

// ─────────────────── per-spectrum generation + writing ───────────────────
function generateSpectrum(id, cls, meta) {
  const { x: nx, y: ny } = cfg.nbPoints;
  const len = nx * ny;
  const { flat, zMax } = renderZ(meta.peaks);
  // Audit the clean render with the same reference SD in noise-on/off modes.
  const labelled = auditLabels(meta.peaks, flat, nx, ny, meta.aMinSpec);
  for (const p of meta.peaks) p.labelled = labelled.has(p);
  const sd = cfg.noise.on ? meta.aMinSpec : 0;
  let noiseSeed = null;
  if (cfg.noise.on) {
    noiseSeed = (cfg.seed * 7919 + id) >>> 0;
    const noise = createRandomArray({
      distribution: cfg.noise.distribution, seed: noiseSeed,
      mean: 0, standardDeviation: sd, range: sd, length: len,
    });
    for (let i = 0; i < len; i++) flat[i] += noise[i];
  }
  const spec32 = new Float32Array(flat);
  // labels: clean-signal ownership + metadata-only sub-pixel geometry
  const labels = new Uint8Array(len);
  const ones = new Set();
  for (const p of meta.peaks) {
    if (!p.labelled) continue;
    for (const [row, col] of p.pixelSet) ones.add(row * nx + col);
  }
  for (const k of ones) labels[k] = 1;
  writeFileSync(join(cfg.spectraDir, `${cfg.padId(id)}.bin`), Buffer.from(spec32.buffer, 0, len * 4));
  writeFileSync(join(cfg.labelsDir, `${cfg.padId(id)}.bin`), Buffer.from(labels.buffer, 0, len));
  return {
    id, class: cls, r: meta.r, seed: streamSeed(cfg.seed, id),
    noise: cfg.noise.on
      ? {
          distribution: cfg.noise.distribution, seed: noiseSeed, sd,
          zMaxClean: zMax, percent: (100 * sd) / zMax, snr: zMax / sd,
        }
      : null,
    demotedIsolated: meta.demoted,
    ghostAccidental: meta.ghostAccidental,
    peaks: meta.peaks.map((p) => ({
      xPts: p.x, yPts: p.y, col: p.col, row: p.row,
      A: p.A, gammaX: p.gx, gammaY: p.gy,
      etaX: p.ex, etaY: p.ey, muXLib: toLibMu(p.ex), muYLib: toLibMu(p.ey),
      factor: p.factor, group: p.group, clusterId: p.clusterId,
      lineIdx: p.lineIdx ?? null, pixelSet: p.pixelSet,
      // false ⇒ rendered (its mass deforms the visible peak) but not a training
      // target, because it owns no 8σ local maximum of its own.
      labelled: p.labelled !== false,
    })),
    overlaps: meta.overlaps,
  };
}
function buildClassList(n, seed) {
  const cls = (cfg && cfg.classes) || CONFIG.classes;
  const nPG = Math.round(n * cls.PG);
  const nPL = Math.round(n * cls.PL);
  const list = [
    ...Array(nPG).fill('PG'),
    ...Array(nPL).fill('PL'),
    ...Array(Math.max(0, n - nPG - nPL)).fill('MIX'),
  ];
  return shuffleInPlace(list, mulberry32(seed + 101));
}
// config snapshot for dataset.json (runtime helpers excluded)
function snapshotConfig() {
  const { spectraDir, labelsDir, rBins, padId, ...rest } = cfg;
  return rest;
}

// ─────────────────────────── stats + reporting ───────────────────────────
function newStats() {
  return {
    n: 0, peaks: 0,
    groups: { isolated: 0, pair: 0, shoulder: 0, triple: 0, multiplet: 0, demoted: 0 },
    labelPx: { 1: 0, 2: 0, 4: 0 },
    classes: { PG: 0, PL: 0, MIX: 0 },
    rBins: cfg.rBins.map(() => ({ pairs: 0, pairsD2: 0 })),
    demoted: 0, snrMin: Infinity, snrMax: 0,
    bands: cfg.snr.bands.map(() => 0), bandExact: 0, bandDev: 0, ghostIntra: 0, ghostCross: 0,
  };
}
// pairs closer than dVisible whose amplitude ratio breaks the visibility invariant
function ghostPairs(peaks) {
  const out = [];
  for (let i = 0; i < peaks.length; i++) {
    for (let j = i + 1; j < peaks.length; j++) {
      if (!overlapping(peaks[i], peaks[j])) continue;
      const r = Math.max(peaks[i].A, peaks[j].A) / Math.min(peaks[i].A, peaks[j].A);
      if (r > 1 / cfg.overlap.ratioFloor + 1e-9) out.push([i, j]);
    }
  }
  return out;
}
const asGeo = (p) => ({
  x: p.xPts, y: p.yPts, gx: p.gammaX, gy: p.gammaY, A: p.A, cid: p.clusterId,
});
// splits ghost overlaps into intra-unit (hard invariant, must be 0) and accidental
function classifyGhosts(peaks) {
  const out = { intra: 0, cross: 0 };
  for (const [i, j] of ghostPairs(peaks)) {
    const a = peaks[i];
    const b = peaks[j];
    if (a.cid !== undefined && a.cid >= 0 && a.cid === b.cid) out.intra++;
    else out.cross++;
  }
  return out;
}
function rBinOf(r) {
  for (let k = cfg.rBins.length - 1; k >= 0; k--) if (r >= cfg.rBins[k][0]) return k;
  return 0;
}
function accumulate(stats, e) {
  stats.n++;
  stats.classes[e.class]++;
  stats.peaks += e.peaks.length;
  for (const p of e.peaks) {
    if (stats.groups[p.group] !== undefined) stats.groups[p.group]++;
    if (p.labelled !== false) stats.labelPx[p.pixelSet.length]++;
  }
  stats.demoted += e.demotedIsolated;
  if (e.noise) {
    stats.snrMin = Math.min(stats.snrMin, e.noise.snr);
    stats.snrMax = Math.max(stats.snrMax, e.noise.snr);
  }
  const k = rBinOf(e.r);
  for (const o of e.overlaps) {
    if (o.group === 'pair' || o.group === 'shoulder') {
      stats.rBins[k].pairs++;
      if (o.dFwhm < 2) stats.rBins[k].pairsD2++;
    }
  }
  // SNR band quotas (exact per spectrum) + visibility invariant
  const bands = cfg.snr.bands;
  const sd = e.noise ? e.noise.sd : cfg.aMin;
  const quota = snrQuotas(e.peaks.length, bands);
  const counts = new Array(bands.length).fill(0);
  for (const p of e.peaks) counts[bandIndexOf(p.A, sd, bands)]++;
  let dev = 0;
  for (let b = 0; b < bands.length; b++) {
    stats.bands[b] += counts[b];
    dev = Math.max(dev, Math.abs(counts[b] - quota[b]));
  }
  if (dev === 0) stats.bandExact++;
  stats.bandDev = Math.max(stats.bandDev, dev);
  const gh = classifyGhosts(e.peaks.map(asGeo));
  stats.ghostIntra += gh.intra;
  stats.ghostCross += gh.cross;
}
function printSummary(stats, withDisk) {
  console.log('\n──────── dataset summary ────────');
  console.log(`spectra: ${stats.n} · peaks: ${stats.peaks} (${(stats.peaks / Math.max(1, stats.n)).toFixed(1)}/spectrum)`);
  console.log(`classes: PG ${stats.classes.PG} · PL ${stats.classes.PL} · MIX ${stats.classes.MIX}`);
  const tot = Math.max(1, stats.peaks);
  const order = ['isolated', 'pair', 'shoulder', 'triple', 'multiplet', 'demoted'];
  console.log(order.map((g) => `${g} ${((100 * (stats.groups[g] || 0)) / tot).toFixed(1)}%`).join(' · '));
  const labelTotal = Math.max(1, Object.values(stats.labelPx).reduce((sum, count) => sum + count, 0));
  console.log(`label px/labelled peak: 1px ${((100 * stats.labelPx[1]) / labelTotal).toFixed(0)}% · 2px ${((100 * stats.labelPx[2]) / labelTotal).toFixed(0)}% · 4px ${((100 * stats.labelPx[4]) / labelTotal).toFixed(0)}%`);
  console.log('pairs+shoulders with d < 2 FWHM (MR-Ai §5.4 report), by r bin:');
  cfg.rBins.forEach((b, k) => {
    const s = stats.rBins[k];
    const pct = s.pairs ? ((100 * s.pairsD2) / s.pairs).toFixed(1) : '—';
    console.log(`  r ∈ [${b[0].toFixed(2)}, ${b[1].toFixed(2)}]: ${pct}% (${s.pairsD2}/${s.pairs})`);
  });
  if (isFinite(stats.snrMin)) console.log(`SNR (zMax/SD): ${stats.snrMin.toFixed(0)} – ${stats.snrMax.toFixed(0)}`);
  const bands = cfg.snr.bands;
  const bandTxt = bands
    .map((b, k) => `${b.name} ${((100 * stats.bands[k]) / tot).toFixed(1)}%/${(100 * b.p).toFixed(0)}%`)
    .join(' · ');
  console.log(`SNR bands (peak A/SD) realised/target: ${bandTxt}`);
  console.log(
    `band quotas exact: ${stats.bandExact}/${stats.n} spectra (max deviation ${stats.bandDev})`,
  );
  console.log(
    `ghost overlaps: intra-unit ${stats.ghostIntra} (must be 0) · accidental ${stats.ghostCross}`,
  );
  if (withDisk) {
    let bytes = 0;
    for (const dir of [cfg.spectraDir, cfg.labelsDir]) {
      for (let id = 0; id < cfg.nSpectra; id++) {
        const f = join(dir, `${cfg.padId(id)}.bin`);
        if (existsSync(f)) bytes += statSync(f).size;
      }
    }
    console.log(`data on disk: ${(bytes / 2 ** 30).toFixed(2)} GiB`);
  }
}

// ───────────────────────────── dataset generation ─────────────────────────────
function generateDataset() {
  mkdirSync(cfg.spectraDir, { recursive: true });
  mkdirSync(cfg.labelsDir, { recursive: true });
  const classes = buildClassList(cfg.nSpectra, cfg.seed);
  const ids = shuffleInPlace([...Array(cfg.nSpectra).keys()], mulberry32(cfg.seed + 777));
  const nTrain = Math.round(cfg.nSpectra * cfg.split.trainFraction);
  const trainIds = ids.slice(0, nTrain).sort((a, b) => a - b);
  const valIds = ids.slice(nTrain).sort((a, b) => a - b);
  const classCounts = { PG: 0, PL: 0, MIX: 0 };
  for (const c of classes) classCounts[c]++;
  const dj = {
    kind: 'jres-peak-picking-2d',
    version: 2,
    labelAuditVersion: 2,
    generatedAt: new Date().toISOString(),
    config: snapshotConfig(),
    grid: {
      ...cfg.nbPoints,
      from: { x: 0, y: 0 },
      to: { x: cfg.nbPoints.x - 1, y: cfg.nbPoints.y - 1 },
      unitPerPoint: 1,
    },
    storage: {
      spectra: { dtype: 'float32', path: 'spectra/<id>.bin', shape: [cfg.nbPoints.y, cfg.nbPoints.x], rowMajor: true, littleEndian: true },
      labels: { dtype: 'uint8', path: 'labels/<id>.bin', shape: [cfg.nbPoints.y, cfg.nbPoints.x], rowMajor: true, littleEndian: true },
    },
    conventions: {
      axes: 'x = F2 (direct, narrow) · y = F1 (indirect, elongated)',
      eta: 'η = Lorentzian fraction per axis (η=1 → heavy tails); μ_lib = 1 − η',
      labels: 'clean-signal nearest-maximum ownership; sub-pixel frac ∈ [0.25, 0.75] labels both adjacent pixels',
      noise: 'gaussian, SD = A_min of the spectrum, added to the clean render',
    },
    classes: classCounts,
    split: {
      trainFraction: cfg.split.trainFraction, nTrain, nVal: cfg.nSpectra - nTrain,
      train: trainIds, val: valIds,
    },
  };
  writeFileSync(join(cfg.outDir, 'dataset.json'), JSON.stringify(dj, null, 2) + '\n');
  const lines = [];
  const t0 = Date.now();
  for (let id = 0; id < cfg.nSpectra; id++) {
    const cls = classes[id];
    const meta = buildSpectrumMeta(id, cls, mulberry32(streamSeed(cfg.seed, id)));
    lines.push(JSON.stringify(generateSpectrum(id, cls, meta)));
    if ((id + 1) % 50 === 0 || id === cfg.nSpectra - 1) {
      const dt = ((Date.now() - t0) / 1000).toFixed(0);
      console.log(`generated ${id + 1}/${cfg.nSpectra} spectra (${dt}s)`);
    }
  }
  writeFileSync(join(cfg.outDir, 'manifest.jsonl'), lines.join('\n') + '\n');
  const stats = newStats();
  for (const line of lines) accumulate(stats, JSON.parse(line));
  printSummary(stats, true);
}

// ───────────────────────── validation (--check) ─────────────────────────
function measureFwhmAxis(val, center, gamma, n) {
  const c = Math.round(center);
  let peakIdx = c, peakVal = -Infinity;
  for (let i = Math.max(0, c - 2); i <= Math.min(n - 1, c + 2); i++) {
    const v = val(i);
    if (v > peakVal) { peakVal = v; peakIdx = i; }
  }
  const half = peakVal / 2;
  const span = Math.ceil(3 * gamma) + 2;
  const lo = Math.max(0, peakIdx - span), hi = Math.min(n - 1, peakIdx + span);
  let li = peakIdx;
  while (li > lo && val(li) > half) li--;
  if (val(li) > half) return null; // crossing outside the span
  const left = li + (val(li) - half) / (val(li) - val(li + 1) || 1e-12);
  let ri = peakIdx;
  while (ri < hi && val(ri) > half) ri++;
  if (val(ri) > half) return null;
  const right = ri - 1 + (val(ri - 1) - half) / (val(ri - 1) - val(ri) || 1e-12);
  return right - left;
}
function manifestPeakToRender(p) {
  return {
    x: p.xPts, y: p.yPts, A: p.A, gx: p.gammaX, gy: p.gammaY,
    ex: p.etaX, ey: p.etaY, factor: p.factor,
  };
}
function checkDataset() {
  if (!existsSync(join(cfg.outDir, 'dataset.json'))) {
    console.error(`no dataset.json in ${cfg.outDir} — nothing to check`);
    return false;
  }
  const dj = JSON.parse(readFileSync(join(cfg.outDir, 'dataset.json'), 'utf8'));
  const C = dj.config; // validate what was recorded, not the current CLI
  cfg.nbPoints = C.nbPoints;
  cfg.nSpectra = C.nSpectra;
  // validate against the RECORDED design (bands, floors, amplitudes)
  cfg.aMin = C.aMin;
  cfg.aMax = C.aMax;
  if (C.snr) cfg.snr = C.snr;
  if (C.overlap) cfg.overlap = C.overlap;
  const [r0, r1] = C.rRange;
  cfg.rBins = [0, 1, 2, 3].map((k) => [r0 + ((r1 - r0) * k) / 4, r0 + ((r1 - r0) * (k + 1)) / 4]);
  const { x: nx, y: ny } = cfg.nbPoints;
  const len = nx * ny;
  const raw = readFileSync(join(cfg.outDir, 'manifest.jsonl'), 'utf8').trim();
  if (!raw) { console.error('empty manifest.jsonl'); return false; }
  const entries = raw.split('\n').map((l) => JSON.parse(l));
  let failures = 0;
  const err = (id, msg) => { failures++; console.error(`CHECK FAIL [${id}] ${msg}`); };
  const warn = (id, msg) => console.warn(`CHECK WARN [${id}] ${msg}`);
  if (dj.labelAuditVersion !== 2) {
    err('dataset', 'unsupported label audit; regenerate with the current generator');
    return false;
  }
  const stats = newStats();
  let deepChecked = 0;
  let ghostCrossTotal = 0;
  const seenIds = new Set();
  for (const e of entries) {
    const id = e.id;
    if (!Number.isInteger(id) || id < 0 || id >= C.nSpectra) err(id, 'id out of range');
    if (seenIds.has(id)) err(id, 'duplicate id');
    seenIds.add(id);
    accumulate(stats, e);
    let specBuf;
    let labBuf;
    try {
      specBuf = readFileSync(join(cfg.spectraDir, `${cfg.padId(id)}.bin`));
      labBuf = readFileSync(join(cfg.labelsDir, `${cfg.padId(id)}.bin`));
    } catch (error) {
      err(id, `cannot read spectrum/label files: ${error.message}`);
      continue;
    }
    if (specBuf.byteLength !== 4 * len || labBuf.byteLength !== len) {
      if (specBuf.byteLength !== 4 * len) {
        err(id, `spectrum: expected ${4 * len} bytes, got ${specBuf.byteLength}`);
      }
      if (labBuf.byteLength !== len) err(id, `labels: expected ${len} bytes, got ${labBuf.byteLength}`);
      continue;
    }
    const spec = new Float32Array(specBuf.buffer, specBuf.byteOffset, len);
    const labels = new Uint8Array(labBuf.buffer, labBuf.byteOffset, len);
    const renderPeaks = e.peaks.map(manifestPeakToRender);
    const { flat: cleanFlat } = renderZ(renderPeaks);
    const expectedLabelled = auditLabels(renderPeaks, cleanFlat, nx, ny, C.aMin, C.auditSigma);
    // Independent ownership assertion. The audit derives `labelled` from the clean
    // render; this re-derives the property the audit exists to guarantee — a labelled
    // peak must be the top contributor at some local maximum of the clean render inside
    // its own reach (2Γ) — with its own maxima scan and its own neighbour search, so a
    // wrong ownership rule cannot certify itself. (The nearest-centre rule this
    // replaced fails here: b0 peak 1285 was labelled while contributing 9.2× less than
    // its neighbour at its own apex, and it owned no maximum at all.)
    const ownThr = C.aMin * C.auditSigma;
    const ownIsMax = new Uint8Array(len);
    for (let i = 0; i < ny; i++) {
      for (let j = 0; j < nx; j++) {
        const v = cleanFlat[i * nx + j];
        if (v < ownThr) continue;
        let ok = 1;
        for (let di = -2; di <= 2 && ok; di++) {
          const ii = i + di;
          if (ii < 0 || ii >= ny) continue;
          for (let dj = -2; dj <= 2; dj++) {
            const jj = j + dj;
            if (jj < 0 || jj >= nx) continue;
            if (cleanFlat[ii * nx + jj] > v) { ok = 0; break; }
          }
        }
        if (ok) ownIsMax[i * nx + j] = 1;
      }
    }
    const ownHash = new SpatialHash();
    renderPeaks.forEach((peak, k) => ownHash.insert(k, peak));
    const ownsCleanMaximum = (index) => {
      const p = renderPeaks[index];
      const c0 = Math.round(p.x), r0 = Math.round(p.y);
      const rx = Math.max(2, Math.ceil(2 * p.gx));
      const ry = Math.max(2, Math.ceil(2 * p.gy));
      for (let di = -ry; di <= ry; di++) {
        const ii = r0 + di;
        if (ii < 0 || ii >= ny) continue;
        for (let dj = -rx; dj <= rx; dj++) {
          const jj = c0 + dj;
          if (jj < 0 || jj >= nx) continue;
          if (!ownIsMax[ii * nx + jj]) continue;
          const dx = (p.x - jj) / p.gx, dy = (p.y - ii) / p.gy;
          const own = p.A * Math.exp(-4 * Math.LN2 * (dx * dx + dy * dy));
          let other = 0;
          ownHash.forEachNear(p.x, p.y, 2 * p.gx, 2 * p.gy, (k) => {
            if (k === index) return;
            const q = renderPeaks[k];
            const qx = (q.x - jj) / q.gx, qy = (q.y - ii) / q.gy;
            const val = q.A * Math.exp(-4 * Math.LN2 * (qx * qx + qy * qy));
            if (val > other) other = val;
          });
          if (own >= other) return true;
        }
      }
      return false;
    };
    // 1) independently audit targets, then re-derive sub-pixel label bytes
    const expected = new Uint8Array(len);
    const union = new Set();
    const prim = new Map();
    for (const [index, p] of e.peaks.entries()) {
      const key = Math.round(p.yPts) * nx + Math.round(p.xPts);
      if (prim.has(key)) err(id, `primary pixel collision @ (${Math.round(p.xPts)}, ${Math.round(p.yPts)})`);
      prim.set(key, p);
      const shouldLabel = expectedLabelled.has(renderPeaks[index]);
      if ((p.labelled !== false) !== shouldLabel) {
        err(id, `label audit flag mismatch at peak ${index}: expected ${shouldLabel}`);
      }
      if (shouldLabel && !ownsCleanMaximum(index)) {
        err(id, `labelled peak ${index} owns no clean-render maximum of its own`);
      }
      if (!shouldLabel) continue;
      const cols = axisPixelSet(p.xPts), rows = axisPixelSet(p.yPts);
      for (const row of rows) {
        for (const col of cols) {
          if (row < 0 || row >= ny || col < 0 || col >= nx) err(id, 'label pixel out of grid');
          union.add(row * nx + col);
        }
      }
    }
    for (const k of union) expected[k] = 1;
    let mismatch = 0;
    for (let i = 0; i < len; i++) if (expected[i] !== labels[i]) mismatch++;
    if (mismatch) err(id, `${mismatch} label bytes differ from re-derived labels`);
    // 2) class shape purity
    if (e.class === 'PG' && e.peaks.some((p) => p.etaX !== 0 || p.etaY !== 0)) err(id, 'PG with η ≠ 0');
    if (e.class === 'PL' && e.peaks.some((p) => p.etaX !== 1 || p.etaY !== 1)) err(id, 'PL with η ≠ 1');
    // 3) guaranteed heterogeneity pair
    const g = e.overlaps.find((o) => o.guaranteed);
    if (!g) err(id, 'missing guaranteed heterogeneity pair');
    else {
      const H = C.overlap.hetero;
      if (g.ratioA < H.ratioA - 1e-9) err(id, `guaranteed ratioA ${g.ratioA} < ${H.ratioA}`);
      if (g.dVis !== undefined && g.dVis < C.overlap.dVisible && g.ratioA > 1 / C.overlap.ratioFloor + 1e-6) {
        err(id, `guaranteed ratioA ${g.ratioA} > 1/ratioFloor (visibility)`);
      }
      if (g.ratioW < H.ratioW - 1e-9) err(id, `guaranteed ratioW ${g.ratioW} < ${H.ratioW}`);
      if (e.class === 'MIX' && g.deltaEta < H.deltaEta - 1e-9) err(id, `guaranteed |Δη| ${g.deltaEta} < ${H.deltaEta}`);
    }
    // 4) isolation (> isolatedFwhm·FWHM in BOTH axes vs every peak)
    const F = C.isolatedFwhm;
    for (const p of e.peaks) {
      if (p.group !== 'isolated') continue;
      for (const q of e.peaks) {
        if (q === p) continue;
        const mX = F * Math.max(p.gammaX, q.gammaX);
        const mY = F * Math.max(p.gammaY, q.gammaY);
        if (Math.abs(p.xPts - q.xPts) <= mX && Math.abs(p.yPts - q.yPts) <= mY) {
          err(id, 'isolation violated');
          break;
        }
      }
    }

    // 5) parameter ranges & peak count
    if (e.r < C.rRange[0] - 1e-9 || e.r > C.rRange[1] + 1e-9) err(id, `r=${e.r} out of range`);
    for (const p of e.peaks) {
      if (p.A < C.aMin * 0.9 || p.A > C.aMax * 1.001) err(id, `A=${p.A} out of range`);
      if (p.gammaX < C.gammaXRange[0] - 1e-9 || p.gammaX > C.gammaXRange[1] + 1e-9) err(id, 'Γ_F2 out of range');
      // r is drawn PER PEAK: verify each peak's own ratio lies inside rRange. The
      // spectrum-level e.r is only the median of those ratios, kept for the report.
      const rr = p.gammaY / p.gammaX;
      if (rr < C.rRange[0] - 1e-6 || rr > C.rRange[1] + 1e-6) {
        err(id, `Γ_F1/Γ_F2=${rr} outside rRange`);
      }
    }
    if (Math.abs(e.peaks.length - C.peaksTarget) > 2) err(id, `peak count ${e.peaks.length} ≠ target ±2`);
    // 5b) SNR band quotas (exact per spectrum) + SD sentinel + visibility invariant (v3)
    if (C.snr) {
      const bands = C.snr.bands;
      const sdB = e.noise ? e.noise.sd : C.aMin;
      const quota = snrQuotas(e.peaks.length, bands);
      const counts = new Array(bands.length).fill(0);
      for (const p of e.peaks) counts[bandIndexOf(p.A, sdB, bands)]++;
      for (let b = 0; b < bands.length; b++) {
        if (counts[b] !== quota[b]) {
          err(id, `SNR band ${bands[b].name}: ${counts[b]} peaks ≠ quota ${quota[b]}`);
        }
      }
      if (C.snr.pinSd && e.noise && Math.abs(e.noise.sd - C.aMin) > 1e-9) {
        err(id, `SD ${e.noise.sd} ≠ aMin ${C.aMin} (sentinel)`);
      }
      const minA = Math.min(...e.peaks.map((p) => p.A));
      if (Math.abs(minA - C.aMin) > C.aMin * 1e-9) err(id, `min(A)=${minA} ≠ aMin (sentinel)`);
      const ghosts = ghostPairs(e.peaks.map(asGeo));
      if (ghosts.length) {
        const split = classifyGhosts(e.peaks.map(asGeo));
        if (split.intra > 0) err(id, `${split.intra} intra-unit ghost overlap(s) at dVis<${C.overlap.dVisible}`);
        for (const [i, j] of ghosts) {
          const a = e.peaks[i], b = e.peaks[j];
          if (a.clusterId >= 0 && a.clusterId === b.clusterId) continue;
          // An accidental coincidence between two UNRELATED units is not a defect by
          // itself: the pair being closer than dVisible with a large amplitude ratio
          // says nothing about whether the weak peak owns its own maximum (measured:
          // 4 of 5 such pairs in b0 have a legitimate label — the narrow-vs-wide
          // geometry makes max(Γ) exaggerate the overlap). The defect it was proxying
          // for — a labelled peak with no maximum of its own — is asserted directly
          // per peak below.
          ghostCrossTotal++;
        }
      }
    }
    // 6) deep regen (first 3 spectra): clean render + noise reproduce the file
    if (deepChecked < 3) {
      const flat = cleanFlat;
      if (e.noise) {
        const noise = createRandomArray({
          distribution: e.noise.distribution, seed: e.noise.seed,
          mean: 0, standardDeviation: e.noise.sd, range: e.noise.sd, length: len,
        });
        for (let i = 0; i < len; i++) flat[i] += noise[i];
      }
      let maxDiff = 0;
      for (let i = 0; i < len; i++) maxDiff = Math.max(maxDiff, Math.abs(flat[i] - spec[i]));
      if (maxDiff > 1e-6) err(id, `deep regen mismatch (max diff ${maxDiff})`);
      deepChecked++;
    }
    // 7) FWHM measured on the grid ≈ Γ + max(z) ≈ A (isolated strong peaks)
    const sd = e.noise ? e.noise.sd : 0;
    let measured = 0;
    for (const p of e.peaks) {
      if (measured >= 8) break;
      if (p.group !== 'isolated' || p.A < 100 * sd) continue;
      let vmax = 0;
      for (let row = Math.max(0, p.row - 2); row <= Math.min(ny - 1, p.row + 2); row++) {
        for (let col = Math.max(0, p.col - 2); col <= Math.min(nx - 1, p.col + 2); col++) {
          vmax = Math.max(vmax, spec[row * nx + col]);
        }
      }
      // tolerance: sub-pixel offset can halve the pixel value (lower bound), and
      // far tails of aligned neighbors (box isolation permits them) add up to ~10%
      if (vmax < 0.45 * p.A || vmax > 1.12 * p.A) err(id, `max(z)=${vmax.toFixed(4)} vs A=${p.A.toFixed(4)}`);
      const fx = measureFwhmAxis((c) => spec[p.row * nx + c], p.col, p.gammaX, nx);
      const fy = measureFwhmAxis((rw) => spec[rw * nx + p.col], p.row, p.gammaY, ny);
      if (fx === null || fy === null) { warn(id, 'FWHM crossing outside window (skipped)'); continue; }
      if (Math.abs(fx - p.gammaX) > 0.25 * p.gammaX) err(id, `FWHM x ${fx.toFixed(2)} ≠ Γ ${p.gammaX.toFixed(2)}`);
      if (Math.abs(fy - p.gammaY) > 0.25 * p.gammaY) err(id, `FWHM y ${fy.toFixed(2)} ≠ Γ ${p.gammaY.toFixed(2)}`);
      measured++;
    }
  }
  if (ghostCrossTotal > 0) {
    warn(
      'dataset',
      `${ghostCrossTotal} accidental cross-unit overlap(s) have an unlabelled weaker peak (reported, not a ghost target)`,
    );
  }

  // dataset-level checks
  if (seenIds.size !== C.nSpectra) err('dataset', `expected ${C.nSpectra} spectra, manifest has ${seenIds.size}`);
  for (let id = 0; id < C.nSpectra; id++) {
    if (!seenIds.has(id)) err('dataset', `manifest missing id ${id}`);
  }
  for (const key of ['PG', 'PL', 'MIX']) {
    if (stats.classes[key] !== dj.classes[key]) err('dataset', `class ${key}: ${stats.classes[key]} ≠ ${dj.classes[key]}`);
  }
  const { train, val, nTrain, nVal } = dj.split;
  if (!Array.isArray(train) || !Array.isArray(val)) {
    err('dataset', 'split train/val must be arrays');
  } else {
    if (nTrain !== train.length || nVal !== val.length || nTrain + nVal !== C.nSpectra) {
      err('dataset', 'split declared/actual sizes inconsistent');
    }
    const splitIds = new Set();
    for (const id of [...train, ...val]) {
      if (!Number.isInteger(id) || id < 0 || id >= C.nSpectra) err('dataset', `split id ${id} out of range`);
      if (splitIds.has(id)) err('dataset', `split duplicate id ${id}`);
      splitIds.add(id);
    }
    for (let id = 0; id < C.nSpectra; id++) {
      if (!splitIds.has(id)) err('dataset', `split missing id ${id}`);
    }
  }
  if (entries.length >= 50) {
    const tot = Math.max(1, stats.peaks);
    const target = {
      isolated: C.composition.isolated,
      pair: C.composition.pairs,
      shoulder: C.composition.shoulders,
    };
    for (const [grp, t] of Object.entries(target)) {
      const frac = (stats.groups[grp] || 0) / tot;
      if (Math.abs(frac - t) > 0.05) err('dataset', `composition ${grp}: ${(100 * frac).toFixed(1)}% vs ${(100 * t).toFixed(0)}%`);
    }
    const clusterFrac = ((stats.groups.triple || 0) + (stats.groups.multiplet || 0)) / tot;
    if (Math.abs(clusterFrac - C.composition.triples) > 0.05) err('dataset', 'composition clusters out of range');
    if (stats.demoted / tot > 0.08) err('dataset', `too many demoted isolated peaks (${stats.demoted})`);
  } else {
    console.warn('CHECK WARN: <50 spectra — aggregate composition check skipped');
  }
  printSummary(stats, false);
  console.log(failures === 0 ? '\n✔ all checks passed' : `\n✘ ${failures} check failure(s)`);
  return failures === 0;
}

// ─────────────────────────────────── main ───────────────────────────────────
let cfg; // effective config (assigned before any function runs)

export { auditLabels, ownershipMap };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let cli;
  try {
    cli = parseCLI(process.argv.slice(2));
    if (cli.help) { usage(); process.exit(0); }
    cfg = buildConfig(cli);
  } catch (e) {
    console.error(e.message);
    usage();
    process.exit(1);
  }
  if (cli.check && cli.n === undefined) {
    process.exitCode = checkDataset() ? 0 : 1;
  } else {
    generateDataset();
    process.exitCode = checkDataset() ? 0 : 1;
  }
}
