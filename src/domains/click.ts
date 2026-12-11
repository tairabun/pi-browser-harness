import { Type } from "typebox";
import { Text } from "@mariozechner/pi-tui";
import type { BrowserClient } from "../client";
import { Coords, MouseButton } from "../schemas/common";
import { type Result, ok } from "../util/result";
import { neverActivate } from "../util/activation";
import { debugClicksEnabled } from "../util/debug";
import { isRecord } from "../util/guards";
import { defineBrowserTool, type ToolErr } from "../util/tool";
import { borrowSession, openHarnessTab } from "../cdp/target-factory";
import { cdpCall, cdpCallOnTarget } from "./cdp-call";
import { armNewTabLinkGuard, takeNewTabLink } from "./page/click.page";
import { elementFunctionSource, pageCallExpression } from "./page/inject";
import { captureWithCrosshair } from "./screenshot-capture";
import { interactiveDiff } from "./ref-resolve";
import { resolveTarget } from "./target";

const ClickArgs = Type.Object({
  ref: Type.Optional(
    Type.String({
      description:
        "Stable element ref from browser_snapshot (e.g. 'e12'). PREFERRED over x/y — survives re-renders. When set, x/y are ignored.",
    }),
  ),
  x: Type.Optional(Coords.properties.x),
  y: Type.Optional(Coords.properties.y),
  button: Type.Optional(MouseButton),
  count: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 3,
      default: 1,
      description: "Number of clicks (1 = single, 2 = double). Default: 1",
    }),
  ),
});

const dispatchClick = async (
  client: BrowserClient,
  x: number,
  y: number,
  button: "left" | "right" | "middle",
  count: number,
): Promise<Result<void, ToolErr>> => {
  // Some focus/hover handlers and React synthetic events only fire when a mousemove precedes the press, so without it a click lands without focusing.
  const moved = await cdpCall(client, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  if (!moved.success) return moved;
  const pressed = await cdpCall(client, "Input.dispatchMouseEvent", {
    type: "mousePressed", x, y, button, clickCount: count,
  });
  if (!pressed.success) return pressed;
  const released = await cdpCall(client, "Input.dispatchMouseEvent", {
    type: "mouseReleased", x, y, button, clickCount: count,
  });
  if (!released.success) return released;
  return ok(undefined);
};

const ARM_GUARD_EXPR = pageCallExpression(armNewTabLinkGuard);
const TAKE_LINK_FN = elementFunctionSource(takeNewTabLink);

type NewTabLink = { readonly url: string; readonly referrer: string };

const isNewTabLink = (v: unknown): v is NewTabLink => isRecord(v) && typeof v["url"] === "string" && typeof v["referrer"] === "string";

// Background mode only: a plain left click is watched for a link that asks for a new tab. Chrome would open that tab
// selected and raise its window (see armNewTabLinkGuard), so the link is stopped in the page and opened here in a
// background tab of the harness instead. Best effort throughout: a guard that cannot be armed or read (the click
// navigated the page away) leaves the click exactly as it would have been.
const armLinkGuard = async (client: BrowserClient): Promise<string | undefined> => {
  const armed = await cdpCall(client, "Runtime.evaluate", { expression: ARM_GUARD_EXPR });
  return armed.success && armed.data.exceptionDetails === undefined ? armed.data.result.objectId : undefined;
};

const takeGuardedLink = async (client: BrowserClient, guardId: string): Promise<NewTabLink | undefined> => {
  const taken = await cdpCall(client, "Runtime.callFunctionOn", { objectId: guardId, functionDeclaration: TAKE_LINK_FN, returnByValue: true });
  await cdpCall(client, "Runtime.releaseObject", { objectId: guardId });
  if (!taken.success || taken.data.exceptionDetails !== undefined) return undefined;
  const v: unknown = taken.data.result.value;
  return isNewTabLink(v) ? v : undefined;
};

// The note for the click result: where the link went, or why it could not be opened.
const openInBackgroundTab = async (client: BrowserClient, link: NewTabLink): Promise<string> => {
  const failed = (why: string): string => `\n⚠ The link asks for a new tab (${link.url}), but opening it in the background failed: ${why}. Open it with browser_new_tab.`;
  const opener = client.current()?.targetId;
  if (opener === undefined) return failed("no current tab");
  const opened = await openHarnessTab(client, opener);
  if (!opened.success) return failed(opened.error.message);
  const borrowed = await borrowSession(client, opened.data);
  if (!borrowed.success) return failed(borrowed.error.message);
  try {
    const nav = await cdpCallOnTarget(client, "Page.navigate", { url: link.url, ...(link.referrer !== "" ? { referrer: link.referrer } : {}) }, borrowed.data.sessionId);
    if (!nav.success) return failed(nav.error.message);
  } finally {
    await borrowed.data.release();
  }
  return `\nThe link opens in a new tab, which was opened in the background: ${opened.data} (${link.url}). Use browser_switch_tab to work in it.`;
};

export const clickTool = defineBrowserTool({
  name: "browser_click",
  label: "Browser Click",
  description:
    "Click an element. PREFERRED: pass `ref` (e.g. 'e12') from browser_snapshot — it scrolls the element into view (inside scrolling lists too), measures it at click time, and warns if something covers it. Fallback: pass viewport CSS-pixel `x`/`y` (refused when outside the viewport; the result names the element that was hit). Compositor-level click works through iframes, shadow DOM, and cross-origin content. After clicking, a compact diff of page changes is appended.",
  promptSnippet: "Click an element by ref (preferred) or pixel coordinates",
  promptGuidelines: [
    "If a click doesn't register, run pi with --browser-debug-clicks (or set BH_DEBUG_CLICKS=1) to get annotated screenshots. For React/Vue components ignoring clicks, try browser_dispatch_key.",
  ],
  parameters: ClickArgs,
  concurrency: "serialized",
  foreground: "raises",
  renderCall: (a) => new Text(`🖱️ Click ${a.ref ? `[${a.ref}]` : `(${a.x}, ${a.y})`}`, 0, 0),
  async handler(args, { client }) {
    const button = args.button ?? "left";
    const count = args.count ?? 1;

    const resolved = await resolveTarget(client, args);
    if (!resolved.success) return resolved;
    const { x, y, label, covered, hit } = resolved.data;
    const target = label
      + (hit !== undefined ? ` on ${hit}` : "")
      + (covered !== undefined ? `\n⚠ The point was covered by ${covered}, so the click went to that element, not [${args.ref ?? ""}]. Close the overlay or scroll, then re-snapshot.` : "");

    const guard = neverActivate() && button === "left" && count === 1 ? await armLinkGuard(client) : undefined;
    const clicked = await dispatchClick(client, x, y, button, count);
    const link = guard !== undefined ? await takeGuardedLink(client, guard) : undefined;
    if (!clicked.success) return clicked;
    const newTab = link !== undefined ? await openInBackgroundTab(client, link) : "";

    const diff = newTab + await interactiveDiff(client);
    if (debugClicksEnabled()) {
      const debug = await captureWithCrosshair(client, { x, y });
      if (debug.success) {
        return ok({
          text: `Clicked at ${target}\n[DEBUG] Overlay screenshot: ${debug.data.path}${diff}`,
          details: { debugScreenshotPath: debug.data.path, x, y, ...(args.ref !== undefined ? { ref: args.ref } : {}) },
        });
      }
    }
    return ok({
      text: `Clicked at ${target}${diff}`,
      details: { x, y, ...(args.ref !== undefined ? { ref: args.ref } : {}) },
    });
  },
});
