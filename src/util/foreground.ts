import type { BrowserClient } from "../client";
import type { CdpError } from "../cdp/errors";
import { type Result, ok } from "./result";
import { neverActivate } from "./activation";

// A tool declares that it needs the tab painted, measured against Chrome rather than assumed:
//   "rendered"  its trusted pointer input only lands on a tab Chrome is painting. On a hidden tab a
//               mouse move or wheel never answers, and a scroll gesture reports success having scrolled nothing.
//   "raises"    it presses a mouse button, which also needs a painted tab. On Linux (X11) Chrome raises
//               its window itself when the press arrives; on macOS a press on a hidden tab did not.
// A tool that declares neither works on a background tab: script, the accessibility tree, navigation
// and key events all do.
export type ToolForeground = "rendered" | "raises";

const VISIBILITY_PROBE_MS = 2_000;

// undefined when the page did not say (a dialog is open, the tab is gone).
export const tabIsHidden = async (client: BrowserClient): Promise<boolean | undefined> => {
  const r = await client.evaluateJs("document.visibilityState", undefined, { timeoutMs: VISIBILITY_PROBE_MS });
  if (!r.success || typeof r.data !== "string") return undefined;
  return r.data === "hidden";
};

// Background mode never changes what a tool does, only whether the browser comes forward for it.
// With the mode off a switched-to tab is already the one on screen. With it on a tab may be hidden,
// so anything that needs it painted makes it paint where it is. A tab that is already visible is
// left alone, and one that cannot say is treated as hidden.
//
// Focus emulation is what makes a hidden tab paint: Chrome counts the session as a viewer of the
// tab, so the page reports itself visible and focused, a capture returns and trusted pointer input
// lands, while the tab its window shows and the frontmost application stay as they are. It lasts as
// long as the tab's session, so a re-attached tab reports hidden again and is asked again.
// Page.bringToFront selects the tab in its window and raises the browser over whatever the user is
// doing, so it is only the fallback for a browser that refuses the command or whose tab still
// reports hidden after it. Measured on Brave 1.101 (Chromium 159) on macOS 26.
export const showTabIfHidden = async (client: BrowserClient): Promise<Result<void, CdpError>> => {
  if (!neverActivate()) return ok(undefined);
  const hidden = await tabIsHidden(client);
  if (hidden === false) return ok(undefined);
  const emulated = await client.session().call("Emulation.setFocusEmulationEnabled", { enabled: true });
  if (emulated.success) {
    // A tab that could not say before (a dialog is open) cannot confirm now either; the browser took the command.
    if (hidden === undefined || (await tabIsHidden(client)) !== true) return ok(undefined);
  }
  const front = await client.session().call("Page.bringToFront", {});
  return front.success ? ok(undefined) : front;
};
