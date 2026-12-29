// Runs the extension exactly as shipped: the only access it gets is what a click
// on the toolbar icon grants.
//   BROWSER=chrome | msedge   use the installed browser instead of Chromium
import { chromium } from 'playwright';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { serve } from './fixtures.mjs';

const dir = mkdtempSync(join(tmpdir(), 'text-extract-'));
const ext = resolve('extension');
const web = await serve();
const ctx = await chromium.launchPersistentContext(dir, {
  channel: process.env.BROWSER || 'chromium',
  ignoreDefaultArgs: ['--disable-extensions'], headless: !process.env.HEADED, viewport: { width: 1200, height: 760 },
  args: ['--enable-unsafe-extension-debugging', ...(process.env.BROWSER ? [] : [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`])],
});
let failed = 0;
const check = (n, ok, d = '') => { if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${d ? ` (${d})` : ''}`); };
const killer = setTimeout(() => { console.log('  FAIL timed out'); process.exit(1); }, 70000);
try {
  const cdp = await ctx.browser().newBrowserCDPSession();
  const isOurs = (w) => w.url().endsWith('/background.js');
  let sw = ctx.serviceWorkers().find(isOurs);
  if (!sw) {
    // Branded browsers ignore --load-extension.
    const wait = ctx.waitForEvent('serviceworker', { predicate: isOurs, timeout: 15000 });
    if (process.env.BROWSER) await cdp.send('Extensions.loadUnpacked', { path: ext });
    sw = await wait;
  }
  const id = new URL(sw.url()).host;
  console.log(`  browser: ${(await cdp.send('Browser.getVersion')).product}`);
  // Clicks the toolbar icon on a page, then uses the popup that opens.
  async function openPopup(path) {
    const page = await ctx.newPage();
    await page.goto(web.url + path);
    await page.waitForTimeout(400);
    const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const t = targetInfos.find((x) => x.url.startsWith(web.url + path));
    await cdp.send('Extensions.triggerAction', { id, targetId: t.targetId });
    let popup;
    for (let i = 0; i < 40 && !popup; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const all = (await cdp.send('Target.getTargets', { filter: [{}] })).targetInfos;
      popup = all.find((x) => x.url.includes('popup.html'));
    }
    if (!popup) throw new Error('popup did not open');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: popup.targetId, flatten: false });
    let n = 0;
    const run = (expression) => new Promise((res, rej) => {
      const mid = ++n;
      const on = (e) => {
        if (e.sessionId !== sessionId) return;
        const m = JSON.parse(e.message);
        if (m.id !== mid) return;
        cdp.off('Target.receivedMessageFromTarget', on);
        if (m.result?.exceptionDetails) rej(new Error(m.result.exceptionDetails.exception?.description || 'error'));
        else res(m.result?.result?.value);
      };
      cdp.on('Target.receivedMessageFromTarget', on);
      cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }) }).catch(rej);
    });
    for (let i = 0; i < 40; i++) {
      if ((await run('document.getElementById("state").textContent')) !== 'Checking…') break;
      await page.waitForTimeout(100);
    }
    return { page, run };
  }

  const a = await openPopup('/cross');
  check('embedded reader asks for its site', (await a.run('document.getElementById("state").textContent')) === 'Permission needed', await a.run('document.getElementById("hint").textContent'));
  await a.page.close();

  const b = await openPopup('/scan');
  check('ready after icon click', (await b.run('document.getElementById("state").textContent')) === 'Ready', await b.run('document.getElementById("hint").textContent'));
  await b.run('document.getElementById("start").click()');
  let s;
  for (let i = 0; i < 160; i++) {
    await b.page.waitForTimeout(300);
    s = await sw.evaluate(async () => (await chrome.storage.session.get('status')).status);
    if (s && s.phase !== 'running') break;
  }
  const n = await sw.evaluate(() => new Promise((res) => {
    const r = indexedDB.open('text-extract');
    r.onsuccess = () => { const q = r.result.transaction('pages').objectStore('pages').count(); q.onsuccess = () => res(q.result); };
  }));
  check('captures a whole picture book with no site permission', s?.phase === 'finished' && n === 6, `${n} pages, ${s?.phase}: ${s?.message}`);
} catch (e) { check(e.message.split('\n')[0], false); }
clearTimeout(killer);
await ctx.close();
web.close();
rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
