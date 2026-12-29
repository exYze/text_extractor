// Runs a capture: read page -> save -> turn page -> wait for the new page -> repeat.
import * as db from './lib/db.js';
import { getSettings, getSite, setSite, hostOf } from './lib/settings.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let run = null; // the capture in progress

// ------------------------------------------------------------ status for the UI

async function setStatus(patch) {
  const { status = {} } = await chrome.storage.session.get('status');
  await chrome.storage.session.set({ status: { ...status, ...patch } });
}
function badge(text, color = '#5b8cff') {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text: String(text) });
}

// ------------------------------------------------------- talking to the page

async function call(target, op, args = {}) {
  const invoke = () => chrome.scripting.executeScript({
    target,
    injectImmediately: true,
    func: (o, a) => (globalThis.__textExtract ? globalThis.__textExtract[o](a) : '__missing__'),
    args: [op, args],
  });
  let out = await invoke();
  if (out.some((r) => r.result === '__missing__')) {
    await chrome.scripting.executeScript({ target, files: ['content.js'], injectImmediately: true });
    out = await invoke();
  }
  return out.filter((r) => r.result && r.result !== '__missing__').map((r) => ({ frameId: r.frameId, ...asObject(r.result) }));
}
const asObject = (v) => (typeof v === 'object' ? v : { value: v });
const everyFrame = (tabId) => ({ tabId, allFrames: true });
const oneFrame = (tabId, frameId) => ({ tabId, frameIds: [frameId] });

// ------------------------------------------------------------------ snapshots

let lastShot = 0;
async function screenshot(r) {
  for (let fails = 0; !r.stop; ) {
    const tab = await chrome.tabs.get(r.tabId);
    const win = await chrome.windows.get(tab.windowId);
    if (!tab.active || win.state === 'minimized') {
      await pause(r, 'Paused. Switch back to the book’s tab to carry on.');
      continue;
    }
    // Chrome allows two screenshots a second.
    await sleep(Math.max(0, lastShot + 520 - Date.now()));
    lastShot = Date.now();
    try {
      const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      // The user may have switched tabs in the meantime: never save that.
      if (!(await chrome.tabs.get(r.tabId)).active) continue;
      if (r.paused) { r.paused = false; await setStatus({ phase: 'running', message: '' }); }
      return createImageBitmap(await (await fetch(url)).blob());
    } catch (e) {
      if (++fails < 4) { await sleep(400); continue; }
      const lost = /permission|activeTab|all_urls/i.test(e.message);
      await pause(r, lost
        ? 'Paused. Chrome needs you to click the Text Extract icon on the book’s tab to carry on.'
        : 'Paused. The book’s window has to be visible to take pictures of it.');
    }
  }
  throw new Error('stopped');
}
async function pause(r, message) {
  if (!r.paused) { r.paused = true; badge('II', '#d9a441'); await setStatus({ phase: 'paused', message }); }
  await sleep(1000);
}

// Small greyscale copy, for telling whether the page changed.
const SW = 256, SH = 320;
function fingerprint(bmp, x, y, w, h) {
  const g = new OffscreenCanvas(SW, SH).getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'medium';
  g.drawImage(bmp, x, y, w, h, 0, 0, SW, SH);
  const d = g.getImageData(0, 0, SW, SH).data;
  const out = new Uint8Array(SW * SH);
  let min = 255, max = 0;
  for (let i = 0; i < out.length; i++) {
    const v = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
    out[i] = v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { grey: out, blank: max - min < 12 };
}
function changed(a, b) {
  if (a.kind !== b.kind) return true;
  if (a.kind === 'dom') return a.sig !== b.sig;
  if (a.shape !== b.shape) return true;
  let n = 0;
  for (let i = 0; i < a.grey.length; i++) if (Math.abs(a.grey[i] - b.grey[i]) > 14 && ++n > 5) return true;
  return false;
}

// Can this frame's own text stand in for the page?
function usable(f, top, r) {
  if (f.path !== 'top' && f.size < 0.25 * top.vw * top.vh) return false;
  if (top.areaFrame !== null && !(f.path === top.areaFrame || f.path.startsWith(`${top.areaFrame}.`))) return false;
  if (r.settings.method === 'dom') return f.chars > 0;
  if (f.scrolly && f.chars >= 1200) return true;
  if (f.media) return f.over >= (r.domPages ? 20 : 80);
  return f.chars >= (r.domPages ? 1 : f.picked ? 20 : 150);
}

async function snapshot(r) {
  const frames = await call(everyFrame(r.tabId), 'probe', { run: r.runId, pick: r.site.area });
  const top = frames.find((f) => f.path === 'top');
  if (!top) throw new Error('page not ready');
  r.top = top;
  if (r.settings.method !== 'ocr') {
    const best = frames.filter((f) => usable(f, top, r)).sort((a, b) => b.chars - a.chars)[0];
    if (best) return { kind: 'dom', sig: `${best.path}:${best.sig}`, frameId: best.frameId, scrolly: best.scrolly };
    if (r.settings.method === 'dom') return { kind: 'dom', sig: `top:${top.sig}`, frameId: top.frameId, scrolly: top.scrolly, empty: true };
  }
  const bmp = await screenshot(r);
  const k = bmp.width / top.vw;
  const pad = 4;
  const x = Math.max(0, Math.floor((top.region.l - pad) * k));
  const y = Math.max(0, Math.floor((top.region.t - pad) * k));
  const w = Math.min(bmp.width - x, Math.ceil((top.region.r - top.region.l + 2 * pad) * k));
  const h = Math.min(bmp.height - y, Math.ceil((top.region.b - top.region.t + 2 * pad) * k));
  r.shot?.bmp.close();
  r.shot = { bmp, x, y, w, h, k };
  return { kind: 'ocr', shape: `${w}x${h}`, scrolly: top.scrolly, ...fingerprint(bmp, x, y, w, h) };
}

// Waits until two looks in a row agree and the page is not blank.
async function settle(r, snap) {
  if (!r.settings.settle) return snap;
  for (let i = 0; i < 8 && !r.stop; i++) {
    await sleep(snap.kind === 'dom' ? 200 : 60); // screenshots are already spaced out
    const again = await tryShot(r);
    if (!again) continue;
    const same = !changed(snap, again);
    snap = again;
    if (same && !(snap.blank && i < 5)) break;
  }
  return snap;
}
async function tryShot(r) {
  try { return await snapshot(r); } catch (e) {
    if (r.stop) return null;
    const tab = await chrome.tabs.get(r.tabId).catch(() => null);
    if (!tab) throw new Error('The tab was closed.');
    // Mid-navigation errors pass; losing access to the site does not.
    if (tab.status === 'complete' && /cannot access|cannot be scripted/i.test(e.message)) {
      r.denied = (r.denied || 0) + 1;
      if (r.denied > 5) throw new Error('The page moved to a site Text Extract has no access to.');
      await sleep(500);
    }
    return null;
  }
}

async function waitForPage(r, prev, timeout, needChange = true) {
  const start = Date.now();
  let end = start + timeout;
  while (Date.now() < end && !r.stop) {
    const snap = await tryShot(r);
    if (snap && (!needChange || !prev || changed(prev, snap))) { r.denied = 0; return settle(r, snap); }
    const tab = await chrome.tabs.get(r.tabId).catch(() => null);
    if (tab?.status === 'loading' || r.paused) end = Math.min(start + 45000, Math.max(end, Date.now() + 4000));
    await sleep(250);
  }
  return null;
}

// --------------------------------------------------------------- page turning

// Ways to turn the page, most likely first. The first that works is kept.
function plan(r, snap) {
  const t = r.settings.turn;
  if (t === 'auto') {
    if (r.site.next) return ['picked'];
    if (snap.scrolly && snap.kind === 'dom') return ['scroll'];
    return ['button', 'key:right:top', 'key:right:frame', 'scroll'];
  }
  if (t === 'button') return [r.site.next ? 'picked' : 'button'];
  if (t === 'scroll') return ['scroll'];
  return [`key:${t}:top`, `key:${t}:frame`];
}

async function turn(r, how, snap) {
  const all = everyFrame(r.tabId);
  if (how === 'picked' || how === 'button') {
    const pick = how === 'picked' ? r.site.next : null;
    const best = (await call(all, 'findNext', { pick })).sort((a, b) => b.score - a.score)[0];
    if (!best) return false;
    return (await call(oneFrame(r.tabId, best.frameId), 'clickNext', { pick })).length > 0;
  }
  if (how === 'scroll') {
    const best = (await call(all, 'scrollInfo')).filter((s) => s.more).sort((a, b) => b.size - a.size)[0];
    if (!best) return false;
    // Text already saved is skipped, so stretches with nothing new go faster.
    const screens = snap.kind === 'dom' ? Math.min(3, 0.9 * 2 ** (r.dry || 0)) : 0.85;
    return (await call(oneFrame(r.tabId, best.frameId), 'scrollOn', { screens })).length > 0;
  }
  const [, key, where] = how.split(':');
  let frameId = 0;
  if (where === 'frame') {
    const f = (await call(all, 'probe', { run: r.runId })).filter((x) => x.path !== 'top').sort((a, b) => b.size - a.size)[0];
    if (!f) return false;
    frameId = f.frameId;
  }
  return (await call(oneFrame(r.tabId, frameId), 'pressKey', { key })).length > 0;
}

async function advance(r, snap) {
  const locked = !!r.how;
  // Once a method has worked, failing three times in a row means the last page.
  const tries = locked ? [r.how, r.how, r.how] : plan(r, snap).flatMap((h, i, a) => (a.length === 1 ? [h, h] : [h]));
  for (const [i, how] of tries.entries()) {
    if (r.stop) return null;
    let moved = false;
    try { moved = await turn(r, how, snap); } catch { /* page is navigating */ }
    if (!moved) { if (locked || tries.length <= 2) await sleep(1500); continue; }
    await sleep(r.settings.delay * 1000);
    const next = await waitForPage(r, snap, locked ? (i ? 4000 : 8000) : 4000, how !== 'scroll');
    if (next) {
      if (!locked) { r.how = how; if (how === 'scroll') await db.updateJob(r.jobId, { scroll: true }); }
      return next;
    }
  }
  return null;
}

// --------------------------------------------------------------------- saving

async function thumbnail(shot) {
  const w = 240, h = Math.max(1, Math.round((shot.h / shot.w) * w));
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(shot.bmp, shot.x, shot.y, shot.w, shot.h, 0, 0, w, h);
  return c.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
}
async function quietThumb(tabId, windowId) {
  try {
    if (!(await chrome.tabs.get(tabId)).active) return undefined;
    await sleep(Math.max(0, lastShot + 520 - Date.now()));
    lastShot = Date.now();
    const url = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 60 });
    if (!(await chrome.tabs.get(tabId)).active) return undefined;
    const bmp = await createImageBitmap(await (await fetch(url)).blob());
    return await thumbnail({ bmp, x: 0, y: 0, w: bmp.width, h: bmp.height });
  } catch { return undefined; }
}

async function save(r, snap) {
  const page = { jobId: r.jobId, n: r.n + 1, kind: snap.kind, at: Date.now() };
  if (snap.kind === 'dom') {
    const [res] = await call(oneFrame(r.tabId, snap.frameId), 'commit');
    page.text = (res?.value || '').trim();
    page.status = 'done';
    r.domPages = (r.domPages || 0) + 1;
    if (!page.text) { // nothing new here
      r.dry = (r.dry || 0) + 1;
      if (r.dry > 10 && r.how !== 'scroll') r.stuck = r.stop = true;
      return;
    }
    r.dry = 0;
    if (r.settings.thumbs) page.thumb = await quietThumb(r.tabId, r.windowId);
    await db.addPage(page);
  } else {
    const s = r.shot;
    const c = new OffscreenCanvas(s.w, s.h);
    c.getContext('2d').drawImage(s.bmp, s.x, s.y, s.w, s.h, 0, 0, s.w, s.h);
    page.status = 'queued';
    page.text = '';
    page.scale = s.k;
    if (r.settings.thumbs) page.thumb = await thumbnail(s);
    await db.addPage(page, await c.convertToBlob({ type: 'image/png' }));
    readQueued();
  }
  r.n = page.n;
  r.saved++;
  if (!r.paused) badge(r.n);
}

// ------------------------------------------------------------------- the loop

async function start({ tabId, append }) {
  if (run) return { error: 'A capture is already running.' };
  const r = (run = { tabId, stop: false, runId: crypto.randomUUID(), saved: 0, n: 0 });
  try {
    const tab = await chrome.tabs.get(tabId);
    r.windowId = tab.windowId;
    r.settings = await getSettings();
    r.site = await getSite(hostOf(tab.url));
    const old = append && (await db.getJob(append));
    if (old) { r.jobId = old.id; r.n = old.captured; } else {
      r.jobId = crypto.randomUUID();
      await db.putJob({
        id: r.jobId, title: tab.title || 'Untitled', url: tab.url, created: Date.now(), kind: 'book',
        captured: 0, read: 0, removed: 0, failed: 0, ocr: { model: r.settings.model, layout: r.settings.layout },
      });
    }
    await chrome.storage.session.set({ status: { phase: 'running', message: '', jobId: r.jobId, tabId } });
    badge('…');
  } catch (e) {
    run = null;
    return { error: e.message };
  }
  loop(r);
  return { ok: true, jobId: r.jobId };
}

async function loop(r) {
  let phase = 'finished', message;
  try {
    let snap = await waitForPage(r, null, 20000);
    if (!snap && !r.stop) throw new Error('This page cannot be read. Browser pages, the web store and some PDFs are off limits to extensions.');
    while (snap && !r.stop) {
      await save(r, snap);
      if (r.saved >= r.settings.limit) { message = `Stopped at the page limit (${r.settings.limit}).`; break; }
      snap = await advance(r, snap);
    }
    message ||= r.stuck ? 'Stopped: the same page kept coming back.' : r.stop ? 'Stopped.' : r.how || r.saved > 1 ? 'Reached the end.' : 'Read this page, but found no way to turn it. Use “Pick next button” and start again.';
    if (!r.saved && !r.stop) { phase = 'error'; message = 'No text found on this page.'; }
  } catch (e) {
    if (r.stop) message = 'Stopped.';
    else { phase = 'error'; message = e.message; }
  }
  r.shot?.bmp.close();
  const job = await db.getJob(r.jobId);
  if (job && !job.captured) await db.deleteJob(r.jobId);
  if (run === r) run = null;
  await setStatus({ phase, message, jobId: job?.captured ? r.jobId : null });
  badge(phase === 'error' ? '!' : job?.captured ? '✓' : '', phase === 'error' ? '#d9534f' : '#3fa56b');
}

// ---------------------------------------------------------- saving a web page

async function saveWebPage({ tabId }) {
  const tab = await chrome.tabs.get(tabId);
  const settings = await getSettings();
  const site = await getSite(hostOf(tab.url));
  await chrome.scripting.executeScript({ target: { tabId }, files: ['vendor/Readability.js'] });
  const found = (await call(everyFrame(tabId), 'wholePage', { mode: settings.webText, pick: site.area })).filter((f) => f.text?.trim());
  // Prefer the page itself; an embedded frame only wins if the page is nearly empty.
  const top = found.find((f) => f.frameId === 0);
  const best = top && (top.picked || top.text.length > 400) ? top : found.sort((a, b) => b.text.length - a.text.length)[0];
  if (!best) return { error: 'No text found. If the page is made of pictures, use Start capture instead.' };
  const id = crypto.randomUUID();
  await db.putJob({ id, title: best.title || tab.title || 'Untitled', byline: best.byline || '', url: tab.url, created: Date.now(), kind: 'web', captured: 0, read: 0, removed: 0, failed: 0 });
  await db.addPage({ jobId: id, n: 1, kind: 'dom', text: best.text.trim(), status: 'done', at: Date.now(), thumb: settings.thumbs ? await quietThumb(tabId, tab.windowId) : undefined });
  const words = best.text.split(/\s+/).filter(Boolean).length;
  await chrome.storage.session.set({ status: { phase: 'finished', jobId: id, tabId, message: `Saved ${words.toLocaleString()} words${best.article ? ' (main article)' : best.picked ? ' (picked area)' : ''}.` } });
  badge('✓', '#3fa56b');
  return { ok: true, jobId: id };
}

// ------------------------------------------------------------------------ OCR

let opening = null;
async function readQueued() {
  try {
    if (!(await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length) {
      opening ??= chrome.offscreen.createDocument({
        url: 'offscreen.html', reasons: ['WORKERS'], justification: 'Reads text from page pictures with on-device OCR.',
      }).finally(() => { opening = null; });
      await opening;
    }
    const { workers } = await getSettings();
    await chrome.runtime.sendMessage({ type: 'ocr-go', workers });
  } catch (e) { console.warn('OCR could not start:', e); }
}

// ------------------------------------------------------------------- messages

let armed = null; // a start waiting for the permission prompt
const handlers = {
  start: (m) => { armed = null; return start(m); },
  stop: () => { if (run) run.stop = true; return { ok: true }; },
  arm: (m) => { armed = { ...m, at: Date.now() }; return { ok: true }; },
  saveWebPage: (m) => saveWebPage(m),
  wake: async () => { if ((await db.pendingImages()).length) await readQueued(); return { running: !!run }; },
  async info({ tabId }) {
    const frames = await call(everyFrame(tabId), 'info');
    const top = frames.find((f) => f.frameId === 0);
    // The button may sit inside an embedded reader.
    const next = frames.map((f) => f.next).filter(Boolean).sort((a, b) => b.score - a.score)[0];
    return top && { ...top, next };
  },
  async pick({ tabId, mode }) { await call(everyFrame(tabId), 'startPick', { mode }); return { ok: true }; },
  async picked({ mode, pick }, sender) {
    const tab = sender.tab;
    await call(everyFrame(tab.id), 'cancelPick').catch(() => {});
    if (mode !== 'cancel') await setSite(hostOf(tab.url), { [mode]: pick });
    // Bring the popup back where the browser allows it.
    await chrome.action.openPopup({ windowId: tab.windowId }).catch(() => {});
    return { ok: true };
  },
  // From the OCR document.
  stuck: ({ jobId }) => { if (run?.jobId === jobId) { run.stuck = true; run.stop = true; } return { ok: true }; },
  async ocrIdle() {
    if (!run) await chrome.offscreen.closeDocument().catch(() => {});
    return { ok: true };
  },
};
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  const h = handlers[m?.type];
  if (!h) return false;
  Promise.resolve().then(() => h(m, sender)).then(reply, (e) => reply({ error: e.message }));
  return true;
});

// The permission prompt can close the popup, so the start is finished here.
chrome.permissions.onAdded.addListener(() => {
  const a = armed;
  armed = null;
  if (a && Date.now() - a.at < 120000 && !run) start(a);
});

chrome.tabs.onRemoved.addListener((id) => { if (run?.tabId === id) run.stop = true; });

// If the browser restarted this worker mid-capture, say so instead of hanging.
(async () => {
  const { status } = await chrome.storage.session.get('status');
  if (!run && /running|paused/.test(status?.phase)) {
    await setStatus({ phase: 'finished', message: 'The browser interrupted the capture. Use “Continue” to carry on.' });
    badge('!', '#d9a441');
  }
})();
