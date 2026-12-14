/* global chrome */
const retry = "reconnect-bridge";
const provisional = new Map();
let port;
let queue = Promise.resolve();

// A notice is kept short so a full list still fits one native-messaging frame (4 KiB).
const MAX_NOTICES = 5;
const MAX_NOTICE_LENGTH = 300;
const closedWindowError = "The Brave window this Pi session used was closed. Click the Pi Browser Groups toolbar icon in the window Pi should use, then retry.";

async function usableWindow(windowId) {
  if (!Number.isInteger(windowId)) return false;
  const window = await chrome.windows.get(windowId).catch(() => undefined);
  return window?.type === "normal" && !window.incognito;
}

async function selectedWindow() {
  const { windowId } = await chrome.storage.session.get("windowId");
  if (windowId !== undefined && await usableWindow(windowId)) return windowId;
  const windows = (await chrome.windows.getAll({ windowTypes: ["normal"] })).filter((window) => !window.incognito);
  if (windows.length !== 1 || windows[0].id === undefined) {
    throw new Error("Choose the Brave window by clicking the Pi Browser Groups toolbar icon in that window.");
  }
  await chrome.storage.session.set({ windowId: windows[0].id });
  return windows[0].id;
}

// The window a session's tabs go to. A live group decides; otherwise the window the session was bound to when its
// group was first made, so a group that empties and comes back returns to the same window. A session never moves to
// another window on its own: when its window is gone, opening fails until the user picks one with the toolbar icon,
// which drops bindings to windows that no longer exist.
async function sessionWindow(group, existing) {
  if (existing) return existing.windowId;
  const key = `window:${group}`;
  const bound = (await chrome.storage.session.get(key))[key];
  if (bound === undefined) return selectedWindow();
  if (await usableWindow(bound)) return bound;
  throw new Error(closedWindowError);
}

async function piGroups() {
  const entries = Object.entries(await chrome.storage.session.get(null));
  return new Map(entries.filter(([key, id]) => key.startsWith("group:") && Number.isInteger(id)).map(([key, id]) => [id, key.slice(6)]));
}

async function note(group, text) {
  const key = `notices:${group}`;
  const notices = (await chrome.storage.session.get(key))[key] ?? [];
  notices.push(text.length > MAX_NOTICE_LENGTH ? `${text.slice(0, MAX_NOTICE_LENGTH - 1)}…` : text);
  await chrome.storage.session.set({ [key]: notices.slice(-MAX_NOTICES) });
}

async function handle({ op, group, token, title }) {
  if (op === "cancel") {
    const entry = provisional.get(token);
    if (entry) {
      clearTimeout(entry.timer);
      provisional.delete(token);
      await chrome.tabs.remove(entry.tabId).catch(() => {});
    }
    return undefined;
  }
  if (op === "notices") {
    const key = `notices:${group}`;
    const notices = (await chrome.storage.session.get(key))[key] ?? [];
    await chrome.storage.session.remove([key]);
    return { notices };
  }
  const key = `group:${group}`;
  const previous = (await chrome.storage.session.get(key))[key];
  const existing = Number.isInteger(previous) ? await chrome.tabGroups.get(previous).catch(() => undefined) : undefined;
  const groupId = existing?.id;
  if (op === "rename") {
    if (groupId !== undefined) await chrome.tabGroups.update(groupId, { title: title || "Browser" });
    return undefined;
  }
  if (op !== "open") throw new Error("Unsupported Pi browser group request.");
  const windowId = await sessionWindow(group, existing);
  const tab = await chrome.tabs.create({ windowId, active: false, url: `about:blank#pi-group-${token}` });
  if (tab.id === undefined) throw new Error("Brave did not return a new tab ID.");
  const tabId = tab.id;
  try {
    const id = await chrome.tabs.group({ tabIds: [tabId], ...(groupId === undefined ? { createProperties: { windowId } } : { groupId }) });
    if (groupId === undefined) await chrome.tabGroups.update(id, { title: title || "Browser", color: "cyan" });
    // Pi adopts the tab only once Brave confirms it sits in this session's group, in the session's window.
    const placed = await chrome.tabs.get(tabId);
    if (placed.groupId !== id || placed.windowId !== windowId) throw new Error("Brave did not place the new tab in this Pi session's tab group.");
    await chrome.storage.session.set({ [key]: id, [`window:${group}`]: windowId });
    const timer = setTimeout(() => provisional.delete(token), 20_000);
    provisional.set(token, { tabId, timer });
    return { tabId, windowId, groupId: id };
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
          reply = { id: request.id, ok: true, ...(await handle(request)) };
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
  // Choosing a window is also how a session whose window was closed gets a new one.
  const entries = Object.entries(await chrome.storage.session.get(null)).filter(([key]) => key.startsWith("window:"));
  const usable = await Promise.all(entries.map(([, windowId]) => usableWindow(windowId)));
  await chrome.storage.session.remove(entries.filter((_, i) => !usable[i]).map(([key]) => key));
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

// A popup window can only be put behind the window the user was in, and only when that window was Brave's.
async function giveFocusBack(source, opened) {
  const before = focus.current === opened.windowId ? focus.previous : focus.current;
  if (source.active || before === undefined || before === chrome.windows.WINDOW_ID_NONE || before === opened.windowId) return;
  await chrome.windows.update(before, { focused: true });
}

async function keepSelection({ sourceTabId, tabId }) {
  const [source, opened] = await Promise.all([chrome.tabs.get(sourceTabId), chrome.tabs.get(tabId)]);
  const groups = await piGroups();
  if (!groups.has(source.groupId) || !opened.active) return;
  if (opened.windowId !== source.windowId) {
    await giveFocusBack(source, opened);
    return;
  }
  const seen = selection.get(opened.windowId);
  // Chrome records the tab that was selected as the new tab's opener, which covers a restarted worker.
  const before = seen === undefined ? opened.openerTabId : seen.current === opened.id ? seen.previous : seen.current;
  if (before === undefined || before === opened.id || before === sourceTabId) return;
  await chrome.tabs.update(before, { active: true });
}

// Every tab a Pi tab opens joins that tab's group, so nothing Pi causes lands outside the session's group. A tab in
// another normal window is moved into the group's window first. A tab in a popup (or any other non-normal) window
// cannot be moved, so it is closed, and the session is told on its next tool result. A tab that cannot be grouped is
// closed the same way rather than left outside the group.
async function contain(sourceTabId, tabId) {
  const source = await chrome.tabs.get(sourceTabId).catch(() => undefined);
  const group = source === undefined ? undefined : (await piGroups()).get(source.groupId);
  if (group === undefined) return "ignored";
  const opened = await chrome.tabs.get(tabId).catch(() => undefined);
  if (opened === undefined) return "ignored";
  if (opened.groupId === source.groupId && opened.windowId === source.windowId) return "kept";
  // Read when needed: without the "tabs" permission only webNavigation reports the address, and it may come later.
  const where = () => {
    const url = openedUrls.get(tabId) || opened.pendingUrl || opened.url;
    return url ? ` (${url})` : "";
  };
  try {
    if (opened.windowId !== source.windowId) {
      const window = await chrome.windows.get(opened.windowId).catch(() => undefined);
      if (window?.type !== "normal" || window.incognito) {
        if (opened.active) await giveFocusBack(source, opened).catch(() => {});
        await chrome.tabs.remove(tabId);
        await note(group, `A page in a Pi tab opened a pop-up window${where()}. It was closed because shared-window mode keeps every Pi tab in this session's tab group.`);
        return "closed";
      }
      await chrome.tabs.move(tabId, { windowId: source.windowId, index: -1 });
    }
    await chrome.tabs.group({ tabIds: [tabId], groupId: source.groupId });
    return "kept";
  } catch (error) {
    await chrome.tabs.remove(tabId).catch(() => {});
    await note(group, `A page in a Pi tab opened a tab${where()} that could not be put in this session's tab group (${String(error.message ?? error)}), so it was closed.`);
    return "closed";
  }
}

// Chrome reports a new tab through two events; whichever comes first contains it and the other waits for that.
// Only recent tabs are remembered: both events arrive within moments of each other.
const containing = new Map();
const openedUrls = new Map();
function containOnce(sourceTabId, tabId) {
  let pending = containing.get(tabId);
  if (pending === undefined) {
    pending = contain(sourceTabId, tabId).catch(() => "ignored");
    containing.set(tabId, pending);
    if (containing.size > 100) containing.delete(containing.keys().next().value);
    if (openedUrls.size > 100) openedUrls.delete(openedUrls.keys().next().value);
  }
  return pending;
}
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.openerTabId !== undefined && tab.id !== undefined) void containOnce(tab.openerTabId, tab.id);
});
chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  if (details.url) openedUrls.set(details.tabId, details.url);
  void containOnce(details.sourceTabId, details.tabId)
    .then((outcome) => (outcome === "closed" ? undefined : keepSelection(details)))
    .catch(() => {});
});

chrome.tabGroups.onRemoved.addListener(async ({ id }) => {
  const entries = Object.entries(await chrome.storage.session.get(null));
  await chrome.storage.session.remove(entries.filter(([key, value]) => key.startsWith("group:") && value === id).map(([key]) => key));
});
