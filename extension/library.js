import * as db from './lib/db.js';
import { getExportOptions } from './lib/settings.js';
import { compose, download, fileName, words } from './lib/format.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

let jobs = [], job = null, pages = [], editing = false, stamp = '';
const opts = await getExportOptions();

function drawList() {
  const q = $('find').value.trim().toLowerCase();
  $('jobs').replaceChildren(...jobs.filter((j) => j.title.toLowerCase().includes(q)).map((j) => {
    const n = j.captured - j.removed;
    const b = el('button', { className: 'job', onclick: () => open(j.id) },
      el('b', { textContent: j.title }),
      el('small', { textContent: `${j.kind === 'web' ? 'Web page' : `${n} ${n === 1 ? 'page' : 'pages'}`} · ${new Date(j.created).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}` }));
    b.setAttribute('aria-current', j.id === job?.id);
    return b;
  }));
}

async function open(id) {
  job = jobs.find((j) => j.id === id) || null;
  $('empty').hidden = jobs.length > 0;
  $('view').hidden = !job;
  drawList();
  if (!job) return;
  history.replaceState(null, '', `#${id}`);
  resetDelete();
  $('title').value = job.title;
  pages = await db.getPages(id);
  stamp = stampOf(job);
  draw();
}
const stampOf = (j) => [j.captured, j.read, j.failed, j.removed].join();

function draw() {
  const out = compose(job, pages, opts);
  const waiting = job.captured - job.read;
  $('meta').replaceChildren(`${words(out.txt).toLocaleString()} words`, waiting > 0 ? ` · still reading ${waiting}` : '', job.failed ? ` · ${job.failed} failed` : '');
  if (/^https?:/.test(job.url)) $('meta').append(' · ', el('a', { href: job.url, textContent: new URL(job.url).host, target: '_blank', rel: 'noreferrer' }));
  $('retry').hidden = !job.failed;
  $('mode').textContent = editing ? 'Preview' : 'Edit pages';
  $('preview').hidden = editing;
  $('pages').hidden = !editing;
  if (editing) drawPages(); else $('preview').textContent = out.txt;
}

let urls = [];
function drawPages() {
  urls.forEach(URL.revokeObjectURL);
  urls = [];
  $('pages').replaceChildren(...pages.map((p) => {
    const state = p.status === 'queued' ? 'Waiting to be read' : p.status === 'error' ? `Could not be read: ${p.error}` : p.kind === 'ocr' ? `OCR, ${p.conf}% sure` : 'Page text';
    const area = el('textarea', { value: p.text || '', disabled: p.status !== 'done', spellcheck: false });
    area.setAttribute('aria-label', `Text of page ${p.n}`);
    area.onchange = async () => { p.text = area.value; p.edited = true; await db.updatePage(job.id, p.n, { text: p.text, edited: true }); };
    const row = el('div', { className: `page${p.thumb ? '' : ' plain'}` });
    if (p.thumb) {
      const src = URL.createObjectURL(p.thumb);
      urls.push(src);
      row.append(el('div', {}, el('img', { src, alt: `Page ${p.n}`, loading: 'lazy' })));
    }
    row.append(el('div', {},
      el('div', { className: 'top' },
        el('b', { textContent: `Page ${p.n}` }),
        el('span', { className: p.status === 'error' ? 'err' : p.kind === 'ocr' && p.conf < 75 && p.status === 'done' ? 'low' : 'dim', textContent: state }),
        el('span', { className: 'spacer' }),
        el('button', { className: 'link danger', textContent: 'Remove', onclick: async () => {
          await db.deletePages(job.id, [p.n]);
          pages = pages.filter((x) => x !== p);
          row.remove();
        } })),
      area));
    return row;
  }));
}

$('title').onchange = async () => {
  const title = $('title').value.trim() || 'Untitled';
  job.title = $('title').value = title;
  await db.updateJob(job.id, { title });
  drawList();
};
$('txt').onclick = () => download(fileName(job, 'txt'), compose(job, pages, opts).txt, 'text/plain');
$('md').onclick = () => download(fileName(job, 'md'), compose(job, pages, opts).md, 'text/markdown');
$('copy').onclick = async () => {
  await navigator.clipboard.writeText(compose(job, pages, opts).txt);
  $('copy').textContent = 'Copied';
  setTimeout(() => { $('copy').textContent = 'Copy'; }, 1400);
};
$('mode').onclick = () => { editing = !editing; draw(); };
$('retry').onclick = async () => { await db.requeueFailed(job.id); await chrome.runtime.sendMessage({ type: 'wake' }); await tick(); };
function resetDelete() { $('delete').textContent = 'Delete'; delete $('delete').dataset.sure; }
$('delete').onclick = async () => {
  if (!$('delete').dataset.sure) {
    $('delete').dataset.sure = '1';
    $('delete').textContent = 'Click again to delete';
    setTimeout(resetDelete, 4000);
    return;
  }
  await db.deleteJob(job.id);
  jobs = jobs.filter((j) => j.id !== job.id);
  await open(jobs[0]?.id);
};
$('find').oninput = drawList;
for (const c of document.querySelectorAll('[data-opt]')) {
  c.checked = opts[c.dataset.opt];
  c.onchange = async () => { opts[c.dataset.opt] = c.checked; await chrome.storage.local.set({ exportOptions: opts }); draw(); };
}

// Follow a capture that is still going, without disturbing someone typing.
async function tick() {
  jobs = await db.listJobs();
  if (!job) { if (jobs.length) await open(jobs[0].id); else $('empty').hidden = false; return; }
  const now = jobs.find((j) => j.id === job.id);
  if (!now) { await open(jobs[0]?.id); return; }
  if (stampOf(now) !== stamp && !/TEXTAREA|INPUT/.test(document.activeElement?.tagName)) {
    job = now;
    stamp = stampOf(now);
    pages = await db.getPages(job.id);
    draw();
  }
  drawList();
}

jobs = await db.listJobs();
await open(jobs.some((j) => j.id === location.hash.slice(1)) ? location.hash.slice(1) : jobs[0]?.id);
chrome.runtime.sendMessage({ type: 'wake' }).catch(() => {});
setInterval(tick, 1500);
