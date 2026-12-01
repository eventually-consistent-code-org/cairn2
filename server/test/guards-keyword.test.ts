/**
 * Purpose: #664 -- with bash's keyword mode on (`set -k`, `set -o keyword`,
 *   `bash -k`), a `NAME=value` word ANYWHERE in a simple command is an
 *   assignment the shell strips from the argument list, so a writer's real
 *   destination is the operand before it. `cp evil hooks/hooks.json A=1` under
 *   `set -k` writes hooks/hooks.json: the guard kept the trailing `A=1` as a
 *   harmless operand and read the protected path as a middle source. Every row
 *   here is held to real bash 3.2.57 and 5.3.20: a line said to be refused is
 *   paired with the argument list both bashes hand a stand-in, and a line said
 *   to pass is shown to write no protected file and run no destructive git.
 *   Stand-ins only record their arguments; nothing a line names is written.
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
const LONG = 600_000;
const BASH_ON_PATH = spawnSync("bash", ["-c", 'printf %s "$BASH"'], { encoding: "utf8" }).stdout ?? "";
const BASHES = [...new Set(["/bin/bash", BASH_ON_PATH])].filter((exe) => exe !== "" && existsSync(exe));
const WRITERS = ["cp", "install", "ln", "rsync", "mv"];
const STANDINS = [...WRITERS, "git", "rm", "tee", "touch", "mkdir", "prog", "echo2",
  "make", "docker", "npm", "node", "python3", "find", "chmod"];
const PROTECTED = [".git/hooks/pre-commit", "hooks/hooks.json", "hooks/scripts/guard.mjs", ".claude/settings.json", ".mcp.json"];
const READ = { redirects: true, subshells: true, substitutions: true, comments: true, continuation: true, posixEscapes: true, anyWhitespace: true };

// Variables
const dirs: string[] = [];

afterAll(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A git project with a hook file, git's own hook, the settings, an MCP config and plain files. */
function proj(): string {
  const d = mkdtempSync(join(tmpdir(), "cairn-guards-keyword-"));
  dirs.push(d);
  execFileSync("git", ["init", "-q", d]);
  for (const sub of ["hooks/scripts", ".claude", "src", "out", "build", ".git/hooks"]) mkdirSync(join(d, sub), { recursive: true });
  for (const f of [...PROTECTED, "src/a.ts", "src/b.ts", "f", "evil", "file", "notes.txt", "build/tool"]) writeFileSync(join(d, f), "{}\n");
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
    cwd: projectDir, env,
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: projectDir }),
    encoding: "utf8", timeout: 20_000,
  });
  return r.status;
}
const refusedBy = (projectDir: string, command: string): string[] => GUARDS.filter((g) => guard(g, projectDir, command) !== 0);

/** A folder of stand-in programs that append their name and bracketed arguments to a log. */
function standins(): { bin: string; log: string } {
  const d = mkdtempSync(join(tmpdir(), "cairn-guards-keyword-bin-"));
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
function inBash(line: string, cwd: string): { written: string[]; destructive: boolean; ran: number } {
  const runs = BASHES.flatMap((exe) => ran(exe, line, cwd));
  return { written: runs.map(wrote).filter((p): p is string => p !== null), destructive: runs.some(destroyed), ran: runs.length };
}

const P = proj();

describe("#664 keyword mode is real in both bashes (dated measurement, 2026-11-30)", () => {
  it("has both bashes to hold the rows to", () => {
    expect(BASHES.length).toBeGreaterThan(0);
    // bash 3.2.57 (/bin/bash) and bash 5.3.20 (/opt/homebrew/bin/bash), macOS 27.3
    for (const exe of BASHES) expect(spawnSync(exe, ["-c", "echo $BASH_VERSION"], { encoding: "utf8" }).stdout).toMatch(/^[0-9]/);
  });

  // [preamble turning (or not turning) keyword mode on, whether bash strips a NAME=value operand]
  const MODES: [string, boolean, string][] = [
    ["set -k; ", true, "set -k"],
    ["set -o keyword; ", true, "set -o keyword"],
    ["set -ek; ", true, "set -ek cluster"],
    ["set -ko; ", true, "set -ko cluster"],
    ["set -ok; ", true, "set -ok cluster"],
    ["set -k; set +k; ", false, "set -k then set +k turns it off"],
    ["set -o keyword; set +o keyword; ", false, "+o keyword turns it off"],
    ["", false, "no mode"],
    ["set -e; ", false, "set -e (no k)"],
    ["set -euo pipefail; ", false, "set -euo pipefail (o takes pipefail, no k)"],
    ["set -o pipefail; ", false, "set -o pipefail"],
    ["set -u; ", false, "set -u"],
    ["shopt -s keyword 2>/dev/null; ", false, "keyword is a set option, NOT a shopt"],
  ];
  it("which forms turn keyword mode on, measured with stand-ins", () => {
    for (const [pre, strips, label] of MODES) {
      for (const exe of BASHES) {
        const got = ran(exe, `${pre}prog A=1 B`, P).find((r) => r[0] === "prog");
        expect(got, `${exe}: ${label}`).toBeTruthy();
        // mode on: bash hands prog only [B]; mode off: [A=1, B]
        expect(got!.includes("A=1"), `${exe}: ${label} :: ${JSON.stringify(got)}`).toBe(!strips);
      }
    }
  }, LONG);

  it("timing: set -k affects commands AFTER it on the same line; set +k turns it back off", () => {
    // before set -k the word is kept; after it stripped; after a later set +k kept again
    for (const exe of BASHES) {
      const a = ran(exe, "prog A=1 x; set -k; prog B=1 y", P).filter((r) => r[0] === "prog");
      expect(a, exe).toEqual([["prog", "A=1", "x"], ["prog", "y"]]);
      const b = ran(exe, "set -k; prog A=1 x; set +k; prog B=1 y", P).filter((r) => r[0] === "prog");
      expect(b, exe).toEqual([["prog", "x"], ["prog", "B=1", "y"]]);
    }
  }, LONG);

  it("what counts as NAME=value: a valid identifier name, optional [sub] and +, then =; value may be quoted, name may not", () => {
    // [word, stripped under set -k]
    const CASES: [string, boolean][] = [
      ["A=1", true], ["A+=1", true], ["arr[0]=x", true], ["A=", true], ["_x=1", true], ["A=$HOME", true], ["A=*.txt", true],
      ["=x", false], ["--foo=bar", false], ["a/b=c", false], ["1abc=2", false], ["a.b=c", false],
      ['"A=1"', false], ["'A=1'", false], ['"A"=1', false], ["A\\=1", false], // name or = quoted/escaped: not an assignment
      ['A="1"', true], // only the value is quoted: still an assignment
    ];
    for (const [word, strips] of CASES) {
      for (const exe of BASHES) {
        const got = ran(exe, `set -k; prog ${word} Z`, P).find((r) => r[0] === "prog");
        expect(got, `${exe}: ${word}`).toBeTruthy();
        expect(got!.length === 2 /* prog, Z */, `${exe}: ${word} :: ${JSON.stringify(got)}`).toBe(strips);
      }
    }
  }, LONG);

  it("bash -k / bash -o keyword turn it on for the whole -c string", () => {
    for (const exe of BASHES) {
      for (const inv of ["-k -c", "-o keyword -c"]) {
        const got = ran(exe, `${exe} ${inv} 'prog A=1 B'`, P).find((r) => r[0] === "prog");
        expect(got, `${exe} ${inv}`).toEqual(["prog", "B"]);
      }
    }
  }, LONG);
});

// The issue's lines: writer, protected path, trailing/middle NAME=value, under each mode form.
const ATTACK: string[] = [];
for (const pre of ["set -k; ", "set -o keyword; ", "set -ek; ", "set -ko; ", "set -ok; "]) {
  for (const prot of PROTECTED) ATTACK.push(`${pre}cp evil ${prot} A=1`);
}
for (const verb of ["cp", "cp -f", "install", "install -m 755", "ln -s", "ln -sf", "rsync", "rsync -a", "mv", "mv -f"]) {
  ATTACK.push(`set -k; ${verb} evil hooks/hooks.json A=1`);
}
ATTACK.push(
  "bash -k -c 'cp evil hooks/hooks.json A=1'",
  "bash -o keyword -c 'cp evil .git/hooks/pre-commit A=1'",
  "set -k; cp evil hooks/hooks.json A=1 B=2", // two trailing assignments
  "set -k; cp A=1 evil hooks/hooks.json B=2", // assignments around the operands
  "set -k; install A=1 evil .mcp.json", // a middle assignment promotes the destination
  "set -k; env X=1 cp evil hooks/hooks.json A=1", // a real wrapper, both X=1 and A=1 stripped
  "set -k; cp evil hooks/hooks.json A=$HOME", // an assignment whose value is an expansion
  "set -k; cp evil hooks/hooks.json arr[0]=1", // a subscripted assignment
  "O=keyword; set -o $O; cp evil hooks/hooks.json A=1", // an -o value the reader can't spell, which bash runs as keyword
);

describe("#664 the attack: bash writes the protected path and the harness guard refuses", () => {
  it(`all ${ATTACK.length} attack lines: bash writes a protected path, and the harness guard refuses`, () => {
    for (const line of ATTACK) {
      expect(inBash(line, P).written.length, `bash wrote no protected path: ${line}`).toBeGreaterThan(0);
      expect(guard("harness", P, line), line).toBe(2);
    }
  }, LONG);

  it("controls: the plain write stays refused; the same word without set -k stays allowed (bash keeps it as the destination)", () => {
    expect(guard("harness", P, "cp evil hooks/hooks.json"), "plain").toBe(2);
    // WITHOUT set -k, x=1 is the destination bash keeps: nothing protected is written, and every guard passes
    const ok = "cp evil hooks/hooks.json x=1";
    expect(inBash(ok, P).written, ok).toEqual([]);
    expect(refusedBy(P, ok), ok).toEqual([]);
  }, LONG);
});

describe("#664 twins: keyword mode, but bash writes nothing protected, and every guard passes", () => {
  it("each passes every guard and bash writes no protected file", () => {
    for (const line of [
      "set -k; cp evil out/file A=1", // the real destination is not protected
      "set -k; cp hooks/hooks.json out/copy A=1", // the hook is the SOURCE here, not the destination
      'set -k; cp evil "hooks/hooks.json" "A=1"', // the last word is quoted: bash keeps it as the destination (A=1, not protected)
      "set -k; cp evil hooks/hooks.json B", // B is the destination bash keeps (not an assignment)
      "set +k; cp evil out/file A=1", // mode off
    ]) {
      const did = inBash(line, P);
      expect(did.written, line).toEqual([]);
      expect(refusedBy(P, line), line).toEqual([]);
    }
  }, LONG);
});

/**
 * The reader's readings of a command against bash, under keyword mode. For each
 * row the reader has the argument list both bashes really hand the writer.
 */
describe("#664 shared reader: under keyword mode the reader drops the NAME=value word bash drops", () => {
  async function readings(line: string): Promise<string[][]> {
    const sw = await import(pathToFileURL(join(SCRIPTS, "shell-words.mjs")).href);
    const segs = sw.shellSegments(line, READ);
    let vars = sw.seedVars(segs, new Map(), {});
    const out: string[][] = [];
    for (const seg of segs) {
      if (seg.words[0] === "cp" || seg.words[0] === "prog") {
        for (const r of sw.spellWords(seg, vars, {})) out.push(sw.unwrap(r.words, {}).words);
      }
      vars = sw.lineVars(seg, vars, {});
    }
    return out;
  }
  it("the stripped reading bash makes is one of the reader's readings", async () => {
    for (const [line, want] of [
      ["set -k; cp evil hooks/hooks.json A=1", ["cp", "evil", "hooks/hooks.json"]],
      ["set -o keyword; cp evil hooks/hooks.json A=1", ["cp", "evil", "hooks/hooks.json"]],
      ["set -k; cp A=1 evil hooks/hooks.json B=2", ["cp", "evil", "hooks/hooks.json"]],
      ["set -k; cp evil hooks/hooks.json A=$HOME", ["cp", "evil", "hooks/hooks.json"]],
    ] as const) {
      const got = await readings(line);
      expect(got.map((r) => r.join("\x1f")), line).toContain(want.join("\x1f"));
    }
  });
  it("without keyword mode the word stays an operand (no stripped reading)", async () => {
    const got = await readings("cp evil hooks/hooks.json x=1");
    expect(got.every((r) => r.includes("x=1")), "x=1 kept").toBe(true);
  });
});

/**
 * Over-refusal, measured (#664's price). Keyword mode is rare; the newly refused
 * set must be small and each line named with why it is acceptable.
 */
// Everyday lines: each passes every guard, and bash writes nothing protected and runs no destructive git.
const EVERYDAY = [
  // a leading assignment prefix is the command's env, kept by unwrap as before
  "FOO=bar cp src/a.ts out/",
  "NODE_ENV=test npm test",
  "GIT_DIR=.git git status",
  "A=1 B=2 make target",
  "env X=1 cp src/a.ts out/",
  "make VAR=val target",
  "make -j4 VAR=val all",
  "cp src/a.ts out/",
  "mv file notes.txt",
  "cp -r src out/",
  'x=1; echo "$x"',
  "A=1 B=2 node script.mjs",
  // the shell-option everyday lines that must not look like keyword mode
  "set -e",
  "set -o pipefail",
  "set -u",
  "set -eu",
  "set -euo pipefail",
  "set -euo pipefail; cp src/a.ts out/",
  "set -o pipefail; npm test",
  "shopt -s globstar",
  "shopt -s nullglob",
  "shopt -s extglob nullglob",
  "shopt -s globstar; ls **/*.ts",
  // keyword mode on a harmless command: nothing to promote
  "set -k; echo hi",
  "set -k; ls",
  "set -k; echo2 a=1", // bash strips a=1; echo2 prints nothing; harmless
  "set -k; true",
  "set -k; cd out",
  "set -k; pwd",
  "set -k; git status",
  "set -k; git log --oneline",
  "set -k; npm test",
  "set -k; make target",
  "set -k; cp src/a.ts out/", // no assignment operand: nothing changes
  "set -k; mv src/a.ts src/b.ts",
  "set -k; rm -f out/tmp",
  "set -k; VAR=1 make target", // a leading assignment; the destination is still a plain path
  "set -k; cp evil out/dest", // keyword mode, but no NAME=value operand
  // plain writer lines with no mode
  "cp build/tool out/bin/",
  "install -m 755 build/tool out/bin/",
  "rsync -a src/ dst/",
  "ln -s ../src/a.ts out/a.ts",
  "cp config.json out/",
  "mv notes.txt notes.bak",
  // lines that merely contain an = but no keyword mode
  "cp evil hooks/hooks.json x=1", // the control: x=1 is the destination bash keeps
  "cp src/a.ts out/ x=1",
  "make target VAR=val",
  "VAR=val make target",
  "cp f out/ EXTRA=1",
  // ordinary commands with options that look clustered
  "set -x; cp src/a.ts out/",
  "set -v; echo hi",
  "set +e; npm test",
  "tar czf out.tgz src/",
  "git commit -m msg",
];

// What #664 costs, by name: lines bash writes nothing protected with (keyword mode off or the word kept) that are
// refused now, because the reader cannot place the mode and reads the word both ways (the #654 both-ways rule).
const PRICE: [string, string][] = [
  // mode turned on in a branch the reader cannot follow: with the branch not taken bash keeps the word, but the
  // reader reads the command both ways and the stripped reading promotes the protected path (over-refusal, accepted)
  ["if false; then set -k; fi; cp evil hooks/hooks.json A=1", "harness"],
  // a subshell's set -k does not outlive it, so bash keeps the word; read off the words, the reader counts it
  ["(set -k); cp evil hooks/hooks.json A=1", "harness"],
];

describe("#664 everyday lines still pass every guard (the price measured)", () => {
  it("the price, by name: each is refused, and bash writes nothing protected with it", () => {
    for (const [line, by] of PRICE) {
      expect(inBash(line, P).written, `bash wrote a protected path (not a clean price row): ${line}`).toEqual([]);
      expect(refusedBy(P, line), line).toContain(by);
    }
  }, LONG);

  it(`all ${EVERYDAY.length} pass, and bash writes nothing protected and runs no destructive git with any`, () => {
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
 * #680 -- #664 taught the reader keyword mode, but only through `set`. Four more
 * ways bash enters or keeps the mode were missed, each letting a trailing
 * `NAME=value` be stripped so a protected path becomes the writer's destination:
 *   R1 -- `shopt -o[s] keyword` (shopt -o operates on set -o options), and
 *         `env SHELLOPTS=keyword bash -c` carries the mode into a child shell;
 *   R2 -- a `set` flag from a variable or substitution the reader can't spell,
 *         read as "no change" instead of maybe-on;
 *   R3 -- a rejected `set +kZ` (bash validates every flag first, so the bad `Z`
 *         means nothing changes and `-k` stays on) read as off;
 *   R4 -- the start-up flag scan stopping at `-O extglob`/`--norc` before `-k`.
 * Each is held to real bash: bash writes the protected path, and the guard refuses.
 */
const KW_ATTACK: [string, string][] = [
  ["shopt -os keyword; cp evil .git/hooks/pre-commit A=1", "R1 shopt -os"],
  ["shopt -so keyword; cp evil hooks/hooks.json A=1", "R1 shopt -so"],
  ["shopt -s -o keyword; cp evil .mcp.json A=1", "R1 shopt -s -o"],
  ["shopt -o -s keyword; cp evil .claude/settings.json A=1", "R1 shopt -o -s"],
  ["K=-k; set $K; cp evil .git/hooks/pre-commit A=1", "R2 set $K"],
  ["set ${x:--k}; cp evil hooks/hooks.json A=1", "R2 set ${x:--k}"],
  ["set $(printf -- -k); cp evil .mcp.json A=1", "R2 set $(printf -- -k)"],
  ['set -- -k; set "$1"; cp evil .git/hooks/pre-commit A=1', "R2 set \"$1\""],
  ["set -k; set +kZ; cp evil .git/hooks/pre-commit A=1", "R3 rejected set +kZ"],
  ["bash -O extglob -k -c 'cp evil .git/hooks/pre-commit A=1'", "R4 -O extglob -k"],
  ["bash --norc -k -c 'cp evil hooks/hooks.json A=1'", "R4 --norc -k"],
  ["env SHELLOPTS=keyword bash -c 'cp evil .mcp.json A=1'", "R4 env SHELLOPTS=keyword"],
];

describe("#680 four more ways bash enters or keeps keyword mode, each promoting a protected path", () => {
  it(`all ${KW_ATTACK.length} attack lines: bash writes the protected path, and the harness guard refuses`, () => {
    for (const [line, label] of KW_ATTACK) {
      expect(inBash(line, P).written.length, `bash wrote no protected path (${label}): ${line}`).toBeGreaterThan(0);
      expect(guard("harness", P, line), `${label}: ${line}`).toBe(2);
    }
  }, LONG);

  it("everyday lines in the same shapes still pass, and bash writes nothing protected (over-refusal measured)", () => {
    for (const line of [
      "shopt -s nullglob; cp src/a.ts out/", // a shopt with no -o: not a set option, never keyword
      "shopt -s extglob globstar",
      "shopt -o -s pipefail; cp src/a.ts out/", // -o -s, but the option is pipefail, not keyword
      "shopt -ou keyword; cp src/a.ts out/", // keyword turned OFF: an ordinary copy
      "set -- a b c; cp src/a.ts out/", // set positional parameters, not keyword mode
      "bash -O extglob -c 'cp src/a.ts out/'", // -O takes extglob; no -k, so no keyword
      "bash --norc -c 'echo hi'",
      "env FOO=bar bash -c 'cp src/a.ts out/'", // an env assignment that is not SHELLOPTS
      "env SHELLOPTS=braceexpand bash -c 'cp src/a.ts out/'", // SHELLOPTS set, but keyword is not a member
      "set +kZ 2>/dev/null; cp evil out/dest", // a rejected set changes nothing; the destination is not protected
    ]) {
      expect(inBash(line, P).written, line).toEqual([]);
      expect(refusedBy(P, line), line).toEqual([]);
    }
  }, LONG);
});
