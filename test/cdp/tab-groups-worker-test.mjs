import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); } });
const store = () => {
  const entries = {};
  return {
    async get(key) { return key === null ? { ...entries } : { [key]: entries[key] }; },
    async set(values) { Object.assign(entries, values); },
    async remove(keys) { for (const key of keys) delete entries[key]; },
  };
};

test("native host and worker create separate background groups in the selected window", { timeout: 10_000, skip: process.platform === "win32" }, async () => {
  // Use a short path for macOS's 104-byte Unix socket address limit.
  const home = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pi-grp-"));
  const dir = join(home, ".pi", "agent", "browser-groups");
  await mkdir(dir, { recursive: true });
  const socketPath = join(dir, "bridge.sock");
  const native = spawn(process.execPath, [fileURLToPath(new URL("../../brave-groups/native-host.cjs", import.meta.url))], {
    env: { ...process.env, HOME: home }, stdio: ["pipe", "pipe", "inherit"],
  });
  const stopped = new Promise((resolve, reject) => {
    native.once("exit", resolve);
    native.once("error", reject);
  });
  try {
    const port = {
      onDisconnect: event(), onMessage: event(),
      postMessage(message) {
        const body = Buffer.from(JSON.stringify(message));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        native.stdin.write(Buffer.concat([header, body]));
      },
    };
    let pending = Buffer.alloc(0);
    native.stdout.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const size = pending.readUInt32LE();
        if (pending.length < 4 + size) return;
        const value = JSON.parse(pending.subarray(4, 4 + size));
        pending = pending.subarray(4 + size);
        for (const fn of port.onMessage.listeners) fn(value);
      }
    });
    const groups = new Map();
    const tabs = new Map([[1, { id: 1, windowId: 7, active: true, url: "https://personal.test/" }]]);
    let tabCount = 1;
    let groupCount = 0;
    const chrome = {
      runtime: { connectNative: () => port, onStartup: event() },
      action: { onClicked: event(), async setBadgeText() {} },
      storage: { session: store(), local: store() },
      windows: {
        async get(id) { return { id, type: "normal" }; },
        async getAll() { throw new Error("The user already selected window 7"); },
      },
      tabs: {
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
      chrome, setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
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
    const open = (group, token) => send({ op: "open", group, token });
    const results = await Promise.all([open("session-a", a), open("session-b", b), open("session-a", extra)]);
    assert.deepEqual(results, [{ ok: true }, { ok: true }, { ok: true }]);
    assert.equal(groups.size, 2);
    const withToken = (token) => [...tabs.values()].find(({ url }) => url === `about:blank#pi-group-${token}`);
    assert.equal(withToken(a).groupId, withToken(extra).groupId);
    assert.notEqual(withToken(a).groupId, withToken(b).groupId);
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
