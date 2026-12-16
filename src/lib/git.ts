import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, relative } from "node:path";

/** Content hash of every tracked and untracked (not ignored) file of a repository. */
export type Snapshot = { root: string; files: Map<string, string> };

/** More changed files than this makes hashing slow, so the snapshot is skipped. */
const MAX_CHANGED = 2000;
/** greenly's own cache changes on every run. */
const PATHSPEC = ["--", ".", ":(exclude,glob)**/node_modules/.cache/greenly/**"];

function git(cwd: string, args: string[], input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      { cwd, maxBuffer: 256 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.on("error", () => {}); // git can exit before reading everything
    child.stdin?.end(input);
  });
}

function isFile(path: string): boolean | undefined {
  try {
    return !lstatSync(path).isDirectory();
  } catch {
    return undefined;
  }
}

/**
 * Snapshot the repository around `cwd`, or `undefined` outside git or when it
 * can't be told reliably (nested repositories, a huge number of changes).
 * Based on content, so committing or touching a file doesn't change it.
 */
export async function takeSnapshot(cwd: string): Promise<Snapshot | undefined> {
  try {
    const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    const [index, changedList] = await Promise.all([
      git(root, ["ls-files", "-s", "-z", ...PATHSPEC]),
      git(root, ["ls-files", "-m", "-o", "--exclude-standard", "-z", ...PATHSPEC]),
    ]);
    const files = new Map<string, string>();
    for (const line of index.split("\0")) {
      const tab = line.indexOf("\t");
      if (tab !== -1) files.set(line.slice(tab + 1), line.slice(0, tab).split(" ")[1]);
    }
    const changed = [...new Set(changedList.split("\0").filter(Boolean))];
    if (changed.length > MAX_CHANGED) return undefined;
    const toHash: string[] = [];
    for (const path of changed) {
      const file = isFile(join(root, path));
      if (file === false || path.includes("\n")) return undefined;
      if (file) toHash.push(path);
      else files.delete(path);
    }
    if (toHash.length > 0) {
      const hashes = (await git(root, ["hash-object", "--stdin-paths"], toHash.join("\n") + "\n")).trim().split("\n");
      if (hashes.length !== toHash.length) return undefined;
      for (const [i, path] of toHash.entries()) files.set(path, hashes[i]);
    }
    return { root, files };
  } catch {
    return undefined;
  }
}

/** One id for the exact content of a snapshot. */
export function fingerprint(snapshot: Snapshot | undefined): string | undefined {
  if (!snapshot) return undefined;
  const hash = createHash("sha256");
  for (const [path, blob] of [...snapshot.files].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    hash.update(`${path}\0${blob}\n`);
  }
  return hash.digest("hex").slice(0, 32);
}

/** Files added, edited or deleted between two snapshots, relative to `base`. */
export function changedFiles(before: Snapshot, after: Snapshot, base: string): string[] {
  const paths = new Set([...before.files.keys(), ...after.files.keys()]);
  return [...paths]
    .filter((path) => before.files.get(path) !== after.files.get(path))
    .map((path) => relative(base, join(after.root, path)).replaceAll("\\", "/"))
    .toSorted();
}
