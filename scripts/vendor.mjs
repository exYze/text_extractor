// Copies third-party libraries into extension/vendor. Extensions may not load
// remote code, so everything has to ship inside the folder.
import { cpSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const V = 'extension/vendor';
for (const d of ['core', 'lang/fast', 'lang/accurate']) mkdirSync(`${V}/${d}`, { recursive: true });

const nm = 'node_modules';
cpSync(`${nm}/tesseract.js/dist/tesseract.esm.min.js`, `${V}/tesseract.esm.min.js`);
cpSync(`${nm}/tesseract.js/dist/worker.min.js`, `${V}/worker.min.js`);
cpSync(`${nm}/tesseract.js/LICENSE.md`, `${V}/LICENSE-tesseract.txt`);
for (const k of ['', '-simd', '-relaxedsimd'])
  cpSync(`${nm}/tesseract.js-core/tesseract-core${k}-lstm.wasm.js`, `${V}/core/tesseract-core${k}-lstm.wasm.js`);
cpSync(`${nm}/@mozilla/readability/Readability.js`, `${V}/Readability.js`);
cpSync(`${nm}/@mozilla/readability/LICENSE.md`, `${V}/LICENSE-readability.txt`);
cpSync(`${nm}/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz`, `${V}/lang/accurate/eng.traineddata.gz`);

const fast = `${V}/lang/fast/eng.traineddata.gz`;
if (!existsSync(fast)) {
  const r = await fetch('https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/eng.traineddata');
  if (!r.ok) throw new Error(`fast model: HTTP ${r.status}`);
  writeFileSync(fast, gzipSync(Buffer.from(await r.arrayBuffer())));
}
console.log('vendored');
