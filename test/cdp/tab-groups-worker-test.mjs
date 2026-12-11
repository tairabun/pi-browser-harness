import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import WebSocket from "ws";

const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); } });
const store = () => {
  const entries = {};
  return {
    async get(key) { return key === null ? { ...entries } : { [key]: entries[key] }; },
    async set(values) { Object.assign(entries, values); },
    async remove(keys) { for (const key of keys) delete entries[key]; },
  };
};

test("authenticated bridge and worker create separate background groups in the selected window", { timeout: 10_000, skip: process.platform === "win32" }, async () => {
  // Use a short path for macOS's 104-byte Unix socket address limit.
  const home = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pi-grp-"));
  const dir = join(home, ".pi", "agent", "browser-groups");
  await mkdir(dir, { recursive: true });
  const socketPath = join(dir, "bridge.sock");
  const origin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const reservation = createServer();
  await new Promise((resolve, reject) => reservation.once("error", reject).listen(0, "127.0.0.1", resolve));
  const config = { origin, token: randomUUID(), port: reservation.address().port };
  await new Promise((resolve) => reservation.close(resolve));
  const files = new URL("../../brave-groups/", import.meta.url);
  for (const name of ["loopback-host.mjs", "native-host.cjs"]) await copyFile(new URL(name, files), join(home, name));
  await symlink(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(home, "node_modules"), "dir");
  await writeFile(join(home, "bridge-config.json"), JSON.stringify(config));
  const native = spawn(process.execPath, [join(home, "loopback-host.mjs")], {
    env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "inherit"],
  });
  const stopped = new Promise((resolve, reject) => {
    native.once("exit", resolve);
    native.once("error", reject);
  });
  try {
    for (let attempts = 0; attempts < 100; attempts++) {
      const ready = await fetch(`http://127.0.0.1:${config.port}/`).catch(() => null);
      if (ready?.status === 404) break;
      await sleep(20);
    }
    const denied = async (originHeader, secret) => {
      await assert.rejects(new Promise((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${config.port}/pi-browser-groups`, ["pi-browser-groups", `token-${secret}`], { origin: originHeader });
        socket.on("error", reject);
        socket.once("open", () => { socket.close(); resolve(); });
      }));
    };
    await denied(origin, "wrong-token");
    await denied("http://localhost", config.token);
    const groups = new Map();
    const tabs = new Map([[1, { id: 1, windowId: 7, active: true, url: "https://personal.test/" }]]);
    let tabCount = 1;
    let groupCount = 0;
    const chrome = {
      runtime: { getURL: () => "bridge-config.json", onStartup: event() },
      alarms: { onAlarm: event(), async create() {}, async clear() {} },
      action: { onClicked: event(), async setBadgeText() {} },
      storage: { session: store(), local: store() },
      windows: {
        onFocusChanged: event(), onRemoved: event(),
        async get(id) { return { id, type: "normal" }; },
        async getAll() { throw new Error("The user already selected window 7"); },
      },
      webNavigation: { onCreatedNavigationTarget: event() },
      tabs: {
        onActivated: event(),
        async create(properties) {
          const tab = { ...properties, id: ++tabCount };
          tabs.set(tab.id, tab);
          return tab;
        },
        async group({ tabIds, groupId, createProperties }) {
          if (groupId === undefined) {
            groupId = ++groupCount;
            groups.set(groupId, { id: groupId, windowId: createProperties.windowId });
          }
          for (const id of tabIds) tabs.get(id).groupId = groupId;
          return groupId;
        },
        async remove(id) { tabs.delete(id); },
      },
      tabGroups: {
        onRemoved: event(), async get(id) { return groups.get(id); },
        async update(id, properties) { Object.assign(groups.get(id), properties); },
      },
    };
    vm.runInNewContext(await readFile(new URL("../../brave-groups/worker.js", import.meta.url), "utf8"), {
      chrome, fetch: async () => ({ json: async () => config }),
      WebSocket: class extends WebSocket { constructor(url, protocols) { super(url, protocols, { origin }); } },
      setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
      setInterval: (...args) => setInterval(...args).unref(), clearInterval,
    });
    await chrome.action.onClicked.listeners[0]({ windowId: 7 });
    for (let attempts = 0; !(await stat(socketPath).catch(() => undefined)) && attempts < 100; attempts++) await sleep(20);
    const send = (request) => new Promise((resolve, reject) => {
      const socket = createConnection(socketPath);
      let reply = "";
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
      socket.on("data", (chunk) => { reply += chunk; });
      socket.on("error", reject);
      socket.on("end", () => resolve(JSON.parse(reply)));
    });
    const [a, b, extra] = [randomUUID(), randomUUID(), randomUUID()];
    const open = (group, token, title) => send({ op: "open", group, token, title });
    const results = await Promise.all([open("session-a", a, "Compare products"), open("session-b", b, "Compare products"), open("session-a", extra)]);
    assert.deepEqual(results, [{ ok: true }, { ok: true }, { ok: true }]);
    assert.equal(groups.size, 2);
    const withToken = (token) => [...tabs.values()].find(({ url }) => url === `about:blank#pi-group-${token}`);
    assert.equal(withToken(a).groupId, withToken(extra).groupId);
    assert.notEqual(withToken(a).groupId, withToken(b).groupId);
    assert.equal(groups.get(withToken(a).groupId).title, "Pi — Compare products");
    assert.deepEqual(await send({ op: "rename", group: "session-a", title: "Review product specs" }), { ok: true });
    assert.equal(groups.get(withToken(a).groupId).title, "Pi — Review product specs");
    assert.equal(groups.get(withToken(b).groupId).title, "Pi — Compare products");
    for (const tab of [withToken(a), withToken(b), withToken(extra)]) {
      assert.equal(tab.active, false);
      assert.equal(tab.windowId, 7);
    }
    assert.deepEqual(await send({ op: "cancel", token: extra }), { ok: true });
    assert.equal(withToken(extra), undefined);
    assert.equal(tabs.get(1).groupId, undefined);
    assert.equal(tabs.get(1).active, true);
  } finally {
    native.kill();
    await stopped;
    await rm(home, { recursive: true, force: true });
  }
});

// The worker's selection guard, driven through the events Chrome would fire. Window 7 holds the user's tab 1 and
// the Pi group 50 with tabs 10 and 11; tab 20 belongs to no Pi group.
const selectionWorld = async () => {
  const tabs = new Map([
    [1, { id: 1, windowId: 7, active: true, groupId: -1 }],
    [10, { id: 10, windowId: 7, active: false, groupId: 50 }],
    [11, { id: 11, windowId: 7, active: false, groupId: 50 }],
    [20, { id: 20, windowId: 7, active: false, groupId: -1 }],
  ]);
  const focused = [];
  const session = store();
  await session.set({ "group:session-a": 50, windowId: 7 });
  const select = (id) => {
    const tab = tabs.get(id);
    for (const other of tabs.values()) if (other.windowId === tab.windowId) other.active = other.id === id;
  };
  const chrome = {
    runtime: { getURL: () => "bridge-config.json", onStartup: event() },
    alarms: { onAlarm: event(), async create() {}, async clear() {} },
    action: { onClicked: event(), async setBadgeText() {} },
    storage: { session, local: store() },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: event(), onRemoved: event(), async update(id, properties) { focused.push([id, properties.focused]); } },
    webNavigation: { onCreatedNavigationTarget: event() },
    tabs: {
      onActivated: event(),
      async get(id) { return { ...tabs.get(id) }; },
      async update(id, properties) { if (properties.active) select(id); },
    },
    tabGroups: { onRemoved: event() },
  };
  vm.runInNewContext(await readFile(new URL("../../brave-groups/worker.js", import.meta.url), "utf8"), {
    chrome, fetch: async () => { throw new Error("not connected in this test"); }, WebSocket, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const activated = (tabId, windowId = 7) => { for (const fn of chrome.tabs.onActivated.listeners) fn({ tabId, windowId }); };
  // A page in `sourceTabId` opens tab `id`; Chrome selects it unless `active` is false.
  const opens = async (sourceTabId, id, { active = true, windowId = 7, openerTabId } = {}) => {
    tabs.set(id, { id, windowId, active: false, groupId: windowId === 7 ? tabs.get(sourceTabId).groupId : -1, openerTabId });
    if (active) { select(id); activated(id, windowId); }
    for (const fn of chrome.webNavigation.onCreatedNavigationTarget.listeners) fn({ sourceTabId, tabId: id });
    await sleep(10);
  };
  const selectedIn = (windowId) => [...tabs.values()].find((tab) => tab.windowId === windowId && tab.active)?.id;
  return { chrome, tabs, focused, select, activated, opens, selectedIn };
};

test("a tab that a Pi page opens does not take the selection from the tab the user is on", async () => {
  const world = await selectionWorld();
  world.activated(1);
  await world.opens(10, 30);
  assert.equal(world.selectedIn(7), 1, "the user's tab is selected again");
  assert.equal(world.tabs.get(30).active, false);
});

test("the user stays on the Pi tab they were watching when another tab of the group opens one", async () => {
  const world = await selectionWorld();
  world.select(11);
  world.activated(11);
  await world.opens(10, 30);
  assert.equal(world.selectedIn(7), 11);
});

test("a tab opened from the tab the user is looking at is followed, as a click of their own would be", async () => {
  const world = await selectionWorld();
  world.select(10);
  world.activated(10);
  await world.opens(10, 30);
  assert.equal(world.selectedIn(7), 30);
});

test("tabs opened in the background, or by pages outside every Pi group, are left alone", async () => {
  const world = await selectionWorld();
  world.activated(1);
  await world.opens(10, 30, { active: false });
  assert.equal(world.selectedIn(7), 1);
  await world.opens(20, 31);
  assert.equal(world.selectedIn(7), 31, "a tab the user's own page opened keeps the selection");
});

test("a worker that has not seen a selection yet falls back to the opener Chrome recorded", async () => {
  const world = await selectionWorld();
  world.tabs.set(30, { id: 30, windowId: 7, active: false, groupId: 50, openerTabId: 1 });
  world.select(30);
  for (const fn of world.chrome.webNavigation.onCreatedNavigationTarget.listeners) fn({ sourceTabId: 10, tabId: 30 });
  await sleep(10);
  assert.equal(world.selectedIn(7), 1);
});

test("a popup window a Pi page opens goes behind the Brave window the user was in, and is left alone otherwise", async () => {
  const world = await selectionWorld();
  const focus = (windowId) => { for (const fn of world.chrome.windows.onFocusChanged.listeners) fn(windowId); };
  focus(7);
  world.activated(1);
  focus(9);
  await world.opens(10, 40, { windowId: 9 });
  assert.deepEqual(world.focused, [[7, true]]);

  // Another application was in front: there is no Brave window to give the focus back to.
  const away = await selectionWorld();
  for (const fn of away.chrome.windows.onFocusChanged.listeners) fn(-1);
  for (const fn of away.chrome.windows.onFocusChanged.listeners) fn(9);
  await away.opens(10, 40, { windowId: 9 });
  assert.deepEqual(away.focused, []);

  // The user was looking at the tab that opened the popup.
  const watching = await selectionWorld();
  watching.select(10);
  for (const fn of watching.chrome.windows.onFocusChanged.listeners) fn(7);
  for (const fn of watching.chrome.windows.onFocusChanged.listeners) fn(9);
  await watching.opens(10, 40, { windowId: 9 });
  assert.deepEqual(watching.focused, []);
});
