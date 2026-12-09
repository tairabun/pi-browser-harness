import { test } from "node:test";
import assert from "node:assert/strict";
import { createGroupTabProvider } from "../../src/cdp/tab-groups";
import { createBrowserClient } from "../../src/client";
import { createCdpSession } from "../../src/cdp/session";
import { createStubTransport } from "../domains/fake-client";
import { err, ok } from "../../src/util/result";
import { cdpError } from "../../src/cdp/errors";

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

test("the bridge resolves only the exact nonce-matched CDP target", async () => {
  const stub = createStubTransport();
  let token = "";
  const session = createCdpSession({
    ...stub.transport,
    request: (method, params, opts) => method === "Target.getTargets"
      ? Promise.resolve(ok({ targetInfos: [target("user", `about:blank#pi-group-${token}-suffix`), target("new", `about:blank#pi-group-${token}`)] }))
      : stub.transport.request(method, params, opts),
  });
  const open = createGroupTabProvider((request) => {
    assert.equal(request.op, "open");
    token = request.token;
    return Promise.resolve();
  });
  assert.deepEqual(await open(session, "one"), ok("new"));
});
