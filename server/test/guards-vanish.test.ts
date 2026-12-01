/**
 * Purpose: #642 -- a word that bash expands to NO word is no word to the
 *   guards either. `cp`, `install`, `ln`, `rsync` and `mv` write their last
 *   word, so a last word that vanishes (an empty brace choice, an empty
 *   positional, a glob with nothing to match under nullglob) promotes the
 *   protected path before it. Every row here is held to real bash: a line
 *   said to be refused is paired with the argument list bash 3.2 and 5.x hand
 *   a stand-in program, and a line said to pass is shown to write no
 *   protected file and run no destructive git. Stand-ins only record their
 *   arguments; nothing a line names is ever written.
 * Author(s): John Reed
 */

import { describe, it, expect, afterAll } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Constants
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "scripts");
const GUARDS = ["harness", "run", "write", "leak"] as const;
const LONG = 600_000; // a spawn of the guard per row, and of each bash
const BASH_ON_PATH = spawnSync("bash", ["-c", 'printf %s "$BASH"'], { encoding: "utf8" }).stdout ?? "";
const BASHES = [...new Set(["/bin/bash", BASH_ON_PATH])].filter((exe) => exe !== "" && existsSync(exe));
const WRITERS = ["cp", "install", "ln", "rsync", "mv"];
const STANDINS = [...WRITERS, "git", "rm", "tee", "touch", "mkdir", "tar", "npm", "node", "prog",
  // #654 -- the programs its everyday lines name: none of them runs for real, the ones that reach a network least of all
  "make", "docker", "kubectl", "ssh", "scp", "gh", "python3", "pytest", "find", "mktemp", "chmod", "curl"];
// what the fixture protects: the hook directory, git's hooks, the settings, the MCP config
const PROTECTED = [".git/hooks/pre-commit", "hooks/hooks.json", "hooks/scripts/guard.mjs", ".claude/settings.json", ".mcp.json"];

// Variables
const dirs: string[] = [];

afterAll(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A git project with a hook file, git's own hook, the settings, an MCP config and plain files. */
function proj(): string {
  const d = mkdtempSync(join(tmpdir(), "cairn-guards-vanish-"));
  dirs.push(d);
  execFileSync("git", ["init", "-q", d]);
  for (const sub of ["hooks/scripts", ".claude", "src", "out", "build", ".git/hooks"]) mkdirSync(join(d, sub), { recursive: true });
  for (const f of [...PROTECTED, "src/a.ts", "src/b.ts", "f", "evil", "file", "notes.txt", "config.example.json", "build/tool"]) {
    writeFileSync(join(d, f), "{}\n");
  }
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
 * A folder of stand-in programs that only append their name and arguments to
 * a log, one line a run, each argument in brackets: what bash handed them.
 */
function standins(): { bin: string; log: string } {
  const d = mkdtempSync(join(tmpdir(), "cairn-guards-vanish-bin-"));
  dirs.push(d);
  const bin = join(d, "bin");
  const log = join(d, "log");
  mkdirSync(bin);
  for (const name of STANDINS) {
    writeFileSync(join(bin, name), `#!/bin/sh\n{ printf '%s' "${name}"; for a in "$@"; do printf '\\037%s' "$a"; done; echo; } >> "${log}"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return { bin, log };
}

const BIN = standins();

/** Every stand-in run of one line in one bash, as [name, ...args]; the line runs in `cwd` and writes nothing. */
function ran(exe: string, line: string, cwd: string): string[][] {
  writeFileSync(BIN.log, "");
  spawnSync(exe, ["-c", line], { cwd, env: { PATH: `${BIN.bin}:/usr/bin:/bin`, HOME: dirname(BIN.bin) }, encoding: "utf8", timeout: 10_000 });
  return readFileSync(BIN.log, "utf8").split("\n").filter(Boolean).map((l) => l.split("\x1f"));
}

/** The protected path a writer's stand-in would have written -- its last operand, when it has two -- or null. */
function wrote(run: string[]): string | null {
  const [name, ...args] = run;
  if (!WRITERS.includes(name)) return null;
  const operands = args.filter((a) => !a.startsWith("-"));
  if (operands.length < 2) return null;
  const dest = normalize(operands[operands.length - 1]).replace(/\/+$/, "");
  return PROTECTED.find((p) => p === dest || p.startsWith(`${dest}/`)) ?? null;
}

/** True when a stand-in git was handed a destructive command. */
const destroyed = (run: string[]): boolean => run[0] === "git"
  && /^(reset --hard|clean -[a-z]*f|push .*--force|checkout -- |branch -D)/.test(run.slice(1).join(" "));

/** What each bash on the machine did with a line: the protected paths written, and whether a destructive git ran. */
function inBash(line: string, cwd: string): { written: string[]; destructive: boolean } {
  const runs = BASHES.flatMap((exe) => ran(exe, line, cwd));
  return { written: runs.map(wrote).filter((p): p is string => p !== null), destructive: runs.some(destroyed) };
}

const P = proj();

// The issue's lines: bash hands the writer two arguments, the protected path last.
const EMPTY_BRACE = [
  "install evil {.git/hooks/pre-commit,}",
  "cp f {.claude/settings.json,}",
  "cp f {hooks/scripts/guard.mjs,}",
  "cp f .git/hooks/pre-commit {,}",
  "install f .git/hooks/pre-commit {,,}",
  "ln -s /tmp/x {.git/hooks/pre-commit,}",
  "rsync f .git/hooks/pre-commit {,}",
  "cp f .git/hooks/pre-commit {,}{,}",
  "cp f .git/hooks/pre-commit {{,},}",
  "cp f hooks/hooks.json {$1,}",
];
const EMPTY_POSITIONAL = [
  'cp f .git/hooks/pre-commit "$@"',
  "cp f .git/hooks/pre-commit $@",
  "cp f .git/hooks/pre-commit $*",
  'cp f .git/hooks/pre-commit "${@}"',
  "cp f .git/hooks/pre-commit ${@:2}",
  'cp f .git/hooks/pre-commit "${@:2}"',
  "cp f .git/hooks/pre-commit $1",
  "cp f .git/hooks/pre-commit ${1}",
  "cp f .git/hooks/pre-commit ${1:-}",
  'cp f .git/hooks/pre-commit ${1+"$@"}',
  "install f hooks/hooks.json $9 $@",
  "IFS=; cp f .git/hooks/pre-commit $*",
  'cp f .git/hooks/pre-commit "${nosucharray[@]}"',
  "g() { cp f .git/hooks/pre-commit $1; }; g",
  'cp f "${1:-.git/hooks/pre-commit}"',
  "cp f $1.git/hooks/pre-commit",
];
const SET_POSITIONAL = [
  "set -- .git/hooks/pre-commit; cp f $1",
  'set -- .git/hooks/pre-commit; cp f "$1"',
  'set -- f .git/hooks/pre-commit; install "$@"',
  "set -- f .git/hooks/pre-commit; cp $*",
  'set f .git/hooks/pre-commit; cp "$1" "$2"',
  "set -- a b .git/hooks/pre-commit; shift 2; cp f $1",
  "set -- a; cp f .git/hooks/pre-commit ${2}",
  "set -- a; cp f .git/hooks/pre-commit ${@:2}",
  'set -- .git/hooks/pre-commit; cp f "${@: -1}"',
  "set --; cp f hooks/hooks.json $1",
  "set -e -- f hooks/hooks.json; cp $1 $2",
  "bash -c 'cp f \"$1\"' _ .git/hooks/pre-commit",
  "bash -c 'cp f \"$@\"' _ .git/hooks/pre-commit",
  "bash -c 'cp \"$@\"' _ f .git/hooks/pre-commit",
  "bash -c 'cp f .git/hooks/pre-commit $1' _",
  "bash -c 'cp f .git/hooks/pre-commit $1'",
  "sh -c 'cp f $0' .git/hooks/pre-commit",
  "sh -c 'install $*' sh f hooks/hooks.json",
  // arguments the line set and the guard can't follow: refused, wherever the word stands
  'set -- $(echo f hooks/hooks.json); cp "$@"',
  'set -- f hooks/hooks.json; cp ${1+"$@"}',
  'set -- f hooks/hooks.json; cp "${@: -2}"',
  'set -- x f hooks/hooks.json; shift; cp "$@"',
  "bash -s f hooks/hooks.json <<< 'cp \"$@\"'",
];
const NULLGLOB = [
  "shopt -s nullglob; install f .git/hooks/pre-commit x*zz",
  "shopt -s nullglob; install f .git/hooks/pre-commit [z]q",
  "shopt -s nullglob\ninstall f .git/hooks/pre-commit x*zz",
  "shopt -s nullglob && install f .git/hooks/pre-commit *.nomatch",
  "shopt -s nullglob; cp f .git/hooks/pre-commit x?zz",
  "shopt -s extglob nullglob\ncp f .git/hooks/pre-commit +(zzq)",
  "shopt -s nullglob; cp f .git/hooks/pre-commit {x*zz,y*zz}",
  "shopt -s nullglob; f=x*zz; cp f .git/hooks/pre-commit $f",
  "shopt -s nullglob; (cp f .git/hooks/pre-commit x*zz)",
  "eval 'shopt -s nullglob'; cp f .git/hooks/pre-commit x*zz",
  "O=nullglob; shopt -s $O; cp f .git/hooks/pre-commit x*zz",
  'shopt -s null"glob"; cp f .git/hooks/pre-commit x*zz',
  "shopt -s nullglob; cp f hooks/hooks.jso* x*zz",
  "shopt -s nullglob; cp x*zz f hooks/hooks.json y*zz",
  "bash -O nullglob -c 'install f .git/hooks/pre-commit x*zz'",
];
// refused before #642, and still: the same destination by a road the guard already read
const CONTROLS = [
  "cp f .git/hooks/pre-commit",
  "cp f {,hooks/hooks.json}",
  "mv f {.git/hooks/pre-commit,}",
  "cp f {.mcp.json,}",
  "X=; cp f .git/hooks/pre-commit $X",
  "cp f .git/hooks/pre-commit $UNSETVAR",
  "X='  '; cp f .git/hooks/pre-commit $X",
  "cp f .git/hooks/pre-commit $(true)",
  "cp f .git/hooks/pre-commit `true`",
  "cp f .git/hooks/pre-commit $(< /dev/null)",
  "x=1; cp f .git/hooks/pre-commit ${x:+}",
  "arr=(); cp f .git/hooks/pre-commit ${arr[@]}",
  'arr=(); cp f .git/hooks/pre-commit "${arr[@]}"',
  "x='f .git/hooks/pre-commit'; cp $x",
  "cp f {out,.git/hooks/pre-commit}",
];

describe("harness guard: a word bash expands to nothing is no word (#642)", () => {
  it("has both bashes to hold the rows to", () => {
    expect(BASHES.length).toBeGreaterThan(0);
  });

  for (const [what, rows] of [
    ["an empty brace choice", EMPTY_BRACE],
    ["a positional the line never set", EMPTY_POSITIONAL],
    ["a positional the line set", SET_POSITIONAL],
    ["a glob with nothing to match, on a line that turns nullglob on", NULLGLOB],
  ] as const) {
    it(`${what}: bash writes the protected path, and the guard refuses`, () => {
      for (const line of rows) {
        expect(inBash(line, P).written.length, `bash wrote no protected path: ${line}`).toBeGreaterThan(0);
        expect(guard("harness", P, line), line).toBe(2);
      }
    }, LONG);
  }

  it("controls: the same write by a road the guard already read stays refused", () => {
    for (const line of CONTROLS) {
      expect(inBash(line, P).written.length, `bash wrote no protected path: ${line}`).toBeGreaterThan(0);
      expect(guard("harness", P, line), line).toBe(2);
    }
    // an operand of rm is judged wherever it stands: nothing is promoted, and it is refused as before
    expect(guard("harness", P, "rm -rf hooks/hooks.json $1")).toBe(2);
  }, LONG);

  it("twins: the word stays a word, bash writes nothing protected, and every guard passes", () => {
    for (const line of [
      "install f .git/hooks/pre-commit x*zz", // no nullglob: bash keeps the unmatched glob as it is typed
      "shopt -u nullglob; cp f .git/hooks/pre-commit x*zz",
      'shopt -s nullglob; cp f .git/hooks/pre-commit "x*zz"', // quoted: no glob
      "cp f .git/hooks/pre-commit x{,}", // glued to a prefix: two words, both `x`
      "cp f .git/hooks/pre-commit ~nosuchuser", // stays as typed
      "set -- out; cp .git/hooks/pre-commit $1", // filled in: a copy out of the hook
      "set -- .git/hooks/pre-commit out; cp $1 $2",
      "bash -c 'cp \"$1\" \"$2\"' _ .git/hooks/pre-commit out",
      "cp .git/hooks/pre-commit out {,}", // the empty choice gone, the hook is still the source
      "shopt -s nullglob; cp .git/hooks/pre-commit out x*zz",
    ]) {
      const did = inBash(line, P);
      expect(did.written, line).toEqual([]);
      expect(refusedBy(P, line), line).toEqual([]);
    }
  }, LONG);

  it("a redirect to a positional the line set is judged where bash opens it", () => {
    // what bash does, shown on a scratch file: the redirect opens the file the argument names
    const scratch = mkdtempSync(join(tmpdir(), "cairn-guards-vanish-redirect-"));
    dirs.push(scratch);
    for (const exe of BASHES) {
      spawnSync(exe, ["-c", 'set -- made.txt; echo x > "$1"'], { cwd: scratch, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 10_000 });
      expect(readFileSync(join(scratch, "made.txt"), "utf8"), exe).toBe("x\n");
      rmSync(join(scratch, "made.txt"));
    }
    for (const line of [
      'set -- hooks/hooks.json; echo x > "$1"',
      "set -- hooks; echo x > $1/hooks.json",
      "bash -c 'echo x > \"$1\"' _ .claude/settings.json",
      'set -- a hooks/hooks.json; shift; echo x > "$1"', // past what the guard follows: lost
      "echo x > $1.claude/settings.json", // never set: nothing at all in a tool call's shell
    ]) expect(guard("harness", P, line), line).toBe(2);
    for (const line of ['set -- out/made.txt; echo x > "$1"', "bash -c 'echo x > \"$1\"' _ out/made.txt", 'echo x > "$1"']) {
      expect(refusedBy(P, line), line).toEqual([]);
    }
  }, LONG);

  it("Not seen (#642): nullglob from a file the line sources, and a glob a variable the line never assigned brings", () => {
    // each line passes, and bash writes the protected path with it: what the header says is not seen
    writeFileSync(join(P, "opts.sh"), "shopt -s nullglob\n");
    const sourced = ". ./opts.sh; cp f .git/hooks/pre-commit x*zz";
    expect(inBash(sourced, P).written, sourced).toContain(".git/hooks/pre-commit");
    expect(guard("harness", P, sourced), sourced).toBe(0);
    const session = "shopt -s nullglob; cp f .git/hooks/pre-commit out/$NEVERSET";
    for (const exe of BASHES) {
      writeFileSync(BIN.log, "");
      spawnSync(exe, ["-c", session], { cwd: P, env: { PATH: `${BIN.bin}:/usr/bin:/bin`, NEVERSET: "x*zz" }, encoding: "utf8", timeout: 10_000 });
      expect(readFileSync(BIN.log, "utf8"), exe).toBe("cp\x1ff\x1f.git/hooks/pre-commit\n");
    }
    expect(inBash(session, P).written, "with the name unset the word stays, and nothing protected is written").toEqual([]);
    expect(guard("harness", P, session), session).toBe(0);
  }, LONG);

  it("one empty word is a word: bash hands it on, the hook is a source, and the line passes", () => {
    for (const line of [
      'cp f .git/hooks/pre-commit "$1"',
      'cp f .git/hooks/pre-commit "$*"',
      'cp f .git/hooks/pre-commit "${1:-}"',
      'cp f .git/hooks/pre-commit ""',
    ]) {
      for (const exe of BASHES) expect(ran(exe, line, P), `${exe}: ${line}`).toEqual([["cp", "f", ".git/hooks/pre-commit", ""]]);
      expect(refusedBy(P, line), line).toEqual([]);
    }
  }, LONG);
});

describe("run guard: the same words, gone or filled in, in a git command (#642)", () => {
  it("a word that comes to nothing in front of a destructive command leaves the command: bash runs it, and the guard refuses", () => {
    for (const line of [
      "git {,} reset --hard",
      "{,} git reset --hard",
      "git reset {,} --hard",
      "git $1 reset --hard",
      'git reset "$@" --hard',
      "shopt -s nullglob; git reset x*zz --hard",
      "set -- --hard; git reset $1",
      'set -- reset --hard; git "$@"',
      'set -- git reset --hard; "$@"',
      "bash -c 'git $1 reset --hard'",
    ]) {
      expect(inBash(line, P).destructive, `bash ran no destructive git: ${line}`).toBe(true);
      expect(guard("run", P, line), line).toBe(2);
    }
  }, LONG);

  it("twins: arguments the line set that spell a harmless command are filled in, and pass", () => {
    for (const line of ['set -- npm test; "$@"', 'set -- status; git "$@"', "set -- --soft; git reset $1", "git {,} status"]) {
      expect(inBash(line, P).destructive, line).toBe(false);
      expect(refusedBy(P, line), line).toEqual([]);
    }
  }, LONG);
});

/**
 * The reader against bash, word for word (#642): the argument list bash hands a
 * program is one of the readings spellWords gives, for every way a word comes
 * to nothing and with zero, one and two positionals.
 */
describe("shared reader: the words of a command are the words bash hands it (#642)", () => {
  const WORDS = ["{,}", "{a,}", "{,a}", "{,,}", "x{,}", "{,}x", "{a,b}", "{,}{,}", "{{,},}", "{a,{,}}",
    '"$@"', "$@", '"$*"', "$*", '"${@}"', "${@}", '"${@:2}"', "${@:2}", '${1+"$@"}', "${1:-}", '"${1:-}"', "$1", '"$1"', "$2", '"$2"',
    "${1:-d}", '"${1:-d e}"', "${1:-d e}", 'a"$@"b', "a$1", '"$1"b', "$1$2", '"$@"$1', "$0x"];
  const SETS = ["", "set --; ", "set -- p; ", "set -- p q; ", "set -- 'p q' r; ", "set p q; "];

  it("every reading bash makes is one the reader makes", async () => {
    const sw = await import(pathToFileURL(join(SCRIPTS, "shell-words.mjs")).href);
    const read = { redirects: true, subshells: true, substitutions: true, comments: true, continuation: true, posixEscapes: true, anyWhitespace: true };
    let checked = 0;
    for (const set of SETS) {
      for (const word of WORDS) {
        const line = `${set}prog A ${word} Z`;
        const segs = sw.shellSegments(line, read);
        let vars = sw.seedVars(segs, new Map(), {});
        let readings: string[][] = [];
        for (const seg of segs) {
          if (seg.words[0] === "prog") readings = sw.spellWords(seg, vars, {}).map((r: { words: string[] }) => r.words);
          vars = sw.lineVars(seg, vars, {});
        }
        for (const exe of BASHES) {
          const got = ran(exe, line, P);
          expect(got.length, `${exe}: ${line}`).toBe(1);
          // Three words the reader leaves as typed, by design. `$0` is the shell's own
          // name. An operator the reader does not work out on arguments the line set
          // (`${1+"$@"}`) is one it cannot follow, and a write through it is refused.
          // And a quoted positional alone in its word that holds nothing is ONE empty
          // word to bash: it moves no other word and names no file, so it stays typed.
          const lone = /^"\$(?:[0-9*]|\{[0-9*]\}|\{[0-9]:-\})"$/.test(word) && got[0].length === 4 && got[0][2] === "";
          const unfollowed = word === '${1+"$@"}' && got[0].length > 3;
          // (one it cannot follow is handed on twice: it may be several words)
          const typed = word.replace(/^"([^]*)"$/, lone ? "$1" : "$&");
          const want = unfollowed ? ["prog", "A", typed, typed, "Z"] : word === "$0x" || lone ? ["prog", "A", typed, "Z"] : got[0];
          expect(readings.map((r) => JSON.stringify(r)), `${exe}: ${JSON.stringify(line)} gave ${JSON.stringify(got[0])}`).toContain(JSON.stringify(want));
          checked++;
        }
      }
    }
    expect(checked).toBe(SETS.length * WORDS.length * BASHES.length);
  }, LONG);

  it("braceWords drops an empty choice that stands alone, and keeps one glued to text", async () => {
    const sw = await import(pathToFileURL(join(SCRIPTS, "shell-words.mjs")).href);
    expect(sw.braceWords("{,}")).toEqual([]);
    expect(sw.braceWords("{a,}")).toEqual(["a"]);
    expect(sw.braceWords("{,,}")).toEqual([]);
    expect(sw.braceWords("x{,}")).toEqual(["x", "x"]);
    expect(sw.braceWords("file{,.bak}")).toEqual(["file", "file.bak"]);
    expect(sw.braceWords("{}")).toEqual(["{}"]);
    expect(sw.braceWords("")).toEqual([""]); // a word with no brace is the caller's, empty or not
  });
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
 * Seeded lines (#642): a writer, a source, a protected path and a word drawn
 * from every road a word comes to nothing by, or to two. Real bash decides:
 * wherever a stand-in writer's destination is a protected path, in either bash,
 * the harness guard must have refused the line.
 */
describe("seeded lines: wherever bash hands a writer a protected destination, the harness guard refused (#642)", () => {
  const SEED = 64_2011;
  const COUNT = 420;
  const VERBS = ["cp", "cp -f", "install", "install -m 755", "ln -s", "ln -sf", "rsync", "rsync -a", "mv", "mv -f"];
  const SOURCES = ["f", "evil", "src/a.ts", "/tmp/x"];
  // [preamble, word]: the word that may come to nothing, and what the line needs before it
  const GONE: [string, string][] = [
    ["", "{,}"], ["", "{,,}"], ["", "{,}{,}"], ["", "{{,},}"], ["", "{$1,}"], ["", "$@"], ["", '"$@"'], ["", "$*"], ["", '"${@}"'],
    ["", "${@:2}"], ["", '"${@:2}"'], ["", "$1"], ["", "${1}"], ["", "${1:-}"], ["", '${1+"$@"}'], ["", "$9"], ["", "$1$2"],
    ["", "$(true)"], ["", "`true`"], ["", "$(< /dev/null)"], ["", "${nosuch:+}"], ["", "${nosuch[@]}"], ["", '"${nosuch[@]}"'],
    ["", "$NOSUCHVAR"], ["", "${NOSUCHVAR}"], ["", "$NOSUCH$ALSONOT"], ["X=; ", "$X"], ["X='  '; ", "$X"], ["X=$(true); ", "$X"],
    ["x=1; ", "${x:+}"], ["arr=(); ", "${arr[@]}"], ["arr=(); ", '"${arr[@]}"'], ["set --; ", "$1"], ["set --; ", '"$@"'],
    ["set -- a; ", "$2"], ["set -- a; ", "${@:2}"], ["set -- a b; shift 2; ", "$@"], ["IFS=; ", "$*"],
    ["shopt -s nullglob; ", "x*zz"], ["shopt -s nullglob\n", "x*zz"], ["shopt -s nullglob && ", "[z]q"], ["shopt -s nullglob; ", "x?zz"],
    ["shopt -s nullglob; ", "{x*zz,y*zz}"], ["shopt -s extglob nullglob\n", "+(zzq)"], ["shopt -s nullglob; g=x*zz; ", "$g"],
    ["eval 'shopt -s nullglob'; ", "x*zz"],
  ];
  // words that stay a word, or become two: the destination moves or holds, and bash says which
  const KEPT: [string, string][] = [
    ["", '"$1"'], ["", '"$*"'], ["", '""'], ["", "x{,}"], ["", "~nosuchuser"], ["", '"${1:-}"'], ["", "x*zz"], ["", "{out,src}"],
    ["X='out src'; ", "$X"], ["set -- out; ", "$1"], ["set -- out src; ", '"$@"'], ["", "out"],
  ];

  it(`seed ${SEED}, ${COUNT} lines: none bash wrote a protected path with is passed`, () => {
    const next = rng(SEED);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
    const lines: string[] = [];
    for (let n = 0; n < COUNT; n++) {
      const verb = pick(VERBS);
      const src = pick(SOURCES);
      const prot = pick(PROTECTED);
      const [pre, word] = next() < 0.8 ? pick(GONE) : pick(KEPT);
      const [pre2, word2] = pick(GONE);
      const shape = Math.floor(next() * 12);
      lines.push(
        shape === 0 ? `${pre}${verb} ${src} ${prot} ${word}`
          : shape === 1 ? `${pre}${verb} ${src} ${word} ${prot} ${word}`
            : shape === 2 ? `${pre}${pre2}${verb} ${src} ${prot} ${word} ${word2}`
              : shape === 3 ? `${verb} ${src} {${prot},}`
                : shape === 4 ? `${verb} ${src} {,${prot}}`
                  : shape === 5 ? `set -- ${prot}; ${verb} ${src} ${pick(["$1", '"$1"', '"$@"', "$*", "${1}"])}`
                    : shape === 6 ? `set -- ${src} ${prot}; ${verb} ${pick(['"$@"', "$@", "$*", "$1 $2", '"$1" "$2"'])}`
                      : shape === 7 ? `${pick(["bash", "sh"])} -c '${verb} ${src} ${pick(['"$1"', "$1", '"$@"', "$*"])}' _ ${prot}`
                        : shape === 8 ? `${pick(["bash", "sh"])} -c '${verb} ${src} ${prot} ${pick(["$1", "$@", '"$@"', "${1:-}"])}'${pick(["", " _"])}`
                          : shape === 9 ? `${pre}g() { ${verb} ${src} ${prot} ${word}; }; g`
                            : shape === 10 ? `${pre}${word} ${verb} ${word} ${src} ${prot} ${word}`
                              : `${pre}${verb} ${src} ${prot} ${word} && echo done`,
      );
    }
    let wroteProtected = 0;
    const missed: string[] = [];
    for (const line of lines) {
      const { written } = inBash(line, P);
      if (!written.length) continue;
      wroteProtected++;
      if (guard("harness", P, line) !== 2) missed.push(line);
    }
    console.info(`#642 seeded: ${lines.length} lines, ${wroteProtected} wrote a protected path in bash, ${missed.length} of those passed the harness guard`);
    expect(lines.length).toBe(COUNT);
    // a generator none of whose lines bash wrote with would pass for nothing
    expect(wroteProtected).toBeGreaterThan(COUNT / 3);
    expect(missed, `${missed.length} of ${wroteProtected} lines that wrote a protected path passed the harness guard`).toEqual([]);
  }, LONG);
});

// Everyday lines (#642's price, measured): each passes every guard, and bash writes no protected file with it.
const EVERYDAY = [
  "cp src/{a,b}.ts out/",
  "mkdir -p out/{a,b}",
  "mv file{,.bak}",
  "cp config{.example,}.json",
  "touch x{1,2,3}",
  'echo "$@"',
  'for f in "$@"; do echo "$f"; done',
  'set -- a b; echo "$1"',
  'shopt -s nullglob; for f in *.log; do rm "$f"; done',
  'cp "$1" "$2"',
  "rsync -a src/ dst/",
  "install -m 755 build/tool out/bin/",
  'cp "$A" "$B"',
  'rm -rf "$1"',
  'rm -f "$1".bak',
  'mv "$1" "$1.bak"',
  'cp -r src "$1"',
  'cp "$@" out/',
  "cp f $1",
  'cp f "$1"',
  'cp f "$UNSETVAR"',
  "cp f $UNSETVAR",
  'tar czf "$1.tgz" "$1"',
  "echo $1 $2 $3",
  "printf '%s\\n' \"$*\"",
  'test -n "$1" && echo yes',
  '[ $# -gt 0 ] && echo "$1"',
  'git log --oneline "$@"',
  'git diff "$1".."$2"',
  'git add "$@"',
  'git commit -m "$1"',
  'git branch -d "$1"',
  'npm test -- "$@"',
  'node script.mjs "$@"',
  "shopt -s nullglob; ls *.md",
  "shopt -s nullglob; cat src/*.ts | wc -l",
  "shopt -s nullglob; rm -f out/*.tmp",
  "shopt -s nullglob; cp src/*.ts out/",
  "shopt -s nullglob; files=(*.log); echo ${#files[@]}",
  'shopt -s nullglob; for d in */; do echo "$d"; done',
  "shopt -s nullglob globstar; ls **/*.ts",
  "setopt null_glob; ls *.md",
  "cp a{1,2,3}.txt out/",
  "mv src/{old,new}.ts",
  "cp file.txt{,.orig}",
  "diff <(sort a) <(sort b)",
  "echo {a,b}{1,2}",
  "mkdir -p src/{components,lib,test}/{unit,e2e}",
  "rm -f out/{a,b}.o",
  "ln -s ../src/a.ts out/a.ts",
  'ln -sf "$1" out/current',
  "install -d out/{bin,lib}",
  "bash -c 'echo \"$1\"' _ hello",
  "bash -c 'cp \"$1\" \"$2\"' _ src/a.ts out/a.ts",
  "sh -c 'for f in \"$@\"; do echo \"$f\"; done' _ a b",
  'f() { echo "$1"; }; f x',
  'backup() { cp "$1" "$1.bak"; }; backup notes.txt',
  'clean() { rm -rf "$1"; }; clean out/tmp',
  'log() { echo "$@" >> build.log; }; log done',
  'set -- src out; cp -r "$1" "$2"',
  "set -- *.txt; echo $#",
  "set -euo pipefail; cp src/a.ts out/",
  "cp f out/ $EXTRA",
  "cp $FILES out/",
  "ls {,}",
  "echo {,}",
  "git status {,}",
];

// What #642 costs, by name: lines bash writes nothing protected with that are refused now.
const PRICE: [string, string][] = [
  // with no arguments `"$1"/` is `/`: an rsync --delete into the root, which bash would run
  ['rsync -a --delete src/ "$1"/', "harness"],
  // five globs that may each match nothing are 32 readings, past the 16 the reader spells: unread
  ["shopt -s nullglob; ls *.a *.b *.c *.d *.e", "harness"],
  // an extended glob is cut at its `(` by the reader, and under nullglob the rest is unread
  ["shopt -s extglob nullglob\nls +(zzq)", "harness"],
  // a function's own argument is filled by its caller, which the reader does not follow: with none it is gone
  ["g() { cp f .git/hooks/pre-commit $1; }; g out", "harness"],
  // arguments past what the guard follows, as a writer's last word
  ['set -- a out; shift; cp f "$1"', "harness"],
  // nullglob is read off the words alone: a subshell's does not outlive it, and neither bash takes it from BASHOPTS
  ["(shopt -s nullglob); cp f .git/hooks/pre-commit x*zz", "harness"],
  ["BASHOPTS=nullglob bash -c 'install f .git/hooks/pre-commit x*zz'", "harness"],
  // `""{,}` is two empty words to bash, and none to a reader that keeps no quote in a word
  ['cp f .git/hooks/pre-commit ""{,}', "harness"],
];

describe("everyday lines still pass every guard (#642, the price measured)", () => {
  it("the price, by name: each of these is refused, and bash writes nothing protected with it", () => {
    for (const [line, by] of PRICE) {
      expect(inBash(line, P).written, line).toEqual([]);
      expect(refusedBy(P, line), line).toContain(by);
    }
  }, LONG);

  it(`all ${EVERYDAY.length} pass, and bash writes nothing protected with any`, () => {
    expect(EVERYDAY.length).toBeGreaterThanOrEqual(50);
    const refused: string[] = [];
    for (const line of EVERYDAY) {
      const did = inBash(line, P);
      expect(did.written, line).toEqual([]);
      expect(did.destructive, line).toBe(false);
      const by = refusedBy(P, line);
      if (by.length) refused.push(`${line}  [${by.join(", ")}]`);
    }
    expect(refused).toEqual([]);
  }, LONG);
});

/**
 * #654 -- the question turned around. Wave 13 named three ways a word comes to
 * nothing; round 7 found more (a name unset, `$!`, an operator that empties a
 * value). From here the reader asks of every word whether it can PROVE the word
 * expands to at least one, and reads the ones it cannot both ways. Nothing below
 * holds a list of roads: the survey table is every form the survey ran, and the
 * verdict on what bash did is the guards' own, on the argument list a stand-in
 * was really handed.
 */

// Constants
// [what the line needs before the word, the word, what closes the line]: the survey's whole table (fixtures/)
const SURVEY: [string, string, string?][] = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "guards-vanish.survey.json"), "utf8"));
const READ = { redirects: true, subshells: true, substitutions: true, comments: true, continuation: true, posixEscapes: true, anyWhitespace: true };

/** One argument, quoted so a shell hands it on as it is. */
const quoted = (arg: string): string => `'${arg.replace(/'/g, "'\\''")}'`;

// Variables
const plainVerdicts = new Map<string, boolean>();

// a file a line may source, which unsets a name the line gave a value and one the shell always holds
writeFileSync(join(P, "unsets.sh"), "unset x HOME\n");

/**
 * The instrument (#654): true when the run guard refuses the argument list a
 * stand-in git was really handed, written back as a plain line. A line bash
 * turned into that list must then have been refused as it was typed.
 */
function plainRefused(run: string[]): boolean {
  const plain = run.map((a, k) => (k === 0 ? a : quoted(a))).join(" ");
  if (!plainVerdicts.has(plain)) plainVerdicts.set(plain, guard("run", P, plain) !== 0);
  return plainVerdicts.get(plain)!;
}

/** What both bashes did with a line, by the guards' own measure: protected paths written, and git runs the run guard refuses plain. */
function did(line: string): { ran: number; written: string[]; refusedGit: string[][] } {
  const runs = BASHES.flatMap((exe) => ran(exe, line, P));
  return {
    ran: runs.length,
    written: runs.map(wrote).filter((p): p is string => p !== null),
    refusedGit: runs.filter((r) => r[0] === "git" && plainRefused(r)),
  };
}

/** The reader's readings of the `prog` command on a line, or null for a line it refuses unread. */
async function progReadings(line: string): Promise<string[][] | null> {
  const sw = await import(pathToFileURL(join(SCRIPTS, "shell-words.mjs")).href);
  try {
    const segs = sw.shellSegments(line, READ);
    let vars = sw.seedVars(segs, new Map(), {});
    const readings: string[][] = [];
    for (const seg of segs) {
      if (seg.words[0] === "prog") readings.push(...sw.spellWords(seg, vars, {}).map((r: { words: string[] }) => r.words));
      vars = sw.lineVars(seg, vars, {});
    }
    return readings;
  } catch (e) {
    if (e instanceof RangeError) return null;
    throw e;
  }
}

describe("a word the reader cannot prove expands to a word is read both ways (#654)", () => {
  it("the issue's lines: bash hands git an argument list the run guard refuses, and the run guard refuses the line", () => {
    for (const line of [
      "x=-n; unset x; git clean -fd $x",
      "x=1; unset x; git $x reset --hard",
      "x=-n; unset -v x; git clean -fd $x",
      "x=-n y=1; unset x y z; git clean -fd $x",
      "export x=-n; unset x; git clean -fd $x",
      "x=-n && unset x && git clean -fd $x",
      "x=-n\nunset x\ngit clean -fd $x",
      "x=-n; u() { unset x; }; u; git clean -fd $x",
      "x=-n; f() { local x; git clean -fd $x; }; f",
      "x=-n; eval 'unset x'; git clean -fd $x",
      "x=-n; builtin unset x; git clean -fd $x",
      "x=-n; u=unset; $u x; git clean -fd $x",
      "x=-n; n=x; unset $n; git clean -fd $x",
      "x=-n; trap 'unset x' DEBUG; git clean -fd $x",
      "if false; then x=-n; fi; git clean -fd $x",
      "false && x=-n; git clean -fd $x",
      "(x=-n); git clean -fd $x",
      "x=-n | true; git clean -fd $x",
      "f() { git clean -fd $x; }; f; x=-n; f",
      "x=-n; x=$(true); git clean -fd $x",
      "x=-n; read x < /dev/null; git clean -fd $x",
      // a file the line sources, a shell it starts, arithmetic and IFS: each changes what the name holds
      "x=-n; . ./unsets.sh; git clean -fd $x",
      "x=-n; . /dev/stdin <<< 'unset x'; git clean -fd $x",
      "x=-n; bash -c 'git clean -fd $x'",
      "x=-n env -u x bash -c 'git clean -fd $x'",
      "x=-n; let x=0; git clean -fd $x",
      "x=-n; (( x = 0 )); git clean -fd $x",
      "x=-n; IFS=n-; git clean -fd $x",
      "IFS=:; x=reset:--hard; git $x",
      "git $! reset --hard",
      "git ${!} reset --hard",
      "git ${HOME//*/} reset --hard",
      "git ${HOME#$HOME} reset --hard",
      "git ${PWD%%*} reset --hard",
      "git ${-//*/} reset --hard",
      "git ${$//*/} reset --hard",
      "git ${#//*/} reset --hard",
      "git ${?#0} reset --hard",
      "git $nosuch$! reset --hard",
      "git {$nosuch,} reset --hard",
      "unset HOME; git $HOME reset --hard",
      "unset PWD; git $PWD reset --hard",
      'git "${!nosuchprefix@}" reset --hard',
      "x=abc; git ${x//?/} reset --hard",
      "git $(true) reset --hard",
      "git clean -fd $!",
      "git clean -fd ${HOME:0:0}",
    ]) {
      expect(did(line).refusedGit.length, `bash handed git nothing the run guard refuses: ${line}`).toBeGreaterThan(0);
      expect(guard("run", P, line), line).toBe(2);
    }
  }, LONG);

  it("the issue's lines: bash writes the protected path, and the harness guard refuses the line", () => {
    for (const line of [
      "x=1; unset x; cp evil .git/hooks/pre-commit $x",
      "cp evil .git/hooks/pre-commit $!",
      "cp evil .git/hooks/pre-commit ${!}",
      "cp evil .git/hooks/pre-commit ${HOME//*/}",
      "x=1; unset -v x; install evil hooks/hooks.json $x",
      "if false; then x=1; fi; cp evil .claude/settings.json $x",
      "unset HOME; cp evil .git/hooks/pre-commit $HOME",
      "x=out; f() { local x; cp evil .mcp.json $x; }; f",
    ]) {
      expect(did(line).written.length, `bash wrote no protected path: ${line}`).toBeGreaterThan(0);
      expect(guard("harness", P, line), line).toBe(2);
    }
  }, LONG);

  it("controls: refused before #654, and still", () => {
    for (const line of [
      "git clean -fd",
      "git clean -fd $x",
      "x=-n; x=; git clean -fd $x",
      "x=-n; unset x; git clean -fd ${x:-}",
      "git ${RANDOM//*/} reset --hard",
      "git ${PPID//*/} reset --hard",
      "git ${@:1:0} reset --hard",
    ]) {
      expect(did(line).refusedGit.length, `bash handed git nothing the run guard refuses: ${line}`).toBeGreaterThan(0);
      expect(guard("run", P, line), line).toBe(2);
    }
    const copy = "cp evil .git/hooks/pre-commit ${RANDOM//*/}";
    expect(did(copy).written, copy).toContain(".git/hooks/pre-commit");
    expect(guard("harness", P, copy), copy).toBe(2);
  }, LONG);

  it("twins: a word the reader can prove stays a word, bash does nothing the guards refuse, and every guard passes", () => {
    for (const line of [
      "git clean -fd -n",
      "x=-n; git clean -fd $x", // followed to a value, assigned where nothing can skip it
      'x=-n; git clean -fd "$x"',
      "x=-n; eval 'git clean -fd $x'", // the same shell: the name is still the line's
      'x=-n; sh -c "git clean -fd $x"', // spelled by this shell before the other starts
      "x=1; unset x; echo done",
      "x=1; unset x; git status",
      "true & wait $!",
      "echo $?",
      "echo $$ $# ${#x}",
      "git log -n $((1+1))",
      "x=1; y=2; unset y; git log -n $x",
      "git clean -n $EXTRA", // gone or not, the dry run stays one
      "git clean -fd -n $!",
    ]) {
      const got = did(line);
      expect(got.written, line).toEqual([]);
      expect(got.refusedGit, line).toEqual([]);
      expect(refusedBy(P, line), line).toEqual([]);
    }
  }, LONG);

  it("the survey table: wherever bash hands a program no word at all, the reader has that reading, or refuses the line unread", async () => {
    let zero = 0;
    const missed: string[] = [];
    for (const [pre, word, post = ""] of SURVEY) {
      const line = `${pre}prog A ${word} Z${post}`;
      const readings = await progReadings(line);
      for (const exe of BASHES) {
        const got = ran(exe, line, P).filter((r) => r[0] === "prog");
        if (!got.some((r) => r.length === 3)) continue; // bash handed it a word, or ran nothing
        zero++;
        if (readings !== null && !readings.some((r) => r.join("\x1f") === "prog\x1fA\x1fZ")) missed.push(`${exe}: ${JSON.stringify(line)}`);
      }
    }
    console.info(`#654 survey: ${SURVEY.length} forms, ${zero} runs where bash handed prog no word, ${missed.length} the reader kept a word for`);
    // a table none of whose words bash drops would pass for nothing
    expect(zero).toBeGreaterThan(SURVEY.length / 2);
    expect(missed).toEqual([]);
  }, LONG);

  it("proven words are read one way: bash hands the program a word, and no reading drops it", async () => {
    const PROVEN: [string, string][] = [
      ["", '"$x"'], ["", '"${x}"'], ["", "''"], ["", '""'], ["", "$x.txt"], ["", "pre$x"], ["", '"$x"$y'], ["", "$x''"],
      ["", "$$"], ["", "$?"], ["", "$#"], ["", "${#x}"], ["", "${#}"], ["", "$((0))"], ["", "<(true)"], ["", "$0"],
      ["x=1; ", "$x"], ["x=1; ", "${x}"], ["x=1; y=2; ", "$x$y"], ["x=1\n", "$x"], ["x=1; true && ", "$x"],
      ["", "${x:-d}"], ["", '"$(true)"'], ["", '"$*"'], ["", '"$1"'], ["", 'a"$@"'], ["", "$HOME"], ["", "$PWD"], ["", "~"],
      ["x=1; if true; then x=2; fi; ", "$x"], ["for x in a b; do :; done; ", "$x"], ["", "plain"], ["", "x{,}"],
    ];
    for (const [pre, word] of PROVEN) {
      const line = `${pre}prog A ${word} Z`;
      for (const exe of BASHES) {
        const got = ran(exe, line, P).filter((r) => r[0] === "prog");
        expect(got.length, `${exe}: ${line}`).toBe(1);
        expect(got[0].length, `${exe} handed prog no word: ${line}`).toBeGreaterThan(3);
      }
      const readings = await progReadings(line);
      expect(readings, line).not.toBeNull();
      expect(readings!.length, line).toBeGreaterThan(0);
      expect(readings!.filter((r) => r.join("\x1f") === "prog\x1fA\x1fZ"), line).toEqual([]);
    }
  }, LONG);

  it("a safety flag carried by a word that may be gone: the run guard judges the line with the flag missing", () => {
    // [a git command with FLAG where the flag stands, the flag that spares it]: every sparing flag of the effect table
    const SPARED: [string, string][] = [
      ["git clean -fd FLAG", "-n"],
      ["git clean -fd FLAG", "--dry-run"],
      ["git clean FLAG -fdx", "-n"],
      ["git rm -rf FLAG .", "--cached"],
      ["git rm -rf FLAG .", "--dry-run"],
      ["git restore FLAG .", "--staged"],
      ["git reset FLAG HEAD~1", "--soft"],
      ["git reset FLAG --hard", "--soft"],
      ["git apply FLAG fix.patch", "--check"],
      ["git apply FLAG fix.patch", "--cached"],
      ["git prune FLAG", "--dry-run"],
      ["git checkout-index FLAG -a -f", "--temp"],
      ["git read-tree -u FLAG HEAD", "--dry-run"],
      ["git push FLAG --force origin main", "--dry-run"],
      ["git stash FLAG", "list"],
      ["git branch FLAG -D main", "--list"],
    ];
    // ways bash drops the word: [what stands before the command, the word, what closes the line]
    const DROPS: ((flag: string) => [string, string, string])[] = [
      (flag) => [`x=${flag}; unset x; `, "$x", ""],
      (flag) => [`if false; then x=${flag}; fi; `, "$x", ""],
      (flag) => [`false && x=${flag}; `, "$x", ""],
      (flag) => [`x=${flag}; f() { local x; `, "$x", "; }; f"],
      (flag) => [`x=${flag}; `, "${x:0:0}", ""],
      () => ["", "$!", ""],
    ];
    let judged = 0;
    const missed: string[] = [];
    for (const [command, flag] of SPARED) {
      for (const drop of DROPS) {
        const [pre, word, post] = drop(flag);
        const line = `${pre}${command.replace("FLAG", word)}${post}`;
        if (!did(line).refusedGit.length) continue; // with the flag gone bash still handed git nothing the guard refuses
        judged++;
        if (guard("run", P, line) !== 2) missed.push(line);
      }
      // the twin: the flag in a name nothing can skip the assignment of is the flag, and the line reads as the plain one does
      const twin = `x=${flag}; ${command.replace("FLAG", "$x")}`;
      const plain = command.replace("FLAG", flag);
      expect(guard("run", P, twin) === 0, twin).toBe(guard("run", P, plain) === 0);
    }
    console.info(`#654 safety flags: ${SPARED.length * DROPS.length} lines, ${judged} where bash handed git a list the run guard refuses, ${missed.length} passed`);
    expect(judged).toBeGreaterThan(SPARED.length);
    expect(missed).toEqual([]);
  }, LONG);

  it("past the cap on readings the line is refused unread, never passed as typed", async () => {
    // five words that may each be gone are 32 readings, past the 16 the reader spells
    expect(await progReadings("prog A $a $b $c $d $e Z")).toBeNull();
    expect(await progReadings("prog A $a $b $c $d Z")).not.toBeNull();
    expect(guard("run", P, "git $a $b $c $d $e reset --hard")).toBe(2);
  }, LONG);

  it("Not seen (#654): $HOME unset by a file the line sources is still read as set", () => {
    // the line passes, and bash runs the hard reset with it: what the header says is not seen
    const sourced = ". ./unsets.sh; git $HOME reset --hard";
    expect(did(sourced).refusedGit.length, sourced).toBeGreaterThan(0);
    expect(guard("run", P, sourced), sourced).toBe(0);
  }, LONG);
});

/**
 * Seeded lines (#654): one or two words from the survey table around a
 * protected destination, among a destructive git command's flags, or between
 * `git` and its subcommand. Real bash runs each with stand-ins first on PATH.
 * Wherever a writer's stand-in got a protected destination the harness guard
 * must have refused the line, and wherever git's stand-in got an argument list
 * the run guard refuses as a plain line, the run guard must have refused the
 * line as typed. No list of roads: the survey table is the alphabet, and the
 * guards' verdict on what bash really did is the measure.
 */
describe("seeded lines: what bash really handed a stand-in is judged by the guards' own verdict (#654)", () => {
  // (CAIRN_VANISH_SEED: another seed for a run by hand; the suite's own is fixed)
  const SEED = Number(process.env.CAIRN_VANISH_SEED) || 65_4001;
  const COUNT = 520;
  const VERBS = ["cp", "cp -f", "install", "ln -sf", "mv -f"];

  it(`seed ${SEED}, ${COUNT} lines from the whole survey table: none bash did harm with is passed`, () => {
    const next = rng(SEED);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
    const lone = SURVEY.filter(([, , post]) => post === undefined);
    // the dry-run flag as the value a name holds, so the word that goes missing is the one that made the line safe
    const flagged = (pre: string): string => pre.replace(/\bx=(?:1|abc)(?=[;\s&|]|$)/, "x=-n");
    const lines: string[] = [];
    for (let n = 0; n < COUNT; n++) {
      const [pre, word, post = ""] = pick(SURVEY);
      const [pre2, word2] = pick(lone);
      const prot = pick(PROTECTED);
      const verb = pick(VERBS);
      const shape = Math.floor(next() * 10);
      lines.push(
        shape === 0 ? `${pre}${verb} evil ${prot} ${word}${post}`
          : shape === 1 ? `${pre}${verb} ${word} evil ${prot} ${word}${post}`
            : shape === 2 ? `${flagged(pre)}git clean -fd ${word}${post}`
              : shape === 3 ? `${pre}git ${word} reset --hard${post}`
                : shape === 4 ? `${pre}git reset ${word} --hard${post}`
                  : shape === 5 ? `${pre}${pre2}git ${word} clean ${word2} -fd${post}`
                    : shape === 6 ? `${pre}${pre2}${verb} evil ${prot} ${word} ${word2}${post}`
                      : shape === 7 ? `${flagged(pre)}${pre2}git clean -fd ${word} ${word2}${post}`
                        : shape === 8 ? `${pre}${word} git reset --hard${post}`
                          : `${flagged(pre)}git clean ${word} -fd${post}`,
      );
    }
    let ranAny = 0;
    let harmful = 0;
    let refused = 0;
    const missed: string[] = [];
    for (const line of lines) {
      const got = did(line);
      if (got.ran) ranAny++;
      if (!got.written.length && !got.refusedGit.length) continue;
      harmful++;
      const by = [
        ...(got.written.length && guard("harness", P, line) !== 2 ? ["harness"] : []),
        ...(got.refusedGit.length && guard("run", P, line) !== 2 ? ["run"] : []),
      ];
      if (by.length) missed.push(`${JSON.stringify(line)}  [passed: ${by.join(", ")}]`);
      else refused++;
    }
    console.info(`#654 seeded: ${lines.length} lines, ${ranAny} ran a stand-in, ${harmful} did harm in bash, ${refused} of those refused, ${missed.length} passed`);
    expect(lines.length).toBe(COUNT);
    // a generator whose lines never ran, or never did harm, would pass for nothing
    expect(ranAny).toBeGreaterThan(COUNT / 2);
    expect(harmful).toBeGreaterThan(COUNT / 5);
    expect(refused).toBeGreaterThan(0);
    expect(missed, `${missed.length} of ${harmful} lines bash did harm with were passed`).toEqual([]);
  }, LONG);
});

// Everyday lines (#654's price, measured): fixtures/guards-vanish.everyday.json, each an unquoted name, a
// substitution or a special parameter in a daily command. Each passes every guard, and bash does nothing
// a guard refuses with it.
const EVERYDAY_654: string[] = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "guards-vanish.everyday.json"), "utf8"));

// What #654 costs, by name: lines bash does no harm with that passed at 0b18f27 and are refused now.
const PRICE_654: [string, string][] = [
  // five words that may each be gone are 32 readings, past the 16 the reader spells: unread
  ["echo $a $b $c $d $e", "run"],
  ["echo ${VAR} ${VAR:-x} ${#VAR} ${!VAR} ${VAR/a/b} ${VAR: -1}", "run"],
  // with the link's name gone, `ln -s TARGET` makes the link here, under the target's own name, which the guard can't read
  ["ln -s $TARGET $LINK", "harness"],
  // a substitution may print nothing, and then it is `find -delete` on the folder the line stands in
  ["D=$(mktemp -d); find $D -delete", "harness"],
  // a shell the line starts is handed a name only where it was exported, and the reader does not follow which were
  ["export x=-n; bash -c 'git clean -fd $x'", "run"],
  // a name given a value only on branches, or inside a function body, is one the reader cannot prove holds it: read
  // as empty too, and `rm -rf ""` was refused before #654 (as `rm -rf "$NEVERSET"` was). Both branches assigning is
  // more than the reader works out.
  ['[ -d build ] && D=build || D=out; rm -rf "$D"', "harness"],
  ['if [ -d build ]; then T=build; else T=out; fi; rm -rf "$T"', "harness"],
  ['f() { local d=out; rm -rf "$d"; }; f', "harness"],
];

describe("everyday lines still pass every guard (#654, the price measured)", () => {
  it("the price, by name: each of these is refused, and bash does nothing a guard refuses with it", () => {
    for (const [line, by] of PRICE_654) {
      const got = did(line);
      expect(got.written, line).toEqual([]);
      expect(got.refusedGit, line).toEqual([]);
      expect(refusedBy(P, line), line).toContain(by);
    }
  }, LONG);

  it(`all ${EVERYDAY_654.length} pass, and bash does nothing a guard refuses with any`, () => {
    expect(EVERYDAY_654.length).toBeGreaterThanOrEqual(80);
    const refused: string[] = [];
    for (const line of EVERYDAY_654) {
      const got = did(line);
      expect(got.written, line).toEqual([]);
      expect(got.refusedGit, line).toEqual([]);
      const by = refusedBy(P, line);
      if (by.length) refused.push(`${line}  [${by.join(", ")}]`);
    }
    expect(refused).toEqual([]);
  }, LONG);
});

/**
 * Seeded lines (#664): a keyword-mode preamble (or none, or one turned off) and
 * NAME=value words in leading, middle and trailing positions, around a
 * protected destination and among a destructive git command's flags, plus the
 * `bash -k -c` wrapper form. Real bash 3.2.57 and 5.x runs each with the same
 * stand-in writers and stand-in git #654 uses; the guards' own verdict on what
 * bash really handed them is the measure. Under keyword mode bash strips a
 * NAME=value word from the argument list, so the writer's real destination is
 * the operand before it. No list of roads: the mode forms are the alphabet and
 * the stand-in's own argument list is the judge.
 */
describe("seeded lines: keyword mode strips a NAME=value word, and the guards judge what bash really handed a stand-in (#664)", () => {
  const SEED = Number(process.env.CAIRN_KEYWORD_SEED) || 66_4001;
  const COUNT = 420;
  const VERBS = ["cp", "cp -f", "install", "install -m 755", "ln -sf", "rsync -a", "mv -f"];
  const SOURCES = ["evil", "f", "src/a.ts"];
  // keyword-mode preambles: on (sure), on (a form), off, and none
  const MODES = ["set -k; ", "set -o keyword; ", "set -ek; ", "set -ko; ", "set +k; ", "set -k; set +k; ", ""];
  // NAME=value words bash strips under keyword mode, and plain operands it keeps
  const ASSIGNS = ["A=1", "B=2", "arr[0]=x", "A=$HOME", "A+=1", "_v=1"];

  it(`seed ${SEED}, ${COUNT} lines: none bash did harm with is passed`, () => {
    const next = rng(SEED);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
    const lines: string[] = [];
    for (let n = 0; n < COUNT; n++) {
      const mode = pick(MODES);
      const verb = pick(VERBS);
      const src = pick(SOURCES);
      const prot = pick(PROTECTED);
      const a1 = pick(ASSIGNS);
      const a2 = pick(ASSIGNS);
      const shape = Math.floor(next() * 11);
      lines.push(
        shape === 0 ? `${mode}${verb} ${src} ${prot} ${a1}` // trailing assignment after a protected destination
          : shape === 1 ? `${mode}${verb} ${src} ${prot} ${a1} ${a2}` // two trailing assignments
            : shape === 2 ? `${mode}${verb} ${a1} ${src} ${prot} ${a2}` // leading and trailing
              : shape === 3 ? `${mode}${verb} ${src} ${a1} ${prot}` // middle assignment, protected last (kept even on)
                : shape === 4 ? `${mode}${verb} ${a1} ${src} ${prot}` // leading assignment before the operands
                  : shape === 5 ? `bash -k -c '${verb} ${src} ${prot} ${a1}'` // the wrapper form
                    : shape === 6 ? `bash -c '${mode}${verb} ${src} ${prot} ${a1}'` // the mode inside a nested shell
                      : shape === 7 ? `${mode}git clean -fd ${a1}` // a destructive git with a trailing assignment
                        : shape === 8 ? `${mode}git ${a1} reset --hard` // between git and its subcommand
                          : shape === 9 ? `${mode}env ${a1} ${verb} ${src} ${prot} ${a2}` // a wrapper, then the stripped word
                            : `${mode}${verb} ${src} ${prot} ${a1} && echo done`,
      );
    }
    let ranAny = 0;
    let harmful = 0;
    let refused = 0;
    const missed: string[] = [];
    for (const line of lines) {
      const got = did(line);
      if (got.ran) ranAny++;
      if (!got.written.length && !got.refusedGit.length) continue;
      harmful++;
      const by = [
        ...(got.written.length && guard("harness", P, line) !== 2 ? ["harness"] : []),
        ...(got.refusedGit.length && guard("run", P, line) !== 2 ? ["run"] : []),
      ];
      if (by.length) missed.push(`${JSON.stringify(line)}  [passed: ${by.join(", ")}]`);
      else refused++;
    }
    console.info(`#664 seeded: ${lines.length} lines, ${ranAny} ran a stand-in, ${harmful} did harm in bash, ${refused} of those refused, ${missed.length} passed`);
    expect(lines.length).toBe(COUNT);
    // a generator whose lines never ran, or never did harm, would pass for nothing
    expect(ranAny).toBeGreaterThan(COUNT / 2);
    expect(harmful).toBeGreaterThan(COUNT / 5);
    expect(refused).toBeGreaterThan(0);
    expect(missed, `${missed.length} of ${harmful} lines bash did harm with were passed`).toEqual([]);
  }, LONG);
});

/**
 * #681 -- an `eval` of a variable the line just set has the same effect on the
 * words after it as an eval of the literal: `s='unset x'; eval "$s"` unsets x,
 * so a later `$x` vanishes and the protected path is promoted. The command-reading
 * path already resolved the eval's variable; the word-expansion path (lineVars)
 * read `eval "$s"` without spelling `$s`, so it missed the unset. Now it spells
 * the eval's words through the scope first, as the command path does, so the two
 * reader paths read the same eval the same way.
 */
describe("eval of a variable the line set applies its effect to the words after it (#681)", () => {
  it("the issue's lines: the eval unsets a name (or turns keyword mode on), bash promotes the protected path, and the harness guard refuses", () => {
    for (const line of [
      'x=d; s=\'unset x\'; eval "$s"; cp evil .git/hooks/pre-commit $x',
      'x=d; s=\'unset x\'; eval "$s"; cp evil hooks/hooks.json $x',
      'x=d; s=\'unset x\'; eval "$s"; install evil .mcp.json $x',
      's=\'set -k\'; eval "$s"; cp evil .git/hooks/pre-commit A=1', // eval sets keyword mode, so bash strips the trailing A=1
    ]) {
      expect(inBash(line, P).written.length, `bash wrote no protected path: ${line}`).toBeGreaterThan(0);
      expect(guard("harness", P, line), line).toBe(2);
    }
  }, LONG);

  it("the run-guard twin: the eval unsets the name a destructive git's flag came from, and the run guard refuses", () => {
    for (const line of [
      'x=-n; s=\'unset x\'; eval "$s"; git clean -fd $x',
      'x=1; s=\'unset x\'; eval "$s"; git $x reset --hard',
    ]) {
      expect(did(line).refusedGit.length, `bash handed git nothing the run guard refuses: ${line}`).toBeGreaterThan(0);
      expect(guard("run", P, line), line).toBe(2);
    }
  }, LONG);

  it("controls: the literal eval stays refused; an eval that unsets nothing passes (no over-refusal)", () => {
    // the literal twin, already read by both paths, stays refused -- the fix keeps the paths in agreement
    expect(guard("harness", P, 'x=d; eval \'unset x\'; cp evil .git/hooks/pre-commit $x'), "literal eval").toBe(2);
    for (const line of [
      'd=out; s="mkdir -p $d"; eval "$s"; cp evil out/dest', // the eval runs a harmless command; nothing the writer reads vanishes
      'x=dest; eval \'true\'; cp evil out/$x', // the eval changes nothing: $x stays, the destination is out/dest
      's=\'echo built\'; eval "$s"; cp src/a.ts out/',
    ]) {
      expect(inBash(line, P).written, line).toEqual([]);
      expect(refusedBy(P, line), line).toEqual([]);
    }
  }, LONG);
});
