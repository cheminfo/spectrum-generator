#!/usr/bin/env node
/**
 * viewDataset.mjs — local web viewer for the synthetic 2D JRES dataset.
 *
 * Zero dependencies: node:http + node:fs only. Serves `viewer/index.html`
 * and a small API over the dataset produced by `scripts/generate2DDataset.mjs`.
 *
 * Usage:
 *   node scripts/viewDataset.mjs [--port 8787] [--out dataset]
 *
 * API:
 *   GET /                   → viewer/index.html
 *   GET /api/dataset        → dataset.json (parsed)
 *   GET /api/manifest       → manifest.jsonl as a JSON array
 *   GET /api/spectrum/:id   → raw bytes of spectra/<id padded 4>.bin (Float32 LE)
 *   GET /api/labels/:id     → raw bytes of labels/<id padded 4>.bin (Uint8)
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_HTML = path.join(repoRoot, 'viewer', 'index.html');

function fail(message, code = 1) {
  console.error(`viewDataset: ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const args = { port: 8787, out: 'dataset' };
  for (let i = 2; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--port') {
      const port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        fail(`invalid --port value: ${value}`);
      }
      args.port = port;
      i++;
    } else if (flag === '--out') {
      if (!value || value.startsWith('--')) fail('--out requires a directory path');
      args.out = value;
      i++;
    } else if (flag === '--help' || flag === '-h') {
      console.log(
        'Usage: node scripts/viewDataset.mjs [--port 8787] [--out dataset]',
      );
      process.exit(0);
    } else {
      fail(`unknown flag: ${flag} (expected --port <number> or --out <dir>)`);
    }
  }
  return args;
}

const { port, out } = parseArgs(process.argv);
const datasetDir = path.resolve(process.cwd(), out);

let dataset;
try {
  dataset = JSON.parse(
    await fs.readFile(path.join(datasetDir, 'dataset.json'), 'utf8'),
  );
} catch {
  fail(
    `cannot read ${path.join(datasetDir, 'dataset.json')} — ` +
      'generate a dataset first or pass --out <dir>',
  );
}

// The manifest carries every peak — about a megabyte per spectrum — so it is indexed
// by byte offset instead of parsed into memory. The client fetches /api/manifest for
// the light index and /api/record/:id for one full record when it needs the peaks.
// Loading it whole worked for a single 50-spectrum batch and fails for a fused view of
// 500, both here and in the browser.
const manifestPath = path.join(datasetDir, 'manifest.jsonl');
const index = [];
const offsets = new Map();
let manifestFd;
try {
  manifestFd = await fs.open(manifestPath, 'r');
} catch {
  fail(`cannot read ${manifestPath}`);
}
function addRecord(lineBuf, start) {
  const rec = JSON.parse(lineBuf.toString('utf8'));
  offsets.set(rec.id, { start, length: lineBuf.length });
  const peaks = rec.peaks || [];
  index.push({
    id: rec.id,
    class: rec.class,
    r: rec.r,
    seed: rec.seed,
    batch: rec.batch,
    sourceId: rec.sourceId,
    nPeaks: peaks.length,
    nLabelled: peaks.reduce((n, p) => (p.labelled === false ? n : n + 1), 0),
    noise: rec.noise ? { sd: rec.noise.sd, snr: rec.noise.snr } : null,
  });
}
{
  const chunk = Buffer.allocUnsafe(1 << 20);
  let position = 0; // file offset where the next read starts
  let carry = Buffer.alloc(0); // tail of the previous chunk, holding a partial line
  for (;;) {
    const { bytesRead } = await manifestFd.read(
      chunk,
      0,
      chunk.length,
      position,
    );
    if (bytesRead === 0) break;
    const base = position - carry.length; // file offset of buf[0]
    const buf = carry.length
      ? Buffer.concat([carry, chunk.subarray(0, bytesRead)])
      : chunk.subarray(0, bytesRead);
    let from = 0;
    let nl;
    while ((nl = buf.indexOf(10, from)) !== -1) {
      if (nl > from) addRecord(buf.subarray(from, nl), base + from);
      from = nl + 1;
    }
    carry = Buffer.from(buf.subarray(from));
    position += bytesRead;
  }
  if (carry.length > 0) addRecord(carry, position - carry.length);
}

const nSpectra = index.length;
if (nSpectra === 0) fail('manifest.jsonl is empty');

let nFiles = 0;
try {
  nFiles = (await fs.readdir(path.join(datasetDir, 'spectra'))).filter((f) =>
    /^\d{4}\.bin$/.test(f),
  ).length;
} catch {
  // reported at startup; individual reads will 404 if files are missing
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

function sendText(res, status, message) {
  send(res, status, `${message}\n`, {
    'Content-Type': 'text/plain; charset=utf-8',
  });
}

function sendJSON(res, status, obj) {
  send(res, status, JSON.stringify(obj), {
    'Content-Type': 'application/json; charset=utf-8',
  });
}

async function serveBin(res, subdir, id) {
  const file = path.join(
    datasetDir,
    subdir,
    `${String(id).padStart(4, '0')}.bin`,
  );
  let buffer;
  try {
    buffer = await fs.readFile(file);
  } catch {
    sendText(res, 404, `file not found: ${subdir}/${String(id).padStart(4, '0')}.bin`);
    return;
  }
  send(res, 200, buffer, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(buffer.length),
  });
}

async function handle(req, res) {
  if (req.method !== 'GET') {
    send(res, 405, 'method not allowed\n', {
      'Content-Type': 'text/plain; charset=utf-8',
      Allow: 'GET',
    });
    return;
  }
  const { pathname } = new URL(req.url, 'http://localhost');

  if (pathname === '/' || pathname === '/index.html') {
    try {
      const html = await fs.readFile(INDEX_HTML);
      send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
    } catch {
      sendText(res, 500, `viewer/index.html not found at ${INDEX_HTML}`);
    }
    return;
  }

  if (pathname === '/api/dataset') {
    sendJSON(res, 200, dataset);
    return;
  }

  if (pathname === '/api/manifest') {
    sendJSON(res, 200, index);
    return;
  }

  const recordMatch = pathname.match(/^\/api\/record\/(\d+)$/);
  if (recordMatch) {
    const id = Number(recordMatch[1]);
    const range = offsets.get(id);
    if (!range) {
      sendText(res, 404, `record ${id} not found`);
      return;
    }
    const buf = Buffer.allocUnsafe(range.length);
    await manifestFd.read(buf, 0, range.length, range.start);
    send(res, 200, buf, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return;
  }

  const match = pathname.match(/^\/api\/(spectrum|labels)\/([^/]+)$/);
  if (match) {
    const rawId = match[2];
    if (!/^\d{1,9}$/.test(rawId)) {
      sendText(res, 404, `invalid spectrum id: ${rawId}`);
      return;
    }
    const id = Number(rawId);
    if (id < 0 || id >= nSpectra) {
      sendText(res, 404, `id out of range (0..${nSpectra - 1})`);
      return;
    }
    await serveBin(res, match[1] === 'spectrum' ? 'spectra' : 'labels', id);
    return;
  }

  sendText(res, 404, `not found: ${pathname}`);
}

const server = http.createServer((req, res) => {
  Promise.resolve(handle(req, res)).catch((err) => {
    console.error('viewDataset:', err);
    if (!res.headersSent) sendText(res, 500, 'internal server error');
    else res.end();
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `viewDataset: port ${port} is already in use.\n` +
        `  Try: node scripts/viewDataset.mjs --port ${Number(port) + 1}`,
    );
  } else {
    console.error('viewDataset:', err.message);
  }
  process.exit(1);
});

server.listen(port, '127.0.0.1', () => {
  console.log('JRES dataset viewer');
  console.log(
    `  dataset : ${datasetDir} (${nSpectra} spectra in manifest, ${nFiles} spectra/*.bin)`,
  );
  console.log(`  open    : http://localhost:${port}/`);
});
