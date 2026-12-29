// Hidden document that reads queued page pictures with Tesseract workers.
import Tesseract from './vendor/tesseract.esm.min.js';
import * as db from './lib/db.js';
import { normalise } from './lib/format.js';

const url = (p) => chrome.runtime.getURL(p);
const send = (m) => chrome.runtime.sendMessage(m).catch(() => {});

let wanted = 4;
const slots = [];              // { worker, model, busy }
const taken = new Set();       // pages being read right now
let idleTimer;

chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m?.type !== 'ocr-go') return false;
  wanted = Math.max(1, Math.min(8, m.workers || 4));
  go();
  reply({ ok: true });
  return false;
});

// Hands out queued pages in order. Serialised so no page is given out twice.
let lock = Promise.resolve();
function takeNext() {
  return (lock = lock.catch(() => {}).then(async () => {
    for (const [jobId, n] of await db.pendingImages()) {
      const id = `${jobId}/${n}`;
      if (taken.has(id)) continue;
      const page = await db.getPage(jobId, n);
      if (page?.status !== 'queued') continue;
      taken.add(id);
      return { id, page };
    }
    return null;
  }));
}

function go() {
  clearTimeout(idleTimer);
  while (slots.length < wanted) slots.push({ busy: false });
  // Start one worker at a time; each starts the next if there is more to do.
  slots.slice(0, wanted).filter((s) => !s.busy).forEach(work);
}

async function work(slot) {
  slot.busy = true;
  try {
    for (let t; slots.indexOf(slot) < wanted && (t = await takeNext()); ) {
      const { jobId, n } = t.page;
      try {
        const job = await db.getJob(jobId);
        const img = await db.getImage(jobId, n);
        const res = await read(slot, img.blob, t.page.scale, job?.ocr || {});
        await db.finishPage(jobId, n, { status: 'done', error: undefined, ...res });
        await checkStuck(jobId, n);
      } catch (e) {
        console.error('OCR failed', jobId, n, e);
        await db.finishPage(jobId, n, { status: 'error', error: String(e?.message || e) });
        await slot.worker?.terminate().catch(() => {});
        slot.worker = null;
      }
      taken.delete(t.id);
    }
  } finally {
    slot.busy = false;
    if (slots.every((s) => !s.busy)) sleepSoon();
  }
}

function sleepSoon() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    await Promise.all(slots.splice(0).map((s) => s.worker?.terminate()));
    send({ type: 'ocrIdle' });
    sleepSoon();
  }, 60000);
}

async function ready(slot, model) {
  if (slot.worker && slot.model === model) return slot.worker;
  await slot.worker?.terminate();
  slot.worker = await Tesseract.createWorker('eng', 1, {
    workerPath: url('vendor/worker.min.js'),
    corePath: url('vendor/core'),
    langPath: url(`vendor/lang/${model}`),
    workerBlobURL: false,
    cacheMethod: 'none',
    gzip: true,
  });
  slot.model = model;
  return slot.worker;
}

async function read(slot, blob, scale, { model = 'fast', layout = 'auto' }) {
  const worker = await ready(slot, model);
  const page = await prepare(blob, scale);
  const parts = layout === 'single' ? [page] : split(page, layout === 'spread');
  const texts = [];
  let conf = 0;
  for (const c of parts) {
    await worker.setParameters({ tessedit_pageseg_mode: layout === 'single' ? '4' : '3' });
    const { data } = await worker.recognize(c, {}, { text: true, blocks: true });
    texts.push(toText(data));
    conf += data.confidence / parts.length;
  }
  return { text: texts.filter(Boolean).join('\n\n'), conf: Math.round(conf) };
}

// One line per printed line, blank line between paragraphs.
function toText(data) {
  const out = [];
  for (const b of data.blocks || [])
    for (const p of b.paragraphs) {
      const lines = p.lines
        // Specks and icons come back as very unsure, very short lines.
        .filter((l) => l.confidence > 35 || l.text.trim().length > 12)
        .map((l) => l.text.replace(/\s+/g, ' ').trim())
        .filter((l) => /[\p{L}\p{N}]/u.test(l) || /^[*—–…•\s]{3,}$/.test(l));
      if (lines.length) out.push(lines.join('\n'));
    }
  return out.join('\n\n');
}

// Greyscale, dark-on-light, and big enough for the model.
async function prepare(blob, scale = 2) {
  const bmp = await createImageBitmap(blob);
  const k = scale < 1.6 ? 2 : 1;
  const c = document.createElement('canvas');
  c.width = bmp.width * k; c.height = bmp.height * k;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  const img = g.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) {
    const v = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    d[i] = v;
    hist[v]++;
  }
  // The median pixel is background on any page of text.
  let half = d.length / 8, bg = 0;
  while (bg < 255 && (half -= hist[bg]) > 0) bg++;
  const dark = bg < 110;
  for (let i = 0; i < d.length; i += 4) {
    const v = dark ? 255 - d[i] : d[i];
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  c.bg = dark ? 255 - bg : bg;
  return c;
}

// Splits a two-page spread at its empty centre strip.
function split(c, force) {
  const { width: w, height: h } = c;
  if (!force && w < h * 1.15) return [c];
  const x0 = Math.floor(w * 0.44), x1 = Math.ceil(w * 0.56);
  const d = c.getContext('2d').getImageData(x0, 0, x1 - x0, h).data;
  const bw = x1 - x0;
  const ink = new Uint32Array(bw);
  for (let y = 0; y < h; y += 2)
    for (let x = 0; x < bw; x++) if (c.bg - d[(y * bw + x) * 4] > 60) ink[x]++;
  // Widest run of clean columns.
  let best = { len: 0, mid: Math.floor(bw / 2) };
  for (let x = 0, run = 0; x < bw; x++) {
    run = ink[x] <= 1 ? run + 1 : 0;
    if (run > best.len) best = { len: run, mid: x - Math.floor(run / 2) };
  }
  if (!force && best.len < w * 0.02) return [c];
  const m = x0 + best.mid;
  const part = (x, pw) => {
    const p = document.createElement('canvas');
    p.width = pw; p.height = h;
    p.getContext('2d').drawImage(c, x, 0, pw, h, 0, 0, pw, h);
    return p;
  };
  return [part(0, m), part(m, w - m)];
}

// A page that never really turns (say, with an animation on it) would fill the
// book with copies. Five identical pages in a row stops the capture.
async function checkStuck(jobId, n) {
  if (n < 5) return;
  const near = await Promise.all([0, 1, 2, 3, 4].map((i) => db.getPage(jobId, n - i)));
  if (near.some((p) => !p || p.status !== 'done')) return;
  const key = normalise(near[0].text);
  if (key.length > 20 && near.every((p) => normalise(p.text) === key)) send({ type: 'stuck', jobId });
}

go();
