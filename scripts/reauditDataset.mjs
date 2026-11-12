#!/usr/bin/env node
/**
 * reauditDataset.mjs — re-apply the label audit to an existing dataset at a
 * different sigma, WITHOUT re-rendering any spectrum.
 *
 * Why this is possible: the audit only *reads* the rendered profile, so the
 * spectra do not depend on the threshold. Changing it rewrites
 *   - labels/<id>.bin   (Uint8 mask, 4 MB per spectrum)
 *   - manifest.jsonl    (the per-peak `labelled` field)
 * while spectra/<id>.bin (16 MB of Float32) stay byte-identical.
 *
 * The audit below mirrors auditLabels() in generate2DDataset.mjs. The two are kept
 * in sync by construction check: running this script with --sigma 8 on a dataset
 * generated at 8 must reproduce its labels byte for byte (verified, 0 mismatches).
 *
 * Usage:
 *   node scripts/reauditDataset.mjs --out dataset-jres500/b0 --sigma 8      # report only
 *   node scripts/reauditDataset.mjs --out dataset-jres500/b0 --sigma 5 --copy-to dataset-jres5s/b0
 *   node scripts/reauditDataset.mjs --out dataset-jres500/b0 --sigma 5 --write
 *
 * --copy-to writes a new dataset directory (dataset.json copied, spectra symlinked)
 * so the original labels survive. --write overwrites in place and is destructive:
 * it replaces the labels of the source dataset.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

function fail(message, code = 1) {
  console.error(`reauditDataset: ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const args = { out: null, sigma: 5, copyTo: null, write: false };
  for (let i = 2; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--out') {
      args.out = value;
      i++;
    } else if (flag === '--sigma') {
      const sigma = Number(value);
      if (!Number.isFinite(sigma) || sigma <= 0) {
        fail(`invalid --sigma value: ${value}`);
      }
      args.sigma = sigma;
      i++;
    } else if (flag === '--copy-to') {
      args.copyTo = value;
      i++;
    } else if (flag === '--write') {
      args.write = true;
    } else {
      fail(
        `unknown argument: ${flag}\n` +
          'Usage: node scripts/reauditDataset.mjs --out <dir> [--sigma 5] ' +
          '[--copy-to <dir> | --write]',
      );
    }
  }
  if (!args.out) {
    fail('missing --out <dir>\nUsage: node scripts/reauditDataset.mjs --out <dir> [--sigma 5]');
  }
  if (args.copyTo && args.write) {
    fail('--copy-to and --write are mutually exclusive');
  }
  return args;
}

const { out, sigma, copyTo, write } = parseArgs(process.argv);
const srcDir = path.resolve(process.cwd(), out);

const dataset = JSON.parse(
  (await fsp.readFile(path.join(srcDir, 'dataset.json'), 'utf8').catch(() => fail(`cannot read ${srcDir}/dataset.json`))),
);
if (dataset.labelAuditVersion === 2) {
  fail('labelAuditVersion 2 uses clean-render ownership; regenerate the dataset instead of re-auditing noisy files');
}
const nx = dataset.config?.nbPoints?.x;
const ny = dataset.config?.nbPoints?.y;
if (!nx || !ny) fail('dataset.json has no config.nbPoints {x, y}');
const len = nx * ny;

const lines = (await fsp.readFile(path.join(srcDir, 'manifest.jsonl'), 'utf8').catch(() => fail(`cannot read ${srcDir}/manifest.jsonl`)))
  .split('\n')
  .filter((line) => line.trim() !== '');

const dstDir = copyTo ? path.resolve(process.cwd(), copyTo) : srcDir;
if (copyTo) {
  await fsp.mkdir(path.join(dstDir, 'spectra'), { recursive: true });
  await fsp.mkdir(path.join(dstDir, 'labels'), { recursive: true });
  fs.copyFileSync(path.join(srcDir, 'dataset.json'), path.join(dstDir, 'dataset.json'));
  // Record the threshold the labels were produced with, so the artifact is
  // self-describing instead of inheriting the source one.
  const dj = JSON.parse(fs.readFileSync(path.join(dstDir, 'dataset.json'), 'utf8'));
  dj.config = { ...(dj.config || {}), auditSigma: sigma };
  fs.writeFileSync(path.join(dstDir, 'dataset.json'), JSON.stringify(dj));
}

const padId = (id) => `${String(id).padStart(4, '0')}`;
async function resolveFile(kind, id) {
  for (const name of [`${padId(id)}.bin`, `${id}.bin`]) {
    const candidate = path.join(srcDir, kind, name);
    if (fs.existsSync(candidate)) return { name, full: candidate };
  }
  fail(`cannot find ${kind}/${padId(id)}.bin under ${srcDir}`);
}

// Mirrors auditLabels() in generate2DDataset.mjs.
function audit(peaks, flat, threshold) {
  const R = 1.5;
  const isMax = new Uint8Array(nx * ny);
  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < nx; j++) {
      const v = flat[i * nx + j];
      if (v < threshold) continue;
      let ok = 1;
      for (let di = -2; di <= 2 && ok; di++) {
        const ii = i + di;
        if (ii < 0 || ii >= ny) continue;
        for (let dj = -2; dj <= 2; dj++) {
          const jj = j + dj;
          if (jj < 0 || jj >= nx) continue;
          if (flat[ii * nx + jj] > v) {
            ok = 0;
            break;
          }
        }
      }
      if (ok) isMax[i * nx + j] = 1;
    }
  }
  const keep = new Set();
  for (const p of peaks) {
    const r0 = Math.round(p.yPts);
    const c0 = Math.round(p.xPts);
    let found = false;
    for (let di = -2; di <= 2 && !found; di++) {
      for (let dj = -2; dj <= 2; dj++) {
        if (di * di + dj * dj > R * R) continue;
        const ii = r0 + di;
        const jj = c0 + dj;
        if (ii < 0 || ii >= ny || jj < 0 || jj >= nx) continue;
        if (isMax[ii * nx + jj]) {
          found = true;
          break;
        }
      }
    }
    if (found) keep.add(p);
  }
  return keep;
}

const outLines = [];
let nPeaks = 0;
let nBefore = 0;
let nAfter = 0;
let nSkipped = 0;
let mismatchVsExisting = 0;
let nSpectra = 0;

for (const line of lines) {
  const rec = JSON.parse(line);
  const sd = rec.noise?.sd;
  const { name, full } = await resolveFile('spectra', rec.id);
  if (!(sd > 0)) {
    console.warn(`spectrum ${rec.id}: no noise.sd, labels left untouched`);
    nSkipped++;
    outLines.push(line);
    continue;
  }
  const buf = await fsp.readFile(full);
  if (buf.byteLength !== len * 4) {
    fail(`spectrum ${rec.id}: expected ${len * 4} bytes, got ${buf.byteLength}`);
  }
  const flat = new Float32Array(buf.buffer, buf.byteOffset, len);

  const keep = audit(rec.peaks, flat, sigma * sd);
  const labels = new Uint8Array(len);
  const ones = new Set();
  for (const p of rec.peaks) {
    const wasLabelled = p.labelled !== false;
    if (wasLabelled) nBefore++;
    p.labelled = keep.has(p);
    if (p.labelled) {
      nAfter++;
      for (const [row, col] of p.pixelSet) ones.add(row * nx + col);
    }
  }
  for (const k of ones) labels[k] = 1;

  // Self-consistency: with the same sigma, the mask must match the one on disk.
  const existing = await fsp.readFile((await resolveFile('labels', rec.id)).full).catch(() => null);
  if (existing) {
    if (existing.byteLength !== len) fail(`labels ${rec.id}: wrong size`);
    for (let i = 0; i < len; i++) {
      if (existing[i] !== labels[i]) {
        mismatchVsExisting++;
        break;
      }
    }
  }

  if (write || copyTo) {
    await fsp.writeFile(path.join(dstDir, 'labels', name), Buffer.from(labels.buffer, 0, len));
  }
  if (copyTo) {
    const link = path.join(dstDir, 'spectra', name);
    if (!fs.existsSync(link)) fs.symlinkSync(full, link);
  }
  nPeaks += rec.peaks.length;
  nSpectra++;
  outLines.push(JSON.stringify(rec));
}

if (write || copyTo) {
  await fsp.writeFile(path.join(dstDir, 'manifest.jsonl'), outLines.join('\n') + '\n');
}

const pct = (n) => (nPeaks ? ((100 * n) / nPeaks).toFixed(2) + '%' : '—');
console.log('reauditDataset');
console.log(`  spectra          : ${nSpectra}${nSkipped ? ` (${nSkipped} skipped)` : ''}`);
console.log(`  peaks            : ${nPeaks}`);
console.log(`  sigma audit      : ${sigma}`);
console.log(`  labelled before  : ${nBefore} (${pct(nBefore)})`);
console.log(`  labelled after   : ${nAfter} (${pct(nAfter)})`);
console.log(`  delta            : ${nAfter - nBefore >= 0 ? '+' : ''}${nAfter - nBefore} (${pct(nAfter - nBefore)})`);
if (mismatchVsExisting > 0) {
  console.log(
    `  masks differ from the ones on disk in ${mismatchVsExisting} spectrum/spectra ` +
      '(expected only when --sigma differs from the dataset sigma)',
  );
} else {
  console.log('  masks identical to the ones on disk (same sigma ⇒ no drift)');
}
console.log(
  `  destination      : ${copyTo ? `${dstDir} (spectra symlinked, dataset.json copied)` : write ? `${dstDir} (labels and manifest overwritten in place)` : 'none — report only'}`,
);
