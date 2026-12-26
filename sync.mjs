#!/usr/bin/env node
// Explicit, opt-in macOS clipboard mirroring. This process stops with your terminal.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { connect } from "./client.mjs";

if (process.platform !== "darwin" || !process.argv.includes("--enable")) {
  console.log(
    "macOS only. Set DROPBOARD_CODE privately, then run node sync.mjs --enable. New text and images are shared with everyone on this board, including unmarked secrets. Incoming items replace the clipboard. Ctrl+C stops sharing.",
  );
  process.exit(0);
}
const code = (process.env.DROPBOARD_CODE || "").replace(/[-\s]/g, "").toUpperCase();
const { request, json } = connect(code);
const client = randomUUID();
const latest = async () => (await json("/api/clips?limit=1")).clips[0];
let seen = (await latest())?.id || 0;
const helper = spawn(
  "/usr/bin/swift",
  [fileURLToPath(new URL("./native/pasteboard.swift", import.meta.url))],
  { stdio: ["pipe", "pipe", "inherit"] },
);
helper.on("exit", (status) => process.exit(status ?? 0));
helper.on("error", () => {
  console.error("Install Apple Command Line Tools to use this bridge.");
  process.exit(1);
});
process.on("exit", () => helper.kill());
const lines = createInterface({ input: helper.stdout, crlfDelay: Infinity });
let queue = Promise.resolve();
async function receive() {
  const item = await latest();
  if (!item || item.id <= seen) return;
  if (item.client !== client && (item.mime === "text/plain" || item.mime.startsWith("image/"))) {
    const res = await request("/api/clips/" + item.id);
    const data = Buffer.from(await res.arrayBuffer());
    helper.stdin.write(
      (item.mime === "text/plain" ? "text" : "image") + " " + data.toString("base64") + "\n",
    );
  }
  seen = item.id;
}
async function watch() {
  for (;;) {
    try {
      const res = await request("/api/live?device=" + client, { signal: undefined });
      await receive();
      console.log("Sync on. New Mac text and images will be shared. Press Ctrl+C to stop.");
      let buffer = "";
      for await (const part of res.body.pipeThrough(new TextDecoderStream())) {
        buffer += part;
        const batch = buffer.split("\n\n");
        buffer = batch.pop();
        if (batch.some((s) => s.includes('"type":"clips"'))) await receive();
      }
    } catch {
      console.error("Sync disconnected. Reconnecting…");
    }
    await wait(2000);
  }
}
lines.on("line", (line) => {
  if (line === "ready") {
    watch();
    return;
  }
  const [type, data] = line.split(" ");
  if (type === "text") {
    const text = Buffer.from(data, "base64").toString("utf8");
    if (
      /ag_[0-9a-f]{64}|DROPBOARD_(?:CODE|TOKEN)=/.test(text) ||
      text.replace(/[-\s]/g, "").includes(code)
    )
      return;
  }
  queue = queue
    .then(() =>
      request("/api/clips", {
        method: "POST",
        headers: {
          "X-Device": "Mac",
          "X-Client": client,
          "Content-Type": type === "text" ? "text/plain" : "image/png",
        },
        body: Buffer.from(data, "base64"),
      }),
    )
    .then((r) => r.json())
    .catch(() => console.error("Could not share a clipboard item. Copy again to retry."));
});
