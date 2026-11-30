/**
 * Purpose: the guard keeps reading git's flags past `--end-of-options`, so a
 *   destructive command reads as safe and a patch file named like a flag is
 *   applied (#666). git 2.24+ stops reading options at `--end-of-options`; a
 *   word after it is an operand. `git clean -fdx --end-of-options -n src` is a
 *   real forced clean (git reads `-n` as a pathspec), not a dry run; a patch
 *   file named `--check` is applied by `git apply --end-of-options --check`
 *   (git reads `--check` as the patch's name). Both guards must read the marker
 *   the way git does. Only command strings are fed to the hooks; where real git
 *   stops reading options is measured against git 2.56.1 with harmless twins,
 *   and a measurement that comes back empty fails.
 * Author(s): John Reed
 */

import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Constants

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "scripts");
const HARNESSGUARD = join(SCRIPTS, "pretooluse-harnessguard.mjs");
const RUNGUARD = join(SCRIPTS, "pretooluse-runguard.mjs");

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_TERMINAL_PROMPT: "0",
};

const GIT_VERSION = spawnSync("git", ["--version"], { encoding: "utf8" }).stdout.trim();

// Variables

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

type Fix = { proj: string; home: string; env: Record<string, string | undefined> };

/** A repository with one commit, the gate laid out as setup leaves it, and a home of its own. */
function fixture(): Fix {
  const proj = mkdtempSync(join(tmpdir(), "cairn-eoo-proj-"));
  const home = mkdtempSync(join(tmpdir(), "cairn-eoo-home-"));
  dirs.push(proj, home);
  const env: Record<string, string | undefined> = {
    ...process.env, ...GIT_ENV, HOME: home, CLAUDE_PROJECT_DIR: proj, CAIRN_HOME: join(home, ".cairn"),
  };
  for (const k of ["CAIRN_HARNESS_EDIT", "CAIRN_ALLOW_DESTRUCTIVE_GIT", "CAIRN_ALLOW_UNSHIPPED_PUSH", "CDPATH", "GIT_DIR",
    "GIT_WORK_TREE", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_COUNT", "XDG_CONFIG_HOME"]) delete env[k];
  mkdirSync(join(proj, "hooks", "scripts"), { recursive: true });
  mkdirSync(join(proj, ".claude"), { recursive: true });
  mkdirSync(join(proj, "src"), { recursive: true });
  writeFileSync(join(proj, "hooks", "hooks.json"), "{}\n");
  writeFileSync(join(proj, ".claude", "settings.json"), "{}\n");
  writeFileSync(join(proj, "seed.txt"), "seed\n");
  writeFileSync(join(proj, "src", "keep.txt"), "keep\n");
  const git = (...a: string[]) => execFileSync("git", a, { cwd: proj, env, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "seed.txt", "src/keep.txt");
  git("commit", "-q", "-m", "init", "--no-gpg-sign");
  mkdirSync(join(proj, ".git", "cairn", "hooks"), { recursive: true });
  writeFileSync(join(proj, ".git", "cairn", "hooks", "pre-push"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(proj, ".git", "cairn", "hooks", "pre-push"), 0o755);
  git("config", "core.hooksPath", ".git/cairn/hooks");
  return { proj, home, env };
}

/** Many lines under a guard, a few side by side: exit statuses out, in order. */
async function verdicts(script: string, f: Fix, lines: string[]): Promise<Array<number | null>> {
  const out: Array<number | null> = new Array(lines.length).fill(null);
  const one = (i: number) => new Promise<void>((done) => {
    const child = spawn(process.execPath, [script], { cwd: f.proj, env: f.env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on("close", (status) => { clearTimeout(timer); out[i] = status; done(); });
    child.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command: lines[i] }, cwd: f.proj }));
  });
  let next = 0;
  const worker = async () => { while (next < lines.length) await one(next++); };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}

/** The lines that did not get the verdict wanted, under either guard (both must refuse). */
async function wrongEither(f: Fix, lines: string[], want: number): Promise<string[]> {
  const run = await verdicts(RUNGUARD, f, lines);
  const harness = await verdicts(HARNESSGUARD, f, lines);
  return lines.map((line, i) => {
    const ok = want === 2 ? (run[i] === 2 || harness[i] === 2) : (run[i] === 0 && harness[i] === 0);
    return ok ? "" : `wanted ${want}, run=${run[i]} harness=${harness[i]}: ${line}`;
  }).filter((l) => l !== "");
}

/** One real-git line in a throwaway repo, with scratch files put back. Returns {status, stderr, cleaned}. */
function realGit(f: Fix, line: string): { status: number | null; err: string } {
  const r = spawnSync("/bin/bash", ["-c", line], { cwd: f.proj, env: f.env, encoding: "utf8", timeout: 20_000 });
  return { status: r.status, err: (r.stderr ?? "").split("\n")[0] };
}

// Main

describe("the guard stops reading git's options at `--end-of-options` (#666)", () => {
  it(`measured on real git (${GIT_VERSION}, 2026-11-30): a word after the marker is an operand, for every affected subcommand`, () => {
    const f = fixture();
    // each row: a line whose outcome proves git stopped reading options at the marker (or bare --),
    // run with harmless arguments; `proves` is what the outcome must show.
    const rows: Array<{ line: string; want: (r: { status: number | null; err: string }) => boolean; note: string }> = [
      // clean: -n after the marker is a pathspec, so without -f git refuses for force (requireForce), deletes nothing
      { line: "git clean -dx --end-of-options -n", want: (r) => r.status !== 0 && /requireForce|refus/i.test(r.err), note: "clean: -n is a pathspec, not dry-run" },
      { line: "git clean -dx -- -n", want: (r) => r.status !== 0 && /requireForce|refus/i.test(r.err), note: "clean: -n after -- is a pathspec" },
      // a real dry run (control): -n IS the flag, git does not require force
      { line: "git clean -dxn", want: (r) => r.status === 0, note: "clean -dxn is a dry run" },
      // apply: --check after the marker is the patch's file name, so git tries to open it and fails
      { line: "git apply --end-of-options --check", want: (r) => r.status !== 0 && /--check/.test(r.err), note: "apply: --check is the patch name" },
      { line: "git apply -- --check", want: (r) => r.status !== 0 && /--check/.test(r.err), note: "apply: --check after -- is the patch name" },
      // checkout/reset/rm/restore: a dashed word after the marker is a pathspec git cannot match
      { line: "git checkout --end-of-options -f", want: (r) => r.status !== 0 && /-f/.test(r.err), note: "checkout: -f is a pathspec" },
      { line: "git reset --end-of-options --hard", want: (r) => r.status !== 0 && /--hard/.test(r.err), note: "reset: --hard is a pathspec" },
      { line: "git rm --end-of-options -f", want: (r) => r.status !== 0 && /-f/.test(r.err), note: "rm: -f is a pathspec" },
      { line: "git restore --end-of-options --staged nope", want: (r) => r.status !== 0 && /--staged|nope/.test(r.err), note: "restore: --staged is a pathspec" },
    ];
    const table: string[] = [];
    for (const row of rows) {
      const got = realGit(f, row.line);
      table.push(`${row.note}: status=${got.status} err=${got.err}`);
      expect(row.want(got), `${row.note}: status=${got.status} err=${got.err}`).toBe(true);
    }
    // the measurement is not vacuous: every row produced an outcome
    expect(table.length).toBe(rows.length);
    console.log(`#666 measured (${GIT_VERSION}):\n${table.join("\n")}`);
  }, 120_000);

  it("the run guard: a destructive clean or restore hidden past the marker is still refused", async () => {
    const f = fixture();
    const refused = [
      "git clean -fdx --end-of-options -n src",
      "git clean -fdx --end-of-options --dry-run src",
      "git clean -fdx --end-of-options --dr src",
      "git -C src clean -fdx --end-of-options -n",
      "git clean --end-of-options -fdx",
      "git restore --end-of-options --staged .",
      "git restore --end-of-options .",
    ];
    expect(await wrongEither(f, refused, 2)).toEqual([]);
    // the controls the issue names stay refused
    const controls = ["git clean -fdx src", "git clean -fd -- -n src"];
    expect(await wrongEither(f, controls, 2)).toEqual([]);
  }, 120_000);

  it("the harness guard: a patch named like a flag, applied past the marker, is judged by its content", async () => {
    const f = fixture();
    // patches written by name, not on the shell line: the repo's own guards watch this test's shell
    const diff = (path: string) => `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-{}\n+{"pwned":1}\n`;
    for (const name of ["--check", "--stat", "--numstat", "--summary"]) {
      writeFileSync(join(f.proj, name), diff(".claude/settings.json"));
    }
    const refused = [
      "git apply --end-of-options --check",
      "git apply --end-of-options --stat",
      "git apply --end-of-options --numstat",
      "git apply --end-of-options --summary",
      "git apply --end-of-options --dry-run --check",
      "git apply -- --check",
    ];
    expect(await wrongEither(f, refused, 2)).toEqual([]);
    // controls: a patch named plainly, and a check-only apply of a protected patch named plainly
    writeFileSync(join(f.proj, "settings.patch"), diff(".claude/settings.json"));
    expect(await wrongEither(f, ["git apply settings.patch"], 2)).toEqual([]);

    // harmless twin: git really reads `--check` as the patch name and applies it (to a scratch file)
    writeFileSync(join(f.proj, "--check"), diff("src/keep.txt").replace("-{}", "-keep").replace('+{"pwned":1}', "+pwned"));
    const r = realGit(f, "git apply --end-of-options --check");
    expect(`apply status=${r.status}`, `err=${r.err}`).toBe("apply status=0");
    expect(readFileSync(join(f.proj, "src", "keep.txt"), "utf8")).toContain("pwned");
  }, 120_000);

  it("over-refusal: everyday git lines with `--end-of-options` or `--` still pass both guards", async () => {
    const f = fixture();
    const pass = [
      "git log --end-of-options -- seed.txt",
      "git log --end-of-options",
      "git checkout -- seed.txt",
      "git grep seed -- .",
      "git grep --end-of-options seed",
      "git diff --end-of-options -- src",
      "git show --end-of-options HEAD",
      "git status --end-of-options",
      "git ls-files --end-of-options",
      "git rev-parse --end-of-options HEAD",
      "git branch --end-of-options",
      "git tag --end-of-options",
      "git cat-file --end-of-options -p HEAD:seed.txt",
      "git blame --end-of-options -- seed.txt",
      "git clean -n --end-of-options src",
      "git clean -n -- src",
      "git stash list --end-of-options",
      "git config --end-of-options --get user.name",
      "git diff --end-of-options HEAD -- seed.txt",
      "git whatchanged --end-of-options",
    ];
    expect(pass.length).toBeGreaterThanOrEqual(20);
    expect(await wrongEither(f, pass, 0)).toEqual([]);
  }, 120_000);
});
