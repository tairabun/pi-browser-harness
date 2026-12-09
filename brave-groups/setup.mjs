import { createHash, randomBytes, randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") throw new Error("The Brave group bridge currently supports macOS only.");
const dir = join(homedir(), ".pi", "agent", "browser-groups");
const enabled = join(dir, "enabled");
const here = fileURLToPath(new URL(".", import.meta.url));
const label = "org.pi.browser-groups";
const domain = `gui/${process.getuid()}`;
const agents = join(homedir(), "Library", "LaunchAgents");
const plist = join(agents, `${label}.plist`);
const config = join(here, "bridge-config.json");
const oldManifest = join(homedir(), "Library", "Application Support", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts", "org.pi.browser_groups.json");
const command = process.argv[2];
const xml = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const bootout = () => spawnSync("/bin/launchctl", ["bootout", `${domain}/${label}`], { stdio: "ignore" });

if (command === "install") {
  const { key } = JSON.parse(readFileSync(join(here, "manifest.json"), "utf8"));
  const hex = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32);
  const id = [...hex].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");
  mkdirSync(dir, { mode: 0o700, recursive: true });
  chmodSync(dir, 0o700);
  if (!existsSync(config)) writeFileSync(config, `${JSON.stringify({
    origin: `chrome-extension://${id}`, token: randomBytes(32).toString("hex"), port: randomInt(32000, 49000),
  })}\n`, { mode: 0o600, flag: "wx" });
  mkdirSync(agents, { recursive: true });
  bootout();
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(join(here, "loopback-host.mjs"))}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>\n`);
  const registered = spawnSync("/bin/launchctl", ["bootstrap", domain, plist], { stdio: "inherit" });
  if (registered.status !== 0) throw new Error("Could not register the Pi Browser Groups LaunchAgent.");
  rmSync(oldManifest, { force: true });
  rmSync(join(dir, "native-host"), { force: true });
  console.log(`Load or reload the unpacked extension in brave://extensions: ${here}\nExtension ID: ${id}\nClick its toolbar icon in your chosen Brave window, then run this script with enable.`);
} else if (command === "enable") {
  const socketPath = join(dir, "bridge.sock");
  const pairingError = "The bridge is not connected to Brave. Check the extension badge or click its toolbar icon.";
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
    bootout();
    rmSync(plist, { force: true });
    rmSync(config, { force: true });
    rmSync(oldManifest, { force: true });
    rmSync(join(dir, "native-host"), { force: true });
    console.log("Remove Pi Browser Groups from brave://extensions to disconnect the browser bridge.");
  }
  console.log("Dedicated windows restored after restarting Pi.");
} else {
  console.error("Usage: node brave-groups/setup.mjs <install|enable|disable|uninstall>");
  process.exitCode = 1;
}
