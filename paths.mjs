// Treat directories as subtrees, compare case-insensitively across operating systems.
export function cleanPath(input) {
  if (typeof input !== "string") throw Error("Expected a repository-relative path.");
  const path = input
    .normalize("NFC")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/(?:\*\*)?$/, "");
  if (
    !path ||
    path.length > 512 ||
    path.trim() !== path ||
    /[\x00-\x1f\x7f:*?"<>|]/.test(path) ||
    path.split("/").some((s) => !s || /[. ]$/.test(s) || s.toLowerCase() === ".git")
  ) {
    throw Error("Use literal repo-relative files or directories, without .. or globs.");
  }
  return path;
}
export function covers(root, path) {
  const x = root.toLowerCase(),
    y = path.toLowerCase();
  return x === y || y.startsWith(x + "/");
}
export function overlap(a, b) {
  return a.some((x) => b.some((y) => covers(x, y) || covers(y, x)));
}
