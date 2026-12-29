// Turns captured pages into one clean text.

export const normalise = (s) => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function similar(a, b) {
  a = normalise(a); b = normalise(b);
  if (a === b) return a.length > 0;
  if (Math.min(a.length, b.length) < 8) return false;
  // Share of common letter triples, forgiving of OCR slips.
  const grams = (s) => { const m = new Set(); for (let i = 0; i < s.length - 2; i++) m.add(s.slice(i, i + 3)); return m; };
  const A = grams(a), B = grams(b);
  let n = 0;
  for (const g of A) if (B.has(g)) n++;
  return (2 * n) / (A.size + B.size) > 0.7;
}

// Screens of a scrolled document overlap: drop the part already seen.
export function trimOverlap(prev, next) {
  const a = prev.split('\n').filter((l) => l.trim()), raw = next.split('\n');
  const idx = raw.map((l, i) => i).filter((i) => raw[i].trim());
  const max = Math.min(a.length, idx.length, 40);
  // The first line of a screen, or the last of the one before, may be cut in half.
  for (let k = max; k >= 1; k--)
    for (const lead of [0, 1])
      for (const tail of [0, 1]) {
        const from = a.length - tail - k;
        if (from < 0 || lead + k > idx.length) continue;
        let ok = 0;
        for (let i = 0; i < k; i++) if (similar(a[from + i], raw[idx[lead + i]])) ok++;
        if (ok >= Math.max(1, k * 0.8) && (k > 1 || normalise(a[from]).length > 15)) {
          return { dropPrev: tail, text: raw.slice(idx[lead + k - 1] + 1).join('\n').replace(/^\n+/, '') };
        }
      }
  return { dropPrev: 0, text: next };
}

const POSITION = /^\W*((page|pg\.?|loc\.?|location|p\.)\s*\d+(\s*(of|\/)\s*\d+)?|\d+\s*(of|\/)\s*\d+|\d{1,3}\s*%)(\W+(\d{1,3}\s*%|.{0,20}\bleft in (book|chapter)))?\W*$/i;
const NUMBER = /^[\s\-–—|.]*(\d{1,4}|[ivxl]{1,7})[\s\-–—|.]*$/;

// Running heads, feet and page numbers: edge lines that keep coming back.
function removeRunning(texts) {
  const EDGE = 2;
  const lines = texts.map((t) => t.split('\n'));
  const edges = lines.map((ls) => {
    const full = ls.map((l, i) => i).filter((i) => ls[i].trim());
    return full.length > 4 ? [...new Set([...full.slice(0, EDGE), ...full.slice(-EDGE)])] : full.slice(0, 1).concat(full.slice(1).slice(-1));
  });
  // "Chapter 1", "Chapter 2" are headings, not one running head with a counter.
  const isChapter = (l) => /^\W*(chapter|part|book|section|act|scene|volume|lesson|unit|appendix)\b/i.test(l);
  const key = (l) => (isChapter(l) ? l.toLowerCase().replace(/[^\p{L}\d]+/gu, '') : l.toLowerCase().replace(/\d+/g, '#').replace(/[^\p{L}#]+/gu, ''));
  const kept = new Set();
  const seen = new Map();
  let numbers = 0;
  lines.forEach((ls, p) => {
    const keys = new Set(edges[p].map((i) => key(ls[i])).filter((k) => k.replace(/#/g, '').length > 2));
    for (const k of keys) seen.set(k, (seen.get(k) || 0) + 1);
    if (edges[p].some((i) => NUMBER.test(ls[i]))) numbers++;
  });
  const stripNumbers = texts.length >= 3 && numbers >= texts.length * 0.4;
  return lines.map((ls, p) => {
    const drop = new Set(edges[p].filter((i) => {
      const l = ls[i].trim();
      if (isHeading(l)) return false;
      if (POSITION.test(l)) return true;
      if (NUMBER.test(l)) return stripNumbers;
      if (l.length >= 90 || (seen.get(key(l)) || 0) < Math.max(3, isChapter(l) ? 0 : texts.length * 0.05)) return false;
      // A chapter name repeated on every page still has to appear once.
      if (isChapter(l) && !kept.has(key(l))) { kept.add(key(l)); return false; }
      return true;
    }));
    return ls.filter((_, i) => !drop.has(i)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  });
}

const isHeading = (s) => /^#{1,6} /.test(s);
const isItem = (s) => /^(- |> |\d+[.)] )/.test(s);

function reflowParagraph(p) {
  if (p.includes('\n- ') || p.includes('\t')) return p;
  return p
    .replace(/(\p{Ll})[-‐¬]\n(?=\p{Ll})/gu, '$1')
    .replace(/([^ ]| (?! ))\n/g, (m, c) => (/[—–]/.test(c) ? c : `${c} `));
}

function joinsOn(a, b) {
  if (!a || !b || isHeading(a) || isHeading(b) || isItem(b)) return false;
  if (/[-‐]$/.test(a) && /^\p{Ll}/u.test(b)) return true;
  return !/[.!?:;"”’)\]…*]$/.test(a.trimEnd()) && a.length > 40 && /^[\p{Ll}“"‘(]/u.test(b);
}

/** Returns { md, txt } for a job. opts: { reflow, clean, markers } */
export function compose(job, pages, opts) {
  let list = pages.filter((p) => p.status === 'done' && p.text?.trim()).sort((a, b) => a.n - b.n);
  // The same page twice in a row is a page turn that did not happen.
  if (job.kind !== 'web') list = list.filter((p, i) => !i || normalise(p.text) !== normalise(list[i - 1].text) || normalise(p.text).length < 20);
  let texts = list.map((p) => p.text.replace(/\r/g, '').trim());

  if (job.scroll) {
    for (let i = 1; i < texts.length; i++) {
      if (list[i].kind !== 'ocr' || list[i - 1].kind !== 'ocr' || list[i].edited || list[i - 1].edited) continue;
      const raw = list[i - 1].text.trim();
      const t = trimOverlap(raw, texts[i]);
      texts[i] = t.text;
      if (t.dropPrev) texts[i - 1] = texts[i - 1].split('\n').slice(0, -1).join('\n').trimEnd();
    }
  }
  if (opts.clean && texts.length >= 3 && !job.scroll) texts = removeRunning(texts);

  const out = [];
  texts.forEach((t, i) => {
    if (opts.markers) out.push(`[Page ${list[i].n}]`);
    let paras = t.split(/\n{2,}/).filter((x) => x.trim());
    if (opts.reflow) paras = paras.map(reflowParagraph);
    if (opts.reflow && !opts.markers && out.length && joinsOn(out[out.length - 1], paras[0])) {
      const a = out.pop(), b = paras.shift();
      out.push(/\p{Ll}[-‐]$/u.test(a) ? a.slice(0, -1) + b : `${a} ${b}`);
    }
    out.push(...paras);
  });
  const body = out.join('\n\n').trim();
  const title = (job.title || 'Untitled').trim();
  const repeat = normalise(body.split('\n')[0]) === normalise(title);
  const head = repeat ? '' : `# ${title}\n\n`;
  const by = [job.byline, job.url && `<${job.url}>`].filter(Boolean).join(' · ');
  return {
    md: `${head}${by ? `${by}\n\n` : ''}${body}\n`,
    txt: `${repeat ? '' : `${title}\n\n`}${body.replace(/^#{1,6} /gm, '').replace(/ {2}\n/g, '\n')}\n`,
  };
}

export const words = (t) => (t.match(/\S+/g) || []).length;

export function fileName(job, ext) {
  const base = (job.title || 'text').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 100);
  return `${base || 'text'}.${ext}`;
}
export function download(name, text, type) {
  const a = document.createElement('a');
  // The byte-order mark makes Windows editors read accents and quotes correctly.
  a.href = URL.createObjectURL(new Blob([type === 'text/plain' ? '\ufeff' : '', text], { type: `${type};charset=utf-8` }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
