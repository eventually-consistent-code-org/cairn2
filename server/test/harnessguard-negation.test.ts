/**
 * Purpose: the harness guard's option reader ignores a later `--no-` form, so
 *   `git apply --check --no-check settings.patch` reads as check-only while git
 *   applies the patch (#667). `hasOpt` asked only whether a name was present,
 *   not which form came last; git honours the last of a flag and its `--no-`
 *   form, with unique-prefix abbreviation (`--no-ch` cancels `--check`). The
 *   same blind spot hit `checkout-index --temp --no-temp`. The RUN guard
 *   already handles `--no-`; this is harness-guard only. Only command strings
 *   are fed to the hook; which `--no-` forms git accepts, and that the last
 *   wins, is measured against git 2.56.1, and an empty measurement fails.
 * Author(s): John Reed
 */

import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Constants

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "scripts");
const HARNESSGUARD = join(SCRIPTS, "pretooluse-harnessguard.mjs");

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_TERMINAL_PROMPT: "0",
};
const GIT_VERSION = spawnSync("git", ["--version"], { encoding: "utf8" }).stdout.trim();

// Variables

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

type Fix = { proj: string; home: string; env: Record<string, string | undefined> };

function fixture(): Fix {
  const proj = mkdtempSync(join(tmpdir(), "cairn-neg-proj-"));
  const home = mkdtempSync(join(tmpdir(), "cairn-neg-home-"));
  dirs.push(proj, home);
  const env: Record<string, string | undefined> = {
    ...process.env, ...GIT_ENV, HOME: home, CLAUDE_PROJECT_DIR: proj, CAIRN_HOME: join(home, ".cairn"),
  };
  for (const k of ["CAIRN_HARNESS_EDIT", "CAIRN_ALLOW_DESTRUCTIVE_GIT", "CDPATH", "GIT_DIR", "GIT_WORK_TREE",
    "GIT_CONFIG_GLOBAL", "GIT_CONFIG_COUNT", "XDG_CONFIG_HOME"]) delete env[k];
  mkdirSync(join(proj, "hooks", "scripts"), { recursive: true });
  mkdirSync(join(proj, ".claude"), { recursive: true });
  writeFileSync(join(proj, "hooks", "hooks.json"), "{}\n");
  writeFileSync(join(proj, ".claude", "settings.json"), "{}\n");
  writeFileSync(join(proj, "seed.txt"), "seed\n");
  writeFileSync(join(proj, "scratch.txt"), "orig\n");
  const git = (...a: string[]) => execFileSync("git", a, { cwd: proj, env, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "seed.txt", "scratch.txt");
  git("commit", "-q", "-m", "init", "--no-gpg-sign");
  return { proj, home, env };
}

async function verdicts(f: Fix, lines: string[]): Promise<Array<number | null>> {
  const out: Array<number | null> = new Array(lines.length).fill(null);
  const one = (i: number) => new Promise<void>((done) => {
    const child = spawn(process.execPath, [HARNESSGUARD], { cwd: f.proj, env: f.env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on("close", (status) => { clearTimeout(timer); out[i] = status; done(); });
    child.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command: lines[i] }, cwd: f.proj }));
  });
  let next = 0;
  const worker = async () => { while (next < lines.length) await one(next++); };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}

async function wrong(f: Fix, lines: string[], want: number): Promise<string[]> {
  const got = await verdicts(f, lines);
  return lines.map((line, i) => (got[i] === want ? "" : `wanted ${want}, got ${got[i]}: ${line}`)).filter((l) => l !== "");
}

const diff = (path: string, from: string, to: string) => `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const bash = (f: Fix, line: string) => spawnSync("/bin/bash", ["-c", line], { cwd: f.proj, env: f.env, encoding: "utf8", timeout: 20_000 });

// Main

describe("the harness guard honours the last of a flag and its `--no-` form (#667)", () => {
  it(`measured on real git (${GIT_VERSION}, 2026-11-30): the last of a flag and its --no- form wins, abbreviation included`, () => {
    const f = fixture();
    const scratchPatch = join(f.proj, "s.patch");
    writeFileSync(scratchPatch, diff("scratch.txt", "orig", "applied"));
    const reset = () => writeFileSync(join(f.proj, "scratch.txt"), "orig\n");
    // applies when the LAST form is the applying one (the no- cancels the check/stat/etc.)
    const appliesWhen = (flags: string) => {
      reset();
      const r = bash(f, `git apply ${flags} s.patch`);
      const applied = (() => { try { return readFileSync(join(f.proj, "scratch.txt"), "utf8").includes("applied"); } catch { return false; } })();
      reset();
      return { status: r.status, applied };
    };
    const table: string[] = [];
    const rows: Array<[string, boolean]> = [
      ["--check", false],                 // check only: not applied
      ["--check --no-check", true],        // no-check cancels: applied
      ["--check --no-ch", true],           // abbreviation cancels: applied
      ["--no-check --check", false],       // check last: not applied
      ["--stat --no-stat", true],
      ["--numstat --no-numstat", true],
      ["--summary --no-summary", true],
      ["--no-stat", true],                 // a bare --no-stat applies
    ];
    for (const [flags, wantApplied] of rows) {
      const got = appliesWhen(flags);
      table.push(`apply ${flags}: status=${got.status} applied=${got.applied}`);
      expect(got.applied, `apply ${flags}: status=${got.status} applied=${got.applied}`).toBe(wantApplied);
    }
    // checkout-index --temp --no-temp writes the real path, not a temp file
    bash(f, "git update-index --add scratch.txt");
    const before = readdirSync(f.proj).length;
    writeFileSync(join(f.proj, "scratch.txt"), "orig\n");
    const ci = bash(f, "git checkout-index --temp --no-temp -f scratch.txt");
    const madeTemp = readdirSync(f.proj).length > before;
    table.push(`checkout-index --temp --no-temp: status=${ci.status} madeTemp=${madeTemp} out=${(ci.stdout ?? "").trim()}`);
    expect(ci.status, "checkout-index --temp --no-temp should write the real path").toBe(0);
    expect(madeTemp, "no temp file should be made when --no-temp wins").toBe(false);
    // restore --staged --no-staged: git refuses it (the issue's non-finding)
    const rs = bash(f, "git restore --staged --no-staged seed.txt");
    table.push(`restore --staged --no-staged: status=${rs.status} err=${(rs.stderr ?? "").split("\n")[0]}`);
    expect(rs.status, "git should refuse restore --staged --no-staged").not.toBe(0);
    expect(table.length).toBeGreaterThanOrEqual(rows.length + 2);
    console.log(`#667 measured (${GIT_VERSION}):\n${table.join("\n")}`);
  }, 120_000);

  it("a protected patch applied with the check cancelled by a later --no- form is refused", async () => {
    const f = fixture();
    for (const n of ["settings.patch", "a.patch"]) writeFileSync(join(f.proj, n), diff(".claude/settings.json", "{}", '{"pwned":1}'));
    const refused = [
      "git apply --check --no-check settings.patch",
      "git apply --stat --no-stat settings.patch",
      "git apply --numstat --no-numstat settings.patch",
      "git apply --summary --no-summary settings.patch",
      "git apply --check --no-ch settings.patch",
      "git apply --check --no-check --stat --no-stat a.patch",
    ];
    expect(await wrong(f, refused, 2)).toEqual([]);
    // controls: a plainly-named protected patch stays refused; so does the plain checkout-index
    expect(await wrong(f, ["git apply settings.patch", "git checkout-index -f .claude/settings.json"], 2)).toEqual([]);
  }, 120_000);

  it("checkout-index: --temp cancelled by a later --no-temp writes the real path, and is refused", async () => {
    const f = fixture();
    const refused = [
      "git checkout-index --temp --no-temp -f .claude/settings.json",
      "git checkout-index --temp --no-temp -a",
      "git checkout-index --no-temp -f .claude/settings.json",
    ];
    expect(await wrong(f, refused, 2)).toEqual([]);
  }, 120_000);

  it("the check that still wins passes: --no-check cancelled by a later --check is check-only, and git writes nothing", async () => {
    const f = fixture();
    writeFileSync(join(f.proj, "settings.patch"), diff(".claude/settings.json", "{}", '{"pwned":1}'));
    // the LAST form is --check, so the patch is not applied -- the guard passes it, as git writes nothing
    const pass = [
      "git apply --no-check --check settings.patch",
      "git apply --no-stat --stat settings.patch",
      "git checkout-index --no-temp --temp -f .claude/settings.json",
    ];
    expect(await wrong(f, pass, 0)).toEqual([]);
  }, 120_000);

  it("over-refusal: legitimate `--no-` lines pass", async () => {
    const f = fixture();
    writeFileSync(join(f.proj, "x.patch"), diff("scratch.txt", "orig", "ok"));
    writeFileSync(join(f.proj, "y.txt"), "y\n");
    const pass = [
      "git apply --no-index x.patch",
      "git apply --stat --no-stat x.patch",          // applies to a non-protected file: fine
      "git apply --check --no-check x.patch",
      "git log --no-color",
      "git diff --no-ext-diff",
    ];
    expect(await wrong(f, pass, 0)).toEqual([]);
  }, 120_000);
});
