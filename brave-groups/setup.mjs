import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") throw new Error("The Brave group bridge currently supports macOS only.");
const dir = join(homedir(), ".pi", "agent", "browser-groups");
const enabled = join(dir, "enabled");
const manifests = join(homedir(), "Library", "Application Support", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts");
const hostName = "org.pi.browser_groups";
const here = fileURLToPath(new URL(".", import.meta.url));
const executable = join(dir, "native-host");
const hostManifest = join(manifests, `${hostName}.json`);
const command = process.argv[2];
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

if (command === "install") {
  const { key } = JSON.parse(readFileSync(join(here, "manifest.json"), "utf8"));
  const hex = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32);
  const id = [...hex].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");
  mkdirSync(dir, { mode: 0o700, recursive: true });
  chmodSync(dir, 0o700);
  mkdirSync(manifests, { recursive: true });
  writeFileSync(executable, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(here, "native-host.cjs"))}\n`, { mode: 0o700 });
  writeFileSync(hostManifest, `${JSON.stringify({
    name: hostName, description: "Pi Browser Groups native bridge", path: executable,
    type: "stdio", allowed_origins: [`chrome-extension://${id}/`],
  }, null, 2)}\n`, { mode: 0o600 });
  console.log(`Load unpacked in brave://extensions: ${here}\nExtension ID: ${id}\nClick its toolbar icon in your chosen Brave window, then run this script with enable.`);
} else if (command === "enable") {
  const socketPath = join(dir, "bridge.sock");
  const pairingError = "The bridge is not running. Click the Pi Browser Groups toolbar icon in Brave first.";
  if (!statSync(socketPath, { throwIfNoEntry: false })?.isSocket()) throw new Error(pairingError);
  await new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => { socket.destroy(); resolve(); });
    socket.once("error", () => reject(new Error(pairingError)));
    socket.setTimeout(1_000, () => { socket.destroy(); reject(new Error(pairingError)); });
  });
  writeFileSync(enabled, "", { mode: 0o600 });
  console.log("Shared tab groups enabled. Restart Pi (or /reload), then run /browser-setup.");
} else if (command === "disable" || command === "uninstall") {
  rmSync(enabled, { force: true });
  if (command === "uninstall") {
    rmSync(hostManifest, { force: true });
    rmSync(executable, { force: true });
    console.log("Remove Pi Browser Groups from brave://extensions to disconnect the browser bridge.");
  }
  console.log("Dedicated windows restored after restarting Pi.");
} else {
  console.error("Usage: node brave-groups/setup.mjs <install|enable|disable|uninstall>");
  process.exitCode = 1;
}
