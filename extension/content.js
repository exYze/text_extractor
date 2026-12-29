// Injected on demand into every frame of the tab being read. Exposes a small set
// of operations on globalThis.__textExtract that background.js calls.
(() => {
  if (globalThis.__textExtract) return;

  const isTop = window === window.top;
  const UI = 'text-extract-ui';

  // ---------------------------------------------------------------- helpers

  // Position of this frame in the frame tree, e.g. "top" or "0.1".
  function framePath() {
    const path = [];
    for (let w = window; w !== w.parent; w = w.parent) {
      let i = 0;
      while (i < w.parent.length && w.parent[i] !== w) i++;
      path.unshift(i);
    }
    return path.join('.') || 'top';
  }
  const childIndex = (iframe) => {
    for (let i = 0; i < window.length; i++) if (window[i] === iframe.contentWindow) return i;
    return -1;
  };

  const box = (l, t, r, b) => ({ l, t, r, b });
  const toBox = (r) => box(r.left, r.top, r.right, r.bottom);
  const cut = (a, b) => box(Math.max(a.l, b.l), Math.max(a.t, b.t), Math.min(a.r, b.r), Math.min(a.b, b.b));
  const area = (b) => Math.max(0, b.r - b.l) * Math.max(0, b.b - b.t);
  const viewport = () => box(0, 0, innerWidth, innerHeight);
  const centreIn = (r, c) => {
    const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
    return x >= c.l && x <= c.r && y >= c.t && y <= c.b;
  };

  function hash(str) {
    let a = 0x811c9dc5, b = 5381;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193);
      b = (Math.imul(b, 33) + c) | 0;
    }
    return (a >>> 0).toString(36) + (b >>> 0).toString(36);
  }

  // Children as rendered, looking through shadow roots and slots.
  function childrenOf(el) {
    if (el.shadowRoot) return el.shadowRoot.childNodes;
    if (el.tagName === 'SLOT') {
      const a = el.assignedNodes({ flatten: true });
      if (a.length) return a;
    }
    return el.childNodes;
  }
  function* allElements(root = document.documentElement) {
    if (!root) return;
    for (const c of childrenOf(root)) {
      if (c.nodeType !== 1 || c.id === UI) continue;
      yield c;
      yield* allElements(c);
    }
  }

  // The part of this frame that is really on screen, clipped by all parent
  // frames and their scroll containers. IntersectionObserver is the only API that
  // knows this for cross-origin frames.
  let lastClip;
  function frameClip() {
    if (isTop) return Promise.resolve(viewport());
    return new Promise((res) => {
      const probe = document.createElement('div');
      probe.id = UI;
      probe.style.cssText = 'position:fixed!important;inset:0!important;visibility:hidden!important;pointer-events:none!important;z-index:-1!important';
      let io;
      const done = (c) => {
        clearTimeout(timer);
        io?.disconnect();
        probe.remove();
        if (c) lastClip = c;
        res(c || lastClip || viewport());
      };
      // Hidden tabs never fire the observer.
      const timer = setTimeout(done, 300);
      io = new IntersectionObserver((e) => done(toBox(e[0].intersectionRect)));
      document.documentElement.append(probe);
      io.observe(probe);
    });
  }

  // ------------------------------------------------------- paths to elements

  // CSS path that also crosses shadow roots: one selector per root.
  function pathTo(el) {
    const steps = [];
    while (el) {
      const root = el.getRootNode();
      steps.unshift(selectorIn(root, el));
      el = root.host;
    }
    return steps;
  }
  function selectorIn(root, el) {
    const only = (s) => {
      try { const m = root.querySelectorAll(s); return m.length === 1 && m[0] === el; } catch { return false; }
    };
    const tag = CSS.escape(el.localName);
    if (el.id && !/\d{3,}/.test(el.id) && only(`#${CSS.escape(el.id)}`)) return `#${CSS.escape(el.id)}`;
    for (const a of ['data-testid', 'data-test', 'aria-label', 'name', 'title', 'rel']) {
      const v = el.getAttribute(a);
      if (v && v.length < 80) {
        const s = `${tag}[${a}=${JSON.stringify(v)}]`;
        if (only(s)) return s;
      }
    }
    const classes = [...el.classList].filter((c) => !/\d{3,}|active|hover|focus|open|selected/i.test(c));
    for (const c of classes) if (only(`${tag}.${CSS.escape(c)}`)) return `${tag}.${CSS.escape(c)}`;
    const parts = [];
    for (let e = el; e; e = e.parentElement) {
      if (e !== el && e.id && !/\d{3,}/.test(e.id)) { parts.unshift(`#${CSS.escape(e.id)}`); break; }
      const same = e.parentNode ? [...e.parentNode.children].filter((x) => x.localName === e.localName) : [e];
      parts.unshift(CSS.escape(e.localName) + (same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : ''));
    }
    return parts.join(' > ');
  }
  function resolvePath(path) {
    let root = document, el = null;
    for (const s of path || []) {
      if (!root) return null;
      try { el = root.querySelector(s); } catch { return null; }
      if (!el) return null;
      root = el.shadowRoot;
    }
    return el;
  }

  // -------------------------------------------------------- text collection

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'BUTTON', 'SELECT', 'OPTION', 'INPUT', 'TEXTAREA', 'NAV', 'RT', 'RP', 'DEFS', 'DESC', 'METADATA', 'IFRAME', 'OBJECT', 'VIDEO', 'AUDIO', 'CANVAS', 'HEAD', 'TITLE']);
  const SKIP_ROLES = new Set(['navigation', 'toolbar', 'menu', 'menubar', 'button', 'tooltip', 'tablist', 'slider', 'progressbar']);
  const CHROME_TAGS = new Set(['HEADER', 'FOOTER', 'ASIDE']);
  const INLINE = new Set(['A', 'ABBR', 'B', 'BDI', 'BDO', 'CITE', 'CODE', 'DEL', 'DFN', 'EM', 'FONT', 'I', 'INS', 'KBD', 'LABEL', 'MARK', 'Q', 'RUBY', 'RB', 'S', 'SAMP', 'SMALL', 'SPAN', 'STRONG', 'SUB', 'SUP', 'TIME', 'TT', 'U', 'VAR', 'WBR', 'TSPAN', 'SLOT']);

  // Narrows ctx.view / ctx.reach by a container that hides its overflow. Content
  // the reader can scroll to vertically stays within reach.
  function clipBy(ctx, el, cs) {
    const b = toBox(el.getBoundingClientRect());
    ctx.view = cut(ctx.view, b);
    const inReach = cut(ctx.reach, b);
    const scrollsY = /auto|scroll/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 4;
    ctx.reach = scrollsY && area(inReach) > 0 ? box(inReach.l, -Infinity, inReach.r, Infinity) : inReach;
  }

  /**
   * Walks root and returns the pieces of text found, in reading order.
   * opts.view   strict on-screen box, or null to ignore geometry (detached DOM)
   * opts.reach  box that counts as "on this page"; taller than view when the
   *             reader scrolls vertically
   * opts.keepChrome  keep site headers, footers and sidebars
   */
  function collect(root, { view = null, reach = null, keepChrome = false, live = true } = {}) {
    const out = [];
    const range = document.createRange();
    let br = false;

    const visit = (el, ctx) => {
      const tag = el.tagName.toUpperCase();
      if (el.id === UI) return;
      if (tag === 'BR') { br = true; return; }
      if (SKIP.has(tag) || SKIP_ROLES.has(el.getAttribute('role'))) return;
      if (!keepChrome && !ctx.article && CHROME_TAGS.has(tag)) return;

      let next = { ...ctx };
      if (tag === 'ARTICLE' || tag === 'MAIN') next.article = true;
      let inline;
      if (live) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none') return;
        next.hidden = cs.visibility !== 'visible';
        next.pre = cs.whiteSpace.startsWith('pre') && cs.whiteSpace !== 'pre-line';
        inline = /^(inline|contents|ruby)/.test(cs.display) && tag !== 'TEXT';
        if (!inline) next.abs = cs.position === 'absolute' || tag === 'TEXT'; // TEXT: a run inside an SVG page
        if (reach && !inline && cs.overflow !== 'visible' && el !== document.body && el !== document.documentElement) {
          clipBy(next, el, cs);
        }
      } else {
        inline = INLINE.has(tag);
        next.pre = ctx.pre || tag === 'PRE';
      }
      if (!inline) next.block = el;
      if (/^H[1-6]$/.test(tag)) next.kind = `h${tag[1]}`;
      else if (el.getAttribute('role') === 'heading') next.kind = `h${Math.min(6, +el.getAttribute('aria-level') || 2)}`;
      else if (tag === 'LI') next.kind = 'li';
      else if (tag === 'BLOCKQUOTE') next.kind = 'quote';
      if (tag === 'TR') next.row = el;

      for (const c of childrenOf(el)) {
        if (c.nodeType === 3) text(c, next);
        else if (c.nodeType === 1) visit(c, next);
      }
    };

    const text = (node, ctx) => {
      const data = node.data;
      if (!data || ctx.hidden) return;
      if (!/\S/.test(data)) {
        const last = out[out.length - 1];
        if (last && last.block === ctx.block && !br) last.space = true;
        return;
      }
      const piece = { node, s: 0, e: data.length, block: ctx.block, kind: ctx.kind, row: ctx.row, pre: ctx.pre, abs: ctx.abs, br, inView: true };
      br = false;
      if (live) {
        range.selectNodeContents(node);
        const b = range.getBoundingClientRect();
        if (!b.width && !b.height) return;
        piece.rect = toBox(b);
      }
      if (live && reach) {
        const bb = piece.rect, R = ctx.reach;
        if (bb.r <= R.l || bb.l >= R.r || bb.b <= R.t || bb.t >= R.b) return;
        const whole = bb.l >= R.l - 1 && bb.r <= R.r + 1 && bb.t >= R.t - 1 && bb.b <= R.b + 1;
        if (!whole) {
          // Straddles the page edge: keep only the words that are on this page.
          let s = -1, e = -1;
          for (const m of data.matchAll(/\S+/g)) {
            range.setStart(node, m.index);
            range.setEnd(node, m.index + m[0].length);
            const rs = range.getClientRects();
            const r = rs[0];
            if (r && r.width && centreIn(r, R)) { if (s < 0) s = m.index; e = m.index + m[0].length; }
          }
          if (s < 0) return;
          piece.s = s; piece.e = e;
        }
        piece.inView = !(bb.r <= ctx.view.l || bb.l >= ctx.view.r || bb.b <= ctx.view.t || bb.t >= ctx.view.b);
      }
      out.push(piece);
    };

    const start = { view, reach, article: false, block: root, kind: 'p' };
    if (live && reach) {
      // Clips above the starting element still apply to it.
      const chain = [];
      for (let e = root.parentElement || root.getRootNode().host; e; e = e.parentElement || e.getRootNode().host) chain.unshift(e);
      for (const e of chain) {
        if (e === document.body || e === document.documentElement) continue;
        const cs = getComputedStyle(e);
        if (cs.overflow === 'visible') continue;
        clipBy(start, e, cs);
      }
    }
    visit(root, start);
    return out;
  }

  // Joins pieces into light Markdown: "# " headings, "- " items, blank line
  // between paragraphs, two trailing spaces for a deliberate line break.
  function assemble(pieces) {
    const blocks = [];
    let cur = null, prev = null;
    for (const p of pieces) {
      const raw = p.node.data.slice(p.s, p.e);
      const s = p.pre ? raw.replace(/\n/g, '  \n') : raw.replace(/[\s ]+/g, ' ');
      let glue = null; // null = new paragraph
      if (cur) {
        if (p.block === prev.block) glue = p.br ? '  \n' : prev.space ? ' ' : '';
        else if (p.row && p.row === prev.row) glue = '\t';
        else if (p.abs && prev.abs && p.rect && prev.rect && p.kind === prev.kind) glue = byPosition(prev.rect, p.rect);
      }
      if (glue === null) blocks.push((cur = { kind: p.kind, s }));
      else cur.s += glue + s;
      prev = p;
    }
    const PRE = { li: '- ', quote: '> ' };
    return blocks
      .map((b) => {
        const s = b.s.replace(/ +\t */g, '\t').replace(/([^ ]) (?=\n)/g, '$1').replace(/\n +/g, '\n').trim();
        if (!s) return '';
        if (/^h\d$/.test(b.kind)) return `${'#'.repeat(+b.kind[1])} ${s.replace(/\s+/g, ' ')}`;
        return (PRE[b.kind] || '') + s;
      })
      .filter(Boolean)
      .join('\n\n')
      .replace(/^(- .*)\n\n(?=- )/gm, '$1\n');
  }
  // Text layers over PDFs place every run absolutely; rebuild lines from geometry.
  function byPosition(a, b) {
    const ha = a.b - a.t, hb = b.b - b.t, h = Math.min(ha, hb) || 1;
    const overlap = Math.min(a.b, b.b) - Math.max(a.t, b.t);
    if (overlap > h * 0.5) return b.l - a.r > h * 0.12 || b.l < a.l ? ' ' : '';
    const gap = b.t - a.b;
    if (gap > -h * 0.5 && gap < h * 0.9 && Math.max(ha, hb) / h < 1.35) return '\n';
    return null;
  }

  // ------------------------------------------------------------- media, area

  // Big pictures / canvases that probably are the page itself.
  function pageMedia(clip) {
    const total = area(viewport()) || 1;
    const found = [];
    for (const el of allElements()) {
      if (!/^(IMG|CANVAS|SVG|EMBED|OBJECT)$/i.test(el.tagName)) continue;
      const b = cut(toBox(el.getBoundingClientRect()), clip);
      const w = b.r - b.l, h = b.b - b.t;
      if (w < 120 || h < 120) continue;
      const share = area(b) / total;
      if (!(share > 0.4 || (share > 0.12 && h > innerHeight * 0.65))) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility !== 'visible' || +cs.opacity < 0.1) continue;
      found.push({ el, b, a: area(b) });
    }
    if (!found.length) return null;
    const max = Math.max(...found.map((f) => f.a));
    const like = found.filter((f) => f.a > max * 0.6); // both halves of a spread
    const b = like.reduce((m, f) => box(Math.min(m.l, f.b.l), Math.min(m.t, f.b.t), Math.max(m.r, f.b.r), Math.max(m.b, f.b.b)), like[0].b);
    return { b, key: like.map((f) => `${f.el.currentSrc || f.el.src || f.el.width}`.slice(-200)).join('|') };
  }

  function bigFrame() {
    let best = null;
    for (const el of allElements()) {
      if (el.tagName !== 'IFRAME') continue;
      const b = cut(toBox(el.getBoundingClientRect()), viewport());
      if (area(b) > 0.3 * area(viewport()) && (!best || area(b) > area(best.b))) best = { el, b };
    }
    return best;
  }

  // Turns the user's pick into { el, clip, frame }.
  function resolveArea(pick) {
    if (!pick || !isTop) return null;
    const v = viewport();
    const rect = pick.rect && box(pick.rect.x * v.r, pick.rect.y * v.b, (pick.rect.x + pick.rect.w) * v.r, (pick.rect.y + pick.rect.h) * v.b);
    if (pick.path) {
      const el = resolvePath(pick.path);
      if (el) {
        const clip = cut(toBox(el.getBoundingClientRect()), v);
        const frame = el.tagName === 'IFRAME' ? childIndex(el) : -1;
        return { el, clip: area(clip) ? clip : v, frame: frame >= 0 ? String(frame) : null };
      }
    }
    if (!rect) return null;
    for (const f of document.querySelectorAll('iframe')) {
      const b = cut(toBox(f.getBoundingClientRect()), v);
      if (area(b) > 0.2 * area(v) && area(cut(b, rect)) > 0.6 * area(b)) return { clip: rect, frame: String(childIndex(f)) };
    }
    return { clip: rect, box: true };
  }

  // ------------------------------------------------------------------ probe

  let runId = null;
  let done = new WeakMap(); // text node -> what has already been saved from it
  let pending = [];

  async function probe({ run, pick }) {
    if (run !== runId) { runId = run; done = new WeakMap(); }
    const clip = await frameClip();
    const picked = resolveArea(pick);
    const doc = document.scrollingElement || document.documentElement;
    const root = picked?.el && !picked.frame ? picked.el : document.body;
    if (!root) return null;

    const fixedY = /hidden|clip/.test(getComputedStyle(document.documentElement).overflowY + getComputedStyle(document.body).overflowY);
    const docScrolls = doc.scrollHeight > innerHeight * 1.3 && !fixedY;
    const inner = mainScroller()?.el;
    const scrolly = docScrolls || (!!inner && inner.scrollHeight > inner.clientHeight * 1.3);
    // A frame cut off only at the top/bottom sits in a vertical scroller.
    const tallFrame = !isTop && clip.b - clip.t < innerHeight - 2 && clip.r - clip.l >= innerWidth - 2 && area(clip) > 0;
    const view = picked?.box ? cut(clip, picked.clip) : clip;
    const reach = !picked?.box && (docScrolls || tallFrame) ? box(view.l, -Infinity, view.r, Infinity) : view;

    const pieces = area(clip) ? collect(root, { view, reach, keepChrome: !!picked || !isTop }) : [];
    pending = pieces;

    const media = pageMedia(clip);
    let chars = 0, over = 0, visible = '', first = '';
    for (const p of pieces) {
      const n = p.e - p.s;
      chars += n;
      if (p.inView) {
        visible += p.node.data.slice(p.s, p.e);
        first ||= `${Math.round(p.rect.l)},${Math.round(p.rect.t)}`;
      }
      if (media && p.rect && area(cut(p.rect, media.b)) > 0) over += n;
    }
    // Private-use characters mean a scrambled font: the text would be garbage.
    const scrambled = (visible.match(/[\uE000-\uF8FF\uFFFD]/g) || []).length > visible.length * 0.1;

    const frame = isTop && bigFrame();
    const region = picked ? picked.clip : media ? media.b : frame ? frame.b : viewport();
    return {
      path: framePath(),
      chars: scrambled ? 0 : chars,
      over: scrambled ? 0 : over,
      media: !!media,
      scrolly: scrolly || tallFrame,
      size: area(clip),
      sig: hash(`${visible}|${first}|${media?.key || ''}|${location.href.split('#')[0]}`),
      areaFrame: picked?.frame ?? null,
      picked: !!picked,
      ...(isTop && { vw: innerWidth, vh: innerHeight, region, title: document.title }),
    };
  }

  // Returns the text found by the last probe, minus anything saved before.
  function commit() {
    const fresh = [];
    for (const p of pending) {
      const old = done.get(p.node);
      const same = old && old.data === p.node.data;
      if (same && p.s >= old.s && p.e <= old.e) continue;
      if (same && p.s < old.e && p.e > old.e && p.s >= old.s) p.s = old.e;
      done.set(p.node, same ? { data: old.data, s: Math.min(old.s, p.s), e: Math.max(old.e, p.e) } : { data: p.node.data, s: p.s, e: p.e });
      fresh.push(p);
    }
    return assemble(fresh);
  }

  // ---------------------------------------------------------- turning pages

  const GOOD = /\b(next page|page forward|forward one page|turn (the )?page|go to (the )?next|next (slide|spread|chapter|section|screen)|page suivante|nächste seite|página siguiente)\b/i;
  const PLAIN = /^(next|forward|continue|siguiente|suivant|weiter|[›»→❯>▶]|chevron[_ ]right|arrow[_ ]forward|navigate[_ ]next)\s*[›»→❯>]?$/i;
  const CODED = /(^|[-_\s])(next|nextpage|pagenext|page-?right|(chevron|arrow)-?right|right-?(chevron|arrow)|turn-?right|forward)([-_\s]|$)/i;
  const BAD = /\b(search|result|match|month|week|year|video|track|song|episode|carousel|article|story|post|photo|image|product|review|comment|suggest|sponsor|ad|ads|find|hit|undo|redo|font)\b/i;

  const shown = (el) => {
    const b = cut(toBox(el.getBoundingClientRect()), viewport());
    if (area(b) < 16) return null;
    const cs = getComputedStyle(el);
    return cs.visibility === 'visible' && cs.pointerEvents !== 'none' ? b : null;
  };
  const disabled = (el) => el.disabled || el.getAttribute('aria-disabled') === 'true' || /(^|[-_\s])disabled([-_\s]|$)/i.test(el.getAttribute('class') || '');

  function bestNext() {
    let best = null;
    for (const el of allElements()) {
      const cls = el.getAttribute('class') || '';
      const role = el.getAttribute('role');
      const clickable = /^(BUTTON|A|ION-BUTTON|INPUT)$/.test(el.tagName) || role === 'button' || role === 'link';
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('alt')].filter(Boolean).join(' ');
      const words = `${el.id} ${cls} ${el.getAttribute('data-testid') || ''}`.replace(/([a-z])([A-Z])/g, '$1-$2');
      if (!clickable && !label && !CODED.test(words)) continue;
      const own = clickable && el.textContent.length < 40 ? el.textContent.trim() : '';
      let score = 0;
      if (GOOD.test(label) || GOOD.test(own)) score = 100;
      else if (PLAIN.test(label.trim()) || PLAIN.test(own)) score = 60;
      else if (CODED.test(words)) score = 45;
      if (!score) continue;
      if (clickable) score += 15;
      if (BAD.test(`${label} ${own} ${words.replace(/[-_]/g, ' ')}`)) score -= 60;
      // Links to other addresses are "next article", not "next page".
      if (el.tagName === 'A' && score < 100 && /^https?:/.test(el.href) && el.href.split('#')[0] !== location.href.split('#')[0]) score -= 40;
      if (score < 40) continue;
      const b = shown(el);
      if (!b || disabled(el)) continue;
      if ((b.l + b.r) / 2 > innerWidth / 2) score += 10;
      if (!best || score > best.score) best = { el, score, label: (label || own || 'arrow').trim().slice(0, 40) };
    }
    return best;
  }

  let nextEl = null;
  function findNext({ pick } = {}) {
    if (pick) {
      if (pick.frame !== framePath()) return null;
      nextEl = resolvePath(pick.path);
      return nextEl && !disabled(nextEl) && nextEl.isConnected ? { score: 1000, label: pick.label } : null;
    }
    const b = bestNext();
    nextEl = b?.el || null;
    return b && { score: b.score, label: b.label };
  }

  function clickNext({ pick } = {}) {
    const el = nextEl;
    if (!el?.isConnected) return false;
    if (!pick) el.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width * (pick?.fx ?? 0.5), y = r.top + r.height * (pick?.fy ?? 0.5);
    let target = el.getRootNode().elementFromPoint?.(x, y);
    if (!target || !el.contains(target)) target = el;
    const at = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y, button: 0, detail: 1 };
    const ptr = { ...at, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    target.dispatchEvent(new PointerEvent('pointerover', ptr));
    target.dispatchEvent(new MouseEvent('mouseover', at));
    target.dispatchEvent(new PointerEvent('pointerdown', { ...ptr, buttons: 1 }));
    target.dispatchEvent(new MouseEvent('mousedown', { ...at, buttons: 1 }));
    target.dispatchEvent(new PointerEvent('pointerup', ptr));
    target.dispatchEvent(new MouseEvent('mouseup', at));
    target.dispatchEvent(new MouseEvent('click', at));
    target.dispatchEvent(new PointerEvent('pointerout', ptr));
    target.dispatchEvent(new MouseEvent('mouseout', at));
    return true;
  }

  const KEYS = { right: ['ArrowRight', 39], left: ['ArrowLeft', 37], pagedown: ['PageDown', 34] };
  function pressKey({ key }) {
    const [name, code] = KEYS[key];
    const el = document.activeElement && document.activeElement.tagName !== 'IFRAME' ? document.activeElement : document.body;
    if (!el) return false;
    for (const type of ['keydown', 'keyup'])
      el.dispatchEvent(new KeyboardEvent(type, { key: name, code: name, keyCode: code, which: code, bubbles: true, cancelable: true, composed: true, view: window }));
    return true;
  }

  function mainScroller() {
    let best = null;
    const consider = (el, b) => {
      const a = area(cut(b, viewport()));
      if (a > 0.2 * area(viewport()) && (!best || a > best.a)) best = { el, a };
    };
    const doc = document.scrollingElement;
    if (doc && doc.scrollHeight > doc.clientHeight + 4 && !/hidden|clip/.test(getComputedStyle(doc).overflowY)) consider(doc, viewport());
    for (const el of allElements()) {
      if (el.scrollHeight <= el.clientHeight + 4 || el === doc || el === document.body && doc === document.documentElement) continue;
      if (/auto|scroll/.test(getComputedStyle(el).overflowY)) consider(el, toBox(el.getBoundingClientRect()));
    }
    return best;
  }
  function scrollInfo() {
    const s = mainScroller();
    if (!s) return null;
    return { size: s.a, more: s.el.scrollTop + s.el.clientHeight < s.el.scrollHeight - 3 };
  }
  function scrollOn({ screens }) {
    const el = mainScroller()?.el;
    if (!el) return false;
    const before = el.scrollTop;
    el.scrollTo({ top: before + el.clientHeight * screens, behavior: 'instant' });
    return Math.abs(el.scrollTop - before) > 2;
  }

  // ------------------------------------------------------- whole-page saving

  function wholePage({ mode, pick }) {
    const title = document.title;
    const live = (root, keep) => assemble(collect(root, { keepChrome: keep }));
    const picked = resolveArea(pick);
    if (picked?.el && !picked.frame) return { title, text: live(picked.el, true), picked: true };
    if (picked?.box) return { title, text: assemble(collect(document.body, { view: picked.clip, reach: picked.clip, keepChrome: true })), picked: true };
    if (mode === 'article' && isTop && globalThis.Readability) {
      try {
        const a = new Readability(document.cloneNode(true)).parse();
        if (a?.content && a.textContent.trim().length > 400) {
          const dom = new DOMParser().parseFromString(a.content, 'text/html');
          const text = assemble(collect(dom.body, { live: false, keepChrome: true }));
          return { title: a.title || title, byline: a.byline || '', text, article: true };
        }
      } catch { /* fall through to the whole page */ }
    }
    return { title, text: document.body ? live(document.body, false) : '' };
  }

  // What the popup shows before anything starts.
  function info() {
    const origins = new Set();
    for (const el of allElements()) {
      if (el.tagName !== 'IFRAME') continue;
      if (area(cut(toBox(el.getBoundingClientRect()), viewport())) < 0.2 * area(viewport())) continue;
      try {
        const u = new URL(el.src);
        if (/^https?:$/.test(u.protocol) && u.origin !== location.origin) origins.add(`${u.origin}/*`);
      } catch { /* no address yet */ }
    }
    return { title: document.title, pdf: document.contentType === 'application/pdf', origins: [...origins], next: findNext(), scroll: scrollInfo() };
  }

  // ---------------------------------------------------------------- pickers

  let stopPick = null;

  function overlay(hint) {
    const host = document.createElement('div');
    host.id = UI;
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none';
    const sh = host.attachShadow({ mode: 'closed' });
    sh.innerHTML = `<style>
      .box{position:fixed;border:2px solid #5b8cff;background:#5b8cff2e;border-radius:4px;box-sizing:border-box;display:none}
      .bar{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#14161f;color:#eef0f6;font:500 14px/1.4 system-ui,sans-serif;padding:10px 16px;border-radius:10px;border:1px solid #333849;box-shadow:0 6px 24px #0008;max-width:80vw}
      .bar:empty{display:none}</style><div class="box"></div><div class="bar"></div>`;
    sh.querySelector('.bar').textContent = hint;
    document.documentElement.append(host);
    const b = sh.querySelector('.box');
    return {
      host,
      show(r) {
        if (!r) { b.style.display = 'none'; return; }
        Object.assign(b.style, { display: 'block', left: `${r.l}px`, top: `${r.t}px`, width: `${r.r - r.l}px`, height: `${r.b - r.t}px` });
      },
      say(t) { sh.querySelector('.bar').textContent = t; },
      remove() { host.remove(); },
    };
  }

  const EVENTS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'contextmenu', 'touchstart', 'touchend'];
  function swallow(e) { e.preventDefault(); e.stopImmediatePropagation(); }
  const send = (m) => chrome.runtime.sendMessage({ type: 'picked', ...m }).catch(() => {});

  function startPick({ mode }) {
    stopPick?.();
    return mode === 'area' ? (isTop && pickArea()) : pickNext();
  }

  function pickNext() {
    const ui = overlay(isTop ? 'Click the button (or the page edge) that turns to the next page. Esc cancels.' : '');
    let el = null;
    const target = (e) => {
      let t = e.composedPath()[0];
      if (t?.nodeType !== 1) t = e.target;
      return t.closest?.('button,a,[role=button],ion-button') || t;
    };
    const move = (e) => { el = target(e); ui.show(toBox(el.getBoundingClientRect())); };
    const leave = () => ui.show(null);
    const any = (e) => {
      swallow(e);
      if (e.type !== 'click') return;
      el = target(e);
      const r = el.getBoundingClientRect();
      const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30);
      stopPick();
      send({ mode: 'next', pick: {
        frame: framePath(), path: pathTo(el), label,
        fx: r.width ? (e.clientX - r.left) / r.width : 0.5, fy: r.height ? (e.clientY - r.top) / r.height : 0.5,
      } });
    };
    const key = (e) => { if (e.key === 'Escape') { swallow(e); stopPick(); send({ mode: 'cancel' }); } };
    addEventListener('mousemove', move, true);
    document.addEventListener('mouseleave', leave);
    addEventListener('keydown', key, true);
    for (const t of EVENTS) addEventListener(t, any, { capture: true, passive: false });
    stopPick = () => {
      stopPick = null;
      ui.remove();
      removeEventListener('mousemove', move, true);
      document.removeEventListener('mouseleave', leave);
      removeEventListener('keydown', key, true);
      for (const t of EVENTS) removeEventListener(t, any, { capture: true });
    };
  }

  const TEXTY = /^(P|SPAN|A|EM|I|B|STRONG|SMALL|LI|H[1-6]|BR|Q|CITE|CODE|SUP|SUB|LABEL|DT|DD|TD|TH|TR|TBODY)$/;
  function pickArea() {
    const ui = overlay('Click the text, or drag a box around it. ↑ selects more, ↓ less, Esc cancels.');
    ui.host.style.pointerEvents = 'auto';
    ui.host.style.cursor = 'crosshair';
    let el = null, down = null, trail = [];
    const under = (x, y) => {
      ui.host.style.pointerEvents = 'none';
      let t = document.elementFromPoint(x, y);
      while (t?.shadowRoot) {
        const inner = t.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === t) break;
        t = inner;
      }
      ui.host.style.pointerEvents = 'auto';
      while (t && TEXTY.test(t.tagName) && t.parentElement) t = t.parentElement;
      return t;
    };
    const paint = () => el && ui.show(cut(toBox(el.getBoundingClientRect()), viewport()));
    const dragBox = (e) => box(Math.min(down.x, e.clientX), Math.min(down.y, e.clientY), Math.max(down.x, e.clientX), Math.max(down.y, e.clientY));
    const frac = (b) => ({ x: b.l / innerWidth, y: b.t / innerHeight, w: (b.r - b.l) / innerWidth, h: (b.b - b.t) / innerHeight });
    const move = (e) => {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 8) { down.drag = true; ui.show(dragBox(e)); return; }
      if (down) return;
      const t = under(e.clientX, e.clientY);
      if (t && !trail.includes(t)) { el = t; trail = [t]; }
      paint();
    };
    const any = (e) => {
      swallow(e);
      if (e.type === 'pointerdown') down = { x: e.clientX, y: e.clientY };
      if (e.type !== 'pointerup' || !down) return;
      const b = down.drag ? dragBox(e) : null;
      down = null;
      if (b && area(b) < 2000) { paint(); return; }
      if (!b && !el) el = under(e.clientX, e.clientY);
      const pick = b ? { rect: frac(b) } : { path: pathTo(el), rect: frac(cut(toBox(el.getBoundingClientRect()), viewport())) };
      // Let the click that follows reach the overlay, not the page.
      setTimeout(() => { stopPick?.(); send({ mode: 'area', pick }); }, 50);
    };
    const key = (e) => {
      if (e.key === 'Escape') { swallow(e); stopPick(); send({ mode: 'cancel' }); return; }
      if (e.key === 'ArrowUp' && el) {
        const p = el.parentElement || el.getRootNode().host;
        if (p && p !== document.documentElement) { el = p; trail.push(p); }
      } else if (e.key === 'ArrowDown' && trail.length > 1) { trail.pop(); el = trail[trail.length - 1]; } else return;
      swallow(e);
      paint();
    };
    addEventListener('pointermove', move, true);
    addEventListener('keydown', key, true);
    for (const t of EVENTS) addEventListener(t, any, { capture: true, passive: false });
    stopPick = () => {
      stopPick = null;
      ui.remove();
      removeEventListener('pointermove', move, true);
      removeEventListener('keydown', key, true);
      for (const t of EVENTS) removeEventListener(t, any, { capture: true });
    };
  }

  function cancelPick() { stopPick?.(); }

  globalThis.__textExtract = { probe, commit, findNext, clickNext, pressKey, scrollInfo, scrollOn, wholePage, info, startPick, cancelPick };
})();
