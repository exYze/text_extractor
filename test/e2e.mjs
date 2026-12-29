// Loads the extension into Chromium and captures each fixture through the popup.
//   npm test                       all, in parallel groups (run.mjs)
//   node test/e2e.mjs scan epub    some, in one browser
import { chromium } from 'playwright';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, book, scans, feed, chapters } from './fixtures.mjs';

const only = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), 'text-extract-'));
const ext = join(dir, 'ext');
cpSync('extension', ext, { recursive: true });
// A test cannot click the toolbar icon, which is what grants access to the tab
// in real use, so the test copy is given access up front.
const mf = JSON.parse(readFileSync(join(ext, 'manifest.json')));
mf.host_permissions = ['<all_urls>'];
writeFileSync(join(ext, 'manifest.json'), JSON.stringify(mf));

const web = await serve();
const ctx = await chromium.launchPersistentContext(join(dir, 'profile'), {
  channel: 'chromium', headless: !process.env.HEADED, viewport: { width: 1200, height: 760 }, deviceScaleFactor: 1,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker'));
sw.on('console', (m) => /error|warn/.test(m.type()) && console.log('  [sw]', m.text()));
const base = sw.url().replace('background.js', '');

const norm = (s) => s.toLowerCase().match(/[a-z0-9]+/g) || [];
let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
}
// Share of the expected words found in order (longest common subsequence).
function recall(want, got) {
  const a = norm(want), b = norm(got);
  let row = new Uint32Array(b.length + 1);
  for (const x of a) {
    const next = new Uint32Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) next[j] = b[j - 1] === x ? row[j - 1] + 1 : Math.max(row[j], next[j - 1]);
    row = next;
  }
  return row[b.length] / a.length;
}

async function capture(path, { settings = {}, site, button = '#start', shot } = {}) {
  const page = await ctx.newPage();
  await page.goto(web.url + path);
  await page.waitForTimeout(400);
  const tabId = await sw.evaluate(async ({ settings, site, u }) => {
    await chrome.storage.local.set({ settings: { delay: 0.3, workers: 2, ...settings }, sites: site ? { [new URL(u).host]: site } : {} });
    return (await chrome.tabs.query({ active: true, url: `${u}/*` }))[0].id;
  }, { settings, site, u: web.url });
  const [popup] = await Promise.all([
    ctx.waitForEvent('page'),
    sw.evaluate((url) => chrome.windows.create({ url, width: 380, height: 760, focused: false }), `${base}popup.html?tab=${tabId}`),
  ]);
  popup.on('pageerror', (e) => check(`popup error: ${e.message}`, false));
  await popup.waitForFunction(() => document.getElementById('state').textContent !== 'Checking…');
  const hint = await popup.textContent('#hint');
  const t0 = Date.now();
  await popup.click(button);
  await popup.waitForTimeout(500);
  const look = () => popup.evaluate(async () => {
    const { status } = await chrome.storage.session.get('status');
    if (!status || /running|paused/.test(status.phase)) return null;
    const db = await import('./lib/db.js');
    const job = status.jobId && (await db.getJob(status.jobId));
    if (job && job.read < job.captured) return null;
    const { compose } = await import('./lib/format.js');
    const pages = job ? await db.getPages(job.id) : [];
    return { status, job, out: job && compose(job, pages, { reflow: true, clean: true }), pages: pages.map(({ thumb, ...p }) => ({ ...p, thumb: !!thumb })) };
  });
  let v;
  while (!(v = await look())) {
    if (Date.now() - t0 > 90000) throw new Error(`timed out: ${await popup.textContent('#message')}`);
    await popup.waitForTimeout(300);
  }
  if (!v.out) throw new Error(`nothing captured: ${v.status.message}`);
  if (shot) { await popup.waitForTimeout(700); await popup.screenshot({ path: shot, fullPage: true }); }
  console.log(`  ${v.pages.length} pages in ${((Date.now() - t0) / 1000).toFixed(1)}s, "${v.status.message}" | hint: ${hint}`);
  await popup.close();
  await page.close();
  return v;
}

const S = process.env.SHOTS;
const tests = {
  async scan() {
    const v = await capture('/scan', { shot: S && `${S}/popup.png` });
    const want = scans.flat().join(' ');
    check('every page captured once', v.pages.length === scans.length, `${v.pages.length}/${scans.length}`);
    check('read by OCR', v.pages.every((p) => p.kind === 'ocr' && p.thumb));
    const r = recall(want, v.out.txt);
    check('OCR word accuracy > 97%', r > 0.97, `${(r * 100).toFixed(1)}%`);
    check('running header and page numbers removed', !/SILVER HARBOUR/.test(v.out.txt) && !/^\s*4\d\s*$/m.test(v.out.txt));
    check('paragraphs kept', v.out.txt.trim().split(/\n\n/).length === 13, `${v.out.txt.trim().split(/\n\n/).length}`);
  },
  async accurate() {
    const v = await capture('/scan', { settings: { model: 'accurate', workers: 2, thumbs: false } });
    const r = recall(scans.flat().join(' '), v.out.txt);
    check('accurate model > 97%', r > 0.97, `${(r * 100).toFixed(1)}%`);
  },
  async spread() {
    const v = await capture('/spread');
    const r = recall(scans.flat().join(' '), v.out.txt);
    check('dark two-page spread, columns in order', r > 0.97 && v.pages.length === 6, `${(r * 100).toFixed(1)}%, ${v.pages.length} pages`);
  },
  async stuck() {
    const v = await capture('/stuck', { settings: { limit: 60 } });
    check('gives up when the same page keeps coming back', /same page/.test(v.status.message) && v.pages.length < 15, `${v.pages.length} pages`);
    check('exports it once', v.out.txt.split('last page of the book').length === 2);
  },
  async interrupt() {
    const send = (type, m = {}) => driver.evaluate(([t, a]) => chrome.runtime.sendMessage({ type: t, ...a }), [type, m]);
    const state = () => driver.evaluate(async () => {
      const db = await import('./lib/db.js');
      const { status } = await chrome.storage.session.get('status');
      return { ...status, job: status?.jobId && (await db.getJob(status.jobId)) };
    });
    const until = async (what, f) => {
      for (let i = 0; i < 120; i++) { const s = await state(); if (f(s)) return s; await driver.waitForTimeout(250); }
      throw new Error(`never happened: ${what} (${JSON.stringify(await state())})`);
    };
    await sw.evaluate(() => chrome.storage.local.set({ settings: { delay: 0.3, workers: 2 }, sites: {} }));
    const page = await ctx.newPage();
    await page.goto(`${web.url}/scan`);
    const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: `${u}/*` }))[0].id, web.url);
    const [driver] = await Promise.all([ctx.waitForEvent('page'), sw.evaluate((url) => chrome.windows.create({ url, focused: false }), `${base}library.html`)]);
    await send('start', { tabId });
    await until('two pages', (s) => s.job?.captured >= 2);
    const other = await ctx.newPage();
    await other.goto(`${web.url}/novel/1`);
    // Playwright opens tabs in whichever window it likes; put this one over the book.
    await sw.evaluate(async ([book, u]) => {
      const t = (await chrome.tabs.query({ url: `${u}/novel/*` }))[0];
      await chrome.tabs.move(t.id, { windowId: (await chrome.tabs.get(book)).windowId, index: -1 });
      await chrome.tabs.update(t.id, { active: true });
    }, [tabId, web.url]);
    const p = await until('pause', (s) => s.phase === 'paused');
    await driver.waitForTimeout(1500);
    check('pauses while another tab is in front', (await state()).job.captured === p.job.captured, p.message);
    await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), tabId);
    await until('resume', (s) => s.job.captured > p.job.captured);
    await send('stop');
    const st = await until('stop', (s) => s.phase === 'finished');
    check('stops on request', st.message === 'Stopped.' && st.job.captured < 6, `${st.job.captured} pages`);
    await send('start', { tabId, append: st.jobId });
    await until('end', (s) => s.phase === 'finished' && s.job.captured > st.job.captured && s.job.read === s.job.captured);
    const txt = await driver.evaluate(async (id) => {
      const db = await import('./lib/db.js');
      const { compose } = await import('./lib/format.js');
      return compose(await db.getJob(id), await db.getPages(id), { reflow: true, clean: true }).txt;
    }, st.jobId);
    const want = scans.flat().join(' ');
    const r = recall(want, txt);
    check('continue completes the same book, nothing lost or doubled, no other tab saved', r > 0.97 && norm(txt).length < norm(want).length * 1.03, `${(r * 100).toFixed(1)}%, ${(norm(txt).length / norm(want).length).toFixed(2)}x`);
  },
  async epub() {
    const v = await capture('/epub');
    check('uses page text', v.pages.every((p) => p.kind === 'dom'));
    check('text identical to source', norm(v.out.txt).join(' ') === norm(`Column Book Chapter One ${book.join(' ')}`).join(' '), `${norm(v.out.txt).length} words`);
    check('paragraphs across pages rejoined', book.every((p) => v.out.txt.includes(p)), `${book.filter((p) => v.out.txt.includes(p)).length}/${book.length}`);
    check('several pages', v.pages.length > 2, `${v.pages.length}`);
  },
  async cross() {
    const v = await capture('/cross');
    check('text identical to source', norm(v.out.txt).join(' ') === norm(`Embedded Book ${book.join(' ')}`).join(' '), `${v.pages.length} pages`);
  },
  async novel() {
    const v = await capture('/novel/1', { site: { next: { frame: 'top', path: ['#go'], label: 'Onward', fx: 0.5, fy: 0.5 } } });
    check('follows links, whole chapters', v.pages.length === 3 && chapters.flat().every((p) => v.out.txt.includes(p)), `${v.pages.length} pages`);
    check('site header/footer left out', !/Site header|Copyright notice/.test(v.out.txt));
    check('markdown headings', /^# Chapter 1$/m.test(v.out.md) && /^# Chapter 3$/m.test(v.out.md));
  },
  async feed() {
    const v = await capture('/feed');
    check('all lazy posts, once each', feed.every((p) => v.out.txt.split(p).length === 2), `${feed.filter((p) => v.out.txt.includes(p)).length}/${feed.length}`);
  },
  async pdfish() {
    const v = await capture('/pdfish');
    check('text layer rebuilt into paragraphs', scans.flat().every((p) => v.out.txt.includes(p)), `${scans.flat().filter((p) => v.out.txt.includes(p)).length}/12`);
  },
  async scrollocr() {
    const v = await capture('/novel/1', { settings: { method: 'ocr', turn: 'scroll' } });
    const want = chapters[0].join(' ');
    const r = recall(want, v.out.txt), extra = norm(v.out.txt).length / norm(want).length;
    check('scrolled OCR complete', r > 0.96, `${(r * 100).toFixed(1)}%`);
    check('overlap removed', extra < 1.05, `${extra.toFixed(2)}x length`);
  },
  async article() {
    const v = await capture('/novel/2', { button: '#web' });
    check('article saved whole', chapters[1].every((p) => v.out.txt.includes(p)) && !/Site header/.test(v.out.txt));
  },
  async pickers() {
    const page = await ctx.newPage();
    await page.goto(`${web.url}/novel/1`);
    const go = (mode) => sw.evaluate(async ({ u, mode }) => {
      const [t] = await chrome.tabs.query({ active: true, url: `${u}/*` });
      await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js'] });
      await chrome.scripting.executeScript({ target: { tabId: t.id }, func: (m) => { __textExtract.startPick({ mode: m }); }, args: [mode] });
    }, { u: web.url, mode });
    const saved = () => sw.evaluate(async () => Object.values((await chrome.storage.local.get('sites')).sites || {})[0] || {});
    await sw.evaluate(() => chrome.storage.local.set({ sites: {} }));
    await go('area');
    await page.mouse.move(500, 300); await page.mouse.click(500, 300);
    await page.waitForTimeout(500);
    check('click picks the article', (await saved()).area?.path?.[0] === 'article' || /article/.test((await saved()).area?.path?.[0]), JSON.stringify((await saved()).area?.path));
    await go('area');
    await page.mouse.move(200, 200); await page.mouse.down(); await page.mouse.move(700, 600, { steps: 5 }); await page.mouse.up();
    await page.waitForTimeout(500);
    const a = (await saved()).area;
    check('drag picks a box', a?.rect && !a.path && Math.abs(a.rect.w * 1200 - 500) < 30, JSON.stringify(a));
    await page.locator('#go').scrollIntoViewIfNeeded();
    await go('next');
    await page.locator('#go').click();
    await page.waitForTimeout(500);
    check('next picked without following the link', (await saved()).next?.path?.[0] === '#go' && page.url().endsWith('/novel/1'), JSON.stringify((await saved()).next));
    await page.close();
  },
  async library() {
    if (!only.includes('scan')) await capture('/novel/2', { button: '#web' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => check(`library error: ${e.message}`, false));
    await page.goto(`${base}library.html`);
    await page.waitForSelector('.job');
    const job = page.locator('.job', { hasText: 'Scanned Book' }).first();
    if (await job.count()) await job.click();
    if (S) await page.screenshot({ path: `${S}/library.png` });
    const [d] = await Promise.all([page.waitForEvent('download'), page.click('#txt')]);
    check('downloads a .txt', d.suggestedFilename().endsWith('.txt'), d.suggestedFilename());
    await page.click('#mode');
    await page.waitForTimeout(300);
    if (S) await page.screenshot({ path: `${S}/library-edit.png` });
    await page.locator('textarea').first().fill('Edited words here.');
    await page.locator('#title').click();
    await page.click('#mode');
    check('edits show in the preview', (await page.textContent('#preview')).includes('Edited words here.'));
    const n = await page.locator('.job').count();
    await page.click('#delete'); await page.click('#delete');
    await page.waitForTimeout(500);
    check('delete removes one', (await page.locator('.job').count()) === n - 1);
    await page.close();
  },
};
try {
  for (const [name, fn] of Object.entries(tests)) {
    if (only.length && !only.includes(name)) continue;
    console.log(name);
    try { await fn(); } catch (e) { check(`${name}: ${e.message.split('\n')[0]}`, false); }
  }
} finally {
  await ctx.close();
  web.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
