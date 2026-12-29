export const DEFAULTS = {
  method: 'auto',        // auto | dom | ocr
  turn: 'auto',          // auto | button | right | left | pagedown | scroll
  model: 'fast',         // fast | accurate
  workers: 4,
  layout: 'auto',        // auto | single | spread
  delay: 0.7,            // seconds after each page turn
  settle: true,          // look twice, to be sure the page finished loading
  limit: 2000,
  thumbs: true,
  webText: 'article',    // article | all
};
export const EXPORT_DEFAULTS = { reflow: true, clean: true, markers: false };

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...settings };
}
export async function setSettings(patch) {
  const settings = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings });
  return settings;
}
export async function getExportOptions() {
  const { exportOptions } = await chrome.storage.local.get('exportOptions');
  return { ...EXPORT_DEFAULTS, ...exportOptions };
}

// What the user picked on each site: { area, next }
export async function getSite(host) {
  const { sites = {} } = await chrome.storage.local.get('sites');
  return sites[host] || {};
}
export async function setSite(host, patch) {
  const { sites = {} } = await chrome.storage.local.get('sites');
  if (patch) sites[host] = { ...sites[host], ...patch };
  else delete sites[host];
  await chrome.storage.local.set({ sites });
}
export function hostOf(url) {
  try { const u = new URL(url); return u.host || u.protocol; } catch { return ''; }
}
