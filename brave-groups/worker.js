/* global chrome */
const retry = "reconnect-bridge";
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

async function handle({ op, group, token, title }) {
  if (op === "cancel") {
    const entry = provisional.get(token);
    if (entry) {
      clearTimeout(entry.timer);
      provisional.delete(token);
      await chrome.tabs.remove(entry.tabId).catch(() => {});
    }
    return;
  }
  const key = `group:${group}`;
  const previous = (await chrome.storage.session.get(key))[key];
  const existing = Number.isInteger(previous) ? await chrome.tabGroups.get(previous).catch(() => undefined) : undefined;
  const groupId = existing?.id;
  if (op === "rename") {
    if (groupId !== undefined) await chrome.tabGroups.update(groupId, { title: `Pi — ${title || "Browser"}` });
    return;
  }
  if (op !== "open") throw new Error("Unsupported Pi browser group request.");
  const windowId = existing?.windowId ?? await selectedWindow();
  const tab = await chrome.tabs.create({ windowId, active: false, url: `about:blank#pi-group-${token}` });
  if (tab.id === undefined) throw new Error("Brave did not return a new tab ID.");
  const tabId = tab.id;
  try {
    const id = await chrome.tabs.group({ tabIds: [tabId], ...(groupId === undefined ? { createProperties: { windowId } } : { groupId }) });
    if (groupId === undefined) {
      await chrome.tabGroups.update(id, { title: `Pi — ${title || "Browser"}`, color: "cyan" });
      await chrome.storage.session.set({ [key]: id });
    }
    const timer = setTimeout(() => provisional.delete(token), 20_000);
    provisional.set(token, { tabId, timer });
  } catch (error) {
    await chrome.tabs.remove(tabId).catch(() => {});
    throw error;
  }
}

let connecting = false;
async function connect() {
  if (port || connecting) return;
  connecting = true;
  try {
    const config = await (await fetch(chrome.runtime.getURL("bridge-config.json"))).json();
    const current = new WebSocket(`ws://127.0.0.1:${config.port}/pi-browser-groups`, ["pi-browser-groups", `token-${config.token}`]);
    port = current;
    let keepalive;
    current.addEventListener("open", () => {
      void chrome.action.setBadgeText({ text: "Pi" });
      void chrome.alarms.clear(retry);
      keepalive = setInterval(() => { if (current.readyState === WebSocket.OPEN) current.send("ping"); }, 15_000);
    });
    current.addEventListener("message", ({ data }) => {
      if (data === "pong") return;
      const request = JSON.parse(data);
      // Serialize only group mutations, not CDP work in the Pi sessions.
      queue = queue.then(async () => {
        let reply;
        try {
          await handle(request);
          reply = { id: request.id, ok: true };
        } catch (error) {
          reply = { id: request.id, error: String(error.message ?? error) };
        }
        if (current.readyState === WebSocket.OPEN) current.send(JSON.stringify(reply));
      });
    });
    current.addEventListener("close", () => {
      clearInterval(keepalive);
      if (port === current) {
        port = undefined;
        scheduleRetry();
      }
    });
  } catch {
    scheduleRetry();
  } finally {
    connecting = false;
  }
}

function scheduleRetry() {
  void chrome.action.setBadgeText({ text: "!" });
  void chrome.alarms.create(retry, { delayInMinutes: 0.5 });
}
chrome.alarms.onAlarm.addListener(({ name }) => { if (name === retry) void connect(); });

chrome.action.onClicked.addListener(async (tab) => {
  if (tab.incognito || tab.windowId === undefined) return;
  await chrome.storage.session.set({ windowId: tab.windowId });
  await chrome.storage.local.set({ enabled: true });
  void connect();
});
chrome.runtime.onStartup.addListener(async () => {
  if ((await chrome.storage.local.get("enabled")).enabled === true) void connect();
});
// An extension reload can occur without a browser restart.
void chrome.storage.local.get("enabled").then(({ enabled }) => { if (enabled === true) void connect(); });
// A page in a Pi tab can open a tab or a window itself (window.open, a link with a target). Chrome opens it
// selected, so the tab the user was looking at is replaced by one the agent caused. The harness opens the links it
// can in the background; for the rest the selection is put back here. Nothing is undone when the user was looking
// at the tab that did the opening: then the click may have been theirs, and following it is what they expect.
const selection = new Map();
let focus = { current: undefined, previous: undefined };
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  selection.set(windowId, { current: tabId, previous: selection.get(windowId)?.current });
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== focus.current) focus = { current: windowId, previous: focus.current };
});
chrome.windows.onRemoved.addListener((windowId) => { selection.delete(windowId); });

async function keepSelection({ sourceTabId, tabId }) {
  const [source, opened] = await Promise.all([chrome.tabs.get(sourceTabId), chrome.tabs.get(tabId)]);
  const groups = Object.entries(await chrome.storage.session.get(null)).filter(([key]) => key.startsWith("group:")).map(([, id]) => id);
  if (!groups.includes(source.groupId) || !opened.active) return;
  if (opened.windowId !== source.windowId) {
    // A popup window. It can only be put behind the window the user was in, and only when that window was Brave's.
    const before = focus.current === opened.windowId ? focus.previous : focus.current;
    if (source.active || before === undefined || before === chrome.windows.WINDOW_ID_NONE || before === opened.windowId) return;
    await chrome.windows.update(before, { focused: true });
    return;
  }
  const seen = selection.get(opened.windowId);
  // Chrome records the tab that was selected as the new tab's opener, which covers a restarted worker.
  const before = seen === undefined ? opened.openerTabId : seen.current === opened.id ? seen.previous : seen.current;
  if (before === undefined || before === opened.id || before === sourceTabId) return;
  await chrome.tabs.update(before, { active: true });
}
chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => { void keepSelection(details).catch(() => {}); });

chrome.tabGroups.onRemoved.addListener(async ({ id }) => {
  const entries = Object.entries(await chrome.storage.session.get(null));
  await chrome.storage.session.remove(entries.filter(([key, value]) => key.startsWith("group:") && value === id).map(([key]) => key));
});
