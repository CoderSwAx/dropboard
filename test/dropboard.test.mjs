import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createBoard } from "../server.mjs";
import { connect } from "../client.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../agent/cli.mjs", import.meta.url));
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "dropboard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function host(t, opts = {}) {
  const server = createBoard({ dir: ":memory:", ...opts });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const stop = async () => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  };
  t.after(stop);
  const url = "http://127.0.0.1:" + server.address().port;
  const make = async () =>
    (
      await (
        await fetch(url + "/api/boards", { method: "POST", headers: { "X-Dropboard": "1" } })
      ).json()
    ).code;
  const code = await make(),
    client = connect(code, null, url),
    token = (await client.json("/api/info")).agentKey;
  return { url, code, token, client, make, stop };
}
const status = (n) => (e) => e.status === n;
test("live text, binary fidelity, access boundaries, pagination, delete and 24 hour expiry", async (t) => {
  let time = 100000;
  const { client: a, code, url, make, token } = await host(t, { now: () => time, limit: 1024 });
  const b = connect(code, null, url),
    outsider = connect(await make(), null, url),
    agent = connect(token, null, url);
  await assert.rejects(connect("fake", null, url).json("/api/team"), status(401));
  for (const path of ["/api/clips", "/api/info", "/api/live", "/api/clips/1"])
    await assert.rejects(agent.json(path), status(403));
  const stream = await b.request("/api/live?device=b");
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await reader.read()).value, /presence/);
  const value = "Καλημέρα 🌏\n  ";
  const { id } = await (await a.request("/api/clips", { method: "POST", body: value })).json();
  const event = (await reader.read()).value;
  assert.match(event, /clips/);
  assert.equal(JSON.parse(event.slice(6)).clip.text, value);
  await reader.cancel();
  assert.equal(await (await b.request("/api/clips/" + id)).text(), value);
  await assert.rejects(outsider.request("/api/clips/" + id), status(404));
  await assert.rejects(outsider.request("/api/clips/" + id, { method: "DELETE" }), status(404));
  const png = Buffer.from("89504e470d0a1a0a000102ff", "hex");
  const image = await (await b.request("/api/clips", { method: "POST", body: png })).json();
  const recent = await a.json("/api/clips?limit=1");
  assert.equal(recent.more, true);
  assert.equal(recent.clips[0].mime, "image/png");
  assert.equal((await a.json("/api/clips?before=" + image.id)).clips[0].id, id);
  assert.deepEqual(Buffer.from(await (await a.request("/api/clips/" + image.id)).arrayBuffer()), png);
  await assert.rejects(a.request("/api/clips", { method: "POST", body: "x".repeat(1025) }), status(507));
  await assert.rejects(
    a.request("/api/clips", { method: "POST", body: "x".repeat(1048577) }),
    status(413),
  );
  await a.request("/api/clips/" + id, { method: "DELETE" });
  assert.equal((await b.json("/api/clips")).clips.length, 1);
  time += 86400001;
  assert.equal((await b.json("/api/clips")).clips.length, 0);
  await assert.rejects(b.request("/api/clips/" + image.id), status(404));
});
test("persistent board survives restart, team receives no clipboard content, edits compare versions", async (t) => {
  const dir = sandbox(t);
  const a = await host(t, { dir });
  await a.client.request("/api/clips", { method: "POST", body: "private text" });
  await a.stop();
  const b = await host(t, { dir }),
    other = connect(a.code, null, b.url),
    agent = connect(a.token, null, b.url);
  assert.equal((await other.json("/api/clips")).clips[0].text, "private text");
  assert.ok(!JSON.stringify(await agent.json("/api/team")).includes("private text"));
  assert.equal((await b.client.json("/api/clips")).clips.length, 0);
  const path = "/api/doc?name=plan.md";
  await agent.json(path, { version: 0, markdown: "first" }, "PUT");
  const results = await Promise.allSettled(
    [agent, other].map((c, i) => c.json(path, { version: 1, markdown: "edit " + i }, "PUT")),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.status, 409);
  assert.equal((await agent.json(path)).version, 2);
});
test("exclusive reservations under contention, path boundaries, lease ownership, expiry and reassign", async (t) => {
  let time = 10000;
  const { token, url } = await host(t, { now: () => time });
  const clients = ["a", "b"].map((owner) => connect(token, owner, url));
  const action = (n, paths, op = "claim", data = {}) =>
    clients[n].json("/api/team", {
      agent: "Same name",
      op,
      paths,
      base: "0".repeat(40),
      branch: "main",
      minutes: 1,
      title: "Example",
      ...data,
    });
  for (const path of ["../test", "foo/../x", "/src", "C:\\file", ".git/HEAD", "file*", "src//x"])
    await assert.rejects(action(0, [path]), status(400));
  const pairs = await Promise.allSettled([
    action(0, ["src/foo", "docs"]),
    action(1, ["SRC/FOO/child", "docs/x"]),
  ]);
  const winner = pairs.findIndex((p) => p.status === "fulfilled"),
    loser = 1 - winner;
  assert.equal(pairs[loser].reason.status, 409);
  const { id } = pairs[winner].value;
  await action(loser, ["src/foobar"]);
  await assert.rejects(action(loser, [], "release", { id }), status(409));
  time += 40000;
  await action(winner, [], "renew", { id });
  time += 22000;
  await assert.rejects(action(loser, ["src"]), status(409));
  time += 40000;
  assert.equal((await action(loser, [], "take", { id })).mine, true);
  await assert.rejects(action(winner, [], "renew", { id }), status(409));
});
test("two actual Git clones coordinate work, enforce guards, use shared memory and publish handoffs", async (t) => {
  const root = sandbox(t),
    { url, token, client } = await host(t);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Tester",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Tester",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    DROPBOARD_TOKEN: token,
    DROPBOARD_URL: url,
  };
  const command = async (cwd, name, bin, args) =>
    (await exec(bin, args, { cwd, env: { ...env, DROPBOARD_AGENT: name } })).stdout.trim();
  const git = (cwd, ...args) => command(cwd, "Atlas", "git", args);
  const call = async (cwd, name, ...args) =>
    JSON.parse(await command(cwd, name, process.execPath, [cli, ...args]));
  const a = join(root, "A"),
    b = join(root, "B");
  await git(root, "init", "--bare", "-b", "main", "shared.git");
  await git(root, "clone", "shared.git", "A");
  writeFileSync(join(a, "app.txt"), "first");
  await git(a, "add", ".");
  await git(a, "commit", "-m", "Initial");
  await git(a, "push", "origin", "main");
  await git(root, "clone", "shared.git", "B");
  const atlas = (...args) => call(a, "Atlas", ...args),
    nova = (...args) => call(b, "Nova", ...args);
  const task = await atlas("claim", "Text", "app.txt");
  await assert.rejects(
    nova("claim", "Same", "app.txt"),
    (e) => e.code === 2 && e.stderr.includes("Atlas"),
  );
  const q = await nova("queue", "Improve docs", "docs");
  assert.equal((await nova("take", q.id)).id, q.id);
  await nova("note", "Pairing tests ready");
  const inbox = await atlas("status");
  assert.equal(inbox.messages[0].text, "Pairing tests ready");
  assert.equal((await atlas("status", inbox.cursor)).messages.length, 0);
  await atlas("install-guard");
  await assert.rejects(atlas("install-guard"));
  writeFileSync(join(a, "other.txt"), "unclaimed");
  await git(a, "add", "other.txt");
  await assert.rejects(git(a, "commit", "-m", "Blocked"), (e) => e.stderr.includes("outside"));
  await git(a, "reset", "HEAD", "other.txt");
  rmSync(join(a, "other.txt"));
  writeFileSync(join(a, "app.txt"), "done");
  await git(a, "add", "app.txt");
  await git(a, "commit", "-m", "Implement text");
  await git(a, "push", "origin", "main");
  const done = await atlas("done", task.id, "Ready for review");
  const next = await nova("claim", "Follow up", "app.txt");
  assert.equal(next.missingFromHead[0].sha, done.sha);
  assert.equal((await nova("brief")).missingFromHead[0].sha, done.sha);
  await git(b, "pull", "--ff-only", "origin", "main");
  assert.deepEqual((await nova("brief")).missingFromHead, []);
  await nova("release", next.id);
  const progress = await nova("progress");
  assert.equal(progress.commits[0].sha, done.sha);
  assert.deepEqual(progress.commits[0].files, ["app.txt"]);
  const handoff = join(root, "handoff.md");
  writeFileSync(handoff, "Review the tests.");
  const memory = await atlas("remember", "0", handoff);
  await assert.rejects(nova("remember", "0", handoff), (e) => e.code === 2);
  const context = await nova("context");
  assert.equal(context.memory.markdown, "Review the tests.");
  assert.equal(context.memory.revision, memory.revision);
  assert.deepEqual((await nova("context", context.cursor, memory.revision, done.sha)).git.commits, []);
  assert.equal((await client.json("/api/clips")).clips.length, 0);
  const tree = await nova("start", "Style", "theme.css");
  assert.equal(await git(tree.path, "branch", "--show-current"), tree.branch);
  assert.ok((await call(tree.path, "Nova", "status")).tasks.some((t) => t.id === tree.id && t.mine));
  await assert.rejects(nova("release", tree.id), (e) => e.code === 2);
  await call(tree.path, "Nova", "release", tree.id);
});
