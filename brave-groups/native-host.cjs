// Chromium native-messaging framing on stdio; a private Unix socket on the Pi side.
const { createServer, createConnection } = require("node:net");
const { unlinkSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");
const path = join(homedir(), ".pi", "agent", "browser-groups", "bridge.sock");
const maxFrame = 4096;
const pending = new Map();
const tokenPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
let serial = 0;
let bound = false;
let attemptedRecovery = false;

// Only the fields Pi reads are passed on: where an opened tab was placed, and the notices for a session.
function success(reply) {
  const out = { ok: true };
  for (const field of ["windowId", "groupId", "tabId"]) {
    if (Number.isSafeInteger(reply[field])) out[field] = reply[field];
  }
  if (Array.isArray(reply.notices)) out.notices = reply.notices.filter((n) => typeof n === "string").slice(0, 5).map((n) => n.slice(0, 300));
  return out;
}

function post(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
}

const server = createServer((socket) => {
  let buffer = "";
  let id;
  socket.setEncoding("utf8");
  socket.setTimeout(7_000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk) => {
    if (id !== undefined) return;
    buffer += chunk;
    if (buffer.length > maxFrame) return socket.destroy();
    const end = buffer.indexOf("\n");
    if (end === -1) return;
    try {
      const { op, group, token, title } = JSON.parse(buffer.slice(0, end));
      const validGroup = typeof group === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(group);
      const validToken = typeof token === "string" && tokenPattern.test(token);
      const validTitle = typeof title === "string" && title.length <= 96 && !/\p{C}/u.test(title);
      if (!((op === "cancel" && validToken) || (op === "rename" && validGroup && validTitle) || (op === "notices" && validGroup) ||
          (op === "open" && validToken && validGroup && (title === undefined || validTitle)))) {
        socket.end('{"error":"Invalid browser group request"}\n');
        return;
      }
      id = ++serial;
      pending.set(id, { socket, op, token });
      post({ id, op, group, token, title });
    } catch {
      socket.end('{"error":"Invalid browser group request"}\n');
    }
  });
  socket.on("close", () => {
    const request = pending.get(id);
    pending.delete(id);
    if (request?.op === "open") post({ id: ++serial, op: "cancel", token: request.token });
  });
});

process.umask(0o077);
server.on("listening", () => { bound = true; });
server.on("error", (error) => {
  if (error.code !== "EADDRINUSE" || attemptedRecovery) process.exit(1);
  attemptedRecovery = true;
  const probe = createConnection(path);
  // An active host means another profile already owns the pairing. Do not replace it.
  probe.on("connect", () => process.exit(1));
  probe.on("error", ({ code }) => {
    if (code !== "ECONNREFUSED" && code !== "ENOENT") process.exit(1);
    try { unlinkSync(path); } catch (e) { if (e.code !== "ENOENT") process.exit(1); }
    server.listen(path);
  });
});
server.listen(path);

let input = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  while (input.length >= 4) {
    const length = input.readUInt32LE(0);
    if (length > maxFrame) process.exit(1);
    if (input.length < 4 + length) return;
    try {
      const reply = JSON.parse(input.subarray(4, 4 + length));
      const request = pending.get(reply.id);
      pending.delete(reply.id);
      request?.socket.end(`${JSON.stringify(reply.ok === true ? success(reply) : { error: String(reply.error).slice(0, 2000) })}\n`);
    } catch {
      process.exit(1);
    }
    input = input.subarray(length + 4);
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdout.on("error", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("exit", () => { if (bound) { try { unlinkSync(path); } catch { /* already gone */ } } });
