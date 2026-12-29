// Fake readers with known text, served from two ports (= two origins).
import http from 'node:http';

const VOCAB = 'river stone window garden letter captain silver morning winter candle forest shadow bridge market teacher island thunder mirror village harbour lantern journey kitchen orchard quiet sudden gentle broken distant careful narrow golden heavy bright walked listened remembered carried followed answered wondered gathered whispered travelled'.split(' ');
let seed = 7;
const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
const cap = (s) => s[0].toUpperCase() + s.slice(1);
export function paragraph(sentences = 4) {
  return Array.from({ length: sentences }, () => cap(Array.from({ length: 8 + rnd(8) }, () => VOCAB[rnd(VOCAB.length)]).join(' ')) + '.').join(' ');
}
export const book = Array.from({ length: 24 }, () => paragraph());         // epub text
export const scans = Array.from({ length: 6 }, () => [paragraph(5), paragraph(5)]); // picture pages
export const feed = Array.from({ length: 40 }, (_, i) => `Post ${i + 1}: ${paragraph(3)}`);
export const chapters = Array.from({ length: 3 }, () => Array.from({ length: 14 }, () => paragraph(5)));

const page = (body, css = '') => `<!doctype html><meta charset=utf-8>${/<title>/.test(body) ? '' : '<title>Fixture</title>'}<style>body{margin:0;font:18px/1.5 Georgia,serif}${css}</style>${body}`;

const routes = {
  // Kindle-like: the page is a picture, loads late, and only a chevron turns it.
  '/scan': () => page(`<title>Scanned Book</title><header style="padding:8px">My Library <button>Search results next</button></header>
    <div style="display:flex;justify-content:center"><canvas id=c width=1100 height=1240 style="width:550px;height:620px"></canvas></div>
    <div id=right class="chevron-right" aria-label="Next page" role=button style="position:fixed;right:10px;top:45%;font-size:40px;cursor:pointer">&rsaquo;</div>
    <script>const P=${JSON.stringify(scans)};let i=0;const g=c.getContext('2d');
    function draw(){g.fillStyle='#fff';g.fillRect(0,0,1100,1240);g.fillStyle='#111';g.font='30px Georgia';g.fillText('THE SILVER HARBOUR',380,50);
      g.font='34px Georgia';let y=130;for(const t of P[i]){let line='';for(const w of t.split(' ')){if(g.measureText(line+w).width>940){g.fillText(line,80,y);y+=48;line=''}line+=w+' '}g.fillText(line,80,y);y+=90}
      g.fillText(String(i+41),540,1210)}
    draw();right.onclick=()=>{if(i>=P.length-1)return;i++;g.fillStyle='#fff';g.fillRect(0,0,1100,1240);setTimeout(draw,700)}</script>`),

  // Dark theme, two pages side by side, right arrow key.
  '/spread': () => page(`<title>Dark Spread</title><canvas id=c width=1160 height=720 style="display:block;margin:10px auto"></canvas>
    <script>const P=${JSON.stringify(scans)};let i=0;const g=c.getContext('2d');
    function col(t,x){let y=60,line='';for(const w of t.split(' ')){if(g.measureText(line+w).width>470){g.fillText(line,x,y);y+=28;line=''}line+=w+' '}g.fillText(line,x,y)}
    function draw(){g.fillStyle='#1a1a1a';g.fillRect(0,0,1160,720);g.fillStyle='#ddd';g.font='19px Georgia';col(P[i][0],50);col(P[i][1],640)}
    draw();addEventListener('keydown',e=>{if(e.key==='ArrowRight'&&i<P.length-1){i++;draw()}})</script>`),

  // The last page never changes, but something on it keeps moving.
  '/stuck': () => page(`<title>Stuck</title><canvas id=c width=800 height=700 style="display:block;margin:auto"></canvas>
    <script>const g=c.getContext('2d');let k=0;const draw=()=>{g.fillStyle='#fff';g.fillRect(0,0,800,700);g.fillStyle='#111';g.font='24px Georgia';
    g.fillText('This is the last page of the book and it',60,100);g.fillText('stays the same however often you turn it.',60,140);
    g.fillStyle='#ddd';g.fillRect(60+(k++%12)*40,500,60,60)};draw();setInterval(draw,1500)</script>`),

  // epub.js-like: whole chapter in one wide same-origin frame, moved behind a window. Keys only.
  '/epub': () => page(`<title>Column Book</title><div id=box style="width:800px;height:560px;overflow:hidden;margin:20px auto"><iframe id=f src=/epub-inner style="border:0;height:560px;width:800px"></iframe></div>
    <script>f.onload=()=>{f.style.width=f.contentDocument.body.scrollWidth+'px'};
    document.addEventListener('keyup',e=>{if(e.key==='ArrowRight')box.scrollLeft+=800})</script>`),
  '/epub-inner': () => page(`<h1>Chapter One</h1>${book.map((p) => `<p>${p}</p>`).join('')}`,
    'body{height:520px;padding:20px;box-sizing:border-box;column-width:760px;column-gap:40px;width:800px}p{margin:0 0 1em}h1{margin:0 0 .5em}'),

  // Same thing, but the reader lives on another site and has a button.
  '/cross': (o) => page(`<title>Embedded Book</title><iframe src="${o}/cross-inner" style="border:0;width:100vw;height:98vh"></iframe>`),
  '/cross-inner': () => page(`<div id=t style="padding:40px"></div><button id=nextBtn style="position:fixed;right:20px;bottom:20px">&rarr;</button>
    <script>const P=${JSON.stringify(book)};let i=0;const show=()=>t.innerHTML='<p>'+P[i]+'</p><p>'+P[i+1]+'</p>';show();nextBtn.onclick=()=>{i+=2;show();if(i>=P.length-2)nextBtn.disabled=true}</script>`),

  // Web novel: long pages joined by a link.
  '/novel/1': () => novel(1), '/novel/2': () => novel(2), '/novel/3': () => novel(3),

  // Endless feed that loads more at the bottom.
  '/feed': () => page(`<title>Feed</title><nav>Home About</nav><main id=m style="max-width:600px;margin:auto"></main>
    <script>const P=${JSON.stringify(feed)};let n=0;function more(){for(const p of P.slice(n,n+=10)){const d=document.createElement('p');d.textContent=p;m.append(d)}}more();
    let busy;addEventListener('scroll',()=>{if(!busy&&innerHeight+scrollY>document.body.scrollHeight-50){busy=1;setTimeout(()=>{more();busy=0},600)}})</script>`),

  // PDF viewer style: canvas pages with positioned text runs, in an inner scroller.
  '/pdfish': () => page(`<title>Pdfish</title><div style="height:100vh;overflow:auto;background:#777">${scans.map(([a, b]) => `<div style="position:relative;width:700px;height:900px;margin:10px auto;background:#fff"><canvas width=700 height=900 style="position:absolute;inset:0"></canvas>${runs(a, 60)}${runs(b, 420)}</div>`).join('')}</div>`),
};
function runs(text, top) {
  const w = text.split(' '), out = [];
  for (let i = 0, y = top; i < w.length; i += 8, y += 24) out.push(`<span style="position:absolute;left:40px;top:${y}px;font-size:16px;line-height:20px;white-space:pre">${w.slice(i, i + 8).join(' ')}</span>`);
  return out.join('');
}
function novel(n) {
  return page(`<title>Novel</title><header>Site header</header><nav><a href=/>Home</a></nav><article><h1>Chapter ${n}</h1>${chapters[n - 1].map((p) => `<p>${p}</p>`).join('')}</article>
    ${n < 3 ? `<a id=go href=/novel/${n + 1}>Onward</a>` : ''}<footer>Copyright notice</footer>`, 'article{max-width:700px;margin:auto}');
}

export async function serve() {
  const make = (other) => http.createServer((q, s) => {
    const r = routes[q.url.split('?')[0]];
    s.writeHead(r ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    s.end(r ? r(other()) : '');
  });
  let b;
  const a = make(() => `http://localhost:${b.address().port}`);
  b = make(() => '');
  await Promise.all([a, b].map((x) => new Promise((r) => x.listen(0, r))));
  return { url: `http://127.0.0.1:${a.address().port}`, close: () => { a.close(); b.close(); } };
}
