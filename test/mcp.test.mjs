import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createBoard } from "../server.mjs";
import { connect } from "../client.mjs";

test("MCP stdio initialization, discovery, tools and invalid parameters", async (t) => {
  const server = createBoard({ dir: ":memory:" });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const { code } = await (
    await fetch(url + "/api/boards", { method: "POST", headers: { "X-Dropboard": "1" } })
  ).json();
  const { agentKey } = await connect(code, null, url).json("/api/info");
  const p = spawn(
    process.execPath,
    [fileURLToPath(new URL("../agent/cli.mjs", import.meta.url)), "mcp"],
    {
      env: { ...process.env, DROPBOARD_TOKEN: agentKey, DROPBOARD_URL: url, DROPBOARD_AGENT: "Atlas" },
    },
  );
  const result = once(p, "exit");
  let output = "";
  p.stdout.setEncoding("utf8").on("data", (d) => (output += d));
  const rpc = (method, id, params) =>
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n");
  rpc("initialize", 1, { protocolVersion: "2025-11-25" });
  rpc("notifications/initialized");
  rpc("tools/list", 2);
  rpc("tools/call", 3, { name: "note", arguments: { text: "ready" } });
  rpc("tools/call", 4, { name: "brief" });
  rpc("tools/call", 5, { name: "write", arguments: { name: "plan.md", version: -1, markdown: "x" } });
  rpc("tools/call", 6, { name: "install-guard" });
  p.stdin.end();
  assert.equal((await result)[0], 0);
  const lines = output
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 6);
  assert.equal(lines[0].result.serverInfo.name, "dropboard");
  assert.ok(lines[1].result.tools.some((t) => t.name === "claim"));
  assert.equal(JSON.parse(lines[3].result.content[0].text).messages[0].text, "ready");
  assert.equal(lines[4].error.code, -32602);
  assert.equal(lines[5].error.code, -32602);
});
