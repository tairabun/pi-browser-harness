import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CdpSession } from "./session";
import { type CdpError, cdpError } from "./errors";
import { type Result, err, ok } from "../util/result";
import { isRecord } from "../util/guards";
import { sleep } from "../util/sleep";

const dir = join(homedir(), ".pi", "agent", "browser-groups");
export const tabGroupsEnabled = (): boolean => existsSync(join(dir, "enabled"));

export type GroupTabProvider = (session: CdpSession, group: string, title?: string) => Promise<Result<string, CdpError>>;
export type GroupRequest =
  | { op: "open"; group: string; token: string; title?: string }
  | { op: "cancel"; token: string }
  | { op: "rename"; group: string; title: string }
  | { op: "notices"; group: string };
// What the extension answers. `open` reports where it put the tab; `notices` returns the session's notices.
export type GroupReply = {
  readonly windowId?: number;
  readonly groupId?: number;
  readonly tabId?: number;
  readonly notices?: ReadonlyArray<string>;
};
export type GroupBridge = (request: GroupRequest) => Promise<GroupReply>;

export const groupTitle = (title: string): string =>
  Array.from(title.replace(/[\p{C}\s]+/gu, " ").trim()).slice(0, 48).join("").trim();
const help = "Open your chosen normal Brave window and click the Pi Browser Groups toolbar icon. See README → Shared Brave window.";
const outdated = "The Pi Browser Groups extension did not report where it put the tab, so it is older than this Pi. Reload it in brave://extensions (Developer mode → reload), then retry.";

const integer = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : undefined);

const parseReply = (reply: Record<string, unknown>): GroupReply => {
  const windowId = integer(reply["windowId"]);
  const groupId = integer(reply["groupId"]);
  const tabId = integer(reply["tabId"]);
  const notices = reply["notices"];
  return {
    ...(windowId !== undefined ? { windowId } : {}),
    ...(groupId !== undefined ? { groupId } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
    ...(Array.isArray(notices) ? { notices: notices.filter((n): n is string => typeof n === "string") } : {}),
  };
};

const send: GroupBridge = (request) => new Promise((resolve, reject) => {
  const socket = createConnection(join(dir, "bridge.sock"));
  let buffer = "";
  const fail = (error: Error): void => { socket.destroy(); reject(error); };
  socket.setTimeout(5_000, () => { fail(new Error("The Brave tab group bridge did not respond.")); });
  socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
  socket.once("error", fail);
  socket.once("close", () => { reject(new Error("The Brave tab group bridge disconnected.")); });
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 4096) {
      fail(new Error("Invalid response from the Brave tab group bridge."));
      return;
    }
    const end = buffer.indexOf("\n");
    if (end === -1) return;
    try {
      const reply: unknown = JSON.parse(buffer.slice(0, end));
      if (isRecord(reply) && reply["ok"] === true) {
        resolve(parseReply(reply));
        socket.destroy();
      } else {
        fail(new Error(isRecord(reply) && typeof reply["error"] === "string" ? reply["error"] : "Invalid response from the Brave tab group bridge."));
      }
    } catch {
      fail(new Error("Invalid response from the Brave tab group bridge."));
    }
  });
});

const bridgeError = (e: unknown): CdpError => cdpError("discovery_failed", `${e instanceof Error ? e.message : String(e)} ${help}`);

export const renameTabGroup = async (group: string, title: string, request: GroupBridge = send): Promise<Result<void, CdpError>> => {
  try {
    await request({ op: "rename", group, title: groupTitle(title) || "Browser" });
    return ok(undefined);
  } catch (e) {
    return err(bridgeError(e));
  }
};

// What the extension had to do about tabs that pages in this session opened outside its group (a closed pop-up
// window, say), since the last time it was asked. Each notice is handed out once.
export const takeGroupNotices = async (group: string, request: GroupBridge = send): Promise<Result<ReadonlyArray<string>, CdpError>> => {
  try {
    return ok((await request({ op: "notices", group })).notices ?? []);
  } catch (e) {
    return err(bridgeError(e));
  }
};

// The nonce is the sole link between the tab created by the extension and the CDP target.
// Never use a window's other tabs (even those in the same named group) as a fallback.
// The tab is adopted only when Chrome puts it in the window the extension reports having grouped it in; anything
// else is closed, so a session never holds a tab outside its group.
export const createGroupTabProvider = (request: GroupBridge = send): GroupTabProvider => async (session, group, title) => {
  const token = randomUUID();
  let claimed = false;
  let found: string | undefined;
  try {
    const placed = await request({ op: "open", group, token, ...(title ? { title: groupTitle(title) } : {}) });
    if (placed.windowId === undefined) return err(cdpError("invalid_response", outdated));
    const deadline = Date.now() + 2_000;
    do {
      const targets = await session.callBrowser("Target.getTargets", {}, { timeoutMs: 1_000 });
      if (!targets.success) return targets;
      const matching = targets.data.targetInfos.filter((target) => target.type === "page" && target.url === `about:blank#pi-group-${token}`);
      if (matching.length > 1) return err(cdpError("invalid_response", "Multiple Brave targets matched the new tab; none was adopted."));
      found = matching[0]?.targetId;
      if (found === undefined) await sleep(50);
    } while (found === undefined && Date.now() < deadline);
    if (found === undefined) {
      return err(cdpError("discovery_failed", `CDP did not see the new grouped tab. Check that Pi is connected to this installation of Brave. ${help}`));
    }
    const window = await session.windowId(found);
    if (!window.success) return window;
    if (window.data !== placed.windowId) {
      await session.callBrowser("Target.closeTarget", { targetId: found });
      return err(cdpError("invalid_response", `The new tab is in Brave window ${String(window.data)}, not in window ${String(placed.windowId)} where this session's tab group is, so it was closed and not used.`));
    }
    claimed = true;
    return ok(found);
  } catch (e) {
    return err(bridgeError(e));
  } finally {
    if (!claimed) void request({ op: "cancel", token }).catch(() => { /* best effort */ });
  }
};
