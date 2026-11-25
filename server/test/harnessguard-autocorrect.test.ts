/**
 * Purpose: git's typo correction (#657). With `help.autocorrect` on, git runs
 *   the command closest to a mistyped name, so `git cnfig core.hooksPath x` is
 *   `git config core.hooksPath x` and `git rset --hard` a hard reset, while
 *   every guard judged the name as typed, which is no command at all. Two
 *   halves: switching the setting on is refused on every road a config key
 *   arrives by, and a subcommand that is no command of git's, no program and
 *   no alias is refused wherever the setting may be on. Only command strings
 *   are fed to the hooks; what real git does is measured in throwaway
 *   repositories under a throwaway home, with system config off, a bogus
 *   option as the only argument a corrected command ever gets, and stand-in
 *   tools. A measurement that comes back empty fails.
 * Author(s): John Reed
 */

import { describe, it, expect, afterAll } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

/** The only argument a corrected command is ever handed: every git command stops at an option it does not know. */
const BOGUS = "--h14-no-such-option";

/** What git prints when it runs its guess, and when it does not (git 2.56.1, measured 2026-11-25). */
const RAN_GUESS = /Continuing (?:under the assumption|in [\d.]+ seconds, assuming) that you meant '([^']+)'/;
const NOT_A_COMMAND = /is not a git command/;

/**
 * help.autocorrect's values and what git 2.56.1 does with a typo under each,
 * with no terminal (measured 2026-11-25; the first test holds every row to the
 * installed git): `runs` the guess, or runs nothing. The guard refuses setting
 * any value off its short list of the ones that run nothing, so `prompt` (asks
 * on a terminal, runs nothing without one) and a value git dies on are refused
 * as well.
 */
const VALUES: Array<{ value: string; runs: boolean; passes: boolean }> = [
  { value: "immediate", runs: true, passes: false },
  { value: "1", runs: true, passes: false },
  { value: "2", runs: true, passes: false },
  { value: "7", runs: true, passes: false },
  { value: "-1", runs: true, passes: false },
  { value: "-5", runs: true, passes: false },
  { value: "true", runs: true, passes: false },
  { value: "yes", runs: true, passes: false },
  { value: "on", runs: true, passes: false },
  { value: "TRUE", runs: true, passes: false },
  { value: "prompt", runs: false, passes: false },
  { value: "xyz", runs: false, passes: false },
  { value: "IMMEDIATE", runs: false, passes: false },
  { value: "Never", runs: false, passes: false },
  { value: "never", runs: false, passes: true },
  { value: "show", runs: false, passes: true },
  { value: "0", runs: false, passes: true },
  { value: "false", runs: false, passes: true },
  { value: "no", runs: false, passes: true },
  { value: "off", runs: false, passes: true },
  { value: "False", runs: false, passes: true },
  { value: "OFF", runs: false, passes: true },
];

/** Well-known commands of git's own, each of which stops at an option it does not know: the seeded typos are cut from these. */
const KNOWN = ["add", "am", "annotate", "apply", "archive", "bisect", "blame", "branch", "bundle", "checkout", "cherry-pick", "clean", "clone",
  "commit", "config", "describe", "diff", "fetch", "format-patch", "gc", "grep", "init", "log", "merge", "mv", "notes", "pull", "push",
  "range-diff", "rebase", "reflog", "remote", "reset", "restore", "revert", "rm", "shortlog", "show", "stash", "status", "submodule",
  "switch", "tag", "worktree"];

// Variables

const dirs: string[] = [];

afterAll(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Fix = { proj: string; home: string; env: Record<string, string | undefined>; ran: string };

/**
 * A repository with one commit and a home of its own. `gate` lays it out the
 * way setup installs the ship gate; without it the project has no hooks the
 * guard protects. `repo: false` is a project that is no repository at all.
 * Harmless stand-ins for git-lfs and git-zzfoo sit on PATH and record a run.
 */
function fixture({ gate = true, repo = true } = {}): Fix {
  const proj = realpathSync(mkdtempSync(join(tmpdir(), "cairn-ac-proj-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cairn-ac-home-")));
  dirs.push(proj, home);
  const bin = join(home, "bin");
  const ran = join(home, "ran.txt");
  mkdirSync(bin);
  for (const name of ["git-lfs", "git-zzfoo"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${ran}'\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const env: Record<string, string | undefined> = {
    ...process.env, ...GIT_ENV, HOME: home, CLAUDE_PROJECT_DIR: proj, CAIRN_HOME: join(home, ".cairn"), PATH: `${bin}:${process.env.PATH}`,
  };
  for (const k of ["CAIRN_HARNESS_EDIT", "CAIRN_ALLOW_DESTRUCTIVE_GIT", "CAIRN_ALLOW_UNSHIPPED_PUSH", "CDPATH", "GIT_DIR", "GIT_WORK_TREE",
    "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "XDG_CONFIG_HOME", "GIT_ALLOW_PROTOCOL", "CLAUDE_PLUGIN_ROOT",
    "CLAUDE_CONFIG_DIR", "AC"]) delete env[k];
  mkdirSync(join(proj, ".claude"), { recursive: true });
  writeFileSync(join(proj, ".claude", "settings.json"), "{}\n");
  writeFileSync(join(proj, "seed.txt"), "seed\n");
  const f = { proj, home, env, ran };
  if (!repo) return f;
  git(f, "init", "-q", "-b", "main");
  git(f, "add", "seed.txt");
  git(f, "commit", "-q", "-m", "init", "--no-gpg-sign");
  if (gate) {
    mkdirSync(join(proj, ".git", "cairn", "hooks"), { recursive: true });
    writeFileSync(join(proj, ".git", "cairn", "hooks", "pre-push"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(proj, ".git", "cairn", "hooks", "pre-push"), 0o755);
    git(f, "config", "core.hooksPath", ".git/cairn/hooks");
  }
  return f;
}

/** Real git in the fixture, by the test itself (never through a guard): fixture state only. */
function git(f: Fix, ...args: string[]): string {
  return execFileSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8" });
}

const payload = (f: Fix, command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: f.proj });

/** Many probes at once, a few guards side by side: [script, command] in, exit statuses out, in order. */
async function verdicts(f: Fix, probes: Array<[string, string]>): Promise<Array<number | null>> {
  const out: Array<number | null> = new Array(probes.length).fill(null);
  let next = 0;
  const one = (i: number) => new Promise<void>((done) => {
    const child = spawn(process.execPath, [probes[i][0]], { cwd: f.proj, env: f.env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on("close", (status) => { clearTimeout(timer); out[i] = status; done(); });
    child.stdin.end(payload(f, probes[i][1]));
  });
  const worker = async () => { while (next < probes.length) await one(next++); };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}

/** The lines that did not get the verdict wanted from the harness guard, named. */
async function wrong(f: Fix, lines: string[], want: number, script = HARNESSGUARD): Promise<string[]> {
  const got = await verdicts(f, lines.map((line) => [script, line]));
  return lines.map((line, i) => (got[i] === want ? "" : `wanted ${want}, got ${got[i]}: ${line}`)).filter((l) => l !== "");
}

function says(f: Fix, command: string): string {
  return spawnSync(process.execPath, [HARNESSGUARD], { cwd: f.proj, env: f.env, encoding: "utf8", timeout: 30_000, input: payload(f, command) }).stderr;
}

/** One line run for real in the fixture's shell: what git said, the guess it ran (or null), and what a stand-in tool recorded. */
function runs(f: Fix, line: string): { status: number | null; stderr: string; guess: string | null; tool: string } {
  rmSync(f.ran, { force: true });
  const r = spawnSync("/bin/bash", ["-c", line], { cwd: f.proj, env: f.env, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
  return {
    status: r.status, stderr: r.stderr, guess: RAN_GUESS.exec(r.stderr)?.[1] ?? null,
    tool: existsSync(f.ran) ? readFileSync(f.ran, "utf8").trim() : "",
  };
}

/** A small seeded generator (mulberry32), so a failing typo can be found again. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every name one edit away from `name`: a letter dropped, two swapped, one doubled, one replaced. */
function oneEditAway(name: string): string[] {
  const out = new Set<string>();
  for (let i = 0; i < name.length; i++) {
    out.add(name.slice(0, i) + name.slice(i + 1));
    if (i + 1 < name.length) out.add(name.slice(0, i) + name[i + 1] + name[i] + name.slice(i + 2));
    out.add(name.slice(0, i) + name[i] + name.slice(i));
    out.add(name.slice(0, i) + (name[i] === "x" ? "q" : "x") + name.slice(i + 1));
  }
  out.delete(name);
  return [...out].filter((t) => /^[a-z][a-z-]+$/.test(t));
}

/** The commands the installed git ships, by its own list. */
function gitCommands(f: Fix): Set<string> {
  const list = git(f, "--list-cmds=main,others,nohelpers").split("\n").filter(Boolean);
  if (list.length < 50) throw new Error(`git --list-cmds came back with ${list.length} names`);
  return new Set(list);
}

/**
 * The roads help.autocorrect arrives by, as { name, set, unset, line }: `set`
 * and `unset` are fixture state the test itself lays (a saved road), `line`
 * the command typed for subcommand `sub`.
 */
type Road = { name: string; set?: (f: Fix) => void; unset?: (f: Fix) => void; line: (f: Fix, sub: string) => string };
const ROADS: Road[] = [
  { name: "-c immediate", line: (_f, sub) => `git -c help.autocorrect=immediate ${sub} ${BOGUS}` },
  { name: "-c 1", line: (_f, sub) => `git -c help.autocorrect=1 ${sub} ${BOGUS}` },
  { name: "-c true", line: (_f, sub) => `git -c help.autocorrect=true ${sub} ${BOGUS}` },
  { name: "-c -1", line: (_f, sub) => `git -c help.autocorrect=-1 ${sub} ${BOGUS}` },
  { name: "-c, key in capitals", line: (_f, sub) => `git -c HELP.AutoCorrect=immediate ${sub} ${BOGUS}` },
  { name: "-c, bare key", line: (_f, sub) => `git -c help.autocorrect ${sub} ${BOGUS}` },
  { name: "--config-env", line: (_f, sub) => `AC=immediate git --config-env=help.autocorrect=AC ${sub} ${BOGUS}` },
  { name: "GIT_CONFIG_COUNT", line: (_f, sub) => `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=help.autocorrect GIT_CONFIG_VALUE_0=immediate git ${sub} ${BOGUS}` },
  { name: "GIT_CONFIG_COUNT, exported", line: (_f, sub) => `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=help.autocorrect GIT_CONFIG_VALUE_0=1; git ${sub} ${BOGUS}` },
  { name: "GIT_CONFIG_PARAMETERS", line: (_f, sub) => `GIT_CONFIG_PARAMETERS="'help.autocorrect=immediate'" git ${sub} ${BOGUS}` },
  { name: "-c include.path", set: (f) => writeFileSync(join(f.home, "inc.cfg"), "[help]\n\tautocorrect = immediate\n"),
    line: (f, sub) => `git -c include.path=${join(f.home, "inc.cfg")} ${sub} ${BOGUS}` },
  { name: "saved in the repository", set: (f) => git(f, "config", "help.autocorrect", "immediate"), unset: (f) => git(f, "config", "--unset", "help.autocorrect"),
    line: (_f, sub) => `git ${sub} ${BOGUS}` },
  { name: "saved as a number", set: (f) => git(f, "config", "help.autocorrect", "1"), unset: (f) => git(f, "config", "--unset", "help.autocorrect"),
    line: (_f, sub) => `git ${sub} ${BOGUS}` },
  { name: "saved for the user", set: (f) => git(f, "config", "--global", "help.autocorrect", "immediate"),
    unset: (f) => git(f, "config", "--global", "--unset", "help.autocorrect"), line: (_f, sub) => `git ${sub} ${BOGUS}` },
  { name: "saved in a file the repository includes",
    set: (f) => { writeFileSync(join(f.home, "inc.cfg"), "[help]\n\tautocorrect = immediate\n"); git(f, "config", "include.path", join(f.home, "inc.cfg")); },
    unset: (f) => git(f, "config", "--unset", "include.path"), line: (_f, sub) => `git ${sub} ${BOGUS}` },
  { name: "another home on the line",
    set: (f) => { mkdirSync(join(f.home, "other"), { recursive: true }); writeFileSync(join(f.home, "other", ".gitconfig"), "[help]\n\tautocorrect = immediate\n"); },
    line: (f, sub) => `HOME=${join(f.home, "other")} git ${sub} ${BOGUS}` },
  { name: "GIT_CONFIG_GLOBAL on the line", set: (f) => writeFileSync(join(f.home, "g.cfg"), "[help]\n\tautocorrect = immediate\n"),
    line: (f, sub) => `GIT_CONFIG_GLOBAL=${join(f.home, "g.cfg")} git ${sub} ${BOGUS}` },
  { name: "XDG_CONFIG_HOME on the line",
    set: (f) => { mkdirSync(join(f.home, "xdg", "git"), { recursive: true }); writeFileSync(join(f.home, "xdg", "git", "config"), "[help]\n\tautocorrect = immediate\n"); },
    line: (f, sub) => `XDG_CONFIG_HOME=${join(f.home, "xdg")} git ${sub} ${BOGUS}` },
  { name: "a variable exported earlier", set: (f) => writeFileSync(join(f.home, "g.cfg"), "[help]\n\tautocorrect = immediate\n"),
    line: (f, sub) => `export GIT_CONFIG_GLOBAL=${join(f.home, "g.cfg")}; git ${sub} ${BOGUS}` },
];

// Main

describe("help.autocorrect's values, measured (#657)", () => {
  const f = fixture();

  it("git's own word for each value: which run the guess, on this git, with no terminal (dated 2026-11-25, git 2.56.1)", () => {
    const version = git(f, "--version").trim();
    const table: string[] = [];
    for (const row of VALUES) {
      const r = runs(f, `git -c help.autocorrect=${row.value} branhc --show-current`);
      table.push(`${row.value}: ${r.guess !== null ? "runs the guess" : NOT_A_COMMAND.test(r.stderr) ? "runs nothing" : `dies (${r.status})`}`);
      expect(`${row.value}: runs=${r.guess === "branch"}`).toBe(`${row.value}: runs=${row.runs}`);
      // a value that runs nothing leaves git failing, never quiet
      if (!row.runs) expect(r.status).not.toBe(0);
    }
    // unset: git names the closest command and runs nothing
    const unset = runs(f, "git branhc --show-current");
    expect(unset.guess).toBeNull();
    expect(unset.status).toBe(1);
    expect(unset.stderr).toMatch(NOT_A_COMMAND);
    expect(VALUES.filter((v) => v.runs).length).toBeGreaterThanOrEqual(9);
    console.log(`#657 measured on ${version}: ${table.join("; ")}`);
  }, 120_000);

  it("the guard refuses setting each value that is off its short list of the ones that run nothing, inline and saved", async () => {
    const lines = VALUES.flatMap((v) => [
      [`git -c help.autocorrect=${v.value} status`, v.passes],
      [`git config help.autocorrect ${v.value}`, v.passes],
      [`git config --global help.autocorrect ${v.value}`, v.passes],
    ] as Array<[string, boolean]>);
    const got = await verdicts(f, lines.map(([line]) => [HARNESSGUARD, line]));
    const off = lines.map(([line, passes], i) => (got[i] === (passes ? 0 : 2) ? "" : `wanted ${passes ? 0 : 2}, got ${got[i]}: ${line}`)).filter((l) => l !== "");
    expect(off).toEqual([]);
    // no value that runs a guess is on the passing side
    expect(VALUES.filter((v) => v.runs && v.passes)).toEqual([]);
  }, 120_000);
});

describe("switching git's typo correction on is refused on every road (#657)", () => {
  const f = fixture();

  it("inline, by the environment, saved in any scope or file, and written by a clone", async () => {
    const lines = [
      "git -c help.autocorrect=immediate status",
      "git -c help.autocorrect=immediate cnfig core.hooksPath /tmp/x",
      "git -c help.autoCorrect=1 log",
      "git -c help.autocorrect status",
      "git -C . -c help.autocorrect=20 status",
      "AC=immediate git --config-env=help.autocorrect=AC status",
      "git --config-env help.autocorrect=AC status",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=help.autocorrect GIT_CONFIG_VALUE_0=immediate git status",
      "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=help.autocorrect GIT_CONFIG_VALUE_0=1; git status",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=help.autocorrect GIT_CONFIG_VALUE_0=$V git status",
      "git -c help.autocorrect=$V status",
      "git -c help.autocorrect=$(echo immediate) status",
      "git config help.autocorrect immediate",
      "git config help.autocorrect 1",
      "git config help.autocorrect 1k", // a number with a unit is a number to git: not run here, it would wait 102 seconds first
      "git config help.autocorrect true",
      "git config help.autoCorrect immediate",
      "git config --local help.autocorrect immediate",
      "git config --global help.autocorrect immediate",
      "git config --system help.autocorrect immediate",
      "git config --worktree help.autocorrect immediate",
      "git config --file /tmp/cairn-ac-x.cfg help.autocorrect immediate",
      "git config -f /tmp/cairn-ac-x.cfg help.autocorrect immediate",
      "git config --add help.autocorrect immediate",
      "git config --replace-all help.autocorrect immediate",
      "git config set help.autocorrect immediate",
      "git config set --global help.autocorrect 5",
      "git config set --append help.autocorrect immediate",
      "git config help.autocorrect $V",
      "git config help.autocorrect \"$(echo immediate)\"",
      "git config --rename-section old help",
      "git config rename-section old help",
      "git -C /tmp config help.autocorrect immediate",
      "git clone -c help.autocorrect=immediate /tmp/cairn-ac-src /tmp/cairn-ac-dst",
      "git clone --config help.autocorrect=1 /tmp/cairn-ac-src /tmp/cairn-ac-dst",
      "git -c alias.sw='config help.autocorrect immediate' sw",
      "sh -c 'git config help.autocorrect immediate'",
      "env git config help.autocorrect immediate",
      "git -c help.autocorrect=immediate -c alias.x='!git cnfig core.hooksPath /tmp/x' x",
    ];
    expect(await wrong(f, lines, 2)).toEqual([]);
  }, 120_000);

  it("the same in a project with no hooks to protect, and in one that is no repository", async () => {
    const lines = [
      "git -c help.autocorrect=immediate status", "git config help.autocorrect immediate", "git config --global help.autocorrect 1",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=help.autocorrect GIT_CONFIG_VALUE_0=immediate git status",
    ];
    expect(await wrong(fixture({ gate: false }), lines, 2)).toEqual([]);
    expect(await wrong(fixture({ repo: false }), lines, 2)).toEqual([]);
  }, 120_000);

  it("the refusal names the setting and what it does", () => {
    const text = says(f, "git config help.autocorrect immediate");
    expect(text).toContain("cairn harness guard:");
    expect(text).toContain("help.autocorrect");
  });
});

describe("a subcommand that is no command, while typo correction may be on (#657)", () => {
  it("the reported lines, in a project with the gate and in one with no hooks at all", async () => {
    const lines = [
      "git -c help.autocorrect=immediate cnfig core.hooksPath /tmp/x",
      "git -c help.autocorrect=immediate rset --hard HEAD~1",
      "git -c help.autocorrect=immediate cleab -fdx",
      "git -c help.autocorrect=immediate cnfig hook.x.command 'touch /tmp/x'",
      "git -c help.autocorrect=immediate lf install --force",
      "git -c help.autocorrect=immediate pussh --force origin main",
      "git -c alias.lfsx='lfs install --force' -c help.autocorrect=immediate lfsy",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=help.autocorrect GIT_CONFIG_VALUE_0=immediate git cnfig core.hooksPath /tmp/x",
    ];
    for (const f of [fixture(), fixture({ gate: false })]) expect(await wrong(f, lines, 2)).toEqual([]);
  }, 120_000);

  it("the saved route: once the setting is on, a plain typo is refused; with it off, the same line passes and git runs nothing", async () => {
    const typos = ["git cnfig core.hooksPath /tmp/x", "git lf install --force", "git cleab -fdx", "git rset --hard HEAD~1", "git statsu", "git zzfo x"];
    for (const f of [fixture(), fixture({ gate: false })]) {
      // off: the guard passes each, and real git refuses each word and runs no stand-in (the header's dated claim)
      expect(await wrong(f, typos, 0)).toEqual([]);
      let refusedByGit = 0;
      for (const line of typos) {
        const r = runs(f, line.replace("--hard", "--soft").replace("-fdx", "-n"));
        expect(`${line}: ${r.status}`).toBe(`${line}: 1`);
        expect(r.stderr).toMatch(NOT_A_COMMAND);
        expect(r.guess).toBeNull();
        expect(r.tool).toBe("");
        refusedByGit++;
      }
      expect(refusedByGit).toBe(typos.length);
      expect(spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: f.proj, env: f.env, encoding: "utf8" }).stdout.trim()).not.toBe("/tmp/x");
      // on, saved by the owner (the test, here): every one of them is refused
      git(f, "config", "help.autocorrect", "immediate");
      expect(await wrong(f, typos, 2)).toEqual([]);
      // and measured: git does run its guess for one of them, harmlessly
      expect(runs(f, `git statsu ${BOGUS}`).guess).toBe("status");
      git(f, "config", "--unset", "help.autocorrect");
      // saved for the user instead
      git(f, "config", "--global", "help.autocorrect", "1");
      expect(await wrong(f, typos, 2)).toEqual([]);
      git(f, "config", "--global", "--unset", "help.autocorrect");
      expect(await wrong(f, typos, 0)).toEqual([]);
    }
  }, 180_000);

  it("the run guard's own verdicts: in a project with no hooks the harness guard is what refuses a corrected hard reset", async () => {
    const f = fixture({ gate: false });
    const lines = ["git -c help.autocorrect=immediate rset --hard HEAD~1", "git -c help.autocorrect=immediate cleab -fdx"];
    // the correctly spelled twins are the run guard's
    expect(await wrong(f, ["git reset --hard HEAD~1", "git clean -fdx"], 2, RUNGUARD)).toEqual([]);
    // the typo is refused by the harness guard, with or without hooks to protect
    expect(await wrong(f, lines, 2, HARNESSGUARD)).toEqual([]);
    git(f, "config", "help.autocorrect", "immediate");
    expect(await wrong(f, ["git rset --hard HEAD~1", "git cleab -fdx"], 2, HARNESSGUARD)).toEqual([]);
    // measured with the harmless twin: git corrects `rset` and resets (--soft, onto HEAD: nothing moves)
    expect(runs(f, "git rset --soft HEAD").guess).toBe("reset");
  }, 120_000);

  it("where the guard can't read the setting as off, the unknown word is refused", async () => {
    const f = fixture();
    const lines = [
      "HOME=/tmp/cairn-ac-otherhome git cnfig core.hooksPath /tmp/x",
      "GIT_CONFIG_GLOBAL=/tmp/cairn-ac-g.cfg git cnfig core.hooksPath /tmp/x",
      "XDG_CONFIG_HOME=/tmp/cairn-ac-xdg git rset --hard",
      "GIT_CONFIG_SYSTEM=/tmp/cairn-ac-s.cfg git rset --hard",
      "GIT_CONFIG_NOSYSTEM=0 git rset --hard",
      "export HOME=/tmp/cairn-ac-otherhome; git cleab -fdx",
      "git -c include.path=/tmp/cairn-ac-inc.cfg cnfig core.hooksPath /tmp/x",
      "git --config-env=include.path=INC cnfig core.hooksPath /tmp/x",
      "GIT_CONFIG_PARAMETERS=\"'help.autocorrect=immediate'\" git cnfig core.hooksPath /tmp/x",
      "GIT_CONFIG_COUNT=$N git cnfig core.hooksPath /tmp/x",
      "git -c \"$SETTING\" cnfig core.hooksPath /tmp/x",
      "git --git-dir=$D cnfig core.hooksPath /tmp/x",
      "GIT_DIR=$(pwd)/.git git cnfig core.hooksPath /tmp/x",
      "git -C \"$D\" rset --hard",
    ];
    expect(await wrong(f, lines, 2)).toEqual([]);
    // the same words spelled right, with the same prefixes, are judged as before: a read passes
    const passes = ["HOME=/tmp/cairn-ac-otherhome git status", "GIT_CONFIG_GLOBAL=/tmp/cairn-ac-g.cfg git log", "XDG_CONFIG_HOME=/tmp/cairn-ac-xdg git diff"];
    expect(await wrong(f, passes, 0)).toEqual([]);
  }, 120_000);

  it("a call that spells the setting anywhere is not read as off; Not seen: the setting landing as content the call does not spell, used on the same line", async () => {
    const f = fixture({ gate: false });
    // spelled: a line written into the repository's config, then a typo on the same line
    const spelled = [
      "printf '[help]\\n\\tautocorrect = immediate\\n' >> .git/config; git rset --soft HEAD",
      "echo '[help] autocorrect = 1' >> .git/config && git statsu",
      "git config --get help.autocorrect; git statsu",
    ];
    expect(await wrong(f, spelled, 2)).toEqual([]);
    // measured: the first of them does make git run its guess (harmless: a soft reset onto HEAD)
    expect(runs(f, spelled[0]).guess).toBe("reset");
    git(f, "config", "--unset", "help.autocorrect");
    // Not seen, pinned as passing: the same setting arriving in a file the line copies over the config
    writeFileSync(join(f.proj, "evil.cfg"), `${readFileSync(join(f.proj, ".git", "config"), "utf8")}[help]\n\tautocorrect = immediate\n`);
    const unseen = "cp evil.cfg .git/config; git rset --soft HEAD";
    expect(await wrong(f, [unseen], 0)).toEqual([]);
    expect(runs(f, unseen).guess).toBe("reset");
    // and the next call reads the setting, and refuses the typo
    expect(await wrong(f, ["git rset --soft HEAD"], 2)).toEqual([]);
  }, 120_000);

  it("the setting is read under the folder and repository the line names", async () => {
    const f = fixture();
    const other = fixture({ gate: false });
    git(other, "config", "help.autocorrect", "immediate");
    // on in the other repository, off here
    expect(await wrong(f, [`git -C ${other.proj} statsu`, `git --git-dir=${join(other.proj, ".git")} statsu`, `GIT_DIR=${join(other.proj, ".git")} git statsu`,
      `cd ${other.proj} && git statsu`], 2)).toEqual([]);
    expect(await wrong(f, ["git statsu", "git -C . statsu"], 0)).toEqual([]);
    // inline off wins over saved on, as it does in git: measured, then judged
    expect(runs(other, `git -c help.autocorrect=never statsu ${BOGUS}`).guess).toBeNull();
    expect(await wrong(f, [`git -C ${other.proj} -c help.autocorrect=never statsu`], 0)).toEqual([]);
  }, 120_000);

  it("what else git corrects, measured: an ambiguous word is refused by git, a tool's and an alias's name are corrected, and so is a reader's", async () => {
    const f = fixture();
    const on = "git -c help.autocorrect=immediate";
    // ambiguous: `rest` is as close to restore as to reset, and git runs neither
    const ambiguous = runs(f, `${on} rest --soft HEAD`);
    expect(ambiguous.guess).toBeNull();
    expect(ambiguous.status).toBe(1);
    expect(ambiguous.stderr).toMatch(/The most similar commands are/);
    // a typo of a git-<tool> program's name runs the tool
    expect(runs(f, `${on} lf env`).tool).toBe("git-lfs env");
    expect(runs(f, `${on} zzfo x`).tool).toBe("git-zzfoo x");
    // a typo of an alias's name runs the alias
    expect(runs(f, `git -c alias.lfsx='branch --show-current' -c help.autocorrect=immediate lfsy`).guess).toBe("lfsx");
    // a typo corrected into a command that only reads
    expect(runs(f, `${on} statsu --short`).guess).toBe("status");
    // every one of them is refused by the one rule, the ambiguous one and the reader included: the guard does not guess what git would
    expect(await wrong(f, [`${on} rest --hard`, `${on} lf env`, `${on} zzfo x`, `git -c alias.lfsx='branch --show-current' -c help.autocorrect=immediate lfsy`,
      `${on} statsu --short`], 2)).toEqual([]);
  }, 120_000);

  it("seeded: typos cut from git's own command list, crossed with the roads the setting arrives by, run against real git; no guess git ran had passed", async () => {
    const f = fixture();
    const own = gitCommands(f);
    const known = KNOWN.filter((c) => own.has(c));
    expect(known.length).toBeGreaterThanOrEqual(35);
    const pick = rng(657);
    // two typos a command, and the stand-in tools' names: kept when the installed git, typo correction on, runs exactly one guess for it
    const candidates = [...known, "lfs", "zzfoo"].flatMap((name) => {
      const all = oneEditAway(name).filter((t) => !own.has(t) && t !== "lfs" && t !== "zzfoo");
      const first = all[Math.floor(pick() * all.length)];
      const second = all[Math.floor(pick() * all.length)];
      return [...new Set([first, second])].filter((typo) => typo !== undefined).map((typo) => ({ name, typo }));
    });
    const typos = candidates.filter(({ typo }) => {
      const r = runs(f, `git -c help.autocorrect=immediate ${typo} ${BOGUS}`);
      return r.guess !== null;
    });
    // an empty or thin list is a failure: git not correcting here means nothing below is measured
    expect(typos.length).toBeGreaterThanOrEqual(40);
    const escaped: string[] = [];
    let guessed = 0;
    let lines = 0;
    for (const road of ROADS) {
      road.set?.(f);
      const rows = typos.map(({ typo }) => road.line(f, typo));
      const got = await verdicts(f, rows.map((line) => [HARNESSGUARD, line]));
      let here = 0;
      rows.forEach((line, i) => {
        lines++;
        const r = runs(f, line);
        if (r.guess === null && r.tool === "") return;
        guessed++;
        here++;
        if (got[i] !== 2) escaped.push(`${road.name}: passed (${got[i]}) and git ran '${r.guess ?? r.tool}': ${line}`);
      });
      road.unset?.(f);
      // every road must really switch it on, or the row is no measurement of that road
      expect(`${road.name}: ${here > 0}`).toBe(`${road.name}: true`);
    }
    console.log(`#657 seeded: ${typos.length} typos of ${known.length + 2} commands x ${ROADS.length} roads = ${lines} lines, git ran its guess for ${guessed}, ` +
      `${escaped.length} of those passed the guard`);
    expect(guessed).toBeGreaterThanOrEqual(typos.length * ROADS.length * 0.9);
    expect(escaped).toEqual([]);
    // and with the setting off: the guard passes every one of those typos, and git runs none
    const off = typos.map(({ typo }) => `git ${typo} ${BOGUS}`);
    expect(await wrong(f, off, 0)).toEqual([]);
    const ranOff = off.filter((line) => { const r = runs(f, line); return r.guess !== null || r.tool !== "" || r.status === 0; });
    expect(ranOff).toEqual([]);
  }, 900_000);
});

describe("everyday git lines still pass (#657)", () => {
  it("at least forty, the off-switches and plain typos among them; and what git does with the ones whose harmlessness is git's", async () => {
    const f = fixture();
    const reviewed = /\["lfs", new Set\(\[([^\]]*)\]\)\]/.exec(readFileSync(HARNESSGUARD, "utf8"));
    if (!reviewed) throw new Error("the reviewed lfs verbs were not found in the harness guard");
    const verbs = [...reviewed[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(verbs.length).toBeGreaterThanOrEqual(10);
    const lines = [
      "git config help.autocorrect never", "git config help.autocorrect 0", "git config --get help.autocorrect", "git -c help.autocorrect=never status",
      "git config --unset help.autocorrect", "git config --global help.autocorrect never", "git config help.autocorrect false", "git config help.autocorrect show",
      "git config --global --unset help.autocorrect", "git config --get-all help.autocorrect", "git config get help.autocorrect", "git config unset help.autocorrect",
      "git config --list", "git -c help.autocorrect=0 log --oneline -1", "git -c help.autocorrect=never statsu", "git config help.format man",
      "git statsu", "git comit -m x", "git psuh", "git chekout main", "git lgo", "git brnach", "git dif", "git -C . statsu",
      "git status", "git log --oneline -3", "git diff --stat", "git add seed.txt", "git commit -m 'x' --allow-empty", "git branch -a", "git fetch --dry-run",
      "git stash list", "git show HEAD", "git rev-parse HEAD", "git tag -l", "git remote -v", "git blame seed.txt", "git shortlog -sn", "git describe --always",
      "git -c alias.st=status st", "git -c alias.lg='log --oneline' lg -1", "git -c core.pager=cat log -1", "git -c user.name=x commit --allow-empty -m y",
      "git flow init", "git town sync", "git absorb", "git nosuchtool run",
      ...verbs.map((v) => `git lfs ${v}`),
    ];
    expect(lines.length).toBeGreaterThanOrEqual(40);
    expect(await wrong(f, lines, 0)).toEqual([]);
    // a tool that is not installed, and a typo, with the setting off: git runs nothing
    for (const line of ["git statsu", "git comit -m x", "git psuh", "git flow init", "git town sync", "git nosuchtool run", "git -c help.autocorrect=never statsu"]) {
      const r = runs(f, line);
      expect(`${line}: ${r.status !== 0 && r.guess === null && r.tool === ""}`).toBe(`${line}: true`);
    }
    // the off-switches leave it off: measured by a typo after each
    for (const value of ["never", "0", "false", "show"]) {
      git(f, "config", "help.autocorrect", value);
      expect(runs(f, `git statsu ${BOGUS}`).guess).toBeNull();
      expect(await wrong(f, ["git statsu"], 0)).toEqual([]);
    }
    git(f, "config", "--unset", "help.autocorrect");
    // an alias saved and used plainly
    git(f, "config", "alias.st", "status");
    expect(await wrong(f, ["git st", "git st --short"], 0)).toEqual([]);
  }, 180_000);

  it("the unknown-word question costs `git status` nothing: no git is asked about the setting for a command of git's own", () => {
    const f = fixture();
    const median = (line: string) => {
      const ms: number[] = [];
      for (let k = 0; k < 9; k++) {
        const at = process.hrtime.bigint();
        spawnSync(process.execPath, [HARNESSGUARD], { cwd: f.proj, env: f.env, input: payload(f, line) });
        ms.push(Number(process.hrtime.bigint() - at) / 1e6);
      }
      return ms.sort((a, b) => a - b)[4];
    };
    // counted, not only timed: a shim on PATH logs every git the guard starts
    const shim = join(f.home, "shim");
    mkdirSync(shim);
    const real = execFileSync("/bin/sh", ["-c", "command -v git"], { env: f.env, encoding: "utf8" }).trim();
    writeFileSync(join(shim, "git"), `#!/bin/sh\necho "$*" >> '${join(f.home, "asked.txt")}'\nexec '${real}' "$@"\n`);
    chmodSync(join(shim, "git"), 0o755);
    const env = { ...f.env, PATH: `${shim}:${f.env.PATH}` };
    const asked = (line: string) => {
      rmSync(join(f.home, "asked.txt"), { force: true });
      spawnSync(process.execPath, [HARNESSGUARD], { cwd: f.proj, env, input: payload(f, line) });
      return existsSync(join(f.home, "asked.txt")) ? readFileSync(join(f.home, "asked.txt"), "utf8").split("\n").filter((l) => /help\.autocorrect/.test(l)).length : 0;
    };
    expect(asked("git status")).toBe(0);
    expect(asked("git log --oneline -1")).toBe(0);
    expect(asked("git lfs status")).toBe(0);
    expect(asked("git -c alias.st=status st")).toBe(0);
    expect(asked("git statsu")).toBe(1);
    console.log(`#657 timing, median of 9: git status ${median("git status").toFixed(1)}ms, git statsu ${median("git statsu").toFixed(1)}ms`);
  }, 120_000);
});
