import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CdpSession } from "./session";
import { type CdpError, cdpError } from "./errors";
import { type Result, err, ok } from "../util/result";
import { sleep } from "../util/sleep";

const dir = join(homedir(), ".pi", "agent", "browser-groups");
export const tabGroupsEnabled = (): boolean => existsSync(join(dir, "enabled"));

export type GroupTabProvider = (session: CdpSession, group: string, title?: string) => Promise<Result<string, CdpError>>;
type Request = { op: "open"; group: string; token: string; title?: string } | { op: "cancel"; token: string } | { op: "rename"; group: string; title: string };
export const groupTitle = (title: string): string =>
  Array.from(title.replace(/[\p{C}\s]+/gu, " ").trim()).slice(0, 48).join("").trim();
const help = "Open your chosen normal Brave window and click the Pi Browser Groups toolbar icon. See README → Shared Brave window.";

const send = (request: Request): Promise<void> => new Promise((resolve, reject) => {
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
      if (reply && typeof reply === "object" && "ok" in reply && reply.ok === true) {
        resolve();
        socket.destroy();
      } else {
        fail(new Error(reply && typeof reply === "object" && "error" in reply && typeof reply.error === "string"
          ? reply.error : "Invalid response from the Brave tab group bridge."));
      }
    } catch {
      fail(new Error("Invalid response from the Brave tab group bridge."));
    }
  });
});

// The nonce is the sole link between the tab created by the extension and the CDP target.
// Never use a window's other tabs (even those in the same named group) as a fallback.
export const renameTabGroup = async (group: string, title: string): Promise<Result<void, CdpError>> => {
  try {
    await send({ op: "rename", group, title: groupTitle(title) || "Browser" });
    return ok(undefined);
  } catch (e) {
    return err(cdpError("discovery_failed", `${e instanceof Error ? e.message : String(e)} ${help}`));
  }
};

export const createGroupTabProvider = (request: typeof send = send): GroupTabProvider => async (session, group, title) => {
  const token = randomUUID();
  let claimed = false;
  try {
    await request({ op: "open", group, token, ...(title ? { title: groupTitle(title) } : {}) });
    const deadline = Date.now() + 2_000;
    do {
      const targets = await session.callBrowser("Target.getTargets", {}, { timeoutMs: 1_000 });
      if (!targets.success) return targets;
      const matching = targets.data.targetInfos.filter((target) => target.type === "page" && target.url === `about:blank#pi-group-${token}`);
      if (matching.length === 1 && matching[0]) {
        claimed = true;
        return ok(matching[0].targetId);
      }
      if (matching.length > 1) return err(cdpError("invalid_response", "Multiple Brave targets matched the new tab; none was adopted."));
      await sleep(50);
    } while (Date.now() < deadline);
    return err(cdpError("discovery_failed", `CDP did not see the new grouped tab. Check that Pi is connected to this installation of Brave. ${help}`));
  } catch (e) {
    return err(cdpError("discovery_failed", `${e instanceof Error ? e.message : String(e)} ${help}`));
  } finally {
    if (!claimed) void request({ op: "cancel", token }).catch(() => { /* best effort */ });
  }
};
