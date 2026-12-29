// IndexedDB shared by the service worker, the OCR document, popup and library.
//   jobs   one record per book / web page
//   pages  [jobId, n] -> text and thumbnail
//   images [jobId, n] -> full screenshot, only until it has been read
let dbp;
function open() {
  return (dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open('text-extract', 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('jobs', { keyPath: 'id' });
      db.createObjectStore('pages', { keyPath: ['jobId', 'n'] });
      db.createObjectStore('images', { keyPath: ['jobId', 'n'] });
    };
    r.onsuccess = () => {
      r.result.onclose = () => { dbp = undefined; };
      res(r.result);
    };
    r.onerror = () => { dbp = undefined; rej(r.error); };
  }));
}

// Runs fn inside one transaction; resolves with fn's result once committed.
async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(stores, mode);
    let out;
    t.oncomplete = () => res(out instanceof IDBRequest ? out.result : undefined);
    t.onerror = t.onabort = () => rej(t.error || new Error('Storage error'));
    out = fn(...[].concat(stores).map((s) => t.objectStore(s)));
  });
}
const range = (jobId) => IDBKeyRange.bound([jobId, 0], [jobId, Infinity]);

export const getJob = (id) => tx('jobs', 'readonly', (s) => s.get(id));
export const listJobs = async () => (await tx('jobs', 'readonly', (s) => s.getAll())).sort((a, b) => b.created - a.created);
export const putJob = (job) => tx('jobs', 'readwrite', (s) => { s.put(job); });
export const getPages = (jobId) => tx('pages', 'readonly', (s) => s.getAll(range(jobId)));
export const getPage = (jobId, n) => tx('pages', 'readonly', (s) => s.get([jobId, n]));
export const getImage = (jobId, n) => tx('images', 'readonly', (s) => s.get([jobId, n]));
export const pendingImages = (jobId) => tx('images', 'readonly', (s) => s.getAllKeys(jobId ? range(jobId) : undefined));

// Read-modify-write in one transaction, so two contexts cannot lose updates.
function patch(key, change) {
  return (s) => {
    const g = s.get(key);
    g.onsuccess = () => {
      if (!g.result) return;
      s.put({ ...g.result, ...(typeof change === 'function' ? change(g.result) : change) });
    };
  };
}
export const updateJob = (id, change) => tx('jobs', 'readwrite', patch(id, change));
export const updatePage = (jobId, n, change) => tx('pages', 'readwrite', patch([jobId, n], change));

export function addPage(page, image) {
  return tx(['jobs', 'pages', 'images'], 'readwrite', (jobs, pages, images) => {
    const g = jobs.get(page.jobId);
    g.onsuccess = () => {
      const job = g.result;
      if (!job) return;
      pages.put(page);
      if (image) images.put({ jobId: page.jobId, n: page.n, blob: image });
      jobs.put({ ...job, captured: page.n, read: job.read + (image ? 0 : 1) });
    };
  });
}

// Stores an OCR result. The screenshot is dropped unless reading failed.
export function finishPage(jobId, n, result) {
  return tx(['jobs', 'pages', 'images'], 'readwrite', (jobs, pages, images) => {
    const p = pages.get([jobId, n]);
    p.onsuccess = () => {
      if (!p.result) { images.delete([jobId, n]); return; }
      const first = p.result.status === 'queued';
      pages.put({ ...p.result, ...result });
      if (result.status === 'done') images.delete([jobId, n]);
      const g = jobs.get(jobId);
      g.onsuccess = () => {
        if (!g.result) return;
        const j = g.result;
        const failed = (j.failed || 0) + (result.status === 'error' ? 1 : 0);
        jobs.put({ ...j, read: j.read + (first ? 1 : 0), failed });
      };
    };
  });
}

// Puts failed pages back in the queue.
export function requeueFailed(jobId) {
  return tx(['jobs', 'pages'], 'readwrite', (jobs, pages) => {
    const all = pages.getAll(range(jobId));
    all.onsuccess = () => {
      const bad = all.result.filter((p) => p.status === 'error');
      for (const p of bad) pages.put({ ...p, status: 'queued', error: undefined });
      const g = jobs.get(jobId);
      g.onsuccess = () => g.result && jobs.put({ ...g.result, read: g.result.read - bad.length, failed: 0 });
    };
  });
}

export function deletePages(jobId, ns) {
  return tx(['jobs', 'pages', 'images'], 'readwrite', (jobs, pages, images) => {
    for (const n of ns) { pages.delete([jobId, n]); images.delete([jobId, n]); }
    const g = jobs.get(jobId);
    g.onsuccess = () => g.result && jobs.put({ ...g.result, removed: (g.result.removed || 0) + ns.length });
  });
}

export function deleteJob(jobId) {
  return tx(['jobs', 'pages', 'images'], 'readwrite', (jobs, pages, images) => {
    jobs.delete(jobId); pages.delete(range(jobId)); images.delete(range(jobId));
  });
}
