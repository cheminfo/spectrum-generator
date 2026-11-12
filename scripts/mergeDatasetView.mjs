#!/usr/bin/env node
/**
 * mergeDatasetView.mjs — fuse a multi-batch dataset into ONE viewable directory.
 *
 * Why: generateJresCohort.sh writes each batch into its own directory and every
 * batch restarts its spectrum ids at 0. The viewer resolves /api/spectrum/:id to
 * spectra/<id padded 4>.bin, so a plain merge of the directories would serve batch
 * b0's images for every batch. This renumbers the ids globally and rebuilds the
 * manifest, linking the spectra and labels instead of copying them.
 *
 * The result is a VIEW artifact: dataset.json is inherited from the first batch and
 * only records the total count and the audit threshold. It is not a dataset that
 * --check validates.
 *
 * Usage:
 *   node scripts/mergeDatasetView.mjs --root dataset-jres500 --out dataset-jres500-all
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

function fail(message, code = 1) {
  console.error(`mergeDatasetView: ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const args = { root: null, out: null, trim: true };
  for (let i = 2; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--root') {
      args.root = value;
      i++;
    } else if (flag === '--out') {
      args.out = value;
      i++;
    } else if (flag === '--full') {
      args.trim = false;
    } else {
      fail(
        `unknown argument: ${flag}\nUsage: node scripts/mergeDatasetView.mjs --root <dir> --out <dir> [--full]`,
      );
    }
  }
  if (!args.root || !args.out) {
    fail('missing --root and/or --out\nUsage: node scripts/mergeDatasetView.mjs --root <dir> --out <dir> [--full]');
  }
  return args;
}

const { root, out, trim } = parseArgs(process.argv);

// Fields the viewer reads: the sidebar and info panel need counts and noise, and the
// peak table needs group/A/gamma/eta/col/row. Everything else — above all pixelSet,
// which is most of the weight — is dropped from the VIEW copy. The dataset directories
// keep the complete manifest; this file is only for looking at pictures.
function trimRecord(rec) {
  return {
    id: rec.id,
    batch: rec.batch,
    sourceId: rec.sourceId,
    class: rec.class,
    r: rec.r,
    seed: rec.seed,
    noise: rec.noise ? { sd: rec.noise.sd, snr: rec.noise.snr } : null,
    peaks: (rec.peaks || []).map((p) => ({
      xPts: p.xPts,
      yPts: p.yPts,
      col: p.col,
      row: p.row,
      A: p.A,
      gammaX: p.gammaX,
      gammaY: p.gammaY,
      etaX: p.etaX,
      etaY: p.etaY,
      group: p.group,
      labelled: p.labelled !== false,
    })),
  };
}
const rootDir = path.resolve(process.cwd(), root);
const outDir = path.resolve(process.cwd(), out);

// natural order so b10 would not sort before b2
const collator = new Intl.Collator('en', { numeric: true });
const batches = (await fsp.readdir(rootDir, { withFileTypes: true }))
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .filter((name) => fs.existsSync(path.join(rootDir, name, 'manifest.jsonl')))
  .sort(collator.compare);
if (batches.length === 0) fail(`no batch directory with manifest.jsonl under ${rootDir}`);

await fsp.mkdir(path.join(outDir, 'spectra'), { recursive: true });
await fsp.mkdir(path.join(outDir, 'labels'), { recursive: true });

const pad = (id) => String(id).padStart(4, '0');
// The manifest carries every peak, so one record is about a megabyte and the fused
// file cannot be built with join() (V8 caps string length near 512 MB). Stream it.
const manifestOut = fs.createWriteStream(path.join(outDir, 'manifest.jsonl'));
const writeLine = (text) =>
  manifestOut.write(text) ? Promise.resolve() : new Promise((resolve) => manifestOut.once('drain', resolve));
let nRecords = 0;
let nextId = 0;
let nLinks = 0;
let nMissing = 0;

for (const batch of batches) {
  const batchDir = path.join(rootDir, batch);
  const lines = (await fsp.readFile(path.join(batchDir, 'manifest.jsonl'), 'utf8'))
    .split('\n')
    .filter((line) => line.trim() !== '');
  for (const line of lines) {
    const rec = JSON.parse(line);
    const sourceId = rec.id;
    // source file name follows the dataset's own padding; try the padded form first
    const candidates = [`${pad(sourceId)}.bin`, `${sourceId}.bin`];
    for (const kind of ['spectra', 'labels']) {
      const name = candidates.find((c) => fs.existsSync(path.join(batchDir, kind, c)));
      if (!name) {
        nMissing++;
        continue;
      }
      const target = path.join(outDir, kind, `${pad(nextId)}.bin`);
      if (!fs.existsSync(target)) {
        // realpath so the link points straight at the data, not at another symlink
        fs.symlinkSync(fs.realpathSync(path.join(batchDir, kind, name)), target);
        nLinks++;
      }
    }
    rec.id = nextId;
    rec.batch = batch;
    rec.sourceId = sourceId;
    await writeLine(JSON.stringify(trim ? trimRecord(rec) : rec) + '\n');
    nRecords++;
    nextId++;
  }
}

await new Promise((resolve, reject) => {
  manifestOut.end(resolve);
  manifestOut.on('error', reject);
});

const firstDataset = JSON.parse(await fsp.readFile(path.join(rootDir, batches[0], 'dataset.json'), 'utf8'));
const merged = {
  ...firstDataset,
  config: { ...(firstDataset.config || {}), nSpectra: nRecords },
};
// The inherited split only covers the first batch's ids (train: [0..48], nTrain 40), so
// on the fused view every spectrum past the first batch would be tagged val. Rebuild it
// over the merged id range with the same trainFraction.
{
  const trainFraction = firstDataset.split?.trainFraction ?? 0.8;
  const step = 37; // coprime with 100 ⇒ an even spread instead of blocks
  const train = [];
  for (let id = 0; id < nRecords; id++) {
    if (((id * step) % 100) / 100 < trainFraction) train.push(id);
  }
  merged.split = {
    trainFraction,
    nTrain: train.length,
    nVal: nRecords - train.length,
    train,
  };
}
await fsp.writeFile(path.join(outDir, 'dataset.json'), JSON.stringify(merged));

console.log('mergeDatasetView');
console.log(`  batches    : ${batches.length} (${batches[0]} … ${batches[batches.length - 1]})`);
console.log(`  spectra    : ${nRecords}`);
console.log(`  links      : ${nLinks}${nMissing ? ` (${nMissing} missing source files)` : ''}`);
console.log(`  auditSigma : ${merged.config?.auditSigma ?? 'not recorded (8σ default)'}`);
console.log(`  manifest   : ${trim ? 'trimmed to the fields the viewer reads' : 'full (--full)'}`);
console.log(`  split      : ${merged.split.nTrain} train / ${merged.split.nVal} val`);
console.log(`  out        : ${outDir}`);
console.log(`  view with  : node scripts/viewDataset.mjs --out ${path.relative(process.cwd(), outDir)} --port 8787`);
