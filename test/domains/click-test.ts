import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { axNode, createFakeClient, handlerContext } from "./fake-client";
import { clickTool } from "../../src/domains/click";
import { setDebugClicks } from "../../src/util/debug";
import { err, ok } from "../../src/util/result";
import { cdpError } from "../../src/cdp/errors";
import { underNeverActivate } from "../helpers/never-activate";

// An AX tree with no interactive nodes, so the post-click diff is empty and the text is just the click line.
const EMPTY_TREE = ok({ nodes: [axNode("1", "RootWebArea", "")] });

// The seeded ref e1 (a textbox named "e1" by the fake) is still there after the click, so the diff stays empty.
const TREE_WITH_E1 = ok({
  nodes: [axNode("1", "RootWebArea", "", { childIds: ["2"] }), axNode("2", "textbox", "e1", { parentId: "1", backendDOMNodeId: 101 })],
});

const BOX_40x20_AT_100x200 = ok({ model: { content: [100, 200, 140, 200, 140, 220, 100, 220], width: 40, height: 20 } });

describe("browser_click by coordinates", () => {
  test("moves, presses and releases at the point, then reports the click", async () => {
    const fake = await createFakeClient({ canned: { "Accessibility.getFullAXTree": EMPTY_TREE } });
    const r = await clickTool.handler({ x: 10, y: 20 }, handlerContext(fake.client));
    assert.equal(r.success, true);
    assert.equal(r.data.text, "Clicked at (10, 20)");
    assert.deepEqual(r.data.details, { x: 10, y: 20 });

    const mouse = fake.callsTo("Input.dispatchMouseEvent");
    assert.deepEqual(
      mouse.map((c) => c.params),
      [
        { type: "mouseMoved", x: 10, y: 20 },
        { type: "mousePressed", x: 10, y: 20, button: "left", clickCount: 1 },
        { type: "mouseReleased", x: 10, y: 20, button: "left", clickCount: 1 },
      ],
    );
    // The diff reads the tree after the mouse sequence, never before it.
    const order = fake.calls.map((c) => c.method);
    assert.ok(order.indexOf("Accessibility.getFullAXTree") > order.lastIndexOf("Input.dispatchMouseEvent"));
  });

  test("button and count are forwarded to press and release", async () => {
    const fake = await createFakeClient({ canned: { "Accessibility.getFullAXTree": EMPTY_TREE } });
    const r = await clickTool.handler({ x: 1, y: 2, button: "right", count: 2 }, handlerContext(fake.client));
    assert.equal(r.success, true);
    const [, pressed, released] = fake.callsTo("Input.dispatchMouseEvent");
    assert.equal(pressed?.params["button"], "right");
    assert.equal(pressed.params["clickCount"], 2);
    assert.equal(released?.params["button"], "right");
    assert.equal(released.params["clickCount"], 2);
  });

  test("a failed press is a cdp_error naming the method and nothing further is sent", async () => {
    const fake = await createFakeClient({
      canned: {
        "Input.dispatchMouseEvent": [ok({}), { success: false, error: { kind: "remote_error", message: "no target" } }],
      },
    });
    const r = await clickTool.handler({ x: 1, y: 2 }, handlerContext(fake.client));
    assert.equal(r.success, false);
    assert.equal(r.error.kind, "cdp_error");
    assert.equal(r.error.message, "no target");
    assert.deepEqual(r.error.details, { method: "Input.dispatchMouseEvent" });
    assert.equal(fake.callsTo("Input.dispatchMouseEvent").length, 2);
    assert.equal(fake.callsTo("Accessibility.getFullAXTree").length, 0);
  });

  test("a CDP timeout keeps its timeout kind", async () => {
    const fake = await createFakeClient({
      canned: { "Input.dispatchMouseEvent": { success: false, error: { kind: "timeout", message: "slow" } } },
    });
    const r = await clickTool.handler({ x: 1, y: 2 }, handlerContext(fake.client));
    assert.equal(r.success, false);
    assert.equal(r.error.kind, "timeout");
  });

  test("neither ref nor both coordinates is invalid_args before any CDP call", async () => {
    const fake = await createFakeClient();
    const r = await clickTool.handler({ x: 5 }, handlerContext(fake.client));
    assert.equal(r.success, false);
    assert.equal(r.error.kind, "invalid_args");
    assert.equal(fake.calls.length, 0);
  });
});

describe("browser_click by ref", () => {
  test("resolves the ref to its box centre and clicks there", async () => {
    const fake = await createFakeClient({
      refs: [{ ref: "e1", backendId: 101 }],
      canned: { "DOM.getBoxModel": BOX_40x20_AT_100x200, "Accessibility.getFullAXTree": TREE_WITH_E1 },
    });
    const r = await clickTool.handler({ ref: "e1", x: 999, y: 999 }, handlerContext(fake.client));
    assert.equal(r.success, true);
    assert.equal(r.data.text, "Clicked at [e1] (120, 210)");
    assert.deepEqual(r.data.details, { x: 120, y: 210, ref: "e1" });
    assert.equal(fake.callsTo("DOM.getBoxModel")[0]?.params["backendNodeId"], 101);
    const pressed = fake.callsTo("Input.dispatchMouseEvent")[1];
    assert.equal(pressed?.params["x"], 120);
    assert.equal(pressed.params["y"], 210);
  });

  test("an unknown ref is invalid_state carrying the ref, with no input sent", async () => {
    const fake = await createFakeClient();
    const r = await clickTool.handler({ ref: "e9" }, handlerContext(fake.client));
    assert.equal(r.success, false);
    assert.equal(r.error.kind, "invalid_state");
    assert.match(r.error.message, /stale/);
    assert.deepEqual(r.error.details, { ref: "e9" });
    assert.equal(fake.callsTo("Input.dispatchMouseEvent").length, 0);
  });

  test("a zero-size box is reported as a stale ref rather than clicked at (0, 0)", async () => {
    const fake = await createFakeClient({
      refs: [{ ref: "e1", backendId: 101 }],
      canned: { "DOM.getBoxModel": ok({ model: { content: [0, 0, 0, 0, 0, 0, 0, 0], width: 0, height: 0 } }) },
    });
    const r = await clickTool.handler({ ref: "e1" }, handlerContext(fake.client));
    assert.equal(r.success, false);
    assert.equal(r.error.kind, "invalid_state");
    assert.equal(fake.callsTo("Input.dispatchMouseEvent").length, 0);
  });
});

describe("browser_click page diff", () => {
  test("appends what changed in the interactive set after the click", async () => {
    const fake = await createFakeClient({
      refs: [{ ref: "e1", backendId: 101, sig: { role: "textbox", name: "Email", value: "", state: "" } }],
      canned: {
        "Accessibility.getFullAXTree": ok({
          nodes: [
            axNode("1", "RootWebArea", "", { childIds: ["2", "3"] }),
            axNode("2", "textbox", "Email", { parentId: "1", backendDOMNodeId: 101 }),
            axNode("3", "button", "Submit", { parentId: "1", backendDOMNodeId: 102 }),
          ],
        }),
      },
    });
    const r = await clickTool.handler({ x: 1, y: 1 }, handlerContext(fake.client));
    assert.equal(r.success, true);
    assert.match(r.data.text, /^Clicked at \(1, 1\)\nPage changes \(re-snapshot for full tree\):\n/);
    assert.match(r.data.text, /New \(\*\):\n {2}\*\[e2\] button "Submit"/);
  });

  test("a failed tree read is reported inline, not as a failed click", async () => {
    const fake = await createFakeClient({
      canned: { "Accessibility.getFullAXTree": { success: false, error: { kind: "remote_error", message: "AX busy" } } },
    });
    const r = await clickTool.handler({ x: 1, y: 1 }, handlerContext(fake.client));
    assert.equal(r.success, true);
    assert.equal(r.data.text, "Clicked at (1, 1)\n(page diff unavailable: AX busy)");
  });
});

describe("browser_click debug overlay", () => {
  test("a failed debug capture falls back to the plain result", async () => {
    setDebugClicks(true);
    try {
      const fake = await createFakeClient({
        canned: {
          "Accessibility.getFullAXTree": EMPTY_TREE,
          "Page.captureScreenshot": { success: false, error: { kind: "remote_error", message: "no surface" } },
        },
      });
      const r = await clickTool.handler({ x: 3, y: 4 }, handlerContext(fake.client));
      assert.equal(r.success, true);
      assert.equal(r.data.text, "Clicked at (3, 4)");
      assert.deepEqual(r.data.details, { x: 3, y: 4 });
      assert.equal(fake.callsTo("Page.captureScreenshot").length, 1);
    } finally {
      setDebugClicks(false);
    }
  });

  test("the overlay is not captured when debugging is off", async () => {
    const fake = await createFakeClient({ canned: { "Accessibility.getFullAXTree": EMPTY_TREE } });
    await clickTool.handler({ x: 3, y: 4 }, handlerContext(fake.client));
    assert.equal(fake.callsTo("Page.captureScreenshot").length, 0);
  });
});

const VIEWPORT_1400x620 = ok({ cssLayoutViewport: { clientWidth: 1400, clientHeight: 620 } });
const RESOLVED = ok({ object: { type: "object", objectId: "obj" } });
const hitResult = (onTarget: boolean, hit: string) => ok({ result: { type: "object", value: { onTarget, hit } } });

describe("browser_click keeps clicks inside the viewport", () => {
  test("x/y outside the viewport is refused before any input is sent, pointing at refs", async () => {
    const fake = await createFakeClient({ canned: { "Page.getLayoutMetrics": VIEWPORT_1400x620 } });
    const r = await clickTool.handler({ x: 545, y: 670 }, handlerContext(fake.client));
    assert.equal(r.success, false);
    assert.equal(r.error.kind, "invalid_state");
    assert.match(r.error.message, /outside the 1400x620 viewport/);
    assert.match(r.error.message, /ref/);
    assert.equal(fake.callsTo("Input.dispatchMouseEvent").length, 0);
  });

  test("an x/y click names the element it landed on", async () => {
    const fake = await createFakeClient({
      canned: {
        "Page.getLayoutMetrics": VIEWPORT_1400x620,
        "DOM.getNodeForLocation": ok({ backendNodeId: 55 }),
        "DOM.resolveNode": RESOLVED,
        "Runtime.callFunctionOn": hitResult(true, 'a "1 Year"'),
        "Accessibility.getFullAXTree": EMPTY_TREE,
      },
    });
    const r = await clickTool.handler({ x: 530, y: 300 }, handlerContext(fake.client));
    assert.equal(r.success, true);
    assert.equal(r.data.text, 'Clicked at (530, 300) on a "1 Year"');
  });

  test("a ref is scrolled into view before it is measured", async () => {
    const fake = await createFakeClient({
      refs: [{ ref: "e1", backendId: 101 }],
      canned: { "DOM.getBoxModel": BOX_40x20_AT_100x200, "Page.getLayoutMetrics": VIEWPORT_1400x620, "Accessibility.getFullAXTree": TREE_WITH_E1 },
    });
    const r = await clickTool.handler({ ref: "e1" }, handlerContext(fake.client));
    assert.equal(r.success, true);
    const order = fake.calls.map((c) => c.method);
    assert.equal(fake.callsTo("DOM.scrollIntoViewIfNeeded")[0]?.params["backendNodeId"], 101);
    assert.ok(order.indexOf("DOM.scrollIntoViewIfNeeded") < order.indexOf("DOM.getBoxModel"));
  });

  test("a ref still outside the viewport after scrolling is refused rather than clicked into nothing", async () => {
    const below = ok({ model: { content: [385, 646, 680, 646, 680, 678, 385, 678], width: 295, height: 32 } });
    const fake = await createFakeClient({
      refs: [{ ref: "e125", backendId: 125 }],
      canned: { "DOM.getBoxModel": below, "Page.getLayoutMetrics": VIEWPORT_1400x620 },
    });
    const r = await clickTool.handler({ ref: "e125" }, handlerContext(fake.client));
    assert.equal(r.success, false);
    assert.match(r.error.message, /\[e125\] is at \(533, 662\), outside the 1400x620 viewport/);
    assert.equal(fake.callsTo("Input.dispatchMouseEvent").length, 0);
  });

  test("a covered ref is clicked but the result says what was on top", async () => {
    const fake = await createFakeClient({
      refs: [{ ref: "e1", backendId: 101 }],
      canned: {
        "DOM.getBoxModel": BOX_40x20_AT_100x200,
        "Page.getLayoutMetrics": VIEWPORT_1400x620,
        "DOM.getNodeForLocation": ok({ backendNodeId: 999 }),
        "DOM.resolveNode": RESOLVED,
        "Runtime.callFunctionOn": hitResult(false, "div.modal-backdrop"),
        "Accessibility.getFullAXTree": TREE_WITH_E1,
      },
    });
    const r = await clickTool.handler({ ref: "e1" }, handlerContext(fake.client));
    assert.equal(r.success, true);
    assert.match(r.data.text, /⚠ The point was covered by div\.modal-backdrop/);
    assert.equal(fake.callsTo("Input.dispatchMouseEvent").length, 3);
  });
});

// In background mode a plain left click is watched for a link that asks for a new tab: Chrome would open that tab
// selected and raise its window, so the harness opens it in a background tab of its own instead.
describe("browser_click on a link that asks for a new tab, in background mode", () => {
  const GUARD = ok({ result: { type: "object", objectId: "guard-1" } });
  const taken = (value: unknown) => ok({ result: { type: "object", value } });
  const LINK = { url: "https://docs.example.test/page", referrer: "https://app.example.test/" };
  const methods = (fake: Awaited<ReturnType<typeof createFakeClient>>): string[] => fake.calls.map((c) => c.method);

  test("with background mode off the page is not touched: no guard, the three mouse events as ever", async () => {
    const fake = await createFakeClient({ canned: { "Accessibility.getFullAXTree": EMPTY_TREE } });
    const r = await clickTool.handler({ x: 10, y: 20 }, handlerContext(fake.client));
    assert.equal(r.success, true);
    assert.equal(fake.callsTo("Runtime.evaluate").length, 0);
    assert.equal(fake.callsTo("Runtime.callFunctionOn").length, 0);
    assert.equal(fake.callsTo("Target.createTarget").length, 0);
  });

  test("the guard is armed before the mouse events and read back after them", async () => {
    const fake = await createFakeClient({
      canned: { "Accessibility.getFullAXTree": EMPTY_TREE, "Runtime.evaluate": GUARD, "Runtime.callFunctionOn": taken(null) },
    });
    const r = await underNeverActivate(() => clickTool.handler({ x: 10, y: 20 }, handlerContext(fake.client)));
    assert.equal(r.success, true);
    assert.equal(r.data.text, "Clicked at (10, 20)", "a click that opened nothing reads as it always did");
    const order = methods(fake).filter((m) => m !== "DOM.getNodeForLocation" && m !== "DOM.resolveNode" && m !== "Page.getLayoutMetrics");
    assert.deepEqual(order.slice(0, 6), [
      "Runtime.evaluate", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Runtime.callFunctionOn", "Runtime.releaseObject",
    ]);
    assert.match(String(fake.callsTo("Runtime.evaluate")[0]?.params["expression"]), /^\(function armNewTabLinkGuard\(/);
    assert.equal(fake.callsTo("Runtime.callFunctionOn")[0]?.params["objectId"], "guard-1");
    assert.deepEqual(fake.callsTo("Runtime.releaseObject").map((c) => c.params), [{ objectId: "guard-1" }]);
    assert.equal(fake.callsTo("Target.createTarget").length, 0);
  });

  test("a link the guard stopped is opened in a background tab the session owns, with the referrer the page would have sent", async () => {
    const fake = await createFakeClient({
      canned: {
        "Accessibility.getFullAXTree": EMPTY_TREE,
        "Runtime.evaluate": GUARD,
        "Runtime.callFunctionOn": taken(LINK),
        "Target.createTarget": ok({ targetId: "t2" }),
        "Target.attachToTarget": [ok({ sessionId: "s1" }), ok({ sessionId: "s2" })],
        "Page.navigate": ok({ frameId: "f1" }),
      },
    });
    const r = await underNeverActivate(() => clickTool.handler({ x: 10, y: 20 }, handlerContext(fake.client)));
    assert.equal(r.success, true);
    assert.equal(
      r.data.text,
      "Clicked at (10, 20)\nThe link opens in a new tab, which was opened in the background: t2 (https://docs.example.test/page). Use browser_switch_tab to work in it.",
    );
    assert.deepEqual(fake.callsTo("Target.createTarget").map((c) => c.params), [{ url: "about:blank", openerId: "t1", background: true }]);
    assert.equal(fake.ownership.has("t2"), true);
    const nav = fake.callsTo("Page.navigate")[0];
    assert.deepEqual(nav?.params, { url: LINK.url, referrer: LINK.referrer });
    assert.equal(nav.sessionId, "s2", "the new tab is navigated, not the one that was clicked");
    assert.deepEqual(fake.callsTo("Target.detachFromTarget").map((c) => c.params), [{ sessionId: "s2" }], "the borrowed session is released");
    assert.equal(fake.callsTo("Target.activateTarget").length + fake.callsTo("Page.bringToFront").length, 0);
    assert.equal(fake.client.current()?.targetId, "t1", "the agent stays on the tab it clicked in");
  });

  test("a link that sends no referrer is navigated without one", async () => {
    const fake = await createFakeClient({
      canned: {
        "Accessibility.getFullAXTree": EMPTY_TREE, "Runtime.evaluate": GUARD, "Runtime.callFunctionOn": taken({ url: LINK.url, referrer: "" }),
        "Target.createTarget": ok({ targetId: "t2" }), "Target.attachToTarget": [ok({ sessionId: "s1" }), ok({ sessionId: "s2" })], "Page.navigate": ok({ frameId: "f1" }),
      },
    });
    await underNeverActivate(() => clickTool.handler({ x: 10, y: 20 }, handlerContext(fake.client)));
    assert.deepEqual(fake.callsTo("Page.navigate")[0]?.params, { url: LINK.url });
  });

  test("a background tab that cannot be opened is reported with the link, and the click still succeeds", async () => {
    const fake = await createFakeClient({
      canned: {
        "Accessibility.getFullAXTree": EMPTY_TREE, "Runtime.evaluate": GUARD, "Runtime.callFunctionOn": taken(LINK),
        "Target.createTarget": err(cdpError("remote_error", "no window")),
      },
    });
    const r = await underNeverActivate(() => clickTool.handler({ x: 10, y: 20 }, handlerContext(fake.client)));
    assert.equal(r.success, true);
    assert.match(r.data.text, /^Clicked at \(10, 20\)\n⚠ The link asks for a new tab \(https:\/\/docs\.example\.test\/page\), but opening it in the background failed: no window\. Open it with browser_new_tab\.$/);
  });

  test("a guard that cannot be armed or read leaves the click as it was", async () => {
    const unarmed = await createFakeClient({
      canned: { "Accessibility.getFullAXTree": EMPTY_TREE, "Runtime.evaluate": err(cdpError("remote_error", "no context")) },
    });
    const a = await underNeverActivate(() => clickTool.handler({ x: 10, y: 20 }, handlerContext(unarmed.client)));
    assert.equal(a.success, true);
    assert.equal(a.data.text, "Clicked at (10, 20)");
    assert.equal(unarmed.callsTo("Runtime.callFunctionOn").length, 0);
    assert.equal(unarmed.callsTo("Input.dispatchMouseEvent").length, 3);

    // The click navigated the page away, taking the guard with it.
    const gone = await createFakeClient({
      canned: { "Accessibility.getFullAXTree": EMPTY_TREE, "Runtime.evaluate": GUARD, "Runtime.callFunctionOn": err(cdpError("remote_error", "Cannot find context")) },
    });
    const b = await underNeverActivate(() => clickTool.handler({ x: 10, y: 20 }, handlerContext(gone.client)));
    assert.equal(b.success, true);
    assert.equal(b.data.text, "Clicked at (10, 20)");
    assert.equal(gone.callsTo("Target.createTarget").length, 0);
  });

  test("a right click or a double click is not watched", async () => {
    for (const args of [{ x: 1, y: 2, button: "right" as const }, { x: 1, y: 2, count: 2 }]) {
      const fake = await createFakeClient({ canned: { "Accessibility.getFullAXTree": EMPTY_TREE } });
      const r = await underNeverActivate(() => clickTool.handler(args, handlerContext(fake.client)));
      assert.equal(r.success, true);
      assert.equal(fake.callsTo("Runtime.evaluate").length, 0);
    }
  });

  test("a failed press still disarms the guard", async () => {
    const fake = await createFakeClient({
      canned: {
        "Runtime.evaluate": GUARD, "Runtime.callFunctionOn": taken(null),
        "Input.dispatchMouseEvent": [ok({}), { success: false, error: { kind: "remote_error", message: "no target" } }],
      },
    });
    const r = await underNeverActivate(() => clickTool.handler({ x: 1, y: 2 }, handlerContext(fake.client)));
    assert.equal(r.success, false);
    assert.equal(fake.callsTo("Runtime.callFunctionOn").length, 1);
    assert.equal(fake.callsTo("Runtime.releaseObject").length, 1);
  });
});
