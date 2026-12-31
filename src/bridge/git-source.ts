import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { BridgeBlock } from "./errors";

/**
 * Read-only access to an evidence repository through Git objects.
 *
 * Nothing here reads the working tree, writes to the repository, contacts a
 * remote, or consults replace refs, grafts or user/system git configuration.
 * The repository path must be the exact top level of its own repository (never
 * an enclosing one such as a home-directory repository).
 */
const FULL_SHA = /^[0-9a-f]{40}$/;
const MAX_BLOB_BYTES = 4 * 1024 * 1024;

/**
 * Optional absolute path to the git binary (BRIDGE_GIT). Contained runs scrub PATH, which can route
 * `git` through a slow developer-tools shim; a pinned absolute path avoids that without widening PATH.
 */
export function gitBinary(): string {
  const configured = process.env.BRIDGE_GIT;
  if (configured === undefined || configured === "") return "git";
  if (!configured.startsWith("/") || configured.includes("\0")) throw new BridgeBlock("GIT_FAILED", "BRIDGE_GIT must be an absolute path.");
  return configured;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
  };
}

function run(repo: string, args: string[], allowFailure = false): Buffer | null {
  try {
    return execFileSync(gitBinary(), ["-C", repo, ...args], {
      env: gitEnv(),
      maxBuffer: MAX_BLOB_BYTES + 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (allowFailure) return null;
    const detail = error instanceof Error ? error.message.split("\n")[0] : "git failed";
    throw new BridgeBlock("GIT_FAILED", `git ${args[0]} failed: ${detail}`);
  }
}

export function isFullSha(value: string): boolean {
  return FULL_SHA.test(value);
}

export interface SourceRepo {
  path: string;
}

/** Confirms the path is itself a repository top level and returns it. */
export function openSourceRepo(path: string): SourceRepo {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new BridgeBlock("SOURCE_REPO", `Source repository path does not exist: ${path}`);
  }
  const top = run(real, ["rev-parse", "--show-toplevel"], true);
  if (!top) throw new BridgeBlock("SOURCE_REPO", `Not a git repository: ${path}`);
  const topPath = realpathSync(top.toString("utf8").trim());
  if (topPath !== real) {
    throw new BridgeBlock("SOURCE_REPO", `Source path is inside a different repository (${topPath}); refusing to read an enclosing repository.`);
  }
  return { path: real };
}

/** The caller-pinned revision must be a full 40-hex commit id that exists. */
export function resolvePinnedCommit(repo: SourceRepo, pinned: string): string {
  if (!isFullSha(pinned)) throw new BridgeBlock("PIN_FORMAT", "Pinned source revision must be a full 40-character lowercase commit SHA.");
  const out = run(repo.path, ["rev-parse", "--verify", "--end-of-options", `${pinned}^{commit}`], true);
  if (!out || out.toString("utf8").trim() !== pinned) {
    throw new BridgeBlock("PIN_MISSING", `Pinned commit ${pinned} does not exist in the source repository.`);
  }
  return pinned;
}

/** Resolves the live authoritative branch independently of any caller-supplied revision. */
export function resolveLiveCommit(repo: SourceRepo, ref: string): string {
  if (!/^refs\/heads\/[A-Za-z0-9._\/-]+$/.test(ref) || ref.includes("..")) {
    throw new BridgeBlock("LIVE_REF", "The live reference must be a full refs/heads/<branch> name.");
  }
  const out = run(repo.path, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], true);
  const sha = out?.toString("utf8").trim();
  if (!sha || !FULL_SHA.test(sha)) throw new BridgeBlock("LIVE_UNRESOLVED", `Could not resolve ${ref} in the source repository.`);
  return sha;
}

export function isAncestor(repo: SourceRepo, ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true;
  try {
    execFileSync(gitBinary(), ["-C", repo.path, "merge-base", "--is-ancestor", ancestor, descendant], { env: gitEnv(), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function readBlob(repo: SourceRepo, sha: string, path: string): string | null {
  if (!isFullSha(sha)) throw new BridgeBlock("PIN_FORMAT", "Internal error: blob read requires a full SHA.");
  if (path.startsWith("/") || path.includes("..")) throw new BridgeBlock("PATH", `Unsafe source path ${path}`);
  const out = run(repo.path, ["cat-file", "blob", `${sha}:${path}`], true);
  if (!out) return null;
  if (out.length > MAX_BLOB_BYTES) throw new BridgeBlock("BLOB_SIZE", `${path} exceeds the size limit.`);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(out);
  } catch {
    throw new BridgeBlock("BLOB_ENCODING", `${path} is not valid UTF-8.`);
  }
}

export function listDirectory(repo: SourceRepo, sha: string, dir: string): string[] {
  const out = run(repo.path, ["ls-tree", "--name-only", "-z", sha, `${dir}/`], true);
  if (!out) return [];
  return out
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .sort();
}

/** Commits (oldest first) reachable from `tip` that touched `path`. */
export function commitsTouching(repo: SourceRepo, tip: string, path: string): string[] {
  const out = run(repo.path, ["rev-list", "--reverse", tip, "--", path]);
  return out ? out.toString("utf8").split("\n").filter(Boolean) : [];
}
