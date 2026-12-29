import * as db from './lib/db.js';
import { getSettings, setSettings, getSite, setSite, getExportOptions, hostOf } from './lib/settings.js';
import { compose, download, fileName } from './lib/format.js';

const $ = (id) => document.getElementById(id);
const send = (type, m = {}) => chrome.runtime.sendMessage({ type, ...m });

// ?tab= lets the tests open the popup as an ordinary page.
const forced = Number(new URLSearchParams(location.search).get('tab'));
const tab = forced ? await chrome.tabs.get(forced) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
const host = hostOf(tab?.url);
let needs = [];      // embedded sites we still need permission for
let job = null;
let status = {};
let busy = false;

// ------------------------------------------------------------------ page card

function say(state, hint, warn = false) {
  $('state').textContent = state;
  $('hint').textContent = hint;
  $('hint').classList.toggle('warn', warn);
}

async function checkPage() {
  const site = await getSite(host);
  $('reset').disabled = !site.area && !site.next;
  $('pickArea').textContent = site.area ? 'Text area ✓' : 'Pick text area';
  $('pickNext').textContent = site.next ? 'Next button ✓' : 'Pick next button';

  const page = await send('info', { tabId: tab.id }).catch(() => null);
  if (!page || page.error) {
    for (const id of ['pickArea', 'pickNext', 'start', 'web', 'continue']) $(id).disabled = true;
    say('Not available', /^file:/.test(tab?.url || '')
      ? 'To read local files, turn on “Allow access to file URLs” for Text Extract on the browser’s extensions page.'
      : 'Extensions cannot read this page. Open a web page or an ebook reader.', true);
    return;
  }
  if (page.pdf) {
    $('web').disabled = $('pickNext').disabled = true;
    say('PDF viewer', 'The built-in PDF viewer does not let extensions turn its pages, so only what is on screen can be read.', true);
    return;
  }
  needs = [];
  for (const o of page.origins) if (!(await chrome.permissions.contains({ origins: [o] }))) needs.push(o);
  if (needs.length) {
    say('Permission needed', `The reader is embedded from ${needs.map((o) => new URL(o.replace('*', '')).host).join(', ')}. Starting a capture will ask for access.`, true);
    return;
  }
  const how = site.next ? `turn pages with the button you picked${site.next.label ? ` (“${site.next.label}”)` : ''}`
    : page.next ? `turn pages with “${page.next.label}”`
      : page.scroll?.more ? 'scroll through the page'
        : 'try the arrow keys to turn pages';
  say('Ready', `Start capture will ${how}.`);
}

// -------------------------------------------------------------- progress card

async function refresh() {
  ({ status = {} } = await chrome.storage.session.get('status'));
  const id = status.jobId || (await db.listJobs())[0]?.id;
  job = id ? await db.getJob(id) : null;
  const running = status.phase === 'running' || status.phase === 'paused';

  $('start').textContent = running ? 'Stop capture' : 'Start capture';
  $('start').classList.toggle('stop', running);
  $('web').hidden = running;
  $('continue').hidden = running || !job || job.kind !== 'book' || hostOf(job.url) !== host;
  if (!$('continue').hidden) $('continue').textContent = `Continue “${job.title.length > 28 ? `${job.title.slice(0, 27)}…` : job.title}”`;

  const card = running || job || status.message;
  $('progress').hidden = !card;
  if (!card) return;
  const got = job ? job.captured : 0, read = job ? job.read : 0;
  $('captured').textContent = got;
  $('read').textContent = read;
  $('queue').textContent = got - read;
  $('bar').value = got ? read / got : 0;
  const failed = job?.failed ? ` ${job.failed} could not be read; open the Library to retry.` : '';
  const left = got - read;
  if (status.phase === 'running') $('message').textContent = got ? `Capturing “${job.title}”.${failed}` : 'Looking for the first page…';
  else if (left && status.phase !== 'paused') $('message').textContent = `${status.message || 'Capture finished.'} Still reading ${left} ${left === 1 ? 'page' : 'pages'}…${failed}`;
  else $('message').textContent = `${status.message || `Last saved: “${job?.title}”.`}${failed}`;
  for (const b of ['txt', 'md', 'copy']) $(b).disabled = !read;
}

async function output() {
  return compose(job, await db.getPages(job.id), await getExportOptions());
}
function flash(b, text) {
  const old = b.dataset.label ??= b.textContent;
  b.textContent = text;
  setTimeout(() => { b.textContent = old; }, 1400);
}
$('txt').onclick = async () => download(fileName(job, 'txt'), (await output()).txt, 'text/plain');
$('md').onclick = async () => download(fileName(job, 'md'), (await output()).md, 'text/markdown');
$('copy').onclick = async () => { await navigator.clipboard.writeText((await output()).txt); flash($('copy'), 'Copied'); };

// -------------------------------------------------------------------- actions

function problem(res) {
  if (res?.error) say('Problem', res.error, true);
}
async function begin(append) {
  if (busy) return;
  busy = true;
  try {
    const m = { tabId: tab.id, append };
    if (needs.length) {
      // The prompt may close this popup; the background worker then starts for us.
      send('arm', m);
      await chrome.permissions.request({ origins: needs });
    }
    const res = await send('start', m);
    if (!/already running/.test(res?.error || '')) problem(res);
    await refresh();
  } finally { busy = false; }
}
$('start').onclick = async () => {
  if ($('start').classList.contains('stop')) { await send('stop'); $('start').textContent = 'Stopping…'; } else await begin();
};
$('continue').onclick = () => begin(job.id);
$('web').onclick = async () => {
  $('web').disabled = true;
  problem(await send('saveWebPage', { tabId: tab.id }));
  $('web').disabled = false;
  await refresh();
};
for (const [id, mode] of [['pickArea', 'area'], ['pickNext', 'next']])
  $(id).onclick = async () => {
    const res = await send('pick', { tabId: tab.id, mode });
    if (res?.error) problem(res); else if (!forced) window.close();
  };
$('reset').onclick = async () => { await setSite(host, null); await checkPage(); };
$('library').onclick = () => { chrome.tabs.create({ url: chrome.runtime.getURL('library.html') }); };

// ------------------------------------------------------------------- settings

const settings = await getSettings();
for (const el of document.querySelectorAll('[data-key]')) {
  const k = el.dataset.key;
  if (el.type === 'checkbox') el.checked = settings[k]; else el.value = settings[k];
  el.addEventListener('input', () => { if (k === 'delay') showDelay(); });
  el.addEventListener('change', async () => {
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (el.dataset.type === 'number') {
      v = Number(v);
      if (el.min) v = Math.min(Number(el.max), Math.max(Number(el.min), v || Number(el.min)));
      if (k === 'limit') v = Math.round(v);
      el.value = v;
    }
    await setSettings({ [k]: v });
  });
}
const showDelay = () => { $('delayOut').textContent = `${Number(document.querySelector('[data-key=delay]').value).toFixed(1)}s`; };
showDelay();
$('settings').open = localStorage.settingsOpen === '1';
$('settings').ontoggle = () => { localStorage.settingsOpen = $('settings').open ? '1' : '0'; };

await refresh();
checkPage();
send('wake').catch(() => {});
setInterval(refresh, 600);
