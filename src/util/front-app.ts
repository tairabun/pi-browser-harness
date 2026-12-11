// macOS, background mode. A page can open a tab or a window itself (window.open, a link the click guard does not
// cover). Chrome then raises its own window and becomes the frontmost application, taking the keyboard from whatever
// the user was doing, and no CDP call prevents that. The harness cannot stop it, so it puts things back: it notes
// which application is in front before a tool sends input, and when a tab opened by one of its pages appears and the
// browser has come forward in the meantime, it brings the noted application forward again.
//
// Nothing here runs unless a probe has been installed (the extension installs the system one on macOS), so tools
// driven directly, as tests do, never spawn anything.
import { execFile } from "node:child_process";
import { neverActivate } from "./activation";

export type FrontAppProbe = {
  // An opaque identifier of the frontmost application, undefined when it cannot be read.
  readonly front: () => Promise<string | undefined>;
  readonly bundleId: (app: string) => Promise<string | undefined>;
  readonly activate: (bundleId: string) => Promise<void>;
};

const PROBE_TIMEOUT_MS = 1_500;
// A page opens its tab within moments of the input that made it. A note older than this, counted from the end of the
// tool call it was taken for, says nothing about what the user is doing now: they may have gone to the browser
// themselves, and a tab opened by their own click there must not send them away again.
const NOTE_LIFETIME_MS = 3_000;
const BROWSER_BUNDLE = /brave|chrome|chromium|edgemac|vivaldi|opera|thebrowser/i;

const run = (file: string, args: ReadonlyArray<string>): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile(file, [...args], { timeout: PROBE_TIMEOUT_MS }, (error, stdout) => { resolve(error ? undefined : stdout); });
  });

// lsappinfo and open need no permission from the user; AppleScript would ask for one.
export const systemFrontAppProbe = (platform: NodeJS.Platform = process.platform): FrontAppProbe | undefined =>
  platform !== "darwin" ? undefined : {
    front: async () => {
      const asn = (await run("/usr/bin/lsappinfo", ["front"]))?.trim();
      return asn?.startsWith("ASN:") === true ? asn : undefined;
    },
    bundleId: async (app) => {
      const out = await run("/usr/bin/lsappinfo", ["info", "-only", "bundleid", app]);
      return out === undefined ? undefined : /="([^"]+)"/.exec(out)?.[1];
    },
    activate: async (bundleId) => {
      await run("/usr/bin/open", ["-b", bundleId]);
    },
  };

let probe: FrontAppProbe | undefined;
let noted: { readonly app: string; readonly at: number } | undefined;

export const setFrontAppProbe = (p: FrontAppProbe | undefined): void => {
  probe = p;
  noted = undefined;
};

// Called before a tool that sends input runs.
export const noteFrontApp = async (now: () => number = Date.now): Promise<void> => {
  if (probe === undefined || !neverActivate()) return;
  const app = await probe.front();
  noted = app === undefined ? undefined : { app, at: now() };
};

// Chrome reports the new tab a few milliseconds before its window has come forward, so the frontmost application is
// watched for this long before concluding that it did not.
const SETTLE_MS = 600;
const SETTLE_POLL_MS = 30;

let restoring: Promise<boolean> | undefined;

const restore = async (p: FrontAppProbe, before: string, now: () => number, sleep: (ms: number) => Promise<void>): Promise<boolean> => {
  const deadline = now() + SETTLE_MS;
  for (;;) {
    const current = await p.front();
    if (current !== undefined && current !== before) {
      // Only the browser coming forward is undone; if the user moved to some other application, that was the user.
      const [currentBundle, previousBundle] = await Promise.all([p.bundleId(current), p.bundleId(before)]);
      if (currentBundle === undefined || previousBundle === undefined || !BROWSER_BUNDLE.test(currentBundle)) return false;
      await p.activate(previousBundle);
      return true;
    }
    if (now() >= deadline) return false;
    await sleep(SETTLE_POLL_MS);
  }
};

// Called when that tool has finished: the note stays good for a moment longer, for a page that opens its tab late.
export const keepFrontAppNote = (now: () => number = Date.now): void => {
  if (noted !== undefined) noted = { app: noted.app, at: now() };
};

// Called when a page the harness drives has opened a tab or a window. Resolves true when it brought an application
// back. Several tabs opened at once share one pass.
export const restoreFrontApp = (
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<boolean> => {
  const p = probe;
  const before = noted;
  if (p === undefined || !neverActivate() || before === undefined || now() - before.at > NOTE_LIFETIME_MS) return Promise.resolve(false);
  restoring ??= restore(p, before.app, now, sleep).catch(() => false).finally(() => { restoring = undefined; });
  return restoring;
};
