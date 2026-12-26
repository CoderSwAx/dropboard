import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { teamStore, fail, field } from "./team.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const agentKey = (code) => "ag_" + hash("agents:" + code);
const day = 86400000,
  MiB = 1024 ** 2;
const files = {
  "/": "text/html",
  "/app.js": "text/javascript",
  "/style.css": "text/css",
  "/vendor/qr.mjs": "text/javascript",
  "/mark.svg": "image/svg+xml",
  "/manifest.webmanifest": "application/manifest+json",
};
const staticData = new Map(
  Object.entries(files).map(([path, type]) => {
    const data = readFileSync(
      new URL("./public" + (path === "/" ? "/index.html" : path), import.meta.url),
    );
    return [path, { type, data, gzip: gzipSync(data) }];
  }),
);
function lanIPs() {
  return Object.values(networkInterfaces())
    .flat()
    .filter(
      (a) =>
        !a.internal &&
        a.family === "IPv4" &&
        /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address),
    )
    .map((a) => a.address);
}
function imageType(b) {
  if (b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(b.toString("ascii", 0, 6))) return "image/gif";
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
}
async function bytes(req, max) {
  if (+req.headers["content-length"] > max) fail(413, "Attachment too large.");
  const parts = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    if ((size += part.length) > max) fail(413, "Upload too large.");
    parts.push(part);
  }
  return Buffer.concat(parts, size);
}
async function body(req) {
  const b = await bytes(req, 1600000);
  let input;
  try {
    input = JSON.parse(b.toString());
  } catch {
    fail(400, "Invalid JSON.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) fail(400, "Expected an object.");
  return input;
}
function header(req, key, fallback) {
  try {
    return decodeURIComponent(req.headers["x-" + key] || fallback);
  } catch {
    fail(400, "Invalid header.");
  }
}
function number(s) {
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(+s)) fail(400, "Invalid cursor.");
  return +s;
}
export function createBoard({
  dir = process.env.DROPBOARD_DATA || ".data",
  lan = false,
  now = Date.now,
  limit = 2048 * MiB,
  publicUrl = process.env.DROPBOARD_PUBLIC_URL,
} = {}) {
  if (dir !== ":memory:") mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dir === ":memory:" ? dir : resolve(dir, "boards.sqlite"));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000;
    CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY,access TEXT UNIQUE,created INTEGER);
    CREATE TABLE IF NOT EXISTS clips(id INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT,device TEXT,client TEXT,
      mime TEXT,name TEXT,text TEXT,data BLOB,size INTEGER,time INTEGER,expires INTEGER);
    CREATE INDEX IF NOT EXISTS history ON clips(room,id);
    CREATE INDEX IF NOT EXISTS expiry ON clips(expires);`);
  const query = (sql) => db.prepare(sql);
  const clients = new Map(),
    buckets = new Map();
  function emit(room, type, clip) {
    const peers = clients.get(room);
    if (!peers) return;
    const count = new Set([...peers.values()]).size;
    for (const res of peers.keys()) {
      if (res.writableLength > 65536) res.destroy();
      else res.write("data: " + JSON.stringify({ type, count, clip }) + "\n\n");
    }
  }
  const team = teamStore(db, emit, now);
  function clean() {
    team.expire();
    const rooms = query("SELECT DISTINCT room FROM clips WHERE expires<=?").all(now());
    query("DELETE FROM clips WHERE expires<=?").run(now());
    for (const { room } of rooms) emit(room, "clips");
    for (const [k, v] of buckets) if (v.until <= now()) buckets.delete(k);
  }
  const timer = setInterval(() => {
    clean();
    for (const peers of clients.values()) for (const res of peers.keys()) res.write(": keepalive\n\n");
  }, 15000).unref();
  clean();
  function limitRate(req, name, max) {
    const key = req.socket.remoteAddress + ":" + name;
    let v = buckets.get(key);
    if (!v || v.until <= now()) {
      v = { n: 0, until: now() + 60000 };
      buckets.set(key, v);
    }
    if (++v.n > max) fail(429, "Too many requests. Wait a minute and try again.");
  }
  async function handle(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; img-src 'self' blob: data:; form-action 'self'",
    );
    const { pathname: p, searchParams: q } = new URL(req.url, "http://localhost");
    const get = req.method === "GET",
      post = req.method === "POST";
    const send = (data, status = 200) => {
      const value = JSON.stringify(data);
      if (value.length > 1024 && /\bgzip\b/.test(req.headers["accept-encoding"])) {
        res.setHeader("Content-Encoding", "gzip");
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(gzipSync(value, { level: 1 }));
      } else {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(value);
      }
    };
    if (get && staticData.has(p)) {
      const { data, type, gzip } = staticData.get(p);
      const compressed = /\bgzip\b/.test(req.headers["accept-encoding"]);
      if (compressed) res.setHeader("Content-Encoding", "gzip");
      res.writeHead(200, { "Content-Type": type + "; charset=utf-8", Vary: "Accept-Encoding" });
      return res.end(compressed ? gzip : data);
    }
    if (!p.startsWith("/api/")) fail(404, "Not found.");
    if (req.headers["sec-fetch-site"] === "cross-site") fail(403, "Open Dropboard directly.");
    if (post && p === "/api/boards") {
      if (req.headers["x-dropboard"] !== "1") fail(400, "Missing Dropboard header.");
      limitRate(req, "create", 20);
      const code = Array.from(randomBytes(16), (b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32]).join(
        "",
      );
      query("INSERT INTO rooms VALUES(?,?,?)").run(hash(code), hash(agentKey(code)), now());
      return send({ code }, 201);
    }
    const token = req.headers.authorization?.replace(/^Bearer /, "") || "";
    const digest = hash(token);
    const room = query("SELECT id FROM rooms WHERE id=? OR access=?").get(digest, digest)?.id;
    if (!room) {
      limitRate(req, "auth", 40);
      fail(401, "That code does not match a board on this server.");
    }
    const key = req.headers["x-owner"] ? hash(req.headers["x-owner"]) : null;
    if (!get) limitRate(req, "write", 300);
    if (p === "/api/team" && get)
      return send(team.snapshot(room, key, q.has("after") ? number(q.get("after")) : null));
    if (p === "/api/team" && post) return send(team.action(room, key, await body(req)), 201);
    if (p === "/api/doc" && (get || req.method === "PUT"))
      return send(team.doc(room, q.get("name"), get ? null : await body(req)));
    if (digest !== room) fail(403, "Agent access excludes the clipboard and pairing settings.");
    if (p === "/api/info" && get) {
      return send({
        agentKey: agentKey(token),
        url: publicUrl
          ? new URL(publicUrl).origin
          : lan && lanIPs()[0]
            ? "http://" + lanIPs()[0] + ":" + server.address().port
            : null,
      });
    }
    if (p === "/api/live" && get) {
      const peers = clients.get(room) || new Map();
      if (peers.size >= 64) fail(429, "Too many live connections.");
      const device = field(q.get("device") || "device");
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "X-Accel-Buffering": "no",
        "Cache-Control": "no-cache, no-transform",
      });
      peers.set(res, device);
      clients.set(room, peers);
      res.on("close", () => {
        peers.delete(res);
        if (!peers.size) clients.delete(room);
        else emit(room, "presence");
      });
      emit(room, "presence");
      return;
    }
    if (p === "/api/clips" && get) {
      const before = q.has("before") ? number(q.get("before")) : Number.MAX_SAFE_INTEGER;
      const after = q.has("after") ? number(q.get("after")) : 0;
      const take = Math.min(number(q.get("limit") || "30"), 50);
      const clips =
        query(`SELECT id,device,client,mime,name,substr(text,1,4096) text,size,time,expires FROM clips
        WHERE room=? AND expires>? AND id<? AND id>? ORDER BY id DESC LIMIT ?`).all(
          room,
          now(),
          before,
          after,
          take + 1,
        );
      return send({ clips: clips.slice(0, take), more: clips.length > take });
    }
    if (p === "/api/clips" && post) {
      const device = field(header(req, "device", "Device")),
        client = field(header(req, "client", "unknown"));
      const text =
        req.headers["content-type"]?.split(";")[0] === "text/plain" && !req.headers["x-filename"];
      const b = await bytes(req, text ? MiB : 20 * MiB);
      if (!b.length || (text && !b.toString().trim()))
        fail(400, "Paste some text or choose a nonempty file.");
      const mime = text ? "text/plain" : imageType(b) || "application/octet-stream";
      const name = text
        ? ""
        : header(req, "filename", "image." + mime.split("/")[1])
            .replace(/[\x00-\x1f\x7f/\\\u202a-\u202e\u2066-\u2069]/g, "_")
            .slice(0, 180);
      if (query("SELECT coalesce(sum(size),0) n FROM clips").get().n + b.length > limit)
        fail(507, "Storage full. Delete some drops.");
      const id = query(
        "INSERT INTO clips(room,device,client,mime,name,text,data,size,time,expires) VALUES(?,?,?,?,?,?,?,?,?,?)",
      ).run(
        room,
        device,
        client,
        mime,
        name,
        text ? b.toString() : null,
        text ? null : b,
        b.length,
        now(),
        now() + day,
      ).lastInsertRowid;
      query(
        "DELETE FROM clips WHERE room=? AND id < (SELECT id FROM clips WHERE room=? ORDER BY id DESC LIMIT 1 OFFSET 199)",
      ).run(room, room);
      // Stream the new preview. Never resend binary payloads or the entire history.
      const clip = query(
        "SELECT id,device,client,mime,name,substr(text,1,4096) text,size,time,expires FROM clips WHERE id=?",
      ).get(id);
      emit(room, "clips", clip);
      return send({ id }, 201);
    }
    const match = /^\/api\/clips\/(\d+)$/.exec(p);
    if (match) {
      const id = number(match[1]);
      if (req.method === "DELETE") {
        if (!query("DELETE FROM clips WHERE id=? AND room=?").run(id, room).changes)
          fail(404, "Already removed.");
        emit(room, "clips");
        return send({ deleted: id });
      }
      if (get) {
        const clip = query("SELECT mime,data,text FROM clips WHERE id=? AND room=? AND expires>?").get(
          id,
          room,
          now(),
        );
        if (!clip) fail(404, "This drop expired or was deleted.");
        res.writeHead(200, {
          "Content-Type": clip.mime === "text/plain" ? "text/plain; charset=utf-8" : clip.mime,
          "Content-Disposition": "attachment",
        });
        return res.end(clip.text ?? clip.data);
      }
    }
    fail(404, "Unknown endpoint.");
  }
  const server = createServer((req, res) =>
    handle(req, res).catch((e) => {
      if (!e.status) console.error("Request failed:", e.code || e.name);
      if (res.headersSent) return res.destroy();
      res.writeHead(e.status || 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.status ? e.message : "Server error", ...e.details }));
    }),
  );
  server.on("close", () => {
    clearInterval(timer);
    db.close();
  });
  return server;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const lan = process.argv.includes("--lan"),
    port = Number(process.env.PORT || 8787);
  const server = createBoard({ lan });
  server.listen(port, lan ? "0.0.0.0" : "127.0.0.1", () => {
    console.log("Dropboard  http://127.0.0.1:" + server.address().port);
    if (lan)
      for (const ip of lanIPs()) console.log("Trusted LAN  http://" + ip + ":" + server.address().port);
  });
}
