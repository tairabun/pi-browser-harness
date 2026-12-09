/* global chrome */
const host = "org.pi.browser_groups";
const provisional = new Map();
let port;
let queue = Promise.resolve();

async function selectedWindow() {
  const { windowId } = await chrome.storage.session.get("windowId");
  if (windowId !== undefined) {
    const window = await chrome.windows.get(windowId).catch(() => undefined);
    if (window?.type === "normal" && !window.incognito) return windowId;
  }
  const windows = (await chrome.windows.getAll({ windowTypes: ["normal"] })).filter((window) => !window.incognito);
  if (windows.length !== 1 || windows[0].id === undefined) {
    throw new Error("Choose the Brave window by clicking the Pi Browser Groups toolbar icon in that window.");
  }
  await chrome.storage.session.set({ windowId: windows[0].id });
  return windows[0].id;
}

async function handle({ op, group, token }) {
  if (op === "cancel") {
    const entry = provisional.get(token);
    if (entry) {
      clearTimeout(entry.timer);
      provisional.delete(token);
      await chrome.tabs.remove(entry.tabId).catch(() => {});
    }
    return;
  }
  if (op !== "open") throw new Error("Unsupported Pi browser group request.");
  const key = `group:${group}`;
  const previous = (await chrome.storage.session.get(key))[key];
  const existing = Number.isInteger(previous) ? await chrome.tabGroups.get(previous).catch(() => undefined) : undefined;
  const groupId = existing?.id;
  const windowId = existing?.windowId ?? await selectedWindow();
  const tab = await chrome.tabs.create({ windowId, active: false, url: `about:blank#pi-group-${token}` });
  if (tab.id === undefined) throw new Error("Brave did not return a new tab ID.");
  const tabId = tab.id;
  try {
    const id = await chrome.tabs.group({ tabIds: [tabId], ...(groupId === undefined ? { createProperties: { windowId } } : { groupId }) });
    if (groupId === undefined) await chrome.tabGroups.update(id, { title: `Pi — ${group}`, color: "cyan" });
    if (groupId === undefined) await chrome.storage.session.set({ [key]: id });
    const timer = setTimeout(() => provisional.delete(token), 20_000);
    provisional.set(token, { tabId, timer });
  } catch (error) {
    await chrome.tabs.remove(tabId).catch(() => {});
    throw error;
  }
}

function connect() {
  if (port) return;
  const current = chrome.runtime.connectNative(host);
  port = current;
  current.onMessage.addListener((request) => {
    // Serialize only the group mutations, not the CDP work happening in Pi sessions.
    queue = queue.then(async () => {
      try {
        await handle(request);
        current.postMessage({ id: request.id, ok: true });
      } catch (error) {
        try { current.postMessage({ id: request.id, error: String(error.message ?? error) }); } catch { /* port disconnected */ }
      }
    });
  });
  current.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (port === current) {
      port = undefined;
      void chrome.action.setBadgeText({ text: "!" });
    }
  });
  void chrome.action.setBadgeText({ text: "Pi" });
}

chrome.action.onClicked.addListener(async (tab) => {
  if (tab.incognito || tab.windowId === undefined) return;
  await chrome.storage.session.set({ windowId: tab.windowId });
  await chrome.storage.local.set({ enabled: true });
  connect();
});
chrome.runtime.onStartup.addListener(async () => {
  if ((await chrome.storage.local.get("enabled")).enabled === true) connect();
});
// An extension reload can occur without a browser restart.
void chrome.storage.local.get("enabled").then(({ enabled }) => { if (enabled === true) connect(); });
chrome.tabGroups.onRemoved.addListener(async ({ id }) => {
  const entries = Object.entries(await chrome.storage.session.get(null));
  await chrome.storage.session.remove(entries.filter(([key, value]) => key.startsWith("group:") && value === id).map(([key]) => key));
});
