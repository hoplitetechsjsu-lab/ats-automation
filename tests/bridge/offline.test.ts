import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Fixture, NOW, baseWorld } from "./fixture";

/**
 * T12: the enforced-offline entry point. Containment is OS-level (macOS sandbox-exec), proven by a probe before
 * anything runs, and the entry point fails closed. These tests exercise the real scripts; nothing is mocked.
 */
const root = path.resolve(import.meta.dirname, "../..");
const exec = path.join(root, "scripts/offline-exec.sh");
const bridge = path.join(root, "scripts/bridge-offline.sh");
const run = (script: string, args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync("sh", [script, ...args], { cwd: root, encoding: "utf8", env: { ...process.env, ...env }, timeout: 120000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const platformOk = process.platform === "darwin";

describe("T12 enforced offline execution", { skip: platformOk ? false : "containment is implemented for macOS sandbox-exec; other platforms fail closed" }, () => {
  it("denies outbound network at the OS level (EPERM, not a refusal or a timeout)", () => {
    const r = run(exec, ["--", "node", "-e", 'require("net").connect({port:443,host:"1.1.1.1"}).on("error",e=>{process.stdout.write(e.code)})']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, "EPERM");
    const dns = run(exec, ["--", "node", "-e", 'require("dns").lookup("example.com",(e)=>process.stdout.write(String(e&&e.code)))']);
    assert.notEqual(dns.out, "undefined", "name resolution must not succeed");
  });

  it("runs commands with a scrubbed environment: secrets in the caller's environment never arrive", () => {
    const r = run(exec, ["--", "/usr/bin/env"], { AWS_SECRET_ACCESS_KEY: "synthetic-secret", BRIDGE_TEST_SECRET: "synthetic-secret", GITHUB_TOKEN: "synthetic-secret", SSH_AUTH_SOCK: "/tmp/synthetic.sock" });
    assert.equal(r.code, 0, r.err);
    assert.ok(!/synthetic-secret|SSH_AUTH_SOCK|GITHUB_TOKEN|AWS_/.test(r.out));
    const keys = r.out.trim().split("\n").map((line) => line.split("=")[0]);
    const allowed = new Set(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "BRIDGE_PYTHON", "BRIDGE_OFFLINE_CONTAINED", "NEXT_TELEMETRY_DISABLED", "CI", "__CF_USER_TEXT_ENCODING"]);
    for (const key of keys) assert.ok(allowed.has(key), `unexpected variable ${key}`);
    const home = /^HOME=(.*)$/m.exec(r.out)?.[1] ?? "";
    assert.ok(home.includes("bridge-offline."), "HOME is a private per-run directory, not the user's home");
  });

  it("fails closed, running nothing, when sandbox-exec is unavailable", () => {
    const marker = path.join(new Fixture().out, "must-not-exist");
    const r = run(exec, ["--", "touch", marker], { BRIDGE_SANDBOX_EXEC: "/nonexistent/sandbox-exec" });
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).blocks[0].code, "CONTAINMENT_UNAVAILABLE");
    assert.equal(JSON.parse(r.out).release_state, "not_released");
    assert.ok(!existsSync(marker), "the command must not have run");
  });

  it("fails closed, running nothing, when the containment profile does not actually deny the network", () => {
    const fx = new Fixture();
    const permissive = path.join(fx.out, "permissive.sb");
    execFileSync("sh", ["-c", `printf '(version 1)\\n(allow default)\\n' > '${permissive}'`]);
    const marker = path.join(fx.out, "must-not-exist");
    const r = run(exec, ["--", "touch", marker], { BRIDGE_SANDBOX_PROFILE: permissive });
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).blocks[0].code, "CONTAINMENT_UNAVAILABLE");
    assert.ok(!existsSync(marker));
  });

  it("does not trust a claim of containment: a caller-set flag without real denial is refused", () => {
    // Run outside any sandbox by pointing at a missing sandbox-exec is not enough; use a bogus flag with a permissive profile.
    const marker = path.join(new Fixture().out, "must-not-exist");
    const r = run(exec, ["--", "touch", marker], { BRIDGE_OFFLINE_CONTAINED: "1", BRIDGE_SANDBOX_EXEC: "/nonexistent/sandbox-exec" });
    assert.equal(r.code, 1);
    assert.ok(!existsSync(marker));
  });

  it("runs the bridge end to end through the entry point: verified synthetic release, private quarantine, owner-only artifacts", () => {
    const fx = new Fixture();
    fx.commit(baseWorld());
    const a = fx.args();
    const r = run(bridge, ["run", "--synthetic", "--now", NOW, "--source-repo", a.sourceRepo, "--pinned-rev", a.pinnedRev, "--profile-file", a.profileFile, "--mapping-file", a.mappingFile, "--jd", a.jdFile, "--quarantine-dir", a.quarantineDir, "--release-dir", a.releaseDir]);
    assert.equal(r.code, 0, r.out + r.err);
    const result = JSON.parse(r.out);
    assert.equal(result.release_state, "synthetic_verified_not_for_submission");
    assert.ok(result.checks.length >= 12 && result.checks.every((c: { status: string }) => c.status === "pass"));
    assert.equal(statSync(a.quarantineDir).mode & 0o077, 0, "quarantine directory is owner-only");
    assert.equal(statSync(a.releaseDir).mode & 0o077, 0, "release directory is owner-only");
    for (const name of readdirSync(a.releaseDir)) assert.equal(statSync(path.join(a.releaseDir, name)).mode & 0o077, 0, name);
    assert.ok(existsSync(path.join(a.releaseDir, "resume.pdf")));
    assert.ok(!/Pat Example|sandboxing layer/.test(r.out), "stdout carries no résumé text");
  });

  it("a blocked run through the entry point exits 2 and releases nothing", () => {
    const fx = new Fixture();
    fx.commit(baseWorld());
    const a = fx.args();
    const r = run(bridge, ["run", "--synthetic", "--now", NOW, "--source-repo", a.sourceRepo, "--pinned-rev", "main", "--profile-file", a.profileFile, "--mapping-file", a.mappingFile, "--jd", a.jdFile, "--quarantine-dir", a.quarantineDir, "--release-dir", a.releaseDir]);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.out).blocks[0].code, "PIN_FORMAT");
    assert.ok(!existsSync(path.join(a.releaseDir, "resume.pdf")));
  });

  it("the entry point does not echo or retain the private temporary directory", () => {
    const r = run(exec, ["--", "/bin/sh", "-c", 'echo "$HOME"']);
    const home = r.out.trim();
    assert.ok(home.includes("bridge-offline."));
    assert.ok(!existsSync(home), "private directory is removed after the run");
    assert.equal(readFileSync(exec, "utf8").includes("curl"), false);
  });
});
