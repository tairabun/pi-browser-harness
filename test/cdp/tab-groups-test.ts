import { test } from "node:test";
import assert from "node:assert/strict";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@mariozechner/pi-coding-agent";
import { createGroupTabProvider, type GroupRequest, takeGroupNotices } from "../../src/cdp/tab-groups";
import { createBrowserClient } from "../../src/client";
import { createCdpSession } from "../../src/cdp/session";
import { createFakeClient, createStubTransport, flush } from "../domains/fake-client";
import { withClient } from "../domains/client-overrides";
import { defineBrowserTool } from "../../src/util/tool";
import { type Result, err, ok } from "../../src/util/result";
import { type CdpError, cdpError } from "../../src/cdp/errors";

// The message of a call that must have failed.
const failure = (r: Result<unknown, CdpError>): string => {
  if (r.success) assert.fail("expected the call to fail");
  return r.error.message;
};

const browser = { cdpUrl: "ws://127.0.0.1:1/devtools/browser/abc", browserId: "abc" };
const target = (targetId: string, url = "about:blank") => ({ targetId, type: "page", title: targetId, url });

const clientFor = (owner: string, seededId: string, tabId: string, otherId: string) => {
  const groups: string[] = [];
  const stub = createStubTransport({
    "Target.getTargets": ok({ targetInfos: [target(seededId), target(otherId), target("user-tab")] }),
    "Target.attachToTarget": [ok({ sessionId: `${owner}-seed` }), ok({ sessionId: `${owner}-next` })],
    "Browser.getWindowForTarget": ok({ windowId: 7 }),
  });
  const client = createBrowserClient({
    namespace: owner, transport: stub.transport, remote: browser, tabGroup: () => owner,
    groupTabProvider: (_session, key) => {
      groups.push(key);
      return Promise.resolve(ok(groups.length === 1 ? seededId : tabId));
    },
  });
  return { groups, client, stub };
};

test("shared-window clients create grouped tabs independently and never adopt neighbors", async () => {
  const one = clientFor("one", "one-seed", "one-next", "two-seed");
  const two = clientFor("two", "two-seed", "two-next", "one-seed");
  assert.deepEqual(await Promise.all([one.client.start(), two.client.start()]), [ok(undefined), ok(undefined)]);
  assert.deepEqual(await Promise.all([one.client.newTab(), two.client.newTab()]), [ok("one-next"), ok("two-next")]);
  assert.deepEqual(one.groups, ["one", "one"]);
  assert.deepEqual(two.groups, ["two", "two"]);
  assert.equal((await one.client.switchTab("two-seed")).success, false);
  assert.equal((await one.client.closeTab("user-tab")).success, false);
  // Simulate reconnecting to a window where the current tab and the user's tabs are all present.
  assert.equal((await one.client.session().attachFirstPage()).success, true);
  assert.deepEqual(one.client.ownership().list(), ["one-seed"]);
  await one.client.closeOwnedTabs();
  assert.deepEqual(one.stub.calls.filter((call) => call.method === "Target.closeTarget").map((call) => call.params["targetId"]), ["one-seed"]);
  assert.equal(one.stub.calls.some((call) => call.method === "Target.createTarget"), false);
  assert.equal(two.stub.calls.some((call) => call.method === "Target.createTarget"), false);
});

test("failed pairing does not create a window or attach to a personal tab", async () => {
  const stub = createStubTransport({ "Target.getTargets": ok({ targetInfos: [target("user-tab")] }) });
  const client = createBrowserClient({
    namespace: "test", transport: stub.transport, remote: browser, tabGroup: () => "test",
    groupTabProvider: () => Promise.resolve(err(cdpError("discovery_failed", "not paired"))),
  });
  assert.equal((await client.start()).success, false);
  assert.equal(stub.calls.some((call) => call.method === "Target.createTarget" || call.method === "Target.attachToTarget"), false);
});

test("in shared-window mode no CDP path can open a tab or window outside the group", async () => {
  const stub = createStubTransport({
    "Target.getTargets": ok({ targetInfos: [target("seed")] }),
    "Target.attachToTarget": ok({ sessionId: "s" }),
  });
  const client = createBrowserClient({
    namespace: "test", transport: stub.transport, remote: browser, tabGroup: () => "test",
    groupTabProvider: () => Promise.resolve(ok("seed")),
  });
  assert.deepEqual(await client.start(), ok(undefined));
  const viaSession = await client.session().callBrowser("Target.createTarget", { url: "about:blank", newWindow: true });
  const viaTransport = await client.transport().request("Target.createTarget", { url: "about:blank" });
  for (const refused of [viaSession, viaTransport]) {
    assert.match(failure(refused), /Target\.createTarget is disabled/);
  }
  assert.equal(stub.calls.some((call) => call.method === "Target.createTarget"), false, "nothing reached the browser");

  // Dedicated-window mode is unchanged: the harness still makes its own window there.
  const dedicated = createStubTransport({ "Target.createTarget": ok({ targetId: "made" }) });
  const plain = createBrowserClient({ namespace: "plain", transport: dedicated.transport, remote: browser });
  assert.equal((await plain.transport().request("Target.createTarget", { url: "about:blank" })).success, true);
});

const providerSession = (window: number, token: () => string) => {
  const stub = createStubTransport({ "Browser.getWindowForTarget": ok({ windowId: window }) });
  const session = createCdpSession({
    ...stub.transport,
    request: (method, params, opts) => method === "Target.getTargets"
      ? Promise.resolve(ok({ targetInfos: [target("user", `about:blank#pi-group-${token()}-suffix`), target("new", `about:blank#pi-group-${token()}`)] }))
      : stub.transport.request(method, params, opts),
  });
  return { stub, session };
};

const bridge = (reply: Record<string, number>) => {
  const requests: GroupRequest[] = [];
  let token = "";
  const request = (r: GroupRequest) => {
    requests.push(r);
    if (r.op === "open") token = r.token;
    return Promise.resolve(r.op === "open" ? reply : {});
  };
  return { requests, request, token: () => token };
};

test("the bridge adopts only the exact nonce-matched tab, and only in the window the extension grouped it in", async () => {
  const b = bridge({ windowId: 7, groupId: 3, tabId: 11 });
  const { session, stub } = providerSession(7, b.token);
  assert.deepEqual(await createGroupTabProvider(b.request)(session, "one"), ok("new"));
  assert.deepEqual(stub.calls.filter((c) => c.method === "Browser.getWindowForTarget").map((c) => c.params["targetId"]), ["new"]);
  assert.deepEqual(b.requests.map((r) => r.op), ["open"], "a claimed tab is not cancelled");
});

test("a tab Chrome reports in another window is closed, not adopted", async () => {
  const b = bridge({ windowId: 7, groupId: 3, tabId: 11 });
  const { session, stub } = providerSession(9, b.token);
  const opened = await createGroupTabProvider(b.request)(session, "one");
  assert.match(failure(opened), /window 9, not in window 7/);
  assert.deepEqual(stub.calls.filter((c) => c.method === "Target.closeTarget").map((c) => c.params["targetId"]), ["new"]);
  await flush();
  assert.deepEqual(b.requests.map((r) => r.op), ["open", "cancel"]);
});

test("an extension that does not report placement is treated as outdated and its tab is cancelled", async () => {
  const b = bridge({});
  const { session, stub } = providerSession(7, b.token);
  const opened = await createGroupTabProvider(b.request)(session, "one");
  assert.match(failure(opened), /Reload it in brave:\/\/extensions/);
  assert.equal(stub.calls.length, 0, "Pi did not go looking for the tab");
  await flush();
  assert.deepEqual(b.requests.map((r) => r.op), ["open", "cancel"]);
});

test("group notices come from the extension and are asked for only after a page opened a tab", async () => {
  assert.deepEqual(
    await takeGroupNotices("one", (r) => Promise.resolve(r.op === "notices" && r.group === "one" ? { notices: ["closed a pop-up"] } : {})),
    ok(["closed a pop-up"]),
  );
  const asked: string[] = [];
  const stub = createStubTransport({
    "Target.getTargets": ok({ targetInfos: [target("seed")] }),
    "Target.attachToTarget": ok({ sessionId: "s" }),
  });
  const client = createBrowserClient({
    namespace: "test", transport: stub.transport, remote: browser, tabGroup: () => "group-a",
    groupTabProvider: () => Promise.resolve(ok("seed")),
    groupNotices: (group) => {
      asked.push(group);
      return Promise.resolve(ok(["A page in a Pi tab opened a pop-up window (https://login.test/). It was closed."]));
    },
  });
  assert.deepEqual(await client.start(), ok(undefined));
  assert.deepEqual(await client.takeTabGroupNotices?.(), []);
  assert.deepEqual(asked, [], "no page opened a tab, so the extension is not asked");
  stub.emit({ method: "Target.targetCreated", params: { targetInfo: { ...target("popup"), openerId: "seed", attached: false } } });
  await flush();
  assert.deepEqual(await client.takeTabGroupNotices?.(), ["A page in a Pi tab opened a pop-up window (https://login.test/). It was closed."]);
  assert.deepEqual(asked, ["group-a"]);
});

test("a serialized tool's result carries the group notices; a parallel tool's does not", async () => {
  const fake = await createFakeClient();
  const client = withClient(fake.client, { takeTabGroupNotices: () => Promise.resolve(["A pop-up window was closed."]) });
  const run = async (concurrency: "serialized" | "parallel"): Promise<string> => {
    const tool = defineBrowserTool({
      name: "browser_probe", label: "Probe", description: "probe", promptSnippet: "probe", promptGuidelines: [],
      parameters: Type.Object({}), concurrency, ensureAlive: false,
      handler: () => Promise.resolve(ok({ text: "done" })),
    });
    let registered: ToolDefinition | undefined;
    const sink = { registerTool: (td: ToolDefinition) => { registered = td; } };
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- pi's registerTool is generic over the schema; a sink typed for one schema needs the same erasure pi itself does
    tool.register(sink as unknown as ExtensionAPI, client);
    assert.ok(registered);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the probe handler never reads its context
    const result = await registered.execute("id", {}, undefined, undefined, undefined as unknown as ExtensionContext);
    const first = result.content[0];
    return first?.type === "text" ? first.text : "";
  };
  assert.equal(await run("serialized"), "done\n⚠ A pop-up window was closed.");
  assert.equal(await run("parallel"), "done");
});

