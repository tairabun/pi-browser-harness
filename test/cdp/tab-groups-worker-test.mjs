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
        onActivated: event(), onCreated: event(),
        async get(id) { if (!tabs.has(id)) throw new Error("No tab"); return { ...tabs.get(id) }; },
        async create(properties) {
          const tab = { ...properties, id: ++tabCount, groupId: -1 };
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
    assert.equal(groups.size, 2);
    const withToken = (token) => [...tabs.values()].find(({ url }) => url === `about:blank#pi-group-${token}`);
    // Each reply says where the tab was put, which is what Pi checks the CDP target against.
    assert.deepEqual(results, [a, b, extra].map((token) => ({ ok: true, windowId: 7, groupId: withToken(token).groupId, tabId: withToken(token).id })));
    assert.equal(withToken(a).groupId, withToken(extra).groupId);
    assert.notEqual(withToken(a).groupId, withToken(b).groupId);
    assert.equal(groups.get(withToken(a).groupId).title, "Compare products");
    assert.deepEqual(await send({ op: "rename", group: "session-a", title: "Review product specs" }), { ok: true });
    assert.equal(groups.get(withToken(a).groupId).title, "Review product specs");
    assert.equal(groups.get(withToken(b).groupId).title, "Compare products");
    for (const tab of [withToken(a), withToken(b), withToken(extra)]) {
      assert.equal(tab.active, false);
      assert.equal(tab.windowId, 7);
    }
    assert.deepEqual(await send({ op: "cancel", token: extra }), { ok: true });
    assert.equal(withToken(extra), undefined);
    assert.equal(tabs.get(1).groupId, undefined);
    assert.deepEqual(await send({ op: "notices", group: "session-a" }), { ok: true, notices: [] });
    assert.deepEqual(await send({ op: "notices", group: "../escape" }), { error: "Invalid browser group request" });
    assert.equal(tabs.get(1).active, true);
  } finally {
    native.kill();
    await stopped;
    await rm(home, { recursive: true, force: true });
  }
});

// The worker's selection guard and containment, driven through the events Chrome would fire. Window 7 holds the
// user's tab 1 and the Pi group 50 with tabs 10 and 11; tab 20 belongs to no Pi group. Window 9 is a popup window and
// window 12 another normal window.
const selectionWorld = async () => {
  const tabs = new Map([
    [1, { id: 1, windowId: 7, active: true, groupId: -1 }],
    [10, { id: 10, windowId: 7, active: false, groupId: 50 }],
    [11, { id: 11, windowId: 7, active: false, groupId: 50 }],
    [20, { id: 20, windowId: 7, active: false, groupId: -1 }],
  ]);
  const windows = new Map([[7, "normal"], [9, "popup"], [12, "normal"]]);
  const focused = [];
  const moves = [];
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
    windows: {
      WINDOW_ID_NONE: -1, onFocusChanged: event(), onRemoved: event(),
      async get(id) { if (!windows.has(id)) throw new Error("No window"); return { id, type: windows.get(id), incognito: false }; },
      async update(id, properties) { focused.push([id, properties.focused]); },
    },
    webNavigation: { onCreatedNavigationTarget: event() },
    tabs: {
      onActivated: event(), onCreated: event(),
      async get(id) { if (!tabs.has(id)) throw new Error("No tab"); return { ...tabs.get(id) }; },
      async update(id, properties) { if (properties.active) select(id); },
      async remove(id) { tabs.delete(id); },
      async move(id, { windowId }) { moves.push(id); Object.assign(tabs.get(id), { windowId, active: false }); },
      async group({ tabIds, groupId }) { for (const id of tabIds) tabs.get(id).groupId = groupId; return groupId; },
    },
    tabGroups: { onRemoved: event() },
  };
  vm.runInNewContext(await readFile(new URL("../../brave-groups/worker.js", import.meta.url), "utf8"), {
    chrome, fetch: async () => { throw new Error("not connected in this test"); }, WebSocket, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const activated = (tabId, windowId = 7) => { for (const fn of chrome.tabs.onActivated.listeners) fn({ tabId, windowId }); };
  const focus = (windowId) => { for (const fn of chrome.windows.onFocusChanged.listeners) fn(windowId); };
  // A page in `sourceTabId` opens tab `id`; Chrome selects it unless `active` is false, and puts a tab opened in the
  // same window in the opener's group unless `groupId` says otherwise. Chrome fires both creation events.
  const opens = async (sourceTabId, id, { active = true, windowId = 7, openerTabId, groupId, url = "https://opened.test/" } = {}) => {
    const sameWindow = windowId === tabs.get(sourceTabId).windowId;
    // Without the "tabs" permission Chrome hides a tab's address; only webNavigation reports it.
    tabs.set(id, { id, windowId, active: false, groupId: groupId ?? (sameWindow ? tabs.get(sourceTabId).groupId : -1), openerTabId });
    if (active) { select(id); activated(id, windowId); }
    for (const fn of chrome.tabs.onCreated.listeners) fn({ ...tabs.get(id), openerTabId: sourceTabId });
    for (const fn of chrome.webNavigation.onCreatedNavigationTarget.listeners) fn({ sourceTabId, tabId: id, url });
    await sleep(10);
  };
  const selectedIn = (windowId) => [...tabs.values()].find((tab) => tab.windowId === windowId && tab.active)?.id;
  const notices = async () => (await session.get("notices:session-a"))["notices:session-a"] ?? [];
  return { chrome, tabs, focused, moves, select, activated, focus, opens, selectedIn, notices };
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
  await world.opens(20, 32, { windowId: 12 });
  assert.deepEqual([world.tabs.get(31).groupId, world.tabs.get(32).windowId, world.tabs.get(32).groupId], [-1, 12, -1]);
  assert.deepEqual(world.moves, []);
});

test("a worker that has not seen a selection yet falls back to the opener Chrome recorded", async () => {
  const world = await selectionWorld();
  world.tabs.set(30, { id: 30, windowId: 7, active: false, groupId: 50, openerTabId: 1 });
  world.select(30);
  for (const fn of world.chrome.webNavigation.onCreatedNavigationTarget.listeners) fn({ sourceTabId: 10, tabId: 30 });
  await sleep(10);
  assert.equal(world.selectedIn(7), 1);
});

test("a tab a Pi page opens outside its group joins the group", async () => {
  const world = await selectionWorld();
  world.activated(1);
  await world.opens(10, 30, { groupId: -1 });
  assert.equal(world.tabs.get(30).groupId, 50);
  assert.equal(world.selectedIn(7), 1);
  assert.deepEqual(await world.notices(), []);
});

test("a tab a Pi page opens in another normal window is moved into the group, once, without taking the selection", async () => {
  const world = await selectionWorld();
  world.activated(1);
  await world.opens(10, 41, { windowId: 12 });
  assert.deepEqual([world.tabs.get(41).windowId, world.tabs.get(41).groupId], [7, 50]);
  assert.deepEqual(world.moves, [41], "the two creation events moved the tab once");
  assert.equal(world.selectedIn(7), 1);
});

test("a popup window a Pi page opens is closed, the user's window gets focus back, and the session is told", async () => {
  const world = await selectionWorld();
  world.focus(7);
  world.activated(1);
  world.focus(9);
  await world.opens(10, 40, { windowId: 9, url: "https://login.test/popup" });
  assert.equal(world.tabs.has(40), false);
  assert.deepEqual(world.focused, [[7, true]]);
  const notices = await world.notices();
  assert.equal(notices.length, 1);
  assert.match(notices[0], /pop-up window \(https:\/\/login\.test\/popup\)/);

  // Another application was in front: there is no Brave window to give the focus back to, but the popup still goes.
  const away = await selectionWorld();
  away.focus(-1);
  away.focus(9);
  await away.opens(10, 40, { windowId: 9 });
  assert.deepEqual([away.tabs.has(40), away.focused], [false, []]);

  // The user was looking at the tab that opened the popup: it is closed all the same, and focus is left alone.
  const watching = await selectionWorld();
  watching.select(10);
  watching.focus(7);
  watching.focus(9);
  await watching.opens(10, 40, { windowId: 9 });
  assert.deepEqual([watching.tabs.has(40), watching.focused], [false, []]);
});

test("a tab that cannot be grouped is closed rather than left outside the group", async () => {
  const world = await selectionWorld();
  world.chrome.tabs.group = async () => { throw new Error("Tabs cannot be grouped right now"); };
  await world.opens(10, 30, { groupId: -1, active: false });
  assert.equal(world.tabs.has(30), false);
  assert.match((await world.notices())[0], /opened a tab \(https:\/\/opened\.test\/\) that could not be put in this session's tab group \(Tabs cannot be grouped right now\)/);
});

// The bridge side of the worker, driven through a stand-in for its WebSocket: the requests Pi sends, the replies the
// worker gives, and the Brave state they leave behind.
const bridgeWorld = async () => {
  const windows = new Map([[7, "normal"], [8, "normal"]]);
  const tabs = new Map();
  const groups = new Map();
  let ids = 100;
  let misplace = false;
  class Socket {
    static OPEN = 1;
    static current;
    constructor() {
      this.readyState = 1;
      this.listeners = {};
      this.sent = [];
      Socket.current = this;
      queueMicrotask(() => this.fire("open", {}));
    }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    fire(type, ev) { for (const fn of this.listeners[type] ?? []) fn(ev); }
    send(data) { this.sent.push(data); }
  }
  const chrome = {
    runtime: { getURL: () => "bridge-config.json", onStartup: event() },
    alarms: { onAlarm: event(), async create() {}, async clear() {} },
    action: { onClicked: event(), async setBadgeText() {} },
    storage: { session: store(), local: store() },
    windows: {
      WINDOW_ID_NONE: -1, onFocusChanged: event(), onRemoved: event(),
      async get(id) { if (!windows.has(id)) throw new Error("No window"); return { id, type: windows.get(id), incognito: false }; },
      async getAll() { return [...windows].filter(([, type]) => type === "normal").map(([id]) => ({ id, type: "normal", incognito: false })); },
    },
    webNavigation: { onCreatedNavigationTarget: event() },
    tabs: {
      onActivated: event(), onCreated: event(),
      async get(id) { if (!tabs.has(id)) throw new Error("No tab"); return { ...tabs.get(id) }; },
      async create(properties) {
        const tab = { ...properties, id: ++ids, groupId: -1 };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      async group({ tabIds, groupId, createProperties }) {
        if (groupId === undefined) {
          groupId = ++ids;
          groups.set(groupId, { id: groupId, windowId: createProperties.windowId });
        }
        for (const id of tabIds) tabs.get(id).groupId = misplace ? groupId + 1 : groupId;
        return groupId;
      },
      async remove(id) { tabs.delete(id); },
    },
    tabGroups: {
      onRemoved: event(),
      async get(id) { if (!groups.has(id)) throw new Error("No group"); return { ...groups.get(id) }; },
      async update(id, properties) { Object.assign(groups.get(id), properties); },
    },
  };
  vm.runInNewContext(await readFile(new URL("../../brave-groups/worker.js", import.meta.url), "utf8"), {
    chrome, fetch: async () => ({ json: async () => ({ port: 1, token: "t" }) }), WebSocket: Socket,
    setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout, setInterval: () => 0, clearInterval: () => {},
  });
  const pick = async (windowId) => {
    for (const fn of chrome.action.onClicked.listeners) await fn({ windowId, incognito: false });
    await sleep(5);
  };
  let serial = 0;
  const ask = async (request) => {
    const id = ++serial;
    Socket.current.fire("message", { data: JSON.stringify({ ...request, id }) });
    for (let i = 0; i < 100; i++) {
      const reply = Socket.current.sent.map((s) => JSON.parse(s)).find((r) => r.id === id);
      if (reply) return reply;
      await sleep(2);
    }
    throw new Error("no reply");
  };
  const open = (group) => ask({ op: "open", group, token: randomUUID(), title: "Task" });
  // Every tab of a group closed: Brave removes the group.
  const empty = async (groupId) => {
    for (const [id, tab] of tabs) if (tab.groupId === groupId) tabs.delete(id);
    groups.delete(groupId);
    for (const fn of chrome.tabGroups.onRemoved.listeners) await fn({ id: groupId });
  };
  return { windows, tabs, groups, pick, ask, open, empty, chrome, misplace: () => { misplace = true; } };
};

test("a session's group comes back in its own window, even after another window was picked", async () => {
  const world = await bridgeWorld();
  await world.pick(7);
  const first = await world.open("session-a");
  assert.equal(first.windowId, 7);
  await world.empty(first.groupId);
  await world.pick(8);
  const again = await world.open("session-a");
  assert.equal(again.windowId, 7, "the session stays in the window it was bound to");
  assert.notEqual(again.groupId, first.groupId);
  assert.equal((await world.open("session-b")).windowId, 8, "a new session uses the picked window");
});

test("when a session's window is closed, opening fails until a window is picked", async () => {
  const world = await bridgeWorld();
  await world.pick(7);
  const first = await world.open("session-a");
  await world.empty(first.groupId);
  world.windows.delete(7);
  const tabsBefore = world.tabs.size;
  const refused = await world.open("session-a");
  assert.match(refused.error, /window this Pi session used was closed/);
  assert.equal(world.tabs.size, tabsBefore, "no tab was opened anywhere");
  await world.pick(8);
  const rebound = await world.open("session-a");
  assert.deepEqual([rebound.ok, rebound.windowId], [true, 8]);
});

test("a tab Brave does not put in the session's group is removed and reported as a failure", async () => {
  const world = await bridgeWorld();
  await world.pick(7);
  world.misplace();
  const refused = await world.open("session-a");
  assert.match(refused.error, /did not place the new tab in this Pi session's tab group/);
  assert.equal(world.tabs.size, 0);
});

test("notices are handed out once, per session", async () => {
  const world = await bridgeWorld();
  await world.pick(7);
  await world.chrome.storage.session.set({ "notices:session-a": ["closed a pop-up"], "notices:session-b": ["other"] });
  assert.deepEqual(await world.ask({ op: "notices", group: "session-a" }), { id: 1, ok: true, notices: ["closed a pop-up"] });
  assert.deepEqual(await world.ask({ op: "notices", group: "session-a" }), { id: 2, ok: true, notices: [] });
  assert.deepEqual((await world.ask({ op: "notices", group: "session-b" })).notices, ["other"]);
});
