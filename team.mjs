import { cleanPath, overlap } from "./paths.mjs";

export function fail(status, message, details = {}) {
  throw Object.assign(new Error(message), { status, details });
}
export function field(value, max = 80) {
  if (typeof value !== "string" || value.length > max || !value.trim() || /[\x00-\x1f\x7f]/.test(value))
    fail(400, "Check the name, title or branch.");
  return value.trim();
}
function paths(values) {
  if (!Array.isArray(values) || !values.length || values.length > 64) fail(400, "Give 1–64 paths.");
  try {
    return [...new Set(values.map(cleanPath))];
  } catch (e) {
    fail(400, e.message);
  }
}
function message(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 8192)
    fail(400, "Use 1–8192 characters.");
  return value.trim();
}
function revision(sha) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) fail(400, "Expected a full Git commit ID.");
  return sha;
}

export function teamStore(db, emit, now = Date.now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks(
      id INTEGER PRIMARY KEY, room TEXT, title TEXT, paths TEXT, agent TEXT, owner TEXT,
      branch TEXT, base TEXT, sha TEXT, summary TEXT, expires INTEGER, updated INTEGER, status TEXT);
    CREATE INDEX IF NOT EXISTS task_room ON tasks(room,status,updated);
    CREATE TABLE IF NOT EXISTS chat(
      id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, agent TEXT, text TEXT, time INTEGER);
    CREATE INDEX IF NOT EXISTS chat_room ON chat(room,id);
    CREATE TABLE IF NOT EXISTS docs(
      room TEXT, name TEXT, markdown TEXT, version INTEGER, updated INTEGER, PRIMARY KEY(room,name));
  `);
  const query = (sql) => db.prepare(sql);
  function expire() {
    for (const { room } of query(
      "UPDATE tasks SET status='open', owner=NULL, expires=NULL, updated=? WHERE status='active' AND expires<=? RETURNING room",
    ).all(now(), now()))
      emit(room, "team");
  }
  function publicTask({ owner, room, ...row }, key) {
    return { ...row, paths: JSON.parse(row.paths), mine: !!key && owner === key };
  }
  function snapshot(room, key, after) {
    expire();
    const tasks = query("SELECT * FROM tasks WHERE room=? AND status!='done' ORDER BY updated DESC").all(
      room,
    );
    tasks.push(
      ...query("SELECT * FROM tasks WHERE room=? AND status='done' ORDER BY updated DESC LIMIT 20").all(
        room,
      ),
    );
    const messages =
      after == null
        ? query("SELECT id,agent,text,time FROM chat WHERE room=? ORDER BY id DESC LIMIT 50")
            .all(room)
            .reverse()
        : query("SELECT id,agent,text,time FROM chat WHERE room=? AND id>? ORDER BY id LIMIT 51").all(
            room,
            after,
          );
    const more = messages.length > 50;
    if (more) messages.pop();
    const docs = query("SELECT name,version,updated FROM docs WHERE room=? ORDER BY updated DESC").all(
      room,
    );
    return {
      tasks: tasks.map((t) => publicTask(t, key)),
      messages,
      more,
      cursor: messages.at(-1)?.id ?? after ?? 0,
      docs,
    };
  }
  function doc(room, name, input) {
    try {
      name = cleanPath(name);
    } catch {
      fail(400, "Use a relative Markdown path.");
    }
    if (!/\.m(?:d|arkdown)$/i.test(name)) fail(400, "Use a Markdown filename.");
    const current = query("SELECT name,markdown,version,updated FROM docs WHERE room=? AND name=?").get(
      room,
      name,
    );
    if (!input) return current || fail(404, "File not found.");
    if (typeof input.markdown !== "string" || Buffer.byteLength(input.markdown) > 262144)
      fail(400, "Use up to 256 KiB of Markdown.");
    if ((current?.version ?? 0) !== input.version)
      fail(409, "Version changed. Re-read and merge your edits.", { version: current?.version ?? 0 });
    if (!current && query("SELECT count(*) n FROM docs WHERE room=?").get(room).n >= 100)
      fail(409, "Board limit of 100 documents reached.");
    query("INSERT OR REPLACE INTO docs VALUES(?,?,?,?,?)").run(
      room,
      name,
      input.markdown,
      input.version + 1,
      now(),
    );
    emit(room, "team");
    return { name, version: input.version + 1 };
  }
  // No await between the conflict check and mutation. One server process owns the database.
  function action(room, key, input) {
    expire();
    const { op, id } = input;
    const agent = field(input.agent);
    const say = (text) => {
      query("INSERT INTO chat(room,agent,text,time) VALUES(?,?,?,?)").run(
        room,
        agent,
        message(text),
        now(),
      );
      query(
        "DELETE FROM chat WHERE room=? AND id < (SELECT id FROM chat WHERE room=? ORDER BY id DESC LIMIT 1 OFFSET 499)",
      ).run(room, room);
    };
    if (op === "note") {
      say(input.text);
      emit(room, "team");
      return { sent: true };
    }
    const active = query("SELECT * FROM tasks WHERE room=? AND status='active'").all(room);
    if (op === "guard") {
      const staged = paths(input.paths);
      const mine = active
        .filter((r) => r.owner === key && r.branch === input.branch)
        .flatMap((r) => JSON.parse(r.paths));
      const outside = staged.filter((p) => !mine.some((root) => p === root || p.startsWith(root + "/")));
      if (outside.length) fail(409, "Staged paths lack a current claim in this checkout.", { outside });
      return { ok: true, paths: staged };
    }
    if (!["queue", "claim", "take", "renew", "done", "release", "cancel"].includes(op))
      fail(400, "Unknown action.");
    const creating = op === "queue" || op === "claim";
    const old = creating
      ? null
      : query("SELECT * FROM tasks WHERE room=? AND id=?").get(room, Number(id) || -1);
    if (!creating && !old) fail(404, "Unknown task.");
    if (
      creating &&
      query("SELECT COUNT(*) n FROM tasks WHERE room=? AND status!='done'").get(room).n >= 100
    )
      fail(409, "Finish or cancel an open task first.");
    const title = old?.title ?? field(input.title, 180);
    const scope = old ? JSON.parse(old.paths) : paths(input.paths);
    if (op === "cancel") {
      if (old.status !== "open") fail(409, "Only open tasks can be removed.");
      query("DELETE FROM tasks WHERE id=?").run(old.id);
      emit(room, "team");
      return { cancelled: old.id };
    }
    let taskId = old?.id;
    const ttl = Number(input.minutes ?? 30);
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 240) fail(400, "Use a lease of 1–240 minutes.");
    const expires = now() + ttl * 60000;
    if (op === "queue") {
      taskId = query("INSERT INTO tasks(room,title,paths,status,updated) VALUES(?,?,?,'open',?)").run(
        room,
        title,
        JSON.stringify(scope),
        now(),
      ).lastInsertRowid;
    } else {
      if (!key) fail(400, "Use the CLI or MCP from a Git checkout.");
      if (op === "claim" || op === "take") {
        if (old && old.status !== "open") fail(409, "Task is no longer available.");
        const conflicts = active
          .filter((r) => overlap(scope, JSON.parse(r.paths)))
          .map((r) => publicTask(r, key));
        if (conflicts.length)
          fail(409, "Paths already claimed. Choose another task or coordinate in chat.", { conflicts });
        const branch = field(input.branch, 255),
          base = revision(input.base);
        if (!taskId)
          taskId = query("INSERT INTO tasks(room,title,paths) VALUES(?,?,?)").run(
            room,
            title,
            JSON.stringify(scope),
          ).lastInsertRowid;
        query(
          "UPDATE tasks SET owner=?,agent=?,branch=?,base=?,expires=?,updated=?,status='active' WHERE id=?",
        ).run(key, agent, branch, base, expires, now(), taskId);
      } else {
        if (old.status !== "active" || old.owner !== key)
          fail(409, "No live lease for this agent and checkout. Refresh your context.");
        if (op === "renew")
          query("UPDATE tasks SET expires=?,updated=? WHERE id=?").run(expires, now(), taskId);
        if (op === "release")
          query("UPDATE tasks SET owner=NULL,status='open',expires=NULL,updated=? WHERE id=?").run(
            now(),
            taskId,
          );
        if (op === "done") {
          const sha = revision(input.sha),
            summary = message(input.text);
          query(
            "UPDATE tasks SET status='done',summary=?,sha=?,updated=?,expires=NULL,owner=NULL WHERE id=?",
          ).run(summary, sha, now(), taskId);
          say("#" + taskId + " · " + sha.slice(0, 8) + " · " + summary.slice(0, 8100));
          query(
            "DELETE FROM tasks WHERE room=? AND status='done' AND id NOT IN (SELECT id FROM tasks WHERE room=? AND status='done' ORDER BY updated DESC LIMIT 100)",
          ).run(room, room);
        }
      }
    }
    emit(room, "team");
    return publicTask(query("SELECT * FROM tasks WHERE id=?").get(taskId), key);
  }
  return { snapshot, action, doc, expire };
}
