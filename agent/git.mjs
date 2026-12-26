import { spawnSync } from "node:child_process";

const revisionPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const maxMemory = 4096;
const memoryName = "MEMORY.md";

function git(args, input) {
  const result = spawnSync("git", args, {
    input,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error) {
    throw new Error(
      result.error.code === "ENOENT"
        ? "Install Git to use shared memory and progress."
        : "Git did not finish. Check your connection and try again.",
    );
  }
  return result;
}

function gitOutput(args, message, input) {
  const result = git(args, input);
  if (result.status !== 0) throw new Error(message);
  return result.stdout;
}

function getGitRemote() {
  const remote = process.env.DROPBOARD_GIT_REMOTE || "origin";
  if (!/^[\w.][\w./-]*$/.test(remote)) throw new Error("Use a configured Git remote name.");
  gitOutput(["remote", "get-url", remote], "Run inside a clone with the shared Git remote configured.");
  return remote;
}

function branchRef(branch) {
  const ref = "refs/heads/" + branch;
  gitOutput(["check-ref-format", ref], "Choose a valid Git branch name.");
  return ref;
}

function tip(remote, ref) {
  const result = git(["ls-remote", "--refs", "--exit-code", remote, ref]);
  if (result.status === 2) return "0";
  const revision = result.stdout.split(/\s/, 1)[0];
  if (result.status !== 0 || !revisionPattern.test(revision)) {
    throw new Error("Couldn’t read the Git remote. Check connectivity and Git access.");
  }
  return revision;
}

function fetchCommit(remote, ref, revision) {
  if (git(["cat-file", "-e", revision + "^{commit}"]).status === 0) return;
  gitOutput(
    ["fetch", "--no-tags", "--no-write-fetch-head", remote, ref],
    "Couldn’t fetch the Git branch. Check that you can read the remote.",
  );
  gitOutput(
    ["cat-file", "-e", revision + "^{commit}"],
    "The remote branch changed during fetch. Retry.",
  );
}

function memoryState(remote, ref, known) {
  const revision = tip(remote, ref);
  if (revision === known || revision === "0") return { revision };
  fetchCommit(remote, ref, revision);
  const object = revision + ":" + memoryName;
  const bytes = Number(
    gitOutput(["cat-file", "-s", object], "The memory branch is missing MEMORY.md.").trim(),
  );
  if (bytes > maxMemory)
    throw new Error("Git memory exceeds 4 KB. Shorten MEMORY.md on the memory branch.");
  return { revision, markdown: gitOutput(["show", object], "Couldn’t read the Git memory file.") };
}

function remember(remote, ref, expected, markdown) {
  if (expected !== "0" && !revisionPattern.test(expected)) {
    throw new Error("Use the memory revision returned by context, or 0 for the first save.");
  }
  if (markdown.byteLength > maxMemory || !markdown.toString("utf8").trim()) {
    throw new Error("Write a concise, nonempty memory file up to 4 KB.");
  }
  if (!Buffer.from(markdown.toString("utf8")).equals(markdown))
    throw new Error("Use UTF-8 for MEMORY.md.");
  const current = tip(remote, ref);
  if (current !== expected) return reportMemoryConflict(current);
  const parent = current === "0" ? [] : ["-p", current];
  if (parent.length) {
    fetchCommit(remote, ref, current);
    const paths = gitOutput(
      ["ls-tree", "--name-only", current],
      "Couldn’t inspect the memory branch.",
    ).trim();
    if (paths !== memoryName)
      throw new Error(
        "The memory branch must contain only MEMORY.md. Choose another DROPBOARD_MEMORY_BRANCH.",
      );
  }
  const blob = gitOutput(
    ["hash-object", "-w", "--stdin"],
    "Couldn’t store Markdown in Git.",
    markdown,
  ).trim();
  const tree = gitOutput(
    ["mktree"],
    "Couldn’t prepare the Git memory tree.",
    `100644 blob ${blob}\t${memoryName}\n`,
  ).trim();
  const revision = gitOutput(
    ["commit-tree", tree, ...parent, "-m", "Update Dropboard memory"],
    "Couldn’t create the commit. Set your Git user.name and user.email and try again.",
  ).trim();

  const result = git([
    "push",
    `--force-with-lease=${ref}:${current === "0" ? "" : current}`,
    remote,
    revision + ":" + ref,
  ]);
  if (result.status === 0) return { revision };
  const actual = tip(remote, ref);
  if (actual === revision) return { revision };
  if (actual !== expected) return reportMemoryConflict(actual);
  throw new Error(
    "Git rejected the update. Check that this remote allows you to write the memory branch.",
  );
}

function reportMemoryConflict(revision) {
  console.error(
    JSON.stringify({
      error: "Git memory changed. Read the latest context and merge before saving.",
      revision,
    }),
  );
  process.exitCode = 2;
}

function workProgress(remote, known) {
  const configured = process.env.DROPBOARD_WORK_BRANCH;
  const ref = configured
    ? branchRef(configured)
    : /^ref: (refs\/heads\/[^\n\t]+)\tHEAD$/m.exec(
        gitOutput(["ls-remote", "--symref", remote, "HEAD"], "Couldn’t resolve the Git work branch."),
      )?.[1];
  if (!ref)
    throw new Error("Set DROPBOARD_WORK_BRANCH to the branch where both agents push their work.");
  const revision = tip(remote, ref);
  const branch = ref.slice("refs/heads/".length);
  if (revision === known || revision === "0") return { branch, revision, commits: [] };
  fetchCommit(remote, ref, revision);
  if (known && !revisionPattern.test(known))
    throw new Error("Use the work revision returned by progress or context.");
  const since = known && git(["merge-base", "--is-ancestor", known, revision]).status === 0;
  const range = since ? known + ".." + revision : revision;
  const log = gitOutput(
    ["log", "-6", "--format=%H%x00%an%x00%s", range],
    "Couldn’t read Git commits.",
  ).trimEnd();
  const lines = log ? log.split("\n") : [];
  const commits = lines.slice(0, 5).map((line) => {
    const [sha, author, summary] = line.split("\0");
    const paths = gitOutput(
      ["diff-tree", "--root", "-m", "--no-commit-id", "--name-only", "-r", "-z", sha],
      "Couldn’t read the changed filenames.",
    )
      .split("\0")
      .filter(Boolean);
    const unique = [...new Set(paths)];
    return {
      sha,
      author: author.slice(0, 48),
      summary: summary.slice(0, 160),
      files: unique.slice(0, 5).map((path) => path.slice(0, 96)),
      ...(unique.length > 5 && { extraFiles: unique.length - 5 }),
    };
  });
  return { branch, revision, commits, ...(lines.length > 5 && { olderCommits: true }) };
}

export { git, gitOutput, getGitRemote, branchRef, workProgress, memoryState, remember };
