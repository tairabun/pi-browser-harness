// Live check on macOS, against the browser the harness is set up for and with background mode on
// (always the case with a shared Brave window): a screenshot, a scroll, a click and a drag on a tab
// that sits behind another one all take effect, and none of them selects that tab or makes the
// browser the frontmost application. Nor does a tab the page opens itself: a target=_blank link is
// opened in the background, and after window.open, which Chrome always opens in front, the tab is
// deselected again and the application that was in front is brought back within a moment.
//
// It drives the real extension through its registered tools, the way pi does, and opens a few tabs
// of its own which it closes again.
//
//   node --conditions=import --import tsx test/manual/background-focus-test.ts
//
// The frontmost application can only be judged while something other than the browser is in front
// and the keyboard and pointer are left alone, so focus another application and take your hands off
// while this runs. It waits up to BH_FOCUS_WAIT_MS (default
// 20000) for that before sending any pointer input.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import { createExtension } from "../../src/index";
import { type BrowserClient, createBrowserClient } from "../../src/client";
import { neverActivate } from "../../src/util/activation";
import { fakeCtx, fakePi } from "../helpers/fake-pi";

let passed = 0;
let failed = 0;
const check = (cond: boolean, label: string): void => {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}`); }
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const BROWSER = /Brave|Chrome|Chromium|Edge|Vivaldi|Opera|Arc/;
const frontApp = (): string => {
  const out = execFileSync("/bin/sh", ["-c", "lsappinfo info -only name $(lsappinfo front)"]).toString();
  return /"LSDisplayName"="(.*)"/.exec(out)?.[1] ?? "unknown";
};

// Seconds since the last key press or pointer movement. An application that changes while the user is at the
// keyboard may have been changed by the user, so such a call is not held against the harness.
const idleSeconds = (): number => {
  const out = execFileSync("/usr/sbin/ioreg", ["-c", "IOHIDSystem"], { maxBuffer: 64 * 1024 * 1024 }).toString();
  const ns = /"HIDIdleTime" = (\d+)/.exec(out)?.[1];
  return ns === undefined ? 0 : Number(ns) / 1e9;
};

const PAGE = `data:text/html,${encodeURIComponent(`<title>background focus test</title>
<body style="margin:0">
<button id="b" style="position:fixed;left:0;top:0;width:200px;height:80px">press</button>
<div id="src" draggable="true" style="position:fixed;left:300px;top:0;width:100px;height:80px;background:tomato"></div>
<div id="dst" style="position:fixed;left:500px;top:0;width:200px;height:80px;background:teal"></div>
<a id="blank" href="https://example.com/?blank" target="_blank" style="position:fixed;left:0;top:100px;width:160px;height:80px;background:gold">new tab</a>
<button id="open" onclick="window.open('https://example.com/?opened')" style="position:fixed;left:220px;top:100px;width:160px;height:80px">window.open</button>
<div style="height:6000px"></div>
<script>
  window.seen = { clicks: 0, drops: 0, shown: [] };
  document.getElementById("b").addEventListener("click", (e) => { if (e.isTrusted) seen.clicks++; });
  const dst = document.getElementById("dst");
  dst.addEventListener("dragover", (e) => e.preventDefault());
  dst.addEventListener("drop", (e) => { e.preventDefault(); seen.drops++; });
</script>`)}`;

const main = async (): Promise<void> => {
  if (process.platform !== "darwin") {
    console.error("This check reads the frontmost application with lsappinfo and only runs on macOS.");
    process.exit(2);
  }

  let client: BrowserClient | undefined;
  const pi = fakePi();
  createExtension({
    createClient: (opts) => {
      client = createBrowserClient(opts);
      return client;
    },
  })(pi.pi);
  const { ctx } = fakeCtx({ sessionId: `background-focus-test-${randomUUID()}`, hasUI: false });
  await pi.emit("session_start", { type: "session_start" }, ctx);

  const run = async (name: string, args: Record<string, unknown>): Promise<string> => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- tools take their own argument shapes
    const result = await pi.tool(name).execute("id", args as never, undefined, undefined, ctx as ExtensionContext);
    const first = result.content[0];
    return first?.type === "text" ? first.text : `<${first?.type ?? "empty"}>`;
  };
  const page = async <T>(expression: string): Promise<T> => {
    if (!client) throw new Error("no client");
    const r = await client.evaluateJs(expression);
    if (!r.success) throw new Error(r.error.message);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the caller names what its expression yields
    return r.data as T;
  };

  try {
    console.log("Connecting…");
    console.log(`  ${(await run("browser_setup", {})).split("\n").join("\n  ")}`);
    if (!neverActivate()) {
      console.error("Background mode is off. Turn it on with /browser-background on (or use a shared Brave window) and run this again.");
      process.exit(2);
    }

    // Two tabs, so the second is behind another one whichever window the harness is using.
    await run("browser_navigate", { url: "about:blank", groupTitle: "Background focus test" });
    await run("browser_new_tab", { url: PAGE });
    await page("new Promise((r) => (document.readyState === 'complete' ? r(1) : addEventListener('load', () => r(1))))");

    console.log("\nBefore any pointer input");
    check((await page<string>("document.visibilityState")) === "hidden", "the test tab is behind another tab (hidden)");

    const patience = Number(process.env["BH_FOCUS_WAIT_MS"] ?? 20_000);
    let waited = 0;
    while (BROWSER.test(frontApp()) && waited < patience) {
      if (waited === 0) console.log(`  … the browser is frontmost; waiting up to ${Math.round(patience / 1000)}s for another application to be focused`);
      await sleep(250);
      waited += 250;
    }

    const stole: string[] = [];
    let judged = 0;
    let calls = 0;
    const quietly = async (label: string, name: string, args: Record<string, unknown>): Promise<string> => {
      calls++;
      const before = frontApp();
      const started = Date.now();
      const text = await run(name, args);
      await sleep(300);
      const after = frontApp();
      const userActive = idleSeconds() < (Date.now() - started) / 1000 + 0.5;
      let note = "";
      if (BROWSER.test(before)) note = "  (browser already in front: not judged)";
      else if (BROWSER.test(after) && userActive) note = "  (you were at the keyboard or pointer: not judged)";
      else {
        judged++;
        if (BROWSER.test(after)) stole.push(`${label}: ${before} → ${after}`);
      }
      console.log(`  · ${label}: frontmost ${before} → ${after}${note}`);
      return text;
    };

    console.log("\nTools that need the tab painted");
    const shot = await quietly("screenshot", "browser_screenshot", {});
    const path = /(\/\S+\.(?:png|jpe?g))/.exec(shot)?.[1];
    check(path !== undefined && statSync(path).size > 0, "browser_screenshot captured the hidden tab");

    await quietly("scroll", "browser_scroll", { x: 400, y: 400, deltaY: 300 });
    await sleep(300);
    check((await page<number>("scrollY")) === 300, "browser_scroll scrolled it by 300px");

    await quietly("click", "browser_click", { x: 100, y: 40 });
    check((await page<number>("seen.clicks")) === 1, "browser_click landed as one trusted click");

    await quietly("drag", "browser_drag_and_drop", { startX: 350, startY: 40, endX: 600, endY: 40, dataTransfer: { "text/plain": "x" } });
    check((await page<number>("seen.drops")) === 1, "browser_drag_and_drop dropped on the target");

    console.log("\nTabs the page opens itself");
    const tabIds = async (): Promise<string[]> => [...(await run("browser_list_tabs", {})).matchAll(/\] ([0-9A-F]{32})/g)].map((m) => m[1] ?? "");
    const testTab = client?.current()?.targetId ?? "";
    const before = await tabIds();
    const linked = await quietly("click on a target=_blank link", "browser_click", { x: 80, y: 140 });
    check(/opened in the background: [0-9A-F]{32} \(https:\/\/example\.com\/\?blank\)/.test(linked), "the link was opened in a background tab, and the click result says which");
    const afterLink = await tabIds();
    check(afterLink.length === before.length + 1, "exactly one tab was added for it");

    await quietly("click on a window.open button", "browser_click", { x: 300, y: 140 });
    await sleep(700);
    const popup = (await tabIds()).find((id) => !afterLink.includes(id));
    check(popup !== undefined, "the tab window.open made is owned by the session");
    if (popup !== undefined) {
      // That tab was never given focus emulation, so what it reports is what its window shows.
      await run("browser_switch_tab", { targetId: popup });
      check((await page<string>("document.visibilityState")) === "hidden", "it does not stay the selected tab");
      await run("browser_switch_tab", { targetId: testTab });
    }

    console.log("\nFocus");
    if (judged === 0) console.log("  ! no call could be judged for the frontmost application (the browser was in front, or you were using the machine); only tab selection was");
    else check(stole.length === 0, `the browser was not the frontmost application after any call (${judged} of ${calls} calls judged)${stole.length > 0 ? `: ${stole.join("; ")}` : ""}`);

    // Focus emulation makes the page report itself visible; with it off again the page reports what the window shows.
    if (!client) throw new Error("no client");
    const sessionId = client.current()?.sessionId;
    await client.transport().request("Emulation.setFocusEmulationEnabled", { enabled: false }, { sessionId: sessionId ?? null });
    await sleep(200);
    check((await page<string>("document.visibilityState")) === "hidden", "the test tab was never selected in its window");
  } finally {
    await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
