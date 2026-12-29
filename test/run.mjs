// Runs the end-to-end tests in independent groups at the same time, each with
// its own browser, profile and servers.
import { spawn } from 'node:child_process';

const GROUPS = [['scan', 'library'], ['accurate', 'article'], ['epub', 'cross'], ['novel', 'pdfish'], ['feed', 'pickers'], ['scrollocr', 'spread'], ['interrupt', 'stuck'], ['permissions']];
const t0 = Date.now();
const codes = await Promise.all(GROUPS.map((g) => new Promise((res) => {
  let out = '';
  const p = spawn(process.execPath, g[0] === 'permissions' ? ['test/permissions.mjs'] : ['test/e2e.mjs', ...g]);
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => { console.log(`== ${g.join(' + ')}\n${out.trim()}\n`); res(code); });
})));
console.log(`${codes.some(Boolean) ? 'FAILED' : 'ALL PASSED'} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
process.exit(codes.some(Boolean) ? 1 : 0);
