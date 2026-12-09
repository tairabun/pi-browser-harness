import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const { origin, port, token } = JSON.parse(readFileSync(new URL("./bridge-config.json", import.meta.url), "utf8"));
const key = Buffer.from(`token-${token}`);
const server = createServer((_request, response) => response.writeHead(404).end());
const ws = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false, handleProtocols: () => "pi-browser-groups" });
let busy = false;
server.on("upgrade", (request, socket, head) => {
  const protocols = (request.headers["sec-websocket-protocol"] ?? "").split(",").map((x) => x.trim());
  const supplied = Buffer.from(protocols[1] ?? "");
  if (busy || request.url !== "/pi-browser-groups" || request.headers.origin !== origin ||
      protocols[0] !== "pi-browser-groups" || supplied.length !== key.length || !timingSafeEqual(supplied, key)) {
    socket.destroy();
    return;
  }
  ws.handleUpgrade(request, socket, head, (client) => {
    busy = true;
    const host = spawn(process.execPath, [fileURLToPath(new URL("./native-host.cjs", import.meta.url))], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const disconnect = () => {
      if (client.readyState === WebSocket.OPEN) client.close();
    };
    host.once("error", disconnect);
    host.once("close", () => { busy = false; disconnect(); });
    host.stdin.on("error", disconnect);
    client.on("error", () => client.terminate());
    client.once("close", () => { host.stdin.end(); });
    client.on("message", (message) => {
      if (message.toString() === "ping") { client.send("pong"); return; }
      const header = Buffer.alloc(4);
      header.writeUInt32LE(message.length);
      host.stdin.write(Buffer.concat([header, message]));
    });
    let output = Buffer.alloc(0);
    host.stdout.on("data", (chunk) => {
      output = Buffer.concat([output, chunk]);
      while (output.length >= 4) {
        const length = output.readUInt32LE();
        if (length > 4096) { client.terminate(); return; }
        if (output.length < length + 4) return;
        if (client.readyState === WebSocket.OPEN) client.send(output.subarray(4, length + 4).toString());
        output = output.subarray(length + 4);
      }
    });
  });
});
// Never listen on a LAN interface, even when IPv6 is enabled.
server.listen(port, "127.0.0.1");
