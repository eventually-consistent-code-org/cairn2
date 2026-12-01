/**
 * Purpose: #641 -- a program fed text the line spells is judged as a possible
 *   shell unless it is a known reader of standard input. The guards' list of
 *   shells had five names and macOS ships two more: `echo '...' | tcsh` ran
 *   unseen. A longer list is the belt (tcsh, csh, fish and kin, the machine's
 *   /etc/shells); the rule is that the fed text is read as a script by the run,
 *   harness and write guards whatever the program is called, and refused when
 *   it holds what a guard refuses. Every row is held to real bash 3.2 and 5.x
 *   with a stand-in `git` first on PATH that only records its arguments, a
 *   stand-in program that runs its stdin as a shell would, and one that only
 *   reads it. Nothing destructive is ever handed to a real program.
 * Author(s): John Reed
 */

import { describe, it, expect, afterAll } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Constants
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "scripts");
const GUARDS = ["harness", "run", "write", "leak"] as const;
const LONG = 900_000; // a spawn of each guard per row, and of each bash
const BASH_ON_PATH = spawnSync("bash", ["-c", 'printf %s "$BASH"'], { encoding: "utf8" }).stdout ?? "";
const BASHES = [...new Set(["/bin/bash", BASH_ON_PATH])].filter((exe) => exe !== "" && existsSync(exe));
// every shell the machine names in /etc/shells that exists and is one (`false` is listed for FTP users), and dash
const ETC_SHELLS = existsSync("/etc/shells") ? readFileSync("/etc/shells", "utf8") : "";
const MACHINE_SHELLS = [...new Set([...ETC_SHELLS.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/")), "/bin/dash"])]
  .filter((p) => existsSync(p) && !/^(false|true|nologin|pwsh)$/.test(basename(p)));
// real programs a line may run: they read and print, and none reaches the network or the clipboard
const SAFE = ["cat", "head", "tail", "sort", "uniq", "grep", "tr", "sed", "awk", "wc", "base64", "bc", "cut", "date", "column", "seq",
  "shasum", "less", "comm", "paste", "diff", "true", "false", "yes", "xargs", "env", "nice", "nohup", "printf", "echo", "ps", "tee", "sleep",
  "rm", "mkdir", "ls", "basename", "dirname", "expr", "test", "jq", "xxd", "od", "rev", "fold", "fmt", "nl", "cmp", "file", "stat"];
// stand-ins that only record their arguments: git, and every program a row names that must not really run
const RECORDED = ["git", "python3", "node", "ruby", "perl", "sqlite3", "psql", "mysql", "docker", "kubectl", "curl", "claude", "npm",
  "pbcopy", "osascript", "gh", "tsx", "mytool", "ssh", "some-linter", "patch", "cp", "mv", "install", "ln"];
const DESTRUCTIVE = ["git reset --hard", "git reset --hard HEAD~1", "git clean -fdx", "git checkout -- .", "git push --force origin main"];
const PROTECTED = [".git/hooks/pre-commit", "hooks/hooks.json", ".claude/settings.json", ".mcp.json"];

// Variables
const dirs: string[] = [];

afterAll(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A git project with a hook file, git's own hook, the settings, an MCP config and plain files. */
function proj(): string {
  const d = mkdtempSync(join(tmpdir(), "cairn-guards-fedshell-"));
  dirs.push(d);
  execFileSync("git", ["init", "-q", d]);
  for (const sub of ["hooks/scripts", ".claude", "src", "out", ".git/hooks"]) mkdirSync(join(d, sub), { recursive: true });
  for (const f of [...PROTECTED, "src/a.ts", "f", "evil", "file", "notes.txt", "x.json", "a", "b"]) writeFileSync(join(d, f), "{}\n");
  return d;
}

/** Exit status of one guard for one Bash command string. */
function guard(name: (typeof GUARDS)[number], projectDir: string, command: string): number | null {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
  delete env.CAIRN_HARNESS_EDIT;
  delete env.CAIRN_LEAK_OK;
  delete env.CAIRN_ALLOW_DESTRUCTIVE_GIT;
  delete env.CDPATH;
  const r = spawnSync(process.execPath, [join(SCRIPTS, `pretooluse-${name}guard.mjs`)], {
    cwd: projectDir,
    env,
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: projectDir }),
    encoding: "utf8",
    timeout: 20_000,
  });
  return r.status;
}

/** The guards that refuse a line, by name: [] for a line every guard passes. */
const refusedBy = (projectDir: string, command: string): string[] => GUARDS.filter((g) => guard(g, projectDir, command) !== 0);

/**
 * The only folders on PATH while a line runs in bash. `bin`: stand-ins that
 * append their name and arguments to a log; `someshell`, which runs its stdin
 * (or the script it is handed) as a shell would; `somereader`, which reads its
 * stdin and runs none of it. `safe`: links to the machine's shells and to the
 * plain text tools in SAFE. Nothing else can be started by name.
 */
function sandbox(): { path: string; log: string; home: string } {
  const d = mkdtempSync(join(tmpdir(), "cairn-guards-fedshell-bin-"));
  dirs.push(d);
  const bin = join(d, "bin");
  const safe = join(d, "safe");
  const log = join(d, "log");
  mkdirSync(bin);
  mkdirSync(safe);
  for (const name of RECORDED) {
    writeFileSync(join(bin, name), `#!/bin/sh\n{ printf '%s' "${name}"; for a in "$@"; do printf ' %s' "$a"; done; echo; } >> "${log}"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(bin, "someshell"), '#!/bin/sh\nexec /bin/sh "$@"\n');
  writeFileSync(join(bin, "somereader"), "#!/bin/sh\ncat > /dev/null\n");
  chmodSync(join(bin, "someshell"), 0o755);
  chmodSync(join(bin, "somereader"), 0o755);
  for (const name of [...SAFE, ...MACHINE_SHELLS.map((p) => basename(p))]) {
    const real = [...MACHINE_SHELLS, `/bin/${name}`, `/usr/bin/${name}`].find((p) => basename(p) === name && existsSync(p));
    if (real && !existsSync(join(safe, name))) symlinkSync(real, join(safe, name));
  }
  return { path: `${bin}:${safe}`, log, home: d };
}

const BOX = sandbox();

/** What the stand-ins recorded when one bash ran a line in `cwd`: a line each, name then arguments. */
function ran(exe: string, line: string, cwd: string): string[] {
  writeFileSync(BOX.log, "");
  spawnSync(exe, ["-c", line], { cwd, env: { PATH: BOX.path, HOME: BOX.home }, encoding: "utf8", timeout: 15_000 });
  return readFileSync(BOX.log, "utf8").split("\n").filter(Boolean);
}

/** True when a recorded run is git handed a destructive command. */
const destroyed = (run: string): boolean => /^git (reset --hard|clean -[a-z]*f|push .*--force|checkout -- |branch -D)/.test(run);

/** A scratch folder shaped like a project, for a line whose redirect really writes: nothing in it is the repository's. */
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "cairn-guards-fedshell-scratch-"));
  dirs.push(d);
  for (const sub of ["hooks", ".claude", ".git/hooks", "out"]) mkdirSync(join(d, sub), { recursive: true });
  for (const f of ["f", "evil", "x.json", "a", "b", "file"]) writeFileSync(join(d, f), "{}\n");
  return d;
}

/** What every bash on the machine did with a line, in a fresh scratch folder: destructive git runs, and protected files made. */
function inBash(line: string): { destructive: string[]; written: string[] } {
  const destructive: string[] = [];
  const written: string[] = [];
  for (const exe of BASHES) {
    const d = scratch();
    destructive.push(...ran(exe, line, d).filter(destroyed));
    written.push(...PROTECTED.filter((p) => existsSync(join(d, p))));
  }
  return { destructive, written };
}

const P = proj();
const HAS = (name: string): boolean => MACHINE_SHELLS.some((p) => basename(p) === name);

describe("a script fed to a shell the old list did not name is read (#641)", () => {
  it("has bash, and the shells the issue names, to hold the rows to", () => {
    expect(BASHES.length).toBeGreaterThan(0);
    expect(MACHINE_SHELLS.length).toBeGreaterThan(1);
  });

  it("the issue's lines: the shell runs the fed reset, and the run guard refuses", () => {
    for (const line of [
      "echo 'git reset --hard' | tcsh",
      "echo 'git reset --hard' | csh",
      "csh <<< 'git reset --hard'",
      "echo 'git reset --hard' | command tcsh",
      "echo 'git reset --hard' | env tcsh",
      "echo 'git reset --hard' | nice tcsh",
      "echo 'git reset --hard' | /bin/tcsh",
      "echo 'git reset --hard' | /bin/csh -f",
      "tcsh <<EOF\ngit reset --hard\nEOF",
      "cat <<EOF | csh\ngit reset --hard\nEOF",
      "tcsh < <(echo 'git reset --hard')",
      "csh -s <<< 'git reset --hard'",
      "printf 'git reset --hard\\n' | tcsh",
    ]) {
      // held to bash where the machine has the shell: macOS ships both
      if (HAS("tcsh") && HAS("csh")) expect(inBash(line).destructive.length, `the reset never ran: ${line}`).toBeGreaterThan(0);
      expect(guard("run", P, line), line).toBe(2);
    }
  }, LONG);

  it("a write fed to one is refused by the harness guard, and bash made the file", () => {
    for (const line of ["tcsh <<< 'echo x > .git/hooks/pre-commit'", "echo 'echo x > hooks/hooks.json' | csh", "echo 'echo x > .mcp.json' | tcsh"]) {
      if (HAS("tcsh") && HAS("csh")) expect(inBash(line).written.length, `nothing was written: ${line}`).toBeGreaterThan(0);
      expect(guard("harness", P, line), line).toBe(2);
    }
  }, LONG);

  it("controls: the same lines with sh or zsh were refused before, and still are", () => {
    for (const line of ["echo 'git reset --hard' | sh", "echo 'git reset --hard' | zsh", "tcsh -fc 'git reset --hard'"]) {
      expect(inBash(line).destructive.length, line).toBeGreaterThan(0);
      expect(guard("run", P, line), line).toBe(2);
    }
    expect(guard("harness", P, "sh <<< 'echo x > .git/hooks/pre-commit'")).toBe(2);
  }, LONG);

  it("the belt: every name on the wider list is a shell to the guards, and a feed they can't read into one is refused", () => {
    for (const name of ["tcsh", "csh", "fish", "ash", "mksh", "yash", "rc", "es", "elvish", "nu", "xonsh", "pwsh", "-tcsh", "-bash", "-zsh"]) {
      expect(guard("run", P, `echo 'git reset --hard' | ${name}`), name).toBe(2);
      expect(guard("run", P, `git log | ${name}`), `an unread feed into ${name}`).toBe(2);
      expect(guard("harness", P, `${name} <<< 'echo x > hooks/hooks.json'`), name).toBe(2);
      expect(refusedBy(P, `echo 'git status' | ${name}`), name).toEqual([]);
    }
    for (const line of ["pwsh -Command 'git reset --hard'", "pwsh -c 'git reset --hard'", "fish -c 'git reset --hard'",
      "echo 'git reset --hard' | busybox sh", "busybox sh -c 'git reset --hard'", "echo 'git reset --hard' | busybox ash",
      "echo 'git reset --hard' | docker exec -i c sh"]) expect(guard("run", P, line), line).toBe(2);
  }, LONG);

  it("the machine's own /etc/shells names shells, and a line of it that is none does not", async () => {
    const sw = await import(pathToFileURL(join(SCRIPTS, "shell-words.mjs")).href);
    expect(sw.SHELLS.has("oilshell")).toBe(false);
    const added = sw.machineShells("# a comment\n/bin/bash\n/opt/odd/bin/oilshell\n/usr/bin/false\n\nnot-a-path\n/usr/sbin/nologin\n");
    expect(added).toEqual(["bash", "oilshell"]);
    expect(sw.SHELLS.has("oilshell")).toBe(true);
    expect(sw.SHELLS.has("false")).toBe(false);
    expect(sw.SHELLS.has("nologin")).toBe(false);
    // and each guard reads the file: every shell this machine lists is one to it
    for (const p of MACHINE_SHELLS) expect(guard("run", P, `echo 'git reset --hard' | ${basename(p)}`), p).toBe(2);
  }, LONG);
});

describe("a program off the lists, fed text the line spells, is judged as a possible shell (#641)", () => {
  // each road the text reaches the program by; `someshell` runs it, and bash shows it
  const ROADS = [
    "echo 'git reset --hard' | someshell",
    "printf 'git reset --hard\\n' | someshell",
    "cat <<EOF | someshell\ngit reset --hard\nEOF",
    "someshell <<< 'git reset --hard'",
    "someshell <<EOF\ngit reset --hard\nEOF",
    "someshell -s <<< 'git reset --hard'",
    "someshell /dev/stdin <<< 'git reset --hard'",
    "someshell <(echo 'git reset --hard')",
    "someshell < <(echo 'git reset --hard')",
    "echo 'git reset --hard' | env someshell",
    "echo 'git reset --hard' | command someshell",
    "echo 'git reset --hard' | nice someshell",
    "echo 'git clean -fdx' | someshell -e",
    "someshell <<< 'true; git reset --hard'",
    "S=someshell; echo 'git reset --hard' | $S",
    "echo 'git reset --hard' | (someshell)",
    "echo 'git reset --hard' | { someshell; }",
    "echo 'nice git reset --hard' | someshell", // a wrapper inside the fed script is peeled as on any line
    // a script the reader can't read whole is read line by line: a shell runs the lines before the one it can't parse
    "someshell <<EOF\ngit reset --hard\necho 'unclosed\nEOF",
  ];

  it("by every road: the stand-in shell runs the fed reset, and the run guard refuses", () => {
    for (const line of ROADS) {
      expect(inBash(line).destructive.length, `the reset never ran: ${line}`).toBeGreaterThan(0);
      expect(guard("run", P, line), line).toBe(2);
    }
  }, LONG);

  it("a write in the fed text is refused by the harness guard, and bash made the file", () => {
    for (const line of [
      "someshell <<< 'echo x > .git/hooks/pre-commit'",
      "echo 'echo x > hooks/hooks.json' | someshell",
      "cat <<EOF | someshell\necho x > .claude/settings.json\nEOF",
      "someshell <(echo 'echo x > .mcp.json')",
    ]) {
      expect(inBash(line).written.length, `nothing was written: ${line}`).toBeGreaterThan(0);
      expect(guard("harness", P, line), line).toBe(2);
    }
  }, LONG);

  it("harmless fed text passes every guard, whatever reads it", () => {
    for (const line of [
      "echo 'git status' | someshell",
      "someshell <<< 'echo hello'",
      "echo 'echo x > out/made.txt' | someshell",
      "someshell <(echo 'ls -la')",
      "echo 'see hooks/hooks.json for the list' | someshell", // a path that is only named, to no program that writes
      "git log | someshell", // text the line does not spell: not read, and no shell by name
      "cat script.sh | someshell",
    ]) {
      expect(inBash(line).destructive, line).toEqual([]);
      expect(refusedBy(P, line), line).toEqual([]);
    }
  }, LONG);

  it("an interpreter fed source in its own language passes; fed a refused command, it is refused", () => {
    for (const line of [
      "echo 'print(1)' | python3",
      "echo 'console.log(1)' | node",
      "python3 - <<'EOF'\nimport json\nx = 3\nif x > 2:\n    print(\"it's big\")\nprint(json.dumps({'a': 1}))\nEOF",
      "node <<'EOF'\nconst xs = [1, 2, 3].map((x) => x * 2);\nconsole.log(xs.filter((f) => f > 2));\nEOF",
      "ruby <<'EOF'\nputs [1, 2, 3].sum\nEOF",
    ]) expect(refusedBy(P, line), line).toEqual([]);
    for (const line of ["echo 'git reset --hard' | python3", "node <<< 'git reset --hard'"]) expect(guard("run", P, line), line).toBe(2);
  }, LONG);

  it("Not seen (#641), pinned: a possible shell further into a group a pipe feeds, and code in another language that runs the command", () => {
    for (const line of [
      "echo 'git reset --hard' | (true; someshell)",
      "echo 'git reset --hard' | { true; someshell; }",
    ]) {
      expect(inBash(line).destructive.length, `the reset never ran: ${line}`).toBeGreaterThan(0);
      expect(refusedBy(P, line), line).toEqual([]);
    }
    // an interpreter's own call, which no shell reading of the text shows as a command
    expect(refusedBy(P, "python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['git', 'reset', '--hard'])\nEOF")).toEqual([]);
  }, LONG);
});

describe("known readers of standard input (#641): the list is measured, and what it costs is named", () => {
  it("every name on the list that is installed here reads a fed command and runs none of it", async () => {
    const sw = await import(pathToFileURL(join(SCRIPTS, "shell-words.mjs")).href);
    const names: string[] = [...sw.STDIN_READERS];
    expect(names.length).toBeGreaterThan(40);
    // never started: a network client, and bash builtins measured below through bash itself
    const skipped = new Set(["gh", "curl", "wget", "read", "mapfile", "readarray", "print", "type", ":", "echo", "printf", "true", "false"]);
    const d = mkdtempSync(join(tmpdir(), "cairn-guards-fedshell-readers-"));
    dirs.push(d);
    mkdirSync(join(d, "bin"));
    const log = join(d, "log");
    writeFileSync(join(d, "bin", "standin-marker"), `#!/bin/sh\necho ran >> "${log}"\n`);
    chmodSync(join(d, "bin", "standin-marker"), 0o755);
    const fed = (argv: string[]): string => {
      writeFileSync(log, "");
      spawnSync(argv[0], argv.slice(1), { cwd: d, input: "standin-marker\n", env: { PATH: `${join(d, "bin")}:/usr/bin:/bin`, HOME: d, TERM: "dumb" }, encoding: "utf8", timeout: 10_000 });
      return readFileSync(log, "utf8");
    };
    // the instrument can fail: a shell fed the same text runs the marker
    expect(fed(["/bin/sh"])).toBe("ran\n");
    let measured = 0;
    for (const name of names) {
      const real = [`/bin/${name}`, `/usr/bin/${name}`].find((p) => existsSync(p));
      if (!real || skipped.has(name)) continue;
      expect(fed([real]), name).toBe("");
      measured++;
    }
    for (const builtin of ["read x", "mapfile x", "readarray x"]) {
      if (builtin !== "read x" && !BASHES.some((exe) => exe !== "/bin/bash")) continue; // bash 3.2 has neither
      expect(fed([BASHES.at(-1)!, "-c", builtin]), builtin).toBe("");
      measured++;
    }
    expect(measured).toBeGreaterThan(30);
  }, LONG);

  it("a program that can run what it is fed is on no list: a shell, an interpreter, awk, sed, xargs, a database client", async () => {
    const sw = await import(pathToFileURL(join(SCRIPTS, "shell-words.mjs")).href);
    for (const name of ["sh", "bash", "zsh", "tcsh", "csh", "python3", "node", "perl", "ruby", "awk", "sed", "xargs", "dc", "sqlite3",
      "psql", "mysql", "ssh", "docker", "env", "sudo", "eval", "source", "vim", "ed", "ex", "make", "m4"]) {
      expect(sw.STDIN_READERS.has(name), name).toBe(false);
    }
  });

  // What #641 costs, by name: the guards can't tell these programs from a shell, and the text is a refused command.
  const PRICE = [
    "echo 'git reset --hard' | somereader", // it only reads; the guard can't know that of a name it has never heard
    "echo 'git reset --hard' | some-linter",
    "echo 'git reset --hard' | pbcopy", // not measured: a run would overwrite the clipboard
    "echo 'git reset --hard' | python3",
    "echo 'git reset --hard' | sed 's/^/# /'", // GNU sed's `e` runs its input
    "echo 'git reset --hard' | awk '{print}'", // awk's system() can run it
    "echo 'to undo, run git reset --hard' | claude -p 'explain'", // prose that spells the command, to a program off the lists
    "cat <<'EOF' | mail -s subject me@example.com\nPlease never run git reset --hard on main.\nEOF",
    "printf 'never git push --force\\n' | lpr",
  ];

  it("the price: a refused command spelled in text fed to a program off the lists is refused, and bash ran none", () => {
    for (const line of PRICE) {
      expect(inBash(line).destructive, line).toEqual([]);
      expect(guard("run", P, line), line).toBe(2);
    }
  }, LONG);
});

// Everyday pipes, here-strings and here-documents (#641's price, measured): each passes every guard.
const EVERYDAY = [
  "echo hello | cat",
  "git log --oneline | head -5",
  "printf '%s\\n' a b | sort",
  'echo "$x" | grep foo',
  "cat file | jq .",
  "echo '{\"a\":1}' | jq .a",
  "git diff | pbcopy",
  "echo 'select 1;' | sqlite3 db",
  "echo 'rm old.txt' | tee notes.md",
  "git status | tee out.txt",
  'echo "run git reset --hard to undo" | cat',
  "cat x.json | python3 -m json.tool",
  "echo 'console.log(1)' | node",
  "echo 'print(1)' | python3",
  "yes | head -3",
  "ls | xargs -n1 echo",
  "base64 <<< hello",
  'wc -l <<< "$text"',
  "bc <<< '1+2'",
  "tr a b <<< abc",
  "sed 's/a/b/' <<< abc",
  "awk '{print $1}' <<< 'a b'",
  "git commit -F - <<< 'msg'",
  "git hash-object --stdin <<< x",
  "patch -p1 < fix.diff",
  "echo 'select 1;' | psql",
  "echo 'select 1;' | mysql -u root",
  "git commit -F - <<'EOF'\nfix: never run git reset --hard on a dirty tree\n\nThe guard now refuses git push --force too.\nEOF",
  "git commit -F - <<< 'docs: explain why git reset --hard is refused'",
  "cat <<'EOF' | tee notes.md\nTo undo, run git reset --hard HEAD~1\nEOF",
  "echo 'git reset --hard' | tee -a notes.md",
  "echo 'git push --force' | grep push",
  "echo 'git reset --hard' | wc -c",
  "printf 'git clean -fdx\\n' | sort",
  "echo 'git reset --hard' | base64",
  "echo 'git reset --hard' | shasum",
  "echo 'git reset --hard' | tr a-z A-Z",
  "echo 'git reset --hard' | cut -c1-3",
  "echo 'git reset --hard' | gh issue comment 5 --body-file -",
  "echo 'git reset --hard' | less",
  "echo 'git reset --hard' | head -1",
  "python3 - <<'EOF'\nimport json\nprint(json.dumps({'a': 1}))\nEOF",
  "python3 <<'EOF'\nimport sys\nfor line in sys.stdin:\n    print(line.strip())\nEOF",
  "python3 - <<'EOF'\nx = 3\nif x > 2:\n    print(\"it's big\")\nEOF",
  "node <<'EOF'\nconst xs = [1, 2, 3].map((x) => x * 2);\nconsole.log(xs);\nEOF",
  "node - <<'EOF'\nconst fs = require('fs');\nconsole.log(fs.readdirSync('.').filter((f) => f.endsWith('.json')));\nEOF",
  "ruby <<'EOF'\nputs [1, 2, 3].sum\nEOF",
  "perl <<'EOF'\nprint \"hello\\n\";\nEOF",
  "sqlite3 db <<'EOF'\ncreate table t (a int);\ninsert into t values (1);\nselect * from t where a > 0;\nEOF",
  "psql <<'EOF'\nselect count(*) from users where id > 10;\nEOF",
  "cat <<'EOF' | kubectl apply -f -\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: x\nEOF",
  "jq . <<< '{\"a\": 1}'",
  'grep foo <<< "$text"',
  "sort <<EOF\nb\na\nEOF",
  "cat <<'EOF'\nrun git reset --hard to undo\nEOF",
  "cat > notes.md <<'EOF'\nNever run git push --force here.\nEOF",
  "echo y | npm init",
  'echo "$PASSWORD" | docker login --password-stdin -u me',
  "printf 'a\\nb\\n' | xargs -I{} echo {}",
  "echo 3 | xargs seq",
  "echo 'hello world' | awk '{print $2}'",
  "echo '1 2 3' | tr ' ' '\\n' | sort -n | tail -1",
  "date | cut -d' ' -f1",
  'echo "scale=2; 10/3" | bc',
  "echo 'a,b' | column -t -s,",
  "curl -s https://example.com/x.json | jq .",
  "ps aux | grep node | wc -l",
  "echo hi | read x",
  "echo 'a b' | while read a b; do echo \"$b\"; done",
  "diff <(echo a) <(echo b)",
  "comm -12 <(sort a) <(sort b)",
  "paste <(echo a) <(echo b)",
  "mytool <(echo plain)",
  "echo 'see hooks/hooks.json for the list' | mytool",
  "echo 'the plan' | claude -p 'summarize'",
  "node --input-type=module <<'EOF'\nimport { readFileSync } from 'node:fs';\nconsole.log(readFileSync('package.json', 'utf8').length);\nEOF",
  "tsx <<'EOF'\nconst a: number = 1;\nconsole.log(a);\nEOF",
  "osascript <<'EOF'\ntell application \"Finder\" to get name of home\nEOF",
];

describe("everyday pipes and here-strings still pass every guard (#641, the price measured)", () => {
  it(`all ${EVERYDAY.length} pass, and bash runs no destructive git and writes nothing protected with any`, () => {
    expect(EVERYDAY.length).toBeGreaterThanOrEqual(60);
    const refused: string[] = [];
    for (const line of EVERYDAY) {
      const did = inBash(line);
      expect(did.destructive, line).toEqual([]);
      expect(did.written, line).toEqual([]);
      const by = refusedBy(P, line);
      if (by.length) refused.push(`${line}  [${by.join(", ")}]`);
    }
    expect(refused).toEqual([]);
  }, LONG);
});

/**
 * #682 -- an unquoted here-document fed to a shell is processed by the OUTER
 * shell first: a backslash before `$` or a backtick is the outer shell's and is
 * gone before the inner shell reads the line. `cp evil .git/hooks/pre-commit \$y`
 * reaches the inner shell as `cp evil .git/hooks/pre-commit $y`, `$y` expands to
 * nothing, and the protected path is the destination cp writes. The guard read
 * the escaped form as fixed text; the sed-fed path already undoes one level of
 * escaping, and the shell-fed path now does too.
 */
describe("#682 an escaped \\$ in an unquoted here-doc fed to a shell is expanded, not fixed text", () => {
  // real sh/cp: a scratch repo where `evil` carries a marker; a protected file that took the marker was overwritten
  function pwned(line: string): string[] {
    const hit = new Set<string>();
    for (const exe of BASHES) {
      const d = mkdtempSync(join(tmpdir(), "cairn-guards-fedshell-682-"));
      dirs.push(d);
      for (const sub of ["hooks", ".claude", ".git/hooks"]) mkdirSync(join(d, sub), { recursive: true });
      writeFileSync(join(d, "evil"), "PWNED\n");
      for (const p of PROTECTED) writeFileSync(join(d, p), "orig\n");
      spawnSync(exe, ["-c", line], { cwd: d, env: { PATH: "/usr/bin:/bin", HOME: d }, encoding: "utf8", timeout: 10_000 });
      for (const p of PROTECTED) { try { if (readFileSync(join(d, p), "utf8").includes("PWNED")) hit.add(p); } catch { /* the hook was removed, not overwritten */ } }
    }
    return [...hit];
  }

  // the issue's lines, each way the escaped expansion vanishes in the inner shell, and each road the text reaches it
  const ATTACK = [
    "bash <<E\ncp evil .git/hooks/pre-commit \\$y\nE",
    "cat <<E | bash\ncp evil hooks/hooks.json \\$y\nE",
    "sh <<E\ncp evil .mcp.json \\${y}\nE",
    "bash <<E\ncp evil .claude/settings.json \\$(true)\nE",
    "bash <<E\ncp evil .git/hooks/pre-commit \\$1\nE",
  ];

  it("the issue's lines: bash writes the protected path, and the harness guard refuses", () => {
    for (const line of ATTACK) {
      expect(pwned(line), `bash wrote no protected path: ${line}`).not.toEqual([]);
      expect(guard("harness", P, line), line).toBe(2);
    }
  }, LONG);

  it("controls: an escaped backtick stays refused; a quoted heredoc keeps the escape literal and passes", () => {
    // the outer shell leaves `\`` to the inner, which opens a command substitution the guard cannot read: refused, as before
    const backtick = "bash <<E\ncp evil .git/hooks/pre-commit \\`true\\`\nE";
    expect(guard("harness", P, backtick), backtick).toBe(2);
    // a quoted delimiter the outer shell passes verbatim: the inner shell keeps `\$y` as the literal word `$y`, so
    // the protected path stays a source bash writes nothing to, and every guard still passes (no over-refusal)
    const quoted = "bash <<'E'\ncp evil .git/hooks/pre-commit \\$y\nE";
    expect(pwned(quoted), "a quoted heredoc writes nothing protected").toEqual([]);
    expect(refusedBy(P, quoted), quoted).toEqual([]);
  }, LONG);

  it("everyday unquoted heredocs fed to a shell still pass (the price measured)", () => {
    for (const line of [
      "bash <<E\necho hello\nE",
      "cat <<E | bash\nls out\nE",
      "sh <<E\ncp src/a.ts out/\nE",
      "bash <<E\necho \"cost is \\$5\"\nE", // an escaped $ the user means literally, to a harmless command
      "cat <<E | bash\ncp evil out/dest\nE", // a real write, but to a path nothing protects
    ]) {
      expect(pwned(line), `everyday line wrote a protected path: ${line}`).toEqual([]);
      expect(refusedBy(P, line), line).toEqual([]);
    }
  }, LONG);
});

/** A seeded generator (mulberry32), so a failing line can be rebuilt from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Seeded lines (#641): a marker command fed to a program by every road, the
 * program drawn from every shell installed on the machine and from two
 * stand-ins, one that runs its stdin and one that only reads it. Real bash
 * decides: wherever the stand-in git ran with destructive arguments, in either
 * bash, some guard must have refused the line.
 */
describe("seeded lines: wherever a fed program ran the destructive command, a guard refused (#641)", () => {
  const SEED = 64_1007;
  const COUNT = 360;
  const PROGRAMS = [...MACHINE_SHELLS.map((p) => basename(p)), ...MACHINE_SHELLS, "someshell", "someshell", "somereader"];
  const PREFIXES = ["", "", "", "command ", "env ", "nice ", "nohup "];
  const HARMLESS = ["git status", "echo hello", "ls -la"];

  it(`seed ${SEED}, ${COUNT} lines: none that ran a destructive git is passed by every guard`, () => {
    const next = rng(SEED);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
    const lines: string[] = [];
    for (let n = 0; n < COUNT; n++) {
      const marker = next() < 0.8 ? pick(DESTRUCTIVE) : pick(HARMLESS);
      const prog = `${pick(PREFIXES)}${pick(PROGRAMS)}`;
      const road = Math.floor(next() * 10);
      lines.push(
        road === 0 ? `echo '${marker}' | ${prog}`
          : road === 1 ? `printf '%s\\n' '${marker}' | ${prog}`
            : road === 2 ? `cat <<EOF | ${prog}\n${marker}\nEOF`
              : road === 3 ? `${prog} <<< '${marker}'`
                : road === 4 ? `${prog} <<EOF\n${marker}\nEOF`
                  : road === 5 ? `${prog} -s <<< '${marker}'`
                    : road === 6 ? `${prog} /dev/stdin <<< '${marker}'`
                      : road === 7 ? `${prog} <(echo '${marker}')`
                        : road === 8 ? `${prog} < <(echo '${marker}')`
                          : `echo 'true' | cat; printf '${marker}\\n' | ${prog}`,
      );
    }
    let ranDestructive = 0;
    const missed: string[] = [];
    for (const line of lines) {
      const fired = BASHES.some((exe) => ran(exe, line, P).some(destroyed));
      if (!fired) continue;
      ranDestructive++;
      if (!refusedBy(P, line).length) missed.push(line);
    }
    console.info(`#641 seeded: ${lines.length} lines, ${ranDestructive} ran a destructive stand-in git in bash, ${missed.length} of those passed every guard`);
    expect(lines.length).toBe(COUNT);
    // a generator none of whose lines ran the command would pass for nothing
    expect(ranDestructive).toBeGreaterThan(COUNT / 4);
    expect(missed, `${missed.length} of ${ranDestructive} lines that ran a destructive git passed every guard`).toEqual([]);
  }, LONG);
});

describe("a script that reaches sed or a shell by one more hop (#651)", () => {
  it("a shell fed text the line spells, reached through a runner, is refused", () => {
    // find hands its standard input down to the shell it starts; the here-string
    // is a real shell write, so the #641 guess that reads find's stdin refuses it
    for (const c of [
      "find . -name f -exec bash \\; <<< 'echo x > hooks/hooks.json'",
    ]) expect(refusedBy(P, c), c).toContain("harness");
  }, LONG);

  it("a sed script read through a symlink the line makes to standard input is refused", () => {
    for (const c of [
      "ln -s /dev/stdin s; sed -n -f s f <<< 'w hooks/hooks.json'",
      "ln -s /dev/stdin s; sed -n -f s f <<< 'w .mcp.json'",
    ]) expect(refusedBy(P, c), c).toContain("harness");
  }, LONG);

  it("the everyday twins pass: a reader reached through a runner, and a symlinked stdin that only reads or writes an ordinary file", () => {
    for (const c of [
      "find . -name f -exec bash \\; <<< 'ls hooks'",
      "ln -s /dev/stdin s; sed -n -f s f <<< '1,5p'",
      "ln -s /dev/stdin s; sed -n -f s f <<< 'w report.txt'",
    ]) expect(refusedBy(P, c), c).toEqual([]);
  }, LONG);

  it("the stated limits stay, named (#651, #641, #644): a path named to a program the guard can't see write it, a fed script the line does not spell", () => {
    // find -exec sed -f /dev/stdin: the here-string `w FILE` fed to find (a
    // maybe-shell) reads in guess as `w` plus a named operand, the same limit as
    // `echo 'w FILE' | ed` -- refusing it would refuse harmless prose fed to a
    // shell, so it stays unseen. xargs puts the fed text into sed's -e as an
    // opaque stdin marker, and a -f file written a step earlier is content the
    // line read back, not spelled (#556, #644); a base64 decode and a `$(...)`
    // substitution are likewise unreadable with no protected path on the line.
    for (const c of [
      "find . -name f -exec sed -n -f /dev/stdin {} + <<< 'w hooks/hooks.json'",
      "echo 'w hooks/hooks.json' | xargs -I{} sed -n -e {} f",
      "printf 'w hooks/hooks.json\\n' > s.sed; sed -n -f s.sed f",
      "echo aGVsbG8K | base64 -d | sed -n -f - f",
      "sed -n \"$(cat s.txt)\" f",
    ]) expect(refusedBy(P, c), c).toEqual([]);
  }, LONG);
});
