// Renders the toolbar icons from one SVG.
import { chromium } from 'playwright';
const exe = process.env.CHROMIUM;
const b = await chromium.launch(exe ? { executablePath: exe } : {});
const p = await b.newPage();
for (const s of [16, 32, 48, 128]) {
  await p.setViewportSize({ width: s, height: s });
  await p.setContent(`<body style="margin:0;background:transparent"><svg width="${s}" height="${s}" viewBox="0 0 32 32" style="display:block">
  <rect x="1" y="1" width="30" height="30" rx="7" fill="#3f6fe8"/>
  <path d="M8 9h16M8 14.5h16M8 20h7" stroke="#fff" stroke-width="2.8" stroke-linecap="round"/>
  <path d="M21.5 18v7m-3.2-3 3.2 3.2 3.2-3.2" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`);
  await p.screenshot({ path: `extension/icons/${s}.png`, omitBackground: true });
}
await b.close();
