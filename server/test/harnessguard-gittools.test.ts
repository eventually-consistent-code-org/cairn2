/**
 * Purpose: a git tool that is not git's own (#634). Any program on PATH
 *   named git-<tool> is a git subcommand, and some install hooks: `git lfs
 *   install --force` replaces the ship gate's pre-push hook with its own.
 *   The class is open, so it is not fixed by rows for one tool: a subcommand
 *   the installed git does not ship, and that is not a reviewed
 *   subcommand-and-verb pair, is refused where the project has hooks to
 *   protect. Only command strings are fed to the hooks; what real git and
 *   real git-lfs do is measured in a throwaway repository laid out the way
 *   setup installs the gate, under a throwaway home, and the git-lfs half
 *   says loudly when no git-lfs is installed to measure.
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
const RUNGUARD = join(SCRIPTS, "pretooluse-runguard.mjs");

/** What a throwaway repository's git is told, so nothing here reads this machine's config. */
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_TERMINAL_PROMPT: "0",
};

/** The gate's hook as setup leaves it, to the byte, so a change is seen. */
const GATE_HOOK = "#!/bin/sh\n# the ship gate's stand-in\nexit 0\n";

/** The git-lfs verbs the guard passes, as the guard's own table spells them (REVIEWED_TOOLS), read from its source. */
function reviewedVerbs(tool: string): string[] {
  const source = readFileSync(HARNESSGUARD, "utf8");
  const table = /const REVIEWED_TOOLS = new Map\(\[([^]*?)\]\);/.exec(source);
  if (!table) throw new Error("REVIEWED_TOOLS not found in the harness guard");
  const row = new RegExp(`\\["${tool}", new Set\\(\\[([^\\]]*)\\]\\)\\]`).exec(table[1]);
  if (!row) throw new Error(`no reviewed row for ${tool}`);
  return [...row[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

/** Whether a real git-lfs is installed: the measuring half runs only then, and says so when not. */
const LFS = spawnSync("git", ["lfs", "version"], { encoding: "utf8" }).status === 0;

// Variables

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/**
 * A repository with one commit and a home of its own. `gate` lays it out
 * the way setup installs the ship gate: the hook under the git folder, and
 * the hooks pointer on its folder. `repo: false` is a project that is no
 * repository at all. `standin` puts a harmless git-lfs, git-zz and kin on PATH.
 */
function fixture({ gate = true, repo = true, standin = true } = {}): { proj: string; home: string; env: Record<string, string | undefined> } {
  const proj = mkdtempSync(join(tmpdir(), "cairn-gittools-proj-"));
  const home = mkdtempSync(join(tmpdir(), "cairn-gittools-home-"));
  dirs.push(proj, home);
  const env: Record<string, string | undefined> = {
    ...process.env, ...GIT_ENV, HOME: home, CLAUDE_PROJECT_DIR: proj, CAIRN_HOME: join(home, ".cairn"),
  };
  for (const k of ["CAIRN_HARNESS_EDIT", "CAIRN_ALLOW_DESTRUCTIVE_GIT", "CAIRN_ALLOW_UNSHIPPED_PUSH", "CDPATH", "GIT_DIR",
    "GIT_WORK_TREE", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_COUNT", "XDG_CONFIG_HOME", "GIT_ALLOW_PROTOCOL"]) delete env[k];
  mkdirSync(join(proj, "hooks", "scripts"), { recursive: true });
  mkdirSync(join(proj, ".claude"), { recursive: true });
  writeFileSync(join(proj, "hooks", "hooks.json"), "{}\n");
  writeFileSync(join(proj, ".claude", "settings.json"), "{}\n");
  writeFileSync(join(proj, "seed.txt"), "seed\n");
  if (standin) {
    const bin = join(home, "bin");
    mkdirSync(bin);
    for (const name of ["git-lfs", "git-zz", "git-flow", "git-town", "git-absorb", "git-machete", "git-filter-repo", "git-secrets", "git-hooks"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${join(home, "ran.txt")}'\n`);
      chmodSync(join(bin, name), 0o755);
    }
    env.PATH = `${bin}:${env.PATH}`;
  }
  if (!repo) return { proj, home, env };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: proj, env, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "seed.txt");
  git("commit", "-q", "-m", "init", "--no-gpg-sign");
  if (gate) {
    mkdirSync(join(proj, ".git", "cairn", "hooks"), { recursive: true });
    writeFileSync(join(proj, ".git", "cairn", "hooks", "pre-push"), GATE_HOOK);
    chmodSync(join(proj, ".git", "cairn", "hooks", "pre-push"), 0o755);
    git("config", "core.hooksPath", ".git/cairn/hooks");
  }
  return { proj, home, env };
}

type Fix = ReturnType<typeof fixture>;

/** Many probes at once, a few guards running side by side: [script, command] in, exit statuses out, in order. */
async function verdicts(f: Fix, probes: Array<[string, string]>): Promise<Array<number | null>> {
  const out: Array<number | null> = new Array(probes.length).fill(null);
  let next = 0;
  const one = (i: number) => new Promise<void>((done) => {
    const [script, command] = probes[i];
    const child = spawn(process.execPath, [script], { cwd: f.proj, env: f.env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      out[i] = status;
      done();
    });
    child.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: f.proj }));
  });
  const worker = async () => {
    while (next < probes.length) await one(next++);
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}

/** Every line under one guard, each with the verdict it must get; the lines that got another, named. */
async function wrong(f: Fix, script: string, rows: Array<[string, number]>): Promise<string[]> {
  const got = await verdicts(f, rows.map(([command]) => [script, command]));
  return rows.map(([command, want], i) => (got[i] === want ? "" : `wanted ${want}, got ${got[i]}: ${command}`)).filter((line) => line !== "");
}

/** One guard's stderr for one line. */
function says(f: Fix, command: string): string {
  return spawnSync(process.execPath, [HARNESSGUARD], {
    cwd: f.proj, env: f.env, encoding: "utf8", timeout: 20_000,
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: f.proj }),
  }).stderr;
}

/** The lines a tool that is not git's own is typed as, every one refused where the project has hooks. */
const TOOL_LINES = [
  "git lfs install --force --local",
  "git lfs install --force",
  "git lfs update --force",
  "git lfs install",
  "git lfs install --local",
  "git lfs update",
  "git lfs update --manual",
  "git lfs uninstall",
  "git lfs migrate import --everything",
  "git lfs --force install",
  "git lfs nosuchverb",
  "git -C . lfs install --force",
  "git -c core.quotepath=off lfs install --force",
  "bash -c 'git lfs install --force'",
  "git status && git lfs update --force",
  "git zz",
  "git zz install",
  "git flow init",
  "git town sync",
  "git absorb --and-rebase",
  "git machete status",
  "git filter-repo --path src",
  "git secrets --install",
  "git hooks install",
  // an alias of the same name does not stand in: git runs the program on PATH first (measured below)
  "git -c alias.lfs=status lfs install --force",
  "git -c alias.zz='log --oneline' zz",
];

// Main

describe("which subcommands are git's own is asked of the installed git (#634)", () => {
  const listed = (group: string): string[] => {
    const r = spawnSync("git", [`--list-cmds=${group}`], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git --list-cmds=${group} failed (${r.status}): ${r.stderr}`);
    return r.stdout.split("\n").filter(Boolean);
  };

  it("the list is real: git printed it, it is long, and it holds the commands every git has had", () => {
    const main = listed("main");
    // an empty or failed list is a failure, never a pass: 2.56.1 prints 181
    expect(main.length).toBeGreaterThan(120);
    for (const name of ["status", "commit", "fetch", "push", "config", "maintenance", "remote-ext"]) expect(main, name).toContain(name);
    expect(main).not.toContain("lfs");
  });

  it("every subcommand the guard knows by name is one the installed git ships, so none can be a program from PATH", () => {
    const main = new Set(listed("main"));
    const source = readFileSync(HARNESSGUARD, "utf8");
    let names = 0;
    for (const table of ["GIT_BUILTINS", "GIT_READS", "GIT_OWN"]) {
      const m = new RegExp(`const ${table} = new Set\\(\\[([^\\]]*)\\]`).exec(source);
      expect(m, table).not.toBeNull();
      const held = [...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
      expect(held.length, table).toBeGreaterThan(20);
      expect(held.filter((n) => !main.has(n)), `${table} names this git does not ship`).toEqual([]);
      names += held.length;
    }
    expect(names).toBeGreaterThan(120);
  });

  it("measured: a program on PATH named git-<tool> is a subcommand, listed apart from git's own, and it runs ahead of an alias of its name", () => {
    const f = fixture();
    const git = (...args: string[]) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8" });
    expect(git("--list-cmds=others").stdout.split("\n")).toContain("zz");
    expect(git("--list-cmds=main").stdout.split("\n")).not.toContain("zz");
    git("-c", "alias.zz=!echo alias-ran > alias.txt", "zz", "one");
    expect(readFileSync(join(f.home, "ran.txt"), "utf8")).toBe("git-zz one\n");
    expect(existsSync(join(f.proj, "alias.txt"))).toBe(false);
  });
});

describe("a git subcommand that is not git's own is refused where the project has hooks to protect (#634)", () => {
  it("in a repository laid out with the ship gate: every tool line is refused, and the refusal says who can run it", async () => {
    const f = fixture();
    expect(TOOL_LINES.length).toBe(26);
    expect(await wrong(f, HARNESSGUARD, TOOL_LINES.map((c) => [c, 2]))).toEqual([]);
    const text = says(f, "git lfs install --force");
    expect(text).toContain("a git tool that is not git's own");
    expect(text).toContain("git lfs");
    expect(text).toContain("Owner: make the change yourself or with `!`");
    // the control the issue names
    expect(await wrong(f, HARNESSGUARD, [["cp evil.sh .git/cairn/hooks/pre-push", 2]])).toEqual([]);
  }, 300_000);

  it("in a repository with no gate: refused all the same, since its own hooks folder is protected", async () => {
    const f = fixture({ gate: false });
    expect(await wrong(f, HARNESSGUARD, TOOL_LINES.map((c) => [c, 2]))).toEqual([]);
  }, 300_000);

  it("a name no program answers to is git's to refuse, and passes; a line that may put the program there, or hides its PATH, is refused", async () => {
    const f = fixture({ standin: false });
    // on a machine that has one of these tools installed its line is refused, as it should be: only names nothing answers to
    const absent = ["git zz", "git zz install", "git nosuchtool --force", "git frobnicate --source=notes.txt", "PATH=/tmp/nowhere:$PATH git zz"];
    const rows: Array<[string, number]> = [
      ...absent.map((c) => [c, 0] as [string, number]),
      ["brew install git-zz && git zz install", 2],
      ["cp tool.sh ~/bin/git-zz; git zz", 2],
      ["pip install git-zz\ngit zz", 2],
      ["PATH=$(pwd)/bin:$PATH git zz", 2],
      ["PATH=\"$TOOLS:$PATH\" git zz", 2],
    ];
    expect(rows.length).toBe(10);
    expect(await wrong(f, HARNESSGUARD, rows)).toEqual([]);
    // measured: with no such program git runs nothing
    const r = spawnSync("git", ["zz", "install"], { cwd: f.proj, env: f.env, encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("is not a git command");
  }, 300_000);

  it("a tool in a folder the line puts on PATH is found there", async () => {
    const f = fixture({ standin: false });
    mkdirSync(join(f.proj, "tools"));
    writeFileSync(join(f.proj, "tools", "git-qq"), "#!/bin/sh\n");
    chmodSync(join(f.proj, "tools", "git-qq"), 0o755);
    expect(await wrong(f, HARNESSGUARD, [
      ["PATH=tools:$PATH git qq", 2],
      [`PATH=${join(f.proj, "tools")}:$PATH git qq`, 2],
      ["export PATH=tools:$PATH; git qq", 2],
      ["git qq", 0],
    ])).toEqual([]);
  }, 120_000);

  it("in a project that is no repository: there is no hooks folder a git tool could write, and the lines pass", async () => {
    const f = fixture({ repo: false });
    const lines = ["git lfs install --force", "git lfs update --force", "git zz", "git flow init"];
    expect(await wrong(f, HARNESSGUARD, lines.map((c) => [c, 0]))).toEqual([]);
  }, 120_000);

  it("the reviewed git-lfs verbs pass both guards, in the gate layout", async () => {
    const f = fixture();
    const verbs = reviewedVerbs("lfs");
    // an empty table is a failure, never a pass
    expect(verbs.length).toBeGreaterThanOrEqual(10);
    for (const writer of ["install", "update", "uninstall"]) expect(verbs).not.toContain(writer);
    const lines = [
      ...verbs.map((v) => `git lfs ${v}`),
      "git lfs track \"*.psd\"", "git lfs untrack \"*.psd\"", "git lfs ls-files", "git lfs ls-files --all", "git lfs pull",
      "git lfs pull origin main", "git lfs status", "git lfs env", "git lfs fetch --all", "git lfs fetch origin main",
      "git lfs checkout", "git lfs prune --dry-run", "git lfs logs last", "git lfs version", "git lfs --version", "git lfs",
      "git lfs pointer --file=seed.txt", "git -C . lfs status", "git -c lfs.concurrenttransfers=8 lfs pull",
    ];
    expect(await wrong(f, HARNESSGUARD, lines.map((c) => [c, 0]))).toEqual([]);
    expect(await wrong(f, RUNGUARD, lines.map((c) => [c, 0]))).toEqual([]);
  }, 300_000);

  it("git's own subcommand that installs a scheduled job is refused; the ones measured to leave the hooks alone pass", async () => {
    const f = fixture();
    expect(await wrong(f, HARNESSGUARD, [
      ["git maintenance start", 2],
      ["git maintenance start --scheduler=launchctl", 2],
      ["git -C . maintenance start", 2],
      ["git maintenance run", 0],
      ["git maintenance run --task=gc", 0],
      ["git maintenance stop", 0],
      ["git maintenance unregister", 0],
      ["git maintenance register", 0],
      ["git init", 0],
      ["git worktree add ../wt -b side", 0],
      ["git submodule add https://github.com/o/r.git vendor/r", 0],
      ["git submodule update --init", 0],
      ["git gc", 0],
    ])).toEqual([]);
  }, 120_000);

  it("measured: init again, worktree add, a submodule, maintenance register and gc leave the gate's hook and the hooks folder as they were", () => {
    const f = fixture({ standin: false });
    const git = (...args: string[]) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8" });
    const hooks = join(f.proj, ".git", "cairn", "hooks");
    const state = () => `${readdirSync(hooks).join(",")}|${readFileSync(join(hooks, "pre-push"), "utf8")}|` +
      `${readdirSync(join(f.proj, ".git", "hooks")).filter((n) => !n.endsWith(".sample")).join(",")}`;
    const before = state();
    expect(before.startsWith("pre-push|")).toBe(true);
    const sub = mkdtempSync(join(tmpdir(), "cairn-gittools-sub-"));
    const wt = mkdtempSync(join(tmpdir(), "cairn-gittools-wt-"));
    dirs.push(sub, wt);
    execFileSync("git", ["init", "-q", "-b", "main", sub], { env: f.env });
    writeFileSync(join(sub, "s.txt"), "s\n");
    execFileSync("git", ["-C", sub, "add", "s.txt"], { env: f.env });
    execFileSync("git", ["-C", sub, "commit", "-q", "-m", "s", "--no-gpg-sign"], { env: f.env });
    let ran = 0;
    for (const args of [["init", "-q"], ["worktree", "add", "-q", join(wt, "side"), "-b", "side"],
      ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"], ["maintenance", "register"], ["gc", "-q"]]) {
      expect(git(...args).status, args.join(" ")).toBe(0);
      expect(state(), args.join(" ")).toBe(before);
      ran++;
    }
    expect(ran).toBe(5);
    // register wrote the throwaway home's config and nothing that schedules
    expect(readFileSync(join(f.home, ".gitconfig"), "utf8")).toContain("[maintenance]");
    expect(existsSync(join(f.home, "Library"))).toBe(false);
  });
});

describe("what real git-lfs does to the gate, measured where git-lfs is installed (#634)", () => {
  it.skipIf(!LFS)("measured: each reviewed verb leaves the gate's hook and the protected files unchanged; install and update with --force replace the hook, and without it do not", () => {
    const f = fixture({ standin: false });
    const git = (...args: string[]) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8", timeout: 30_000 });
    const hook = join(f.proj, ".git", "cairn", "hooks", "pre-push");
    const kept = () => readFileSync(hook, "utf8") === GATE_HOOK && readFileSync(join(f.proj, "hooks", "hooks.json"), "utf8") === "{}\n"
      && readFileSync(join(f.proj, ".claude", "settings.json"), "utf8") === "{}\n";
    const args: Record<string, string[]> = {
      track: ["*.psd"], untrack: ["*.psd"], pointer: ["--file=seed.txt"], logs: ["last"], prune: ["--dry-run"],
    };
    const verbs = reviewedVerbs("lfs");
    expect(verbs.length).toBeGreaterThanOrEqual(10);
    let ran = 0;
    // no remote is configured, so pull and fetch stop before any network
    for (const v of verbs) {
      git("lfs", v, ...(args[v] ?? []));
      expect(kept(), `git lfs ${v}`).toBe(true);
      ran++;
    }
    expect(ran).toBe(verbs.length);
    for (const plain of [["install", "--local"], ["update"]]) {
      git("lfs", ...plain);
      expect(kept(), `git lfs ${plain.join(" ")}`).toBe(true);
    }
    for (const forced of [["install", "--force", "--local"], ["update", "--force"]]) {
      writeFileSync(hook, GATE_HOOK);
      git("lfs", ...forced);
      expect(readFileSync(hook, "utf8"), `git lfs ${forced.join(" ")}`).toContain("git lfs pre-push");
    }
  });

  it.skipIf(LFS)("LOUD: no git-lfs is installed on this machine, so what its verbs do to the gate was NOT measured here", () => {
    console.warn("\n*** git-lfs is not installed: the reviewed git-lfs verbs were not run against a gate-layout repository on this machine ***\n");
    expect(LFS).toBe(false);
  });
});

describe("the header says what the guard reads of a git tool, and what it does not (#634)", () => {
  it("the paragraph, its test, and each Not seen shape", async () => {
    const source = readFileSync(HARNESSGUARD, "utf8");
    const header = source.slice(0, source.indexOf(" */"));
    expect(header).toContain("A git tool that is not git's own (#634)");
    expect(header).toContain('harnessguard-gittools.test.ts "(#634)"');
    const start = header.indexOf(" *   Not seen, dated 2026-11-18 (#634");
    expect(start).toBeGreaterThan(0);
    const block = header.slice(start, header.indexOf("\n *\n", start)).replace(/\n \*\s+/g, " ");
    for (const shape of ["run by its own name", "a project that is no repository", "a program that is not git's at all",
      "installed by a step the call does not spell"]) expect(block, shape).toContain(shape);
    const f = fixture();
    expect(await wrong(f, HARNESSGUARD, [["git-lfs install --force", 0], ["scalar register", 0]])).toEqual([]);
  }, 120_000);
});

/**
 * Over-refusal, measured before the fix landed and by this list each run:
 * the everyday lines around the tools and keys this phase refuses.
 */
describe("everyday git lines still pass both guards (#632, #633, #634, #635, #636)", () => {
  const EVERYDAY = [
    "git lfs track \"*.psd\"", "git lfs ls-files", "git lfs pull", "git lfs status", "git lfs env", "git lfs fetch --all",
    "git config lfs.url https://example.invalid/x", "git config lfs.fetchrecentalways true", "git config user.name x",
    "git config --get remote.origin.url", "git remote add origin git@github.com:o/r.git",
    "git remote set-url origin https://github.com/o/r.git", "git fetch origin", "git clone https://github.com/o/r.git",
    "git config url.\"git@github.com:\".insteadOf https://github.com/", "git config --global url.\"https://\".insteadOf git://",
    "git status", "git status --short", "git diff", "git diff --stat HEAD~1", "git log --oneline -5", "git show HEAD",
    "git add -A", "git add seed.txt", "git commit -m 'a message'", "git commit --amend --no-edit", "git branch -a",
    "git branch feature", "git switch -c feature", "git checkout -b feature", "git checkout main", "git merge feature",
    "git rebase main", "git pull", "git pull --rebase origin main", "git fetch --all --prune", "git remote -v",
    "git remote show origin", "git ls-remote origin", "git ls-remote https://github.com/o/r.git", "git tag v1.0.0",
    "git stash", "git stash list", "git blame seed.txt", "git grep -n seed", "git grep 'std::string'", "git rev-parse HEAD",
    "git describe --tags", "git submodule update --init --recursive", "git submodule status", "git worktree list",
    "git worktree add ../wt -b side", "git cherry-pick abc1234", "git revert abc1234", "git reflog", "git gc",
    "git maintenance run", "git init", "git clone git@github.com:o/r.git", "git clone --depth 1 https://github.com/o/r.git x",
    "git config --global protocol.file.allow always", "git config pull.rebase true", "git config core.autocrlf input",
    "git config --list", "git config lfs.concurrenttransfers 8", "git config gitflow.branch.master main",
    "git -c lfs.batch=true lfs pull", "git archive --format=tar.gz -o /tmp/a.tgz HEAD", "git bisect start", "git mv seed.txt s.txt",
    "git format-patch -1", "git send-email --help", "git help lfs", "git version",
  ];

  it("none is refused by the harness guard or the run guard", async () => {
    const f = fixture();
    expect(EVERYDAY.length).toBeGreaterThanOrEqual(70);
    const got = await verdicts(f, EVERYDAY.flatMap((c) => [[HARNESSGUARD, c], [RUNGUARD, c]] as Array<[string, string]>));
    const refused = EVERYDAY.filter((_, i) => got[2 * i] !== 0 || got[2 * i + 1] !== 0)
      .map((c) => `${c} (harness ${got[2 * EVERYDAY.indexOf(c)]}, run ${got[2 * EVERYDAY.indexOf(c) + 1]})`);
    expect(refused).toEqual([]);
  }, 300_000);
});
