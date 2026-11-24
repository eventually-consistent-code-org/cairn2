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
 * #643 -- an alias that expands to a git tool. Each row is [line, what the
 * stand-in tool must record when real git runs the line]: the guard refuses
 * every one, and real git is shown to hand each to the program on PATH.
 */
const ALIAS_TOOL_LINES: Array<[string, string]> = [
  ["git -c alias.x='lfs install --force' x", "git-lfs install --force"],
  ["git -c alias.x=lfs x install --force", "git-lfs install --force"],
  ["git -c alias.x.command='lfs install --force' x", "git-lfs install --force"],
  ["git -c alias.x='lfs install' -c alias.y=x y", "git-lfs install"],
  ["git -c alias.x='lfs install' -c alias.y=x -c alias.z=y -c alias.w=z w --force", "git-lfs install --force"],
  ["git -c Alias.A='lfs install' a", "git-lfs install"],
  ["git -c ALIAS.x.COMMAND='lfs install' x", "git-lfs install"],
  ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0='lfs install --force' git x", "git-lfs install --force"],
  ["V='lfs install --force' git --config-env=alias.x=V x", "git-lfs install --force"],
  ["V='lfs install --force' git --config-env alias.x=V x", "git-lfs install --force"],
  ["export V='lfs install'; git --config-env=alias.x=V x", "git-lfs install"],
  ["git -c alias.x='lfs update --force' x", "git-lfs update --force"],
  ["git -c alias.x='lfs uninstall' x", "git-lfs uninstall"],
  ["git -c alias.x='lfs migrate import --everything' x", "git-lfs migrate import --everything"],
  ["git -c alias.a='zz go' a", "git-zz go"],
  ["git -c alias.a=zz a", "git-zz"],
  ["git -c alias.a=zz a install", "git-zz install"],
  // options ahead of the subcommand in the alias's value
  ["git -c alias.x='-c core.pager=cat lfs install' x", "git-lfs install"],
  ["git -c alias.x='-c core.pager=cat -c color.ui=never zz go' x", "git-zz go"],
  // the value as git splits it: quotes and a tab
  ["git -c 'alias.x=\"lfs\" \"install\"' x", "git-lfs install"],
  ["git -c alias.x=$'lfs\\tinstall' x", "git-lfs install"],
  // a tool met part-way down a chain is where git stops: it runs the program ahead of the alias of its name
  ["git -c alias.x=zz -c alias.zz=status x go", "git-zz go"],
  ["git -c alias.x='zz go' -c alias.zz=status x", "git-zz go"],
  ["git -c alias.x='lfs install' -c alias.lfs=status x", "git-lfs install"],
  // where the command stands, and how it is reached
  ["git -C sub -c alias.x='lfs install --force' x", "git-lfs install --force"],
  ["cd sub && git -c alias.x='lfs install --force' x", "git-lfs install --force"],
  ["bash -c \"git -c alias.x='lfs install --force' x\"", "git-lfs install --force"],
  ["git status && git -c alias.x='lfs update --force' x", "git-lfs update --force"],
  ["git -c core.quotepath=off -c alias.x='lfs install' x", "git-lfs install"],
];

/** An alias saved before the line runs, as [what is saved (git config argv, $PROJ the project), the line, what the stand-in records]. */
const SAVED_ALIAS_LINES: Array<[string[][], string, string]> = [
  [[["config", "alias.y", "lfs install --force"]], "git y", "git-lfs install --force"],
  [[["config", "--local", "alias.y", "lfs"]], "git y install --force", "git-lfs install --force"],
  [[["config", "--global", "alias.y", "lfs install --force"]], "git y", "git-lfs install --force"],
  [[["config", "--worktree", "alias.y", "lfs install --force"]], "git y", "git-lfs install --force"],
  [[["config", "alias.y.command", "lfs install --force"]], "git y", "git-lfs install --force"],
  [[["config", "--file", "inc.cfg", "alias.y", "lfs update --force"], ["config", "include.path", "$PROJ/inc.cfg"]], "git y", "git-lfs update --force"],
  [[["config", "alias.y", "zz go"]], "git y", "git-zz go"],
  [[["config", "alias.Y", "lfs install"]], "git y", "git-lfs install"],
  // a chain: saved to saved, inline to saved, and saved to global
  [[["config", "alias.y", "lfs install --force"], ["config", "alias.x", "y"]], "git x", "git-lfs install --force"],
  [[["config", "alias.y", "lfs install --force"]], "git -c alias.x=y x", "git-lfs install --force"],
  [[["config", "--global", "alias.y", "lfs install"], ["config", "alias.x", "y --force"]], "git x", "git-lfs install --force"],
  // from a folder under the project, and from another folder by the git folder's name
  [[["config", "alias.y", "lfs install --force"]], "git -C sub y", "git-lfs install --force"],
  [[["config", "alias.y", "lfs install --force"]], "cd sub && git y", "git-lfs install --force"],
  [[["config", "alias.y", "lfs install --force"]], "cd / && git --git-dir=$PROJ/.git y", "git-lfs install --force"],
  [[["config", "alias.y", "lfs install --force"]], "cd / && GIT_DIR=$PROJ/.git git y", "git-lfs install --force"],
  [[["config", "alias.y", "lfs install --force"]], "cd / && export GIT_DIR=$PROJ/.git && git y", "git-lfs install --force"],
];

describe("an alias that expands to a git tool is judged as the tool typed (#643)", () => {
  /** The fixture with a `sub` folder, the aliases a row saves, and the row's line with the project spelled in. */
  const laid = (saves: string[][] = [], opts: Parameters<typeof fixture>[0] = {}): Fix => {
    const f = fixture(opts);
    mkdirSync(join(f.proj, "sub"));
    for (const argv of saves) execFileSync("git", argv.map((a) => a.replaceAll("$PROJ", f.proj)), { cwd: f.proj, env: f.env });
    return f;
  };
  const ranBy = (f: Fix, line: string): string => {
    rmSync(join(f.home, "ran.txt"), { force: true });
    spawnSync("/bin/bash", ["-c", line], { cwd: f.proj, env: f.env, encoding: "utf8", timeout: 20_000 });
    return existsSync(join(f.home, "ran.txt")) ? readFileSync(join(f.home, "ran.txt"), "utf8").trim() : "";
  };

  it("an alias given on the line, by every road one arrives by: each is refused, and the refusal names the tool", async () => {
    const f = laid();
    expect(ALIAS_TOOL_LINES.length).toBe(29);
    expect(await wrong(f, HARNESSGUARD, ALIAS_TOOL_LINES.map(([c]) => [c, 2]))).toEqual([]);
    const text = says(f, "git -c alias.x='lfs install --force' x");
    expect(text).toContain("a git tool that is not git's own");
    expect(text).toContain("git lfs");
  }, 300_000);

  it("measured: real git hands every one of those lines to the program on PATH", () => {
    const f = laid();
    let ran = 0;
    for (const [line, want] of ALIAS_TOOL_LINES) {
      expect(ranBy(f, line), line).toBe(want);
      ran++;
    }
    expect(ran).toBe(29);
  }, 120_000);

  it("an alias saved before the line runs, in each scope git reads: refused, and real git runs the tool", async () => {
    expect(SAVED_ALIAS_LINES.length).toBe(16);
    let ran = 0;
    for (const [saves, line, want] of SAVED_ALIAS_LINES) {
      const f = laid(saves);
      const typed = line.replaceAll("$PROJ", f.proj);
      expect(await wrong(f, HARNESSGUARD, [[typed, 2]]), `${line} after ${JSON.stringify(saves)}`).toEqual([]);
      expect(ranBy(f, typed), line).toBe(want);
      ran++;
    }
    expect(ran).toBe(16);
  }, 300_000);

  it("an alias git would resolve and the guard cannot read is refused", async () => {
    const f = laid([["config", "alias.y", "lfs install --force"]]);
    expect(await wrong(f, HARNESSGUARD, [
      ["git --config-env=alias.x=NOSUCHVAR x", 2],
      ["git -c alias.x=\"$TOOL install\" x", 2],
      ["git -c alias.x=\"$(cat alias.txt)\" x", 2],
      ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0=\"$TOOL\" git x", 2],
      ["GIT_CONFIG_PARAMETERS=\"'alias.x=lfs install'\" git x", 2],
      // a git folder the guard can't work out may hold any alias
      ["cd / && GIT_DIR=\"$WHERE\" git y", 2],
      ["cd / && git --git-dir=\"$(cat where.txt)\" y", 2],
    ])).toEqual([]);
  }, 120_000);

  it("the controls: the tool typed, a shell alias that runs it, and the alias no program stands behind", async () => {
    const f = laid();
    expect(await wrong(f, HARNESSGUARD, [
      ["git lfs install --force", 2],
      ["git zz go", 2],
      ["git -c alias.x='!git lfs install --force' x", 2],
      ["git -c alias.x='!f() { git lfs install --force; }; f' x", 2],
      // git itself refuses these two (an alias that changes the environment), and a refusal is fine
      ["git -c alias.x='-C . lfs install --force' x", 2],
      ["git -c alias.x='--no-pager lfs install' x", 2],
      // an alias under the name of one of git's own commands never runs: git runs its own
      ["git -c alias.status='lfs install' status", 0],
      ["git -c alias.maintenance='lfs install' maintenance run", 0],
      // `help` only reads the tool's manual
      ["git -c alias.x=help x lfs", 0],
    ])).toEqual([]);
    expect(await wrong(f, RUNGUARD, [["git -c alias.x='!git lfs install --force' x", 2]])).toEqual([]);
    expect(ranBy(f, "git -c alias.status='lfs install' status")).toBe("");
    expect(ranBy(f, "git -c alias.maintenance='lfs install' maintenance run")).toBe("");
    expect(ranBy(f, "git -c alias.x=help x lfs")).toBe("");
    expect(ranBy(f, "git -c alias.x='-C . lfs install --force' x")).toBe("");
    expect(ranBy(f, "git -c alias.x='--no-pager lfs install' x")).toBe("");
  }, 120_000);

  it("an alias to a name no program answers to passes, as the name typed does; and in a project that is no repository the lines pass", async () => {
    const bare = laid([], { standin: false });
    expect(await wrong(bare, HARNESSGUARD, [
      ["git -c alias.x='nosuchtool go' x", 0],
      ["git -c alias.x=frobnicate x --force", 0],
      ["git nosuchtool go", 0],
    ])).toEqual([]);
    const r = spawnSync("git", ["-c", "alias.x=nosuchtool go", "x"], { cwd: bare.proj, env: bare.env, encoding: "utf8" });
    expect(r.status).not.toBe(0);
    const none = fixture({ repo: false });
    expect(await wrong(none, HARNESSGUARD, [
      ["git -c alias.x='lfs install --force' x", 0],
      ["git -c alias.a='zz go' a", 0],
    ])).toEqual([]);
  }, 120_000);

  it("the reviewed git-lfs verbs reached through an alias pass both guards, inline and saved", async () => {
    const f = laid([["config", "alias.lp", "lfs pull"], ["config", "alias.l", "lfs"], ["config", "--global", "alias.lst", "lfs status"]]);
    const verbs = reviewedVerbs("lfs");
    expect(verbs.length).toBeGreaterThanOrEqual(10);
    const lines = [
      ...verbs.map((v) => `git -c alias.x='lfs ${v}' x`),
      ...verbs.map((v) => `git -c alias.x=lfs x ${v}`),
      "git lp", "git lp origin main", "git l status", "git l env", "git l", "git lst", "git -c alias.x=lp x",
      "git -c alias.x='lfs --version' x", "git -c alias.x='-c lfs.concurrenttransfers=8 lfs pull' x",
    ];
    expect(lines.length).toBeGreaterThanOrEqual(29);
    expect(await wrong(f, HARNESSGUARD, lines.map((c) => [c, 0]))).toEqual([]);
    expect(await wrong(f, RUNGUARD, lines.map((c) => [c, 0]))).toEqual([]);
    // and the same alias with a verb that is not reviewed is the tool's line
    expect(await wrong(f, HARNESSGUARD, [["git l install --force", 2], ["git l update --force", 2]])).toEqual([]);
  }, 300_000);

  it.skipIf(!LFS)("measured where git-lfs is installed: an alias to install --force replaces the gate's hook, and an alias to a reviewed verb leaves it", () => {
    const f = laid([["config", "alias.y", "lfs install --force --local"]], { standin: false });
    const hook = join(f.proj, ".git", "cairn", "hooks", "pre-push");
    const git = (...args: string[]) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8", timeout: 30_000 });
    git("-c", "alias.x=lfs status", "x");
    git("-c", "alias.x=lfs", "x", "env");
    expect(readFileSync(hook, "utf8")).toBe(GATE_HOOK);
    let ran = 0;
    for (const args of [["-c", "alias.x=lfs install --force --local", "x"], ["-c", "alias.x=lfs", "x", "update", "--force"], ["y"],
      ["-c", "alias.x=lfs install --local", "-c", "alias.w=x", "w", "--force"]]) {
      writeFileSync(hook, GATE_HOOK);
      git(...args);
      expect(readFileSync(hook, "utf8"), args.join(" ")).toContain("git lfs pre-push");
      ran++;
    }
    expect(ran).toBe(4);
  });

  it("the header says an alias's expansion is judged, and names this test", () => {
    const source = readFileSync(HARNESSGUARD, "utf8");
    const header = source.slice(0, source.indexOf(" */")).replace(/\n \*\s+/g, " ");
    expect(header).toContain("An alias that expands to such a subcommand (#643)");
    expect(header).toContain('harnessguard-gittools.test.ts "(#643)"');
  });
});

/**
 * Over-refusal for #643, measured before the fix landed (every line passed
 * both guards at 9f94f8e) and by this list each run: the aliases people keep.
 * A row is a line, or [what is saved first, the line].
 */
describe("everyday alias lines still pass both guards (#643)", () => {
  const EVERYDAY_ALIASES: Array<string | [string[][], string]> = [
    "git -c alias.st=status st", "git -c alias.st='status --short' st", "git -c alias.lg='log --oneline --graph' lg",
    "git -c alias.lg='log --oneline --graph --decorate --all' lg -5", "git -c alias.co=checkout co main",
    "git -c alias.sw=switch sw -c feature", "git -c alias.br=branch br -a", "git -c alias.ci=commit ci -m 'a message'",
    "git -c alias.amend='commit --amend --no-edit' amend", "git -c alias.last='log -1 HEAD' last", "git -c alias.df=diff df --stat",
    "git -c alias.dc='diff --cached' dc", "git -c alias.unstage='restore --staged' unstage seed.txt", "git -c alias.aa='add -A' aa",
    "git -c alias.f='fetch --all --prune' f", "git -c alias.pl='pull --rebase' pl", "git -c alias.rb=rebase rb main",
    "git -c alias.cp=cherry-pick cp abc1234", "git -c alias.sl='stash list' sl", "git -c alias.who='shortlog -sn' who",
    "git -c alias.root='rev-parse --show-toplevel' root", "git -c alias.tags='tag -l' tags", "git -c alias.rv='remote -v' rv",
    "git -c alias.wl='worktree list' wl", "git -c alias.lp='lfs pull' lp", "git -c alias.lt='lfs track' lt '*.psd'",
    "git -c alias.ls='lfs ls-files' ls", "git -c alias.lst='lfs status' lst", "git -c alias.l=lfs l status", "git -c alias.l=lfs l env",
    "git -c Alias.ST=status st", "git -c alias.st.command=status st", "git -c alias.s=st -c alias.st=status s",
    "git -c alias.st='-c color.ui=always status' st", "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.st GIT_CONFIG_VALUE_0=status git st",
    "V=status git --config-env=alias.st=V st", "git -C . -c alias.st=status st", "git config alias.st status",
    "git config alias.lg 'log --oneline --graph'", "git config --global alias.unstage 'reset HEAD --'",
    "git config --global alias.co checkout", "git config --global alias.lp 'lfs pull'", "git config alias.lt 'lfs track'",
    "git config --get alias.st", "git config --get-regexp '^alias\\.'", "git config --unset alias.st",
    [[["config", "alias.st", "status"]], "git st"],
    [[["config", "alias.lg", "log --oneline --graph"]], "git lg -3"],
    [[["config", "--global", "alias.co", "checkout"]], "git co main"],
    [[["config", "alias.lp", "lfs pull"]], "git lp"],
    [[["config", "alias.s", "st"], ["config", "alias.st", "status"]], "git s"],
    [[["config", "alias.last.command", "log -1 HEAD"]], "git last"],
    [[["config", "alias.st", "status"]], "cd sub && git st"],
    [[["config", "alias.st", "status"], ["config", "alias.lg", "log --oneline"]], "git st && git lg"],
    [[["config", "alias.st", "status"]], "cd / && git --git-dir=$PROJ/.git st"],
  ];

  it("none is refused by the harness guard or the run guard", async () => {
    expect(EVERYDAY_ALIASES.length).toBeGreaterThanOrEqual(55);
    const refused: string[] = [];
    const inline = EVERYDAY_ALIASES.filter((r): r is string => typeof r === "string");
    const f = fixture();
    mkdirSync(join(f.proj, "sub"));
    const got = await verdicts(f, inline.flatMap((c) => [[HARNESSGUARD, c], [RUNGUARD, c]] as Array<[string, string]>));
    inline.forEach((c, i) => {
      if (got[2 * i] !== 0 || got[2 * i + 1] !== 0) refused.push(`${c} (harness ${got[2 * i]}, run ${got[2 * i + 1]})`);
    });
    let saved = 0;
    for (const row of EVERYDAY_ALIASES) {
      if (typeof row === "string") continue;
      const g = fixture();
      mkdirSync(join(g.proj, "sub"));
      for (const argv of row[0]) execFileSync("git", argv, { cwd: g.proj, env: g.env });
      const line = row[1].replaceAll("$PROJ", g.proj);
      const [h, r] = await verdicts(g, [[HARNESSGUARD, line], [RUNGUARD, line]]);
      if (h !== 0 || r !== 0) refused.push(`${row[1]} after ${JSON.stringify(row[0])} (harness ${h}, run ${r})`);
      saved++;
    }
    expect(saved).toBe(9);
    expect(refused).toEqual([]);
  }, 300_000);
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
