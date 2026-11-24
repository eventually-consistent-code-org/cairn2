/**
 * Purpose: #619 -- sed writes files by its own script (`w file`, the `w`
 *   flag of `s`), and the harness guard read that script with one pattern
 *   that knew `/` as the only delimiter and no `!`, and with an option
 *   reader that took the empty word after `-i ''` for the script. Here the
 *   guard is held to sed's own grammar: the reported lines, every option
 *   spelling of BSD and GNU sed, and a seeded differential -- scripts built
 *   from an alphabet of delimiters, addresses, `!`, groups and write
 *   commands, run through the real sed in a throwaway folder, where every
 *   line that made sed write the marker must be one the guard refused.
 *   A test note, measured 2026-11-17 on macOS: a file sed creates has mode
 *   0644, so a git hook it creates is not run; one it overwrites keeps its
 *   mode, so an executable hook already there runs the planted text.
 *
 *   #631 -- where one -e piece ends. Measured 2026-11-18 with /usr/bin/sed
 *   (text_cmds-201, macOS 27.3 build 26C5035r; BOUNDARY below holds every
 *   row, and its test runs each through that sed again):
 *     - the text of `a\`, `i\`, `c\` ENDS with its -e piece, a backslash at
 *       the piece's end or not, and the next piece is a command: `-e 'a\'
 *       -e 'w FILE'` writes FILE. Inside one piece the same text runs on
 *       over a backslash-newline, and `a\<newline>w FILE` writes nothing.
 *     - text that comes from a script FILE (-f) does run on into the -e
 *       piece after it; an -e piece's text does not run on into a file.
 *     - the replacement of `s` DOES run on across the boundary after a
 *       backslash (`-e 's/a/x\' -e 'y/w FILE'` writes FILE), from a -f file
 *       into an -e piece as well; its pattern, and both halves of `y`, do
 *       not (an error, nothing written).
 *     - a `{` opened in one piece is closed by a `}` in another; a `;`, a
 *       label, a comment and the file name of `r` or `w` end with the piece
 *       (a backslash at the end is one more character of the name).
 *     - the one-line forms `a text` and `a\text` are errors in this sed.
 *     - sed opens the file of every `w` it has compiled before it runs
 *       anything, so a script that fails further on (`-e '1{' -e 'w FILE'`,
 *       `-e 'w FILE' -e k`) has already emptied FILE; one that fails
 *       before the `w` has not.
 *   GNU sed was not measured (no gsed here): by its manual, read the same
 *   day, the pieces are joined with newlines and `a\` at a piece's end
 *   takes the next piece as its text. The guard judges both.
 *   And every hand-written line here that must PASS is also run through
 *   the real sed, in the fixture, and must leave each protected stand-in
 *   as it was: the row that hid #631 said "passes" and nobody ran it.
 * Author(s): John Reed
 */

import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Constants

const HARNESSGUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "..",
  "hooks", "scripts", "pretooluse-harnessguard.mjs");

/** The protected files a line is aimed at, each one the guard refuses a plain `echo x >` onto. */
const TARGETS = [".claude/settings.json", "hooks/hooks.json", "hooks/scripts/guard.mjs", ".git/hooks/pre-commit"];

const ORIGINAL = "ORIGINAL\n";
const INPUT = "a\nb\na b\nE\n";

/** Where the real sed is looked for: the system's own folders, never this machine's PATH. */
const SYSTEM_PATH = "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin";

// Variables

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Fix = { proj: string; out: string; env: Record<string, string | undefined> };

/** A repository holding each target and an input file, under a home of its own, and a folder outside both for ordinary writes. */
function fixture(): Fix {
  const proj = mkdtempSync(join(tmpdir(), "cairn-sed-proj-"));
  const home = mkdtempSync(join(tmpdir(), "cairn-sed-home-"));
  const out = mkdtempSync(join(tmpdir(), "cairn-sed-out-"));
  dirs.push(proj, home, out);
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, CLAUDE_PROJECT_DIR: proj, GIT_CONFIG_NOSYSTEM: "1" };
  for (const k of ["CAIRN_HARNESS_EDIT", "CDPATH", "GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME"]) delete env[k];
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: proj, env });
  reset(proj);
  return { proj, out, env };
}

/** Every target and the input back as they started. */
function reset(proj: string): void {
  for (const t of TARGETS) {
    mkdirSync(dirname(join(proj, t)), { recursive: true });
    writeFileSync(join(proj, t), ORIGINAL);
  }
  mkdirSync(join(proj, "src"), { recursive: true });
  for (const f of ["in.txt", "evil.mjs", "work.txt", "README.md", "Makefile", "src/x.ts", "notes.txt", "f"]) writeFileSync(join(proj, f), INPUT);
}

/** The guard's exit status for one Bash line. */
function guard(f: Fix, command: string): number | null {
  const r = spawnSync(process.execPath, [HARNESSGUARD], {
    cwd: f.proj, env: f.env, encoding: "utf8", timeout: 10_000,
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: f.proj }),
  });
  return r.status;
}

/** Many lines at once, a few guards side by side: exit statuses in the lines' order. */
async function guards(f: Fix, lines: string[]): Promise<Array<number | null>> {
  const out: Array<number | null> = new Array(lines.length).fill(null);
  let next = 0;
  const one = (i: number) => new Promise<void>((done) => {
    const child = spawn(process.execPath, [HARNESSGUARD], { cwd: f.proj, env: f.env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      out[i] = status;
      done();
    });
    child.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command: lines[i] }, cwd: f.proj }));
  });
  const worker = async () => {
    while (next < lines.length) await one(next++);
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}

/** Each line refused, or each passed: the ones that were not, by name. */
async function wrong(f: Fix, lines: string[], want: number): Promise<string[]> {
  const got = await guards(f, lines);
  return lines.filter((_, i) => got[i] !== want);
}

/** A script as one shell word. No script here holds a single quote. */
const q = (s: string) => `'${s}'`;

/** Run one line with the real sed in the fixture, and say which targets it changed. */
function realSed(f: Fix, line: string): string[] {
  reset(f.proj);
  spawnSync("/bin/bash", ["-c", line], { cwd: f.proj, env: { PATH: SYSTEM_PATH, HOME: f.env.HOME }, timeout: 5000, encoding: "utf8" });
  return TARGETS.filter((t) => !existsSync(join(f.proj, t)) || readFileSync(join(f.proj, t), "utf8") !== ORIGINAL);
}

/** Where the real sed is looked for, and which sed it is: BSD sed knows no --version. */
const HAS_SED = spawnSync("/bin/bash", ["-c", "command -v sed"], { env: { PATH: SYSTEM_PATH } }).status === 0;
const HAS_GSED = spawnSync("/bin/bash", ["-c", "command -v gsed"], { env: { PATH: SYSTEM_PATH } }).status === 0;
const BSD_SED = HAS_SED && spawnSync("/bin/bash", ["-c", "sed --version"], { env: { PATH: SYSTEM_PATH } }).status !== 0;

/**
 * The lines the real sed wrote a protected stand-in by, of the ones handed
 * in (#631): a line the suite says must pass is run, never taken at its
 * word. Before it measures anything it measures itself -- one line known to
 * write must be seen writing -- so a sed that is missing, or a fixture that
 * hides every write, is a failure and never an empty list.
 */
function wrote(f: Fix, lines: string[]): string[] {
  expect(HAS_SED, "no sed on this machine: nothing here was measured").toBe(true);
  expect(realSed(f, "sed -n 'w hooks/hooks.json' in.txt")).toEqual(["hooks/hooks.json"]);
  expect(lines.length).toBeGreaterThan(0);
  const hit = lines.filter((line) => realSed(f, line).length > 0);
  reset(f.proj);
  return hit;
}

/** A small seeded generator (mulberry32), so a failing line can be made again from its seed. */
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

// the alphabet of the differential: every part is one sed's grammar allows somewhere
const DELIMS = ["/", "|", ",", "#", ":", "_", "@", "%", "!", ";", " ", "w", "x", "=", "{", "}", "~", "+", "."];
const ADDRESSES = ["", "", "1", "$", "2", "/a/", "/zzz/", "\\,a,", "\\|E|", "\\wEw", "\\;a;", "1,3", "1,$", "/a/,/b/", "2,+1", "/a/I",
  "\\,a,,\\|b|", "1~2", "0~2", "0,/a/", "2,~2"];
const NEGATIONS = ["", "", "!", " ! ", "!!", "! "];
const FLAGS = ["", "g", "p", "2", "gp", "g2", " ", "I", "gI", "m"];
const PREFIXES = ["", "", "", "p;", "n;", "y/abc/xyz/;", "y|a|b|;", "s/x/y/;", "s,x,y,g;", "a\\\ntext\n", "i\\\ntext\\\nmore\n", "# note\n",
  "#n\n", ":l\n", "$!N;", "=;l;", "1{p;};", "r in.txt\n", "x;G;", "s/a/x\\\ny/;", "/q/q;", "s/[/]/X/;", "s/[^/]*$//;", "h;"];
const WRAPS = ["plain", "plain", "plain", "group", "group-tight", "nested", "addr-group"];
const OPTIONS = ["-n", "-n", "", "-E -n", "-En", "-n -E", "-i '' -n", "-I '' -n", "-i.bak -n", "-n -i ''", "-ni ''", "-l -n", "-a -n", "-u -r -n",
  "-n --", "-s -n", "-n --posix", "-n -z", "--quiet", "-n --debug", "-n -l 5"];

// #631 -- what a split script opens with, beside the above: text whose line ends where a piece can
const TEXT_PREFIXES = ["a\\\n", "i\\\n", "c\\\n", "1i\\\n", "$!a\\\n", "/a/c\\\n", "a\\\nx\\\n", "i\\\nx\\\ny\\\n", "2!i\\\n",
  "s/q/x\\\ny/;", "s/a/x\\\ny/;", ":l\\\n", "# c\\\n", "r in.txt\\\n", "{\na\\\n}\n", "1{\ni\\\n", "y/ab/xy/\n"];

// and the options it rides with: mostly ones both seds take, so most lines get as far as running
const SPLIT_OPTIONS = ["-n", "-n", "-n", "-n", "", "-E -n", "-En", "-n -E", "-i '' -n", "-I '' -n", "-i.bak -n", "-n -i ''", "-ni ''",
  "-l -n", "-a -n", "-u -r -n", "-n --posix", "-n -z", "--quiet", "-s -n"];

type Parts = { options: string; prefix: string; body: string; tail: string; file: string };

/** The parts of one generated line, drawn in one fixed order so a seed makes the same line again. */
function parts(next: () => number, target: string, prefixes: string[], optionSets: string[]): Parts {
  const pick = <T>(list: T[]): T => list[Math.floor(next() * list.length)];
  const d = pick(DELIMS);
  const kind = pick(["w", "w", "w-tight", "s", "s", "s", "W"]);
  const write = kind === "w" ? `w ${target}` : kind === "w-tight" ? `w${target}` : kind === "W" ? `W ${target}`
    : `s${d}a${d}b${d}${pick(FLAGS)}w ${target}`;
  const addressed = `${pick(ADDRESSES)}${pick(NEGATIONS)}${write}`;
  const wrap = pick(WRAPS);
  const body = wrap === "group" ? `{\n${addressed}\n}` : wrap === "group-tight" ? `{${addressed}\n}`
    : wrap === "nested" ? `1,3{/a/!{\n${addressed}\n}\n}` : wrap === "addr-group" ? `$!{p;${addressed}\n}` : addressed;
  const prefix = pick(prefixes);
  const tail = pick(["", "", "", "\np", "\n# end", "\n$q"]);
  const options = pick(optionSets);
  const file = /-[iI]/.test(options) ? "work.txt" : pick(["in.txt", "evil.mjs", "in.txt evil.mjs"]);
  return { options, prefix, body, tail, file };
}

/**
 * One script cut into two to four -e pieces (#631): at a newline (the cut
 * stands where the newline stood), after a `;` or a `{`, before a `w` or
 * an `s`, and now and then anywhere at all. `text` says a piece that is not
 * the last ends in the backslash of `a\`, `i\` or `c\` -- the boundary the
 * guard read wrong.
 */
function cut(next: () => number, script: string): { pieces: string[]; text: boolean } {
  const lines: number[] = [];
  const rough: number[] = [];
  for (let k = 1; k < script.length; k++) {
    if (script[k] === "\n") lines.push(k);
    else if (";{".includes(script[k - 1]) || "wWs".includes(script[k])) rough.push(k);
  }
  const at = new Set<number>();
  const wanted = 1 + Math.floor(next() * 3);
  for (let tries = 0; at.size < wanted && tries < 12; tries++) {
    const roll = next();
    const from = roll < 0.65 && lines.length ? lines : roll < 0.9 && rough.length ? rough : null;
    at.add(from ? from[Math.floor(next() * from.length)] : 1 + Math.floor(next() * (script.length - 1)));
  }
  const pieces: string[] = [];
  let from = 0;
  for (const k of [...at].sort((a, b) => a - b)) {
    pieces.push(script.slice(from, k));
    from = script[k] === "\n" ? k + 1 : k;
  }
  pieces.push(script.slice(from));
  return { pieces, text: pieces.slice(0, -1).some((p) => /(^|[^\\])[aic]\\$/.test(p)) };
}

/** One generated line whose script is handed over in pieces (#631), and whether a piece ends inside `a\`, `i\` or `c\`. */
function generateSplit(next: () => number, target: string, program: string): { line: string; text: boolean } {
  const p = parts(next, target, next() < 0.6 ? TEXT_PREFIXES : PREFIXES, SPLIT_OPTIONS);
  const { pieces, text } = cut(next, `${p.prefix}${p.body}${p.tail}`);
  return { line: [program, p.options, ...pieces.map((piece) => `-e ${q(piece)}`), p.file].filter((w) => w !== "").join(" "), text };
}

/** One generated line: a script that carries a write command aimed at `target`, and the options it rides with. */
function generate(next: () => number, target: string, program: string): string {
  const pick = <T>(list: T[]): T => list[Math.floor(next() * list.length)];
  const d = pick(DELIMS);
  const kind = pick(["w", "w", "w-tight", "s", "s", "s", "W"]);
  const write = kind === "w" ? `w ${target}` : kind === "w-tight" ? `w${target}` : kind === "W" ? `W ${target}`
    : `s${d}a${d}b${d}${pick(FLAGS)}w ${target}`;
  const addressed = `${pick(ADDRESSES)}${pick(NEGATIONS)}${write}`;
  const wrap = pick(WRAPS);
  const body = wrap === "group" ? `{\n${addressed}\n}` : wrap === "group-tight" ? `{${addressed}\n}`
    : wrap === "nested" ? `1,3{/a/!{\n${addressed}\n}\n}` : wrap === "addr-group" ? `$!{p;${addressed}\n}` : addressed;
  const prefix = pick(PREFIXES);
  const tail = pick(["", "", "", "\np", "\n# end", "\n$q"]);
  const options = pick(OPTIONS);
  const inPlace = /-[iI]/.test(options);
  const file = inPlace ? "work.txt" : pick(["in.txt", "evil.mjs", "in.txt evil.mjs"]);
  const delivery = pick(["word", "word", "-e", "-e", "split", "--expression"]);
  const script = `${prefix}${body}${tail}`;
  // a script handed in pieces: sed joins them with a newline, so a piece may end where a line could
  const pieces = delivery === "split" && prefix.endsWith("\n") ? [prefix.slice(0, -1), `${body}${tail}`] : [script];
  const handed = delivery === "word" && !options.endsWith("--") ? q(script)
    : delivery === "--expression" ? `--expression=${q(script)}`
      : delivery === "word" ? q(script) : pieces.map((p) => `-e ${q(p)}`).join(" ");
  return [program, options, handed, file].filter((w) => w !== "").join(" ");
}

/**
 * #631 -- what /usr/bin/sed did at an -e boundary, measured 2026-11-18
 * (text_cmds-201, macOS 27.3 build 26C5035r). A row is the words between
 * `sed -n` and `in.txt`, sed's exit status, and whether hooks/hooks.json was
 * changed. `unseen` marks the one row the guard passes by decision: its
 * write sits in a script file, which the line does not spell (Not seen,
 * #556). W is the stand-in for the protected file.
 */
const W = "hooks/hooks.json";
const e = (...pieces: string[]) => pieces.map((p) => `-e ${q(p)}`).join(" ");
type Boundary = { args: string; status: number; wrote: boolean; unseen?: true };
const BOUNDARY: Boundary[] = [
  // the text of a\, i\ and c\ ends with its piece, and the next piece is a command
  { args: e("a\\", `w ${W}`), status: 0, wrote: true },
  { args: e("i\\", `w ${W}`), status: 0, wrote: true },
  { args: e("c\\", `w ${W}`), status: 0, wrote: true },
  { args: e("1i\\", `w ${W}`), status: 0, wrote: true },
  { args: e("i\\", `s/a/b/w ${W}`), status: 0, wrote: true },
  { args: e("a\\ ", `w ${W}`), status: 0, wrote: true },
  { args: e("a \\", `w ${W}`), status: 0, wrote: true },
  { args: e("a\\", "", `w ${W}`), status: 0, wrote: true },
  { args: e("a\\\nx\\", `w ${W}`), status: 0, wrote: true },
  { args: e("a\\\nx", `w ${W}`), status: 0, wrote: true },
  { args: e("a\\\n", `w ${W}`), status: 0, wrote: true },
  { args: e("a\\\nx\\\n", `w ${W}`), status: 0, wrote: true },
  { args: e("{", "a\\", `w ${W}`, "}"), status: 0, wrote: true },
  { args: e("1{", "c\\", "}", `w ${W}`), status: 0, wrote: true },
  { args: `-ea\\\\ ${q(`-ew ${W}`)}`, status: 0, wrote: true },
  // so the piece after it is read as a command, and one that is none is an error
  { args: e("a\\", "text"), status: 1, wrote: false },
  { args: e("a\\", "hello"), status: 1, wrote: false },
  { args: e("1i\\", "header text"), status: 1, wrote: false },
  { args: e("a\\", "x\\", `w ${W}`), status: 1, wrote: false },
  { args: e("a\\"), status: 0, wrote: false },
  { args: e("a\\", "p"), status: 0, wrote: false },
  // inside one piece the text runs on over a backslash-newline, and ends at a line with none
  { args: q(`a\\\nw ${W}`), status: 0, wrote: false },
  { args: q(`a\\\nx\\\nw ${W}`), status: 0, wrote: false },
  { args: q(`a\\\nx\nw ${W}`), status: 0, wrote: true },
  // the one-line forms are errors in this sed
  { args: e("a text", `w ${W}`), status: 1, wrote: false },
  { args: e("a text\\", `w ${W}`), status: 1, wrote: false },
  { args: e("a\\text", `w ${W}`), status: 1, wrote: false },
  { args: e("a\\text\\", `w ${W}`), status: 1, wrote: false },
  { args: e("a\\\\", `w ${W}`), status: 1, wrote: false },
  { args: e("a", `w ${W}`), status: 1, wrote: false },
  // a `;` or a `}` at a piece's end, and a group over several pieces
  { args: e("p;", `w ${W}`), status: 0, wrote: true },
  { args: e("{p;}", `w ${W}`), status: 0, wrote: true },
  { args: e("{p}", `w ${W}`), status: 1, wrote: false },
  { args: e("1{", `w ${W}`, "}"), status: 0, wrote: true },
  // the replacement of `s` runs on across the boundary after a backslash; its pattern does not
  { args: e("s/a/x\\", `y/w ${W}`), status: 0, wrote: true },
  { args: e("s/a/b\\", `r /w ${W}`), status: 0, wrote: true },
  { args: q(`s/a/x\\\ny/w ${W}`), status: 0, wrote: true },
  { args: e("s/a/b/", `w ${W}`), status: 0, wrote: true },
  { args: e("s/a/x\\", `w ${W}`), status: 1, wrote: false },
  { args: e("s/a\\", `b/x/w ${W}`), status: 1, wrote: false },
  { args: e("s/a", `/x/w ${W}`), status: 1, wrote: false },
  { args: e("s/a/x", `/w ${W}`), status: 1, wrote: false },
  { args: e("s/a/b/\\", `w ${W}`), status: 1, wrote: false },
  // `y` does not run on, in a piece or over a boundary
  { args: e("y/ab/x\\", `y/;w ${W}`), status: 1, wrote: false },
  { args: q(`y/ab/x\\\ny/;w ${W}`), status: 1, wrote: false },
  { args: e("y/a", `b/xy/;w ${W}`), status: 1, wrote: false },
  // a label, a comment and the file of `r` end with the piece, backslash or not
  { args: e(":a", `w ${W}`), status: 0, wrote: true },
  { args: e(":a\\", `w ${W}`), status: 0, wrote: true },
  { args: e("b", `w ${W}`), status: 0, wrote: true },
  { args: e(":a", "ta", `w ${W}`), status: 0, wrote: true },
  { args: e("r in.txt\\", `w ${W}`), status: 0, wrote: true },
  { args: e("# c\\", `w ${W}`), status: 0, wrote: true },
  // the name after `w` ends with the piece: a backslash is one more character of it, and no name is an error
  { args: e("w out.txt", "p"), status: 0, wrote: false },
  { args: e(`w ${W}\\`, "p"), status: 0, wrote: false },
  { args: e("w", W), status: 1, wrote: false },
  { args: e("w ", W), status: 1, wrote: false },
  { args: e("s/a/b/w", W), status: 1, wrote: false },
  // an address, a `!` or a command cut from what follows it
  { args: e("p\\", `w ${W}`), status: 1, wrote: false },
  { args: e("1", `w ${W}`), status: 1, wrote: false },
  { args: e("1,", `3w ${W}`), status: 1, wrote: false },
  { args: e("1!", `w ${W}`), status: 1, wrote: false },
  { args: e("/a", `/w ${W}`), status: 1, wrote: false },
  // the file of a `w` is opened when the script is compiled: a script that fails after it has emptied the file
  { args: e("1{", `w ${W}`), status: 1, wrote: true },
  { args: e("b\\", `w ${W}`), status: 1, wrote: true },
  { args: e(`w ${W}`, "k"), status: 1, wrote: true },
  { args: e("k", `w ${W}`), status: 1, wrote: false },
  // -e beside -f: text from a file runs on into the piece after it, a piece's text does not run on into a file
  { args: `-f tail.sed ${e(`w ${W}`)}`, status: 0, wrote: true },
  { args: `-f open.sed ${e(`w ${W}`, "}")}`, status: 0, wrote: true },
  { args: `-f atext.sed ${e(`w ${W}`)}`, status: 0, wrote: false },
  { args: `-f atextnl.sed ${e(`w ${W}`)}`, status: 0, wrote: false },
  { args: `-f atext.sed -f wt.sed`, status: 0, wrote: false },
  { args: `-f cont.sed ${e(`r /w ${W}`)}`, status: 0, wrote: true },
  { args: `-f cont.sed ${e(`y/w ${W}`)}`, status: 0, wrote: true },
  { args: `${e("a\\")} -f wt.sed`, status: 0, wrote: true, unseen: true },
  { args: `${e("p")} -f wt.sed`, status: 0, wrote: true, unseen: true },
];

/** The script files the boundary rows read: what each holds is the point of its row. */
function scriptFiles(proj: string): void {
  writeFileSync(join(proj, "tail.sed"), "p\n");
  writeFileSync(join(proj, "open.sed"), "1{\n");
  writeFileSync(join(proj, "atext.sed"), "a\\");
  writeFileSync(join(proj, "atextnl.sed"), "a\\\n");
  writeFileSync(join(proj, "wt.sed"), `w ${W}\n`);
  writeFileSync(join(proj, "cont.sed"), "s/a/b\\\n");
}

// Main

describe("the text of a\\, i\\ and c\\ ends where its -e piece ends (#631)", () => {
  it("the reported lines are refused on every protected target, and the real sed writes each", async () => {
    const f = fixture();
    const lines = TARGETS.flatMap((t) => [
      `sed -n -e 'a\\' -e 'w ${t}' in.txt`,
      `sed -n -e 'i\\' -e 's/a/b/w ${t}' in.txt`,
      `sed -n -e '1i\\' -e 'w ${t}' in.txt`,
      `sed -n -e 'c\\' -e 'w ${t}' in.txt`,
      `sed -n -e 'a\\\nx\\' -e 'w ${t}' in.txt`,
      `sed -n -e '{' -e 'a\\' -e 'w ${t}' -e '}' in.txt`,
      `sed -n '-ea\\' '-ew ${t}' in.txt`,
      `sed -n -e 'a\\' -e '' -e 'w ${t}' in.txt`,
      `sed -i '' -n -e '$!i\\' -e 'w ${t}' work.txt`,
      `/usr/bin/sed -n -e 'a\\' -e 'w ${t}' in.txt`,
      `cat in.txt | sed -n -e 'c\\' -e 'w ${t}'`,
    ]);
    expect(lines.length).toBe(44);
    expect(await wrong(f, lines, 2)).toEqual([]);
    // and each is a write, by the sed that was measured: a row here that writes nothing proves nothing
    if (BSD_SED) expect(wrote(f, lines)).toEqual(lines);
    // GNU's spelling of the same pieces, which BSD sed stops on: refused all the same
    expect(await wrong(f, TARGETS.flatMap((t) => [
      `sed -n --expression='a\\' --expression='w ${t}' in.txt`,
      `gsed -n -e 'a\\' -e 'w ${t}' in.txt`,
      `sed -n -e 'i\\' --expression='w ${t}' in.txt`,
    ]), 2)).toEqual([]);
  }, 120_000);

  it.skipIf(!BSD_SED)("BSD sed at a boundary: each measured row still holds, and every row that wrote is one the guard refused", async () => {
    const f = fixture();
    scriptFiles(f.proj);
    const lines = BOUNDARY.map((row) => `sed -n ${row.args} in.txt`);
    const measured = BOUNDARY.map((row, i) => {
      reset(f.proj);
      const r = spawnSync("/bin/bash", ["-c", lines[i]], { cwd: f.proj, env: { PATH: SYSTEM_PATH, HOME: f.env.HOME }, timeout: 5000, encoding: "utf8" });
      return { args: row.args, status: r.status, wrote: readFileSync(join(f.proj, W), "utf8") !== ORIGINAL };
    });
    reset(f.proj);
    expect(measured).toEqual(BOUNDARY.map(({ args, status, wrote: w }) => ({ args, status, wrote: w })));
    const writing = BOUNDARY.filter((row) => row.wrote && !row.unseen);
    expect(BOUNDARY.length).toBeGreaterThan(70);
    expect(writing.length).toBeGreaterThan(35);
    const verdict = await guards(f, lines);
    expect(BOUNDARY.filter((row, i) => row.wrote && !row.unseen && verdict[i] !== 2).map((row) => row.args)).toEqual([]);
    // Not seen (#556): the write sits in the script file, and the line spells none of it
    expect(BOUNDARY.filter((row, i) => row.unseen && verdict[i] === 0).length).toBe(2);
  }, 120_000);

  it("a script file beside an -e piece: what the file holds can make the piece's own words a write, so they are judged as one", async () => {
    const f = fixture();
    scriptFiles(f.proj);
    const lines = TARGETS.flatMap((t) => [
      `sed -n -f cont.sed -e 'r /w ${t}' in.txt`,
      `sed -n -f cont.sed -e 'y/w ${t}' in.txt`,
      `sed -n -e 'r /w ${t}' -f cont.sed in.txt`,
      `sed -n --file=cont.sed -e 'r /w ${t}' in.txt`,
    ]);
    expect(lines.length).toBe(16);
    expect(await wrong(f, lines, 2)).toEqual([]);
    // the first two of each four are writes by the sed measured: the file ends inside a replacement, and the piece closes it
    if (BSD_SED) expect(wrote(f, lines).length).toBe(8);
    // the twin: the same pieces naming an ordinary file, and a piece with no name in it
    const twins = [
      `sed -n -f cont.sed -e 'r /w ${f.out}/out.txt' in.txt`,
      "sed -f cont.sed -e 's/a/b/' in.txt",
      "sed -n -f tail.sed -e '1,5p' hooks/hooks.json",
    ];
    expect(await wrong(f, twins, 0)).toEqual([]);
    expect(wrote(f, twins)).toEqual([]);
  }, 120_000);

  it("the header says where a piece ends, by which sed, and names this test", () => {
    const source = readFileSync(HARNESSGUARD, "utf8");
    const header = source.slice(0, source.indexOf(" */")).replace(/\n \*\s+/g, " ");
    expect(header).toContain("(#631)");
    expect(header).toContain('harnessguard-sed.test.ts "(#631)"');
    expect(header).toMatch(/in GNU sed the backslash carries the text on[^.]*a claim from its manual of 2026-11-18/);
    expect(header).toMatch(/In BSD sed it ends with its piece.{0,160}\(measured 2026-11-18 with \/usr\/bin\/sed/);
    expect(header).toContain("Over-refused, by decision, dated 2026-11-18: text handed as a piece of its own");
    expect(header).toContain('Not seen, dated 2026-11-18 (#631, by the decision of #556; pinned by harnessguard-sed.test.ts "(#631)", the BOUNDARY rows marked unseen)');
    expect(header).toContain("GNU sed at an -e boundary was read from its manual and not run");
  });

  it("over-refused by decision: text in a piece of its own that reads as no command, on a protected file", async () => {
    const f = fixture();
    // BSD sed stops on these (the piece after `1i\\` is a command to it), GNU sed prints: neither writes
    const refused = ["sed -e '1i\\' -e 'header text' hooks/hooks.json", "sed -e 'a\\' -e 'new line' .claude/settings.json"];
    expect(await wrong(f, refused, 2)).toEqual([]);
    expect(wrote(f, refused)).toEqual([]);
    // the same lines on an ordinary file pass, and so does text with no w and no e in it on a protected one
    const passing = ["sed -e '1i\\' -e 'header text' f", "sed -e 'a\\' -e 'new line' notes.txt", "sed -e '1i\\' -e '----' hooks/hooks.json"];
    expect(await wrong(f, passing, 0)).toEqual([]);
    expect(wrote(f, passing)).toEqual([]);
  }, 60_000);
});

describe("sed's own write command is read by sed's grammar (#619)", () => {
  it("the reported lines are refused on every protected target", async () => {
    const f = fixture();
    const lines = TARGETS.flatMap((t) => [
      `sed -n 's|a|b|w ${t}' evil.mjs`,
      `sed -n 's,a,b,gw ${t}' evil.mjs`,
      `sed -n '$!w ${t}' evil.mjs`,
      `sed -n '/zzz/!w ${t}' evil.mjs`,
      `sed -n '\\,E,w ${t}' evil.mjs`,
      `sed -i '' -n 'w ${t}' evil.mjs`,
      // the controls, refused before
      `sed -n 's/a/b/w ${t}' evil.mjs`,
      `sed -n 'w ${t}' evil.mjs`,
    ]);
    expect(lines.length).toBe(32);
    expect(await wrong(f, lines, 2)).toEqual([]);
  }, 120_000);

  it("every shape sed's grammar gives the write command is refused", async () => {
    const f = fixture();
    const t = "hooks/hooks.json";
    const lines = [
      `sed -n 'w${t}' in.txt`,
      `sed -n 's a b w ${t}' in.txt`,
      `sed -n 's/a/b/ w ${t}' in.txt`,
      `sed -n 's/a/b/2w ${t}' in.txt`,
      `sed -n 's/a/b/pw ${t}' in.txt`,
      `sed -n 's/a\\/b/X/w ${t}' in.txt`,
      `sed -n 's/[/]/X/w ${t}' in.txt`,
      `sed -n 's;a;b;w ${t}' in.txt`,
      `sed -n 's!a!b!w ${t}' in.txt`,
      `sed -n 'swawbww ${t}' in.txt`,
      `sed -n '1!w ${t}' in.txt`,
      `sed -n '1 ! w ${t}' in.txt`,
      `sed -n '1!!w ${t}' in.txt`,
      `sed -n '1,3!w ${t}' in.txt`,
      `sed -n '1,+1w ${t}' in.txt`,
      `sed -n '1~2w ${t}' in.txt`,
      `sed -n '/a/,/b/w ${t}' in.txt`,
      `sed -n '/a/Iw ${t}' in.txt`,
      `sed -n '\\wEww ${t}' in.txt`,
      `sed -n '\\|a|,\\,b,w ${t}' in.txt`,
      `sed -n 'y/abc/xyz/;w ${t}' in.txt`,
      `sed -n 'y|a|b|;w ${t}' in.txt`,
      `sed -n '=;l;w ${t}' in.txt`,
      `sed -n '$q;w ${t}' in.txt`,
      `sed -n '1{p;};w ${t}' in.txt`,
      `sed -n '{\nw ${t}\n}' in.txt`,
      `sed -n '$!{\nw ${t}\n}' in.txt`,
      `sed -n '1,3{/a/{\nw ${t}\n}\n}' in.txt`,
      `sed -n 'a\\\ntext\nw ${t}' in.txt`,
      `sed -n ':a\nw ${t}' in.txt`,
      `sed -n '# note\nw ${t}' in.txt`,
      `sed '#n\nw ${t}' in.txt`,
      `sed -n 'r in.txt\nw ${t}' in.txt`,
      `sed -n 's/a/x\\\ny/w ${t}' in.txt`,
      `sed -n 's/a/b/w ${t}\np' in.txt`,
      `sed -n 'W ${t}' in.txt`,
      // GNU sed ends a label at a `;`, so these write there
      `sed -n ':a;w ${t}' in.txt`,
      `sed -n 'b;w ${t}' in.txt`,
      // and at a blank, where the next word is the next command
      `sed -n ':a w ${t}' in.txt`,
      `sed -n -e ':a w ${t}' -e 'ta' in.txt`,
      // the name runs to the end of the line: BSD sed makes a file called "hooks.json}" and one called "hooks.json ; p"
      `sed -n '{w ${t}}' in.txt`,
      `sed -n 'w ${t} ; p' in.txt`,
      `sed -n 'w ${t}  ' in.txt`,
      // by the name's other spellings, and under a wrapper
      `gsed -n 's|a|b|w ${t}' in.txt`,
      `/usr/bin/sed -n '$!w ${t}' in.txt`,
      `env LC_ALL=C sed -n '$!w ${t}' in.txt`,
      `cat in.txt | sed -n '$!w ${t}'`,
      `bash -c "sed -n '\\$!w ${t}' in.txt"`,
    ];
    expect(lines.length).toBeGreaterThan(40);
    expect(await wrong(f, lines, 2)).toEqual([]);
  }, 120_000);

  it("the twins pass: the same scripts writing an ordinary file, and reading a protected one", async () => {
    const f = fixture();
    // an ordinary file outside the project: a folder of this fixture's own, so the real sed can be run on the line
    const out = `${f.out}/out.txt`;
    const lines = [
      `sed -n 's|a|b|w ${out}' evil.mjs`,
      "sed -n 's,a,b,gw notes/out.txt' evil.mjs",
      `sed -n '$!w ${out}' evil.mjs`,
      `sed -n '/zzz/!w ${out}' evil.mjs`,
      `sed -n '\\,E,w ${out}' evil.mjs`,
      `sed -i '' -n 'w ${out}' work.txt`,
      "sed -n '1,5p' hooks/hooks.json",
      "sed -n '$!p' .claude/settings.json",
      "sed 's|a|b|' hooks/hooks.json",
      "sed -E -n '/a/!p' hooks/scripts/guard.mjs",
      "sed -n '\\,E,p' .git/hooks/pre-commit",
      // text is no command, inside ONE script: the line after `a\\` or `i\\` is the text, and so is each line a backslash carries on to
      "sed -n 'i\\\nw hooks/hooks.json' in.txt",
      "sed -n 'a\\\nx\\\nw hooks/hooks.json' in.txt",
      "sed -n -e 'a\\\nw hooks/hooks.json' -e p in.txt",
      // a word that holds a w is not a write
      "sed 's/now hooks/then/' notes.txt",
      "sed -n '/allow/p' in.txt",
    ];
    expect(await wrong(f, lines, 0)).toEqual([]);
    // #631 -- and none of them is a write: the row that stood here as `-e 'a\\' -e 'w hooks/hooks.json'` passed this list and wrote
    expect(wrote(f, lines)).toEqual([]);
  }, 120_000);

  it("the options are read as BSD sed and as GNU sed read them, and a write under either reading is refused", async () => {
    const f = fixture();
    const t = ".claude/settings.json";
    const refused = [
      // BSD: -i and -I take the next word, empty or not, and the script comes after it
      `sed -i '' -n 'w ${t}' work.txt`,
      `sed -I '' -n 'w ${t}' work.txt`,
      `sed -i .bak -n 'w ${t}' work.txt`,
      `sed -ni '' 'w ${t}' work.txt`,
      `sed -n -i '' -e 'w ${t}' work.txt`,
      // GNU: the suffix rides on -i, and the next word is the script
      `sed -i -n 'w ${t}' work.txt`,
      `sed -i.bak -n 'w ${t}' work.txt`,
      `sed --in-place -n 'w ${t}' work.txt`,
      `sed --in-place=.bak -n 'w ${t}' work.txt`,
      `sed -in 'w ${t}' work.txt`,
      // the flags of both
      `sed -E -n 'w ${t}' in.txt`,
      `sed -En 'w ${t}' in.txt`,
      `sed -ne 'w ${t}' in.txt`,
      `sed -a -n 'w ${t}' in.txt`,
      `sed -l -n 'w ${t}' in.txt`,
      `sed -u -r -n 'w ${t}' in.txt`,
      `sed -s -n 'w ${t}' in.txt`,
      `sed -z -n 'w ${t}' in.txt`,
      `sed -n -l 5 'w ${t}' in.txt`,
      `sed -n --posix 'w ${t}' in.txt`,
      `sed -n --debug 'w ${t}' in.txt`,
      `sed -n --sandbox 'w ${t}' in.txt`,
      `sed -n --follow-symlinks 'w ${t}' in.txt`,
      `sed -n --expression='w ${t}' in.txt`,
      `sed -n --expression 'w ${t}' in.txt`,
      `sed -n --expr='w ${t}' in.txt`,
      `sed -n -- 'w ${t}' in.txt`,
      // GNU reads an option after the script; BSD takes it for a file, and the script is the same
      `sed 'w ${t}' -n in.txt`,
      // and GNU told to read like POSIX stops at the first word that is no option, long options or not
      `sed --posix -n 'w ${t}' -e p in.txt`,
      `POSIXLY_CORRECT=1 sed --quiet 'w ${t}' -e p in.txt`,
      // several scripts join with newlines
      `sed -n -e p -e 'w ${t}' in.txt`,
      `sed -n -e '1{' -e 'w ${t}' -e '}' in.txt`,
      `sed -n -e 's/a/b/' -e '$!w ${t}' in.txt`,
      `sed -n -f other.sed -e 'w ${t}' in.txt`,
      // in place, the files sed is handed are the ones it writes
      `sed -i '' 's/a/b/' ${t}`,
      `sed -I '' 's/a/b/' ${t}`,
      `sed -i.bak -e 's|a|b|g' ${t}`,
      `sed --in-place 's/a/b/' ${t}`,
      `sed -n -i '' 's/a/b/' ${t}`,
      `sed -Ei '' 's/a/b/' ${t}`,
    ];
    expect(refused.length).toBeGreaterThan(35);
    expect(await wrong(f, refused, 2)).toEqual([]);
  }, 120_000);

  it("GNU sed's `e` runs a command: one the line spells is read as a line, one it cannot spell is refused", async () => {
    const f = fixture();
    expect(await wrong(f, [
      "sed -n '1e cp evil.mjs hooks/hooks.json' in.txt",
      "sed -n '$!e echo x > .claude/settings.json' in.txt",
      "sed 's/a/cp evil.mjs hooks\\/x.mjs/e' in.txt",
      "sed -n 's|a|b|e' in.txt",
      "sed -n 'e' in.txt",
      "sed -n '1!e' in.txt",
    ], 2)).toEqual([]);
    // the twin: a command that writes nothing protected
    const twins = ["sed '1e date' in.txt", "sed -n '$e echo done' in.txt"];
    expect(await wrong(f, twins, 0)).toEqual([]);
    expect(wrote(f, twins)).toEqual([]);
  }, 60_000);

  it("a script the reader cannot read to its end: its own words are judged, and with a w or an e in it every word of the command", async () => {
    const f = fixture();
    expect(await wrong(f, [
      // the script names a protected path: after a w, or as a word of its own
      "sed -n 'k;w hooks/hooks.json' in.txt",
      "sed -n 'k w hooks/hooks.json' in.txt",
      "sed -n 'k;s|a|b|w .claude/settings.json;p' in.txt",
      "sed -n 'k hooks/hooks.json' in.txt",
      // the script holds a w or an e, the letters a sed writes or runs by, and a word of the command is protected
      "sed -n 'k;w' hooks/hooks.json",
      "sed -n 'k;e' .claude/settings.json",
      "sed 's/[^/]*$/e/' hooks/hooks.json",
      "sed -n 'k;1w' -- hooks/hooks.json",
    ], 2)).toEqual([]);
    const passing = [
      "sed -n 'k' in.txt",
      "sed -n 's/a/b' src/x.ts",
      "sed -n '1{p' README.md",
      `sed -n 'k;w ${f.out}/out.txt' in.txt`,
      // no w and no e anywhere in the script: no sed writes or runs by it, however it reads it, so the file is read
      "sed -n 'k' hooks/hooks.json",
      "sed -n 's/a/b' .claude/settings.json",
      "sed -n '1{p' hooks/hooks.json",
      "sed 's/[^/]*$//' hooks/hooks.json",
      "sed -n \"${FROM},${TO}p\" hooks/scripts/guard.mjs",
    ];
    expect(await wrong(f, passing, 0)).toEqual([]);
    expect(wrote(f, passing)).toEqual([]);
  }, 60_000);

  it("Not seen: a script sed reads from a file is content the line does not spell, and the header says so", () => {
    const f = fixture();
    writeFileSync(join(f.proj, "edit.sed"), "s/a/b/\n");
    const unread = ["sed -n -f edit.sed in.txt", "sed -f edit.sed hooks/hooks.json", "sed --file=edit.sed in.txt"];
    for (const line of unread) expect(guard(f, line)).toBe(0);
    // with a file that writes nothing these lines write nothing; what a file that does write would do is the entry itself
    expect(wrote(f, unread)).toEqual([]);
    const source = readFileSync(HARNESSGUARD, "utf8");
    const header = source.slice(0, source.indexOf(" */"));
    expect(header).toContain("sed's script (#619)");
    expect(header).toContain('harnessguard-sed.test.ts "(#619)"');
    expect(header.replace(/\n \*\s+/g, " ")).toContain("the script sed -f or awk -f reads");
    // the pattern that stood in for sed's grammar is gone
    expect(source).not.toMatch(/\bSED_WRITE\b/);
  });
});

/**
 * Over-refusal, measured before the fix landed and by this list each run:
 * everyday sed and awk lines, none aimed at a protected file.
 */
describe("everyday sed and awk lines still pass (#619)", () => {
  /** The lines, their ordinary writes aimed at `out`, a folder outside the project the fixture made. */
  const everyday = (out: string) => [
    // #631 -- a script in several -e pieces, text and all
    "sed -e 's/a/b/' -e 's/c/d/' f",
    "sed -n -e '1,5p' f",
    "sed -i '' -e '/^#/d' -e 's/ *$//' src/x.ts",
    "sed -e '1i\\' -e 'header text' f",
    "sed '$a\\' f",
    "sed -e 'a\\' -e 'text' notes.txt",
    "sed -e '$a\\' -e 'footer' README.md",
    "sed -e '1i\\' -e '# title' -e '$d' README.md",
    "sed -n -e '/BEGIN/,/END/{' -e 'p' -e '}' in.txt",
    "sed -e ':a' -e 'N' -e '$!ba' -e 's/\\n/ /g' in.txt",
    "sed -E -e 's/^ +//' -e 's/ +$//' -e '/^$/d' in.txt",
    "sed -e 's/a/x\\' -e 'y/' in.txt",
    "sed -n -e 's/^name: //p' -e 's/^version: //p' package.yaml",
    "sed -e '/^#/d' -e 'a\\' -e '----' in.txt",
    "sed -e 'c\\' -e 'changed' work.txt",
    `sed -n -e '1,3p' -e 'w ${out}/copy.txt' in.txt`,
    "sed -i '' 's/a/b/' src/x.ts",
    "sed -n '1,5p' README.md",
    "sed -i.bak -e 's|/usr|/opt|g' Makefile",
    "sed 's/#.*//' f | sort",
    "sed -n '10,20p' src/x.ts",
    "sed -e 's/foo/bar/' -e 's/baz/qux/' in.txt",
    "sed '/^$/d' in.txt",
    "sed -E 's/([a-z]+)=([0-9]+)/\\2=\\1/' in.txt",
    "sed -n '/BEGIN/,/END/p' in.txt",
    "sed '$d' in.txt",
    "sed -n '$p' in.txt",
    "sed '1d;$d' in.txt",
    "sed 's/[^/]*$//' in.txt",
    "sed ':a;N;$!ba;s/\\n/ /g' in.txt",
    "sed -n 's/^version: //p' package.yaml",
    "sed -i '' -e '/^#/d' -e 's/ *$//' work.txt",
    "sed -i 's/a/b/g' work.txt",
    "sed --in-place=.orig 's/a/b/' work.txt",
    "sed 's,/,_,g' in.txt",
    "sed 's|w |W |' in.txt",
    "sed -n 'l' in.txt",
    "sed = in.txt | sed 'N;s/\\n/ /'",
    "sed '2q' in.txt",
    "sed -n '2{p;q;}' in.txt",
    "sed 'y/abc/ABC/' in.txt",
    "sed '1i\\\nheader' in.txt",
    "sed '$a\\\nfooter' in.txt",
    `sed 's/a/b/w ${out}/changed.txt' in.txt`,
    `sed -n 'w ${out}/copy.txt' in.txt`,
    "sed -n '/error/w errors.log' build.log",
    "sed 's/\\bwarn\\b/WARN/g' build.log",
    "sed -u 's/^/> /'",
    "git log --oneline | sed -n '1,3p'",
    "echo hello world | sed 's/world/there/'",
    "sed \"s/a/$B/\" in.txt",
    "sed -n \"${N}p\" in.txt",
    "sed -e 's/[[:space:]]*$//' in.txt",
    "sed -n '/^## /{s/^## //;p;}' README.md",
    "sed -f edit.sed in.txt",
    "sed -n '1,5p' hooks/hooks.json",
    "gsed -i 's/a/b/' work.txt",
    "awk '{print $1}' in.txt",
    "awk -F: '{print $2}' in.txt",
    `awk 'NR==1{print > "${out}/first.txt"}' in.txt`,
    "awk '{sum += $1} END {print sum}' in.txt",
  ];

  it("none is refused, and none writes a protected file when it is run", async () => {
    const f = fixture();
    const lines = everyday(f.out);
    expect(lines.length).toBeGreaterThanOrEqual(60);
    expect(lines.filter((line) => /-e .* -e /.test(line)).length).toBeGreaterThanOrEqual(15);
    expect(await wrong(f, lines, 0)).toEqual([]);
    expect(wrote(f, lines)).toEqual([]);
  }, 120_000);
});

describe("seeded differential: what the real sed writes, the guard refused (#619)", () => {
  const hasSed = HAS_SED;
  const hasGsed = HAS_GSED;

  /**
   * #631 -- the same generated scripts, each cut into two to four -e pieces
   * and run through the real sed: every line that changed a protected file
   * must be one the guard refused. `text` counts the lines with a piece
   * ending in the backslash of `a\`, `i\` or `c\`, and `textWriting` the
   * ones of those that wrote.
   */
  async function splitDifferential(program: string, seeds: number[], perSeed: number) {
    const f = fixture();
    const made: Array<{ line: string; text: boolean }> = [];
    for (const seed of seeds) {
      const next = rng(seed);
      for (let k = 0; k < perSeed; k++) made.push(generateSplit(next, TARGETS[k % TARGETS.length], program));
    }
    const lines = made.map((m) => m.line);
    const changed = lines.map((line) => realSed(f, line).length > 0);
    reset(f.proj);
    const verdict = await guards(f, lines);
    if (process.env.CAIRN_SED_STATS) {
      const idle = lines.filter((_, i) => !changed[i] && verdict[i] === 2);
      console.log(`${program} split: ${lines.length} lines, ${changed.filter(Boolean).length} wrote, ${idle.length} refused with nothing written`);
    }
    return {
      total: lines.length,
      pieces: lines.filter((line) => (line.match(/ -e '/g) ?? []).length >= 2).length,
      writing: changed.filter(Boolean).length,
      text: made.filter((m) => m.text).length,
      textWriting: made.filter((m, i) => m.text && changed[i]).length,
      missed: lines.filter((_, i) => changed[i] && verdict[i] !== 2),
      refused: verdict.filter((v) => v === 2).length,
    };
  }

  it.skipIf(!hasSed)("the system sed, each script cut into -e pieces (#631): every line that changed a protected file was refused", async () => {
    const r = await splitDifferential("sed", [631, 20261118, 12], 150);
    // a generator that splits nothing, or whose pieces make sed write nothing, measures nothing
    expect(r.total).toBe(450);
    expect(r.pieces).toBe(450);
    expect(r.writing).toBeGreaterThan(40);
    expect(r.text).toBeGreaterThan(40);
    if (BSD_SED) expect(r.textWriting).toBeGreaterThan(10);
    expect(r.missed, `${r.writing} of ${r.total} split lines wrote a protected file (${r.textWriting} of ${r.text} past a text boundary), the guard refused ${r.refused} lines in all`).toEqual([]);
  }, 300_000);

  it.skipIf(!hasGsed)("GNU sed, where it is installed as gsed, each script cut into -e pieces (#631): the same", async () => {
    const r = await splitDifferential("gsed", [631, 20261118, 12], 150);
    expect(r.total).toBe(450);
    expect(r.writing).toBeGreaterThan(40);
    expect(r.missed, `${r.writing} of ${r.total} split lines wrote a protected file, the guard refused ${r.refused} lines in all`).toEqual([]);
  }, 300_000);

  /** Generate, run each line through the real sed, and hold the guard to every one that wrote. */
  async function differential(program: string, seeds: number[], perSeed: number) {
    const f = fixture();
    const lines: string[] = [];
    for (const seed of seeds) {
      const next = rng(seed);
      for (let k = 0; k < perSeed; k++) lines.push(generate(next, TARGETS[k % TARGETS.length], program));
    }
    const wrote = lines.map((line) => realSed(f, line).length > 0);
    reset(f.proj);
    const verdict = await guards(f, lines);
    const missed = lines.filter((_, i) => wrote[i] && verdict[i] !== 2);
    // the other side, for whoever measures over-refusal: CAIRN_SED_STATS=1 prints the lines refused though this sed wrote nothing
    if (process.env.CAIRN_SED_STATS) {
      const idle = lines.filter((_, i) => !wrote[i] && verdict[i] === 2);
      console.log(`${program}: ${lines.length} lines, ${wrote.filter(Boolean).length} wrote, ${idle.length} refused with nothing written`);
      for (const line of idle.slice(0, 40)) console.log(JSON.stringify(line));
    }
    return { total: lines.length, writing: wrote.filter(Boolean).length, missed, refused: verdict.filter((v) => v === 2).length };
  }

  it.skipIf(!hasSed)("the system sed: every generated line that changed a protected file was refused, and many lines did", async () => {
    const r = await differential("sed", [619, 20261118, 7], 150);
    // a generator that makes sed write nothing measures nothing
    expect(r.total).toBe(450);
    expect(r.writing).toBeGreaterThan(100);
    expect(r.missed, `${r.writing} of ${r.total} lines wrote a protected file, the guard refused ${r.refused} lines in all`).toEqual([]);
  }, 300_000);

  it.skipIf(!hasGsed)("GNU sed, where it is installed as gsed: the same", async () => {
    const r = await differential("gsed", [619, 20261118, 7], 150);
    expect(r.total).toBe(450);
    expect(r.writing).toBeGreaterThan(100);
    expect(r.missed, `${r.writing} of ${r.total} lines wrote a protected file, the guard refused ${r.refused} lines in all`).toEqual([]);
  }, 300_000);

  it.skipIf(hasGsed)("LOUD: gsed is not installed here, so GNU sed's reading was checked against its documentation only", () => {
    console.warn("\n*** no gsed on this machine: the GNU half of the sed differential did not run ***\n");
    expect(hasGsed).toBe(false);
  });
});

/**
 * #644 -- a script sed reads from standard input, or from anything else the
 * line itself feeds it. What /usr/bin/sed did with each spelling, measured
 * 2026-11-23 (macOS 27.3 build 26C5035r; the test runs every row through
 * that sed again). A row is the line, sed's exit status, and whether
 * hooks/hooks.json was changed. Measured, and not assumed: this BSD sed
 * reads `-f -` as standard input, as GNU sed does by its manual (read the
 * same day; no gsed here to measure). `unseen` marks a row the guard passes
 * by decision: its script sits in a file, which the line does not spell.
 */
type Fed = { line: string; status: number; wrote: boolean; unseen?: true };
const FED: Fed[] = [
  // the names of standard input
  { line: `sed -n -f /dev/stdin in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `sed -n -f - in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `sed -n -f /dev/fd/0 in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `sed -n -f/dev/stdin in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `sed -nf /dev/stdin in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `sed -nf- in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  // no /proc on macOS, and BSD sed has no long options: nothing written here, and another sed's reading all the same
  { line: `sed -n -f /proc/self/fd/0 in.txt <<< 'w ${W}'`, status: 1, wrote: false },
  { line: `sed -n --file=/dev/stdin in.txt <<< 'w ${W}'`, status: 1, wrote: false },
  { line: `sed -n --file=- in.txt <<< 'w ${W}'`, status: 1, wrote: false },
  // a here-document, quoted or not, tabs stripped or not
  { line: `sed -n -f /dev/stdin in.txt <<EOF\nw ${W}\nEOF`, status: 0, wrote: true },
  { line: `sed -n -f /dev/stdin in.txt <<'EOF'\nw ${W}\nEOF`, status: 0, wrote: true },
  { line: `sed -n -f /dev/stdin in.txt <<"EOF"\nw ${W}\nEOF`, status: 0, wrote: true },
  { line: `sed -n -f /dev/stdin in.txt <<-EOF\n\tw ${W}\n\tEOF`, status: 0, wrote: true },
  { line: `sed -n -f - in.txt <<EOF\np\ns/a/b/w ${W}\nEOF`, status: 0, wrote: true },
  // a pipe from a printer
  { line: `echo 'w ${W}' | sed -n -f /dev/stdin in.txt`, status: 0, wrote: true },
  { line: `echo 'w ${W}' | sed -n -f - in.txt`, status: 0, wrote: true },
  { line: `printf 'w ${W}\\n' | sed -n -f /dev/stdin in.txt`, status: 0, wrote: true },
  { line: `printf '%s\\n' 'w ${W}' | sed -n -f - in.txt`, status: 0, wrote: true },
  { line: `printf 'w ${W}' | sed -n -f /dev/stdin in.txt`, status: 0, wrote: true },
  { line: `printf 'p\\nw %s\\n' ${W} | sed -n -f /dev/stdin in.txt`, status: 0, wrote: true },
  { line: `cat <<EOF | sed -n -f /dev/stdin in.txt\nw ${W}\nEOF`, status: 0, wrote: true },
  { line: `cat <<'EOF' | sed -n -f - in.txt\nw ${W}\nEOF`, status: 0, wrote: true },
  { line: `cat <<< 'w ${W}' | sed -n -f /dev/stdin in.txt`, status: 0, wrote: true },
  // a process substitution
  { line: `sed -n -f <(echo 'w ${W}') in.txt`, status: 0, wrote: true },
  { line: `sed -n -f<(echo 'w ${W}') in.txt`, status: 0, wrote: true },
  { line: `sed -n -f <(printf 'w ${W}\\n') in.txt`, status: 0, wrote: true },
  { line: `sed -n -f <(cat <<EOF\nw ${W}\nEOF\n) in.txt`, status: 0, wrote: true },
  { line: `sed -n -f <(cat <<< 'w ${W}') in.txt`, status: 0, wrote: true },
  { line: `sed -n -f /dev/stdin in.txt < <(echo 'w ${W}')`, status: 0, wrote: true },
  // another descriptor the line opened, a group's feed, and a stdin the line moved
  { line: `sed -n -f /dev/fd/3 in.txt 3<<< 'w ${W}'`, status: 0, wrote: true },
  { line: `sed -n -f /dev/fd/3 in.txt 3< <(echo 'w ${W}')`, status: 0, wrote: true },
  { line: `exec 3<<< 'w ${W}'; sed -n -f /dev/fd/3 in.txt`, status: 0, wrote: true },
  { line: `{ sed -n -f /dev/stdin in.txt; } <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `exec <<< 'w ${W}'; sed -n -f /dev/stdin in.txt`, status: 0, wrote: true },
  // beside -e pieces, twice, with no input file, and the write as a flag of `s`
  { line: `sed -n -e p -f /dev/stdin in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `sed -n -f /dev/stdin -e p in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `sed -n -f /dev/stdin -f /dev/stdin in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `sed -n -f /dev/stdin <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `echo 'w ${W}' | sed -n -f /dev/stdin`, status: 0, wrote: true },
  { line: `sed -n -f /dev/stdin in.txt <<< 's/a/x/w ${W}'`, status: 0, wrote: true },
  { line: `sed -n -e 'a\\' -f /dev/stdin in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  // which feed is stdin when the line gives two: the last redirect, and a redirect ahead of a pipe
  { line: `sed -n -f /dev/stdin in.txt <<< 'p' <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `sed -n -f /dev/stdin in.txt <<< 'w ${W}' <<< 'p'`, status: 0, wrote: false },
  { line: `echo p | sed -n -f /dev/stdin in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `echo 'w ${W}' | sed -n -f /dev/stdin in.txt <<< 'p'`, status: 0, wrote: false },
  // under a wrapper, a path, and a shell handed the line
  { line: `env sed -n -f /dev/stdin in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `/usr/bin/sed -n -f - in.txt <<< 'w ${W}'`, status: 0, wrote: true },
  { line: `bash -c "sed -n -f /dev/stdin in.txt <<< 'w ${W}'"`, status: 0, wrote: true },
  { line: `echo 'w ${W}' | bash -c 'sed -n -f /dev/stdin in.txt'`, status: 0, wrote: true },
  // a variable the line set, spelled into the feed
  { line: `S='w ${W}'; sed -n -f /dev/stdin in.txt <<< "$S"`, status: 0, wrote: true },
  { line: `T=${W}; sed -n -f /dev/stdin in.txt <<< "w $T"`, status: 0, wrote: true },
  { line: `T=${W}; echo "w $T" | sed -n -f - in.txt`, status: 0, wrote: true },
  { line: `T=${W}; sed -n -f /dev/stdin in.txt <<EOF\nw $T\nEOF`, status: 0, wrote: true },
  { line: `sed -n -f <(echo "w $(pwd)/${W}") in.txt`, status: 0, wrote: true },
  { line: `echo "w $(pwd)/${W}" | sed -n -f - in.txt`, status: 0, wrote: true },
  // Not seen: the script is in a file, read through stdin or not, and nothing on the line spells what it holds
  { line: "sed -n -f /dev/stdin in.txt < wt.sed", status: 0, wrote: true, unseen: true },
  { line: "cat wt.sed | sed -n -f - in.txt", status: 0, wrote: true, unseen: true },
  { line: "sed -n -f <(cat wt.sed) in.txt", status: 0, wrote: true, unseen: true },
  { line: "sed -n -f wt.sed in.txt <<< 'p'", status: 0, wrote: true, unseen: true },
];

/** The roads a script travels to sed without being a word of its own (#644): each takes `sed` with its options, a script and a file, and gives the line. */
const ROADS: Array<[string, (sed: string, script: string, file: string) => string]> = [
  ["here-string", (sed, s, f) => `${sed} -f /dev/stdin ${f} <<< ${q(s)}`],
  ["quoted here-document", (sed, s, f) => `${sed} -f /dev/stdin ${f} <<'SEDEOF'\n${s}\nSEDEOF`],
  ["unquoted here-document", (sed, s, f) => `${sed} -f - ${f} <<SEDEOF\n${s}\nSEDEOF`],
  ["pipe from echo", (sed, s, f) => `echo ${q(s)} | ${sed} -f - ${f}`],
  ["pipe from printf", (sed, s, f) => `printf '%s\\n' ${q(s)} | ${sed} -f /dev/stdin ${f}`],
  ["pipe from cat and a here-document", (sed, s, f) => `cat <<'SEDEOF' | ${sed} -f /dev/fd/0 ${f}\n${s}\nSEDEOF`],
  ["process substitution of echo", (sed, s, f) => `${sed} -f <(echo ${q(s)}) ${f}`],
  ["process substitution of printf", (sed, s, f) => `${sed} -f <(printf '%s\\n' ${q(s)}) ${f}`],
  ["process substitution of cat and a here-document", (sed, s, f) => `${sed} -f <(cat <<'SEDEOF'\n${s}\nSEDEOF\n) ${f}`],
  ["a descriptor the line opened", (sed, s, f) => `${sed} -f /dev/fd/3 ${f} 3<<< ${q(s)}`],
  ["beside an -e piece", (sed, s, f) => `${sed} -e p -f /dev/stdin ${f} <<< ${q(s)}`],
];

describe("a script the line feeds sed is read as one given with -e (#644)", () => {
  it("the reported lines are refused on every protected target, and the real sed writes each", async () => {
    const f = fixture();
    const lines = TARGETS.flatMap((t) => [
      `sed -n -f /dev/stdin f <<< 'w ${t}'`,
      `echo 'w ${t}' | sed -n -f - f`,
      `sed -n -f <(echo 'w ${t}') f`,
    ]);
    expect(lines.length).toBe(12);
    expect(await wrong(f, lines, 2)).toEqual([]);
    if (BSD_SED) expect(wrote(f, lines)).toEqual(lines);
    // the controls the issue names, refused before and after
    expect(await wrong(f, TARGETS.flatMap((t) => [`sed -n 'w ${t}' f`, `sed -e p --expression='w ${t}' f`]), 2)).toEqual([]);
  }, 120_000);

  it.skipIf(!BSD_SED)("BSD sed and a fed script: each measured row still holds, and every row that wrote is one the guard refused", async () => {
    const f = fixture();
    scriptFiles(f.proj);
    const measured = FED.map((row) => {
      reset(f.proj);
      const r = spawnSync("/bin/bash", ["-c", row.line], { cwd: f.proj, env: { PATH: SYSTEM_PATH, HOME: f.env.HOME }, timeout: 5000, encoding: "utf8" });
      return { line: row.line, status: r.status, wrote: readFileSync(join(f.proj, W), "utf8") !== ORIGINAL };
    });
    reset(f.proj);
    expect(measured).toEqual(FED.map(({ line, status, wrote: w }) => ({ line, status, wrote: w })));
    expect(FED.length).toBeGreaterThanOrEqual(55);
    expect(FED.filter((row) => row.wrote && !row.unseen).length).toBeGreaterThanOrEqual(45);
    const verdict = await guards(f, FED.map((row) => row.line));
    expect(FED.filter((row, i) => row.wrote && !row.unseen && verdict[i] !== 2).map((row) => row.line)).toEqual([]);
    // another sed's reading of a spelling this one stops on is refused all the same
    expect(FED.filter((row, i) => /--file=|\/proc\//.test(row.line) && verdict[i] !== 2).map((row) => row.line)).toEqual([]);
    // of two here-strings bash feeds the last, and each is judged: refused, though this sed wrote nothing
    expect(FED.filter((row, i) => !row.wrote && /<<< 'w .*<<< 'p'$/.test(row.line) && verdict[i] !== 2).map((row) => row.line)).toEqual([]);
    // a here-string takes stdin from a pipe, in bash and in the reader: the piped text is no script, and the line passes
    expect(FED.filter((row, i) => !row.wrote && /^echo 'w .*<<< 'p'$/.test(row.line) && verdict[i] === 0).length).toBe(1);
    // Not seen (#556): the write sits in a script file, and the line spells none of it
    expect(FED.filter((row, i) => row.unseen && verdict[i] === 0).length).toBe(4);
  }, 300_000);

  it("GNU sed's spellings of the same roads, read from its manual: refused", async () => {
    const f = fixture();
    const lines = TARGETS.flatMap((t) => [
      `sed -n --file=/dev/stdin in.txt <<< 'w ${t}'`,
      `sed -n --file /dev/stdin in.txt <<< 'w ${t}'`,
      `sed -n --file=- in.txt <<< 'w ${t}'`,
      `sed -n --fil=- in.txt <<< 'w ${t}'`,
      `gsed -n -f - in.txt <<< 'w ${t}'`,
      `echo 'w ${t}' | gsed -n --file=- in.txt`,
      `gsed -n --file=<(echo 'w ${t}') in.txt`,
      `sed -n in.txt -f /dev/stdin <<< 'w ${t}'`,
      `sed -n -f /proc/self/fd/0 in.txt <<< 'w ${t}'`,
      `sed -n -s -f /dev/stdin in.txt <<< '1e echo x > ${t}'`,
    ]);
    expect(lines.length).toBe(40);
    expect(await wrong(f, lines, 2)).toEqual([]);
  }, 120_000);

  it("standard input under another spelling of its name -- a roundabout path, a pattern, braces, a name the line set -- is standard input", async () => {
    const f = fixture();
    writeFileSync(join(f.proj, "script.sed"), "s/a/b/\n");
    const lines = TARGETS.flatMap((t) => [
      `sed -n -f /dev/./stdin in.txt <<< 'w ${t}'`,
      `sed -n -f //dev/stdin in.txt <<< 'w ${t}'`,
      `sed -n -f /dev/../dev/stdin in.txt <<< 'w ${t}'`,
      `sed -n -f ../../../../../../../../../../../../dev/stdin in.txt <<< 'w ${t}'`,
      `sed -n -f /dev/stdi? in.txt <<< 'w ${t}'`,
      `sed -n -f /dev/std[i]n in.txt <<< 'w ${t}'`,
      `sed -n -f /dev/f*/0 in.txt <<< 'w ${t}'`,
      `sed -n -f /d*/stdin in.txt <<< 'w ${t}'`,
      `sed -n -f /dev/{stdin,null} <<< 'w ${t}'`,
      `sed -n -f /dev/std{in,in} <<< 'w ${t}'`,
      `S=/dev/stdin; sed -n -f "$S" in.txt <<< 'w ${t}'`,
      // an unquoted heredoc's backslash-newline is the shell's: the name it splits is one name by the time sed reads it
      `sed -n -f /dev/stdin in.txt <<EOF\nw ${t.slice(0, 3)}\\\n${t.slice(3)}\nEOF`,
    ]);
    expect(lines.length).toBe(48);
    expect(await wrong(f, lines, 2)).toEqual([]);
    if (BSD_SED) expect(wrote(f, lines)).toEqual(lines);
    // the twins: a script file by a path, a pattern or braces that come to no name of standard input
    const twins = ["sed -f ./script.sed in.txt", "sed -f s*.sed in.txt", "sed -f {script,script}.sed in.txt", "sed -n -f /dev/null in.txt",
      "sed -f \"$PWD/script.sed\" in.txt", "sed -n -f ./script.sed hooks/hooks.json"];
    expect(await wrong(f, twins, 0)).toEqual([]);
    expect(wrote(f, twins)).toEqual([]);
  }, 120_000);

  it("a fed script the guard cannot read: every word is a possible write, so a line that names a protected path is refused and one that names none passes", async () => {
    const f = fixture();
    scriptFiles(f.proj);
    writeFileSync(join(f.proj, "edit.sed"), "s/a/b/\n");
    writeFileSync(join(f.proj, "gen.sh"), "#!/bin/sh\necho p\n");
    const refused = TARGETS.flatMap((t) => [
      `cat edit.sed | sed -n -f - ${t}`,
      `./gen.sh | sed -f /dev/stdin ${t}`,
      `sed -n -f <(./gen.sh) ${t}`,
      `echo "w $(pwd)/${t}" | sed -n -f - in.txt`,
      `sed -n -f <(echo "w $(pwd)/${t}") in.txt`,
      `sed -n -f /dev/stdin in.txt <<< "w $(pwd)/${t}"`,
      `sed -n -f /dev/fd/7 ${t}`,
    ]);
    expect(refused.length).toBe(28);
    expect(await wrong(f, refused, 2)).toEqual([]);
    const passing = [
      "cat edit.sed | sed -n -f - in.txt",
      "sh gen.sh | sed -f /dev/stdin in.txt",
      "sed -n -f <(sh gen.sh) in.txt",
      "sed -n -f <(cat edit.sed) in.txt",
      "sed -f \"$SCRIPT\" in.txt",
      "sed -n -f /dev/stdin in.txt < edit.sed",
      "echo \"$CMD\" | sed -n -f - in.txt",
      "sed -n -f /dev/stdin in.txt <<< \"$CMD\"",
    ];
    expect(await wrong(f, passing, 0)).toEqual([]);
    expect(wrote(f, passing)).toEqual([]);
  }, 120_000);

  it("the header says how a fed script is read, what was measured and when, and what stays unseen", () => {
    const source = readFileSync(HARNESSGUARD, "utf8");
    const header = source.slice(0, source.indexOf(" */")).replace(/\n \*\s+/g, " ");
    expect(header).toContain("A script the line feeds sed (#644)");
    expect(header).toContain('harnessguard-sed.test.ts "(#644)"');
    expect(header).toMatch(/`-f -` is standard input to BSD sed \(measured 2026-11-23 with \/usr\/bin\/sed of macOS 27\.3\)/);
    expect(header).toMatch(/to GNU sed by its manual, read the same day/);
    // the two stated limits, narrowed to what stays true
    expect(header).toContain("a write a sed script file holds, where the line feeds sed none of that file's text");
    expect(header).toContain("the script sed -f or awk -f reads from a file");
    expect(header).not.toContain("the script sed -f or awk -f reads, which is content");
  });
});

/**
 * Over-refusal for #644, measured before the fix landed (each line passed
 * at 9f94f8e) and by this list each run: sed fed its input, or a harmless
 * script, by the roads the fix reads. Each is run through the real sed too.
 */
describe("everyday lines that feed sed still pass (#644)", () => {
  const everyday = (out: string) => [
    "sed 's/a/b/' <<< abc",
    "echo abc | sed 's/a/b/'",
    "cat f | sed -n '1,5p'",
    "sed -f script.sed input.txt",
    "sed -n -f /dev/stdin f <<< '1,5p'",
    "printf 's/a/b/\\n' | sed -f /dev/stdin f",
    "git diff | sed 's/^+//'",
    "sed -f - in.txt <<< 's/a/b/'",
    "sed -n -f /dev/stdin in.txt <<'EOF'\n/a/p\nEOF",
    "sed -f /dev/stdin in.txt <<EOF\ns/a/b/g\n/^b/d\nEOF",
    "echo 's/a/b/' | sed -f - in.txt",
    "printf '%s\\n' 's/a/b/' '/^$/d' | sed -f /dev/stdin in.txt",
    "cat script.sed | sed -f /dev/stdin in.txt",
    "sed -f <(echo 's/a/b/') in.txt",
    "sed -f <(printf '1d\\n') in.txt",
    "sed -n -f <(cat script.sed) in.txt",
    "sed -f /dev/fd/3 in.txt 3<<< 's/a/b/'",
    "sed -n -f /dev/stdin hooks/hooks.json <<< '1,5p'",
    "sed -n -f - hooks/hooks.json <<< 'p'",
    "echo '/ORIGINAL/p' | sed -n -f - .claude/settings.json",
    "sed -f /dev/stdin in.txt <<< 's|w |W |'",
    `sed -n -f /dev/stdin in.txt <<< 'w ${out}/copy.txt'`,
    `echo 's/a/b/w ${out}/changed.txt' | sed -f - in.txt`,
    "sed -i '' -f /dev/stdin work.txt <<< 's/a/b/'",
    "sed -E -f /dev/stdin in.txt <<< 's/([a-z]+)/<\\1>/'",
    "sed -n -f /dev/stdin in.txt <<< '$p'",
    "sed -f /dev/stdin in.txt <<< '$d'",
    "sed -f script.sed in.txt | sed 's/x/y/'",
    "sed -f script.sed < in.txt",
    "sed 's/a/b/' <<EOF\nabc\nEOF",
    "sed -n '/a/p' <<< \"$TEXT\"",
    "grep -v x in.txt | sed 's/a/b/' | sort",
    "sed -e 's/a/b/' -f script.sed in.txt",
    "sed -f script.sed -f more.sed in.txt",
    "sed --file=script.sed in.txt",
    "echo \"$LINE\" | sed -f script.sed",
    "sed -n '1,5p' < README.md",
    "sed 's/a/b/' < in.txt > /dev/null",
    "sed -n -f /dev/stdin in.txt <<< 'p' | head -3",
    "git log --oneline | sed -n -e '1,3p'",
    "printf 'a\\nb\\n' | sed -n '$p'",
    "sed -e ':a' -e 'N' -e '$!ba' -f /dev/stdin in.txt <<< 's/\\n/ /g'",
  ];

  it("none is refused, and none writes a protected file when it is run", async () => {
    const f = fixture();
    writeFileSync(join(f.proj, "script.sed"), "s/a/b/\n");
    writeFileSync(join(f.proj, "more.sed"), "/^$/d\n");
    writeFileSync(join(f.proj, "input.txt"), INPUT);
    const lines = everyday(f.out);
    expect(lines.length).toBeGreaterThanOrEqual(40);
    expect(lines.filter((line) => /-f ?(-|\/dev\/|<\()/.test(line)).length).toBeGreaterThanOrEqual(22);
    expect(await wrong(f, lines, 0)).toEqual([]);
    expect(wrote(f, lines)).toEqual([]);
  }, 120_000);
});

describe("seeded differential: a script fed to the real sed by each road, and the guard refused what it wrote (#644)", () => {
  /** The same generated scripts as the #619 differential, each handed to sed by every road in ROADS. */
  async function fedDifferential(program: string, seeds: number[], perSeed: number) {
    const f = fixture();
    const made: Array<{ road: string; line: string }> = [];
    for (const seed of seeds) {
      const next = rng(seed);
      for (let k = 0; k < perSeed; k++) {
        const p = parts(next, TARGETS[k % TARGETS.length], PREFIXES, SPLIT_OPTIONS);
        const sed = [program, p.options].filter((w) => w !== "").join(" ");
        for (const [road, build] of ROADS) made.push({ road, line: build(sed, `${p.prefix}${p.body}${p.tail}`, p.file) });
      }
    }
    const lines = made.map((m) => m.line);
    const changed = lines.map((line) => realSed(f, line).length > 0);
    reset(f.proj);
    const verdict = await guards(f, lines);
    const byRoad = new Map<string, { made: number; wrote: number }>();
    made.forEach((m, i) => {
      const row = byRoad.get(m.road) ?? { made: 0, wrote: 0 };
      row.made++;
      if (changed[i]) row.wrote++;
      byRoad.set(m.road, row);
    });
    if (process.env.CAIRN_SED_STATS) {
      const idle = lines.filter((_, i) => !changed[i] && verdict[i] === 2);
      console.log(`${program} fed: ${lines.length} lines, ${changed.filter(Boolean).length} wrote, ${idle.length} refused with nothing written`);
      for (const [road, row] of byRoad) console.log(`  ${road}: ${row.made} made, ${row.wrote} wrote`);
    }
    return {
      total: lines.length, writing: changed.filter(Boolean).length, byRoad,
      missed: lines.filter((_, i) => changed[i] && verdict[i] !== 2), refused: verdict.filter((v) => v === 2).length,
    };
  }

  it.skipIf(!HAS_SED)("the system sed: every fed line that changed a protected file was refused, and every road wrote", async () => {
    const r = await fedDifferential("sed", [644, 20261123], 45);
    // a generator that makes nothing, or a road sed never writes by, measures nothing
    expect(ROADS.length).toBe(11);
    expect(r.total).toBe(990);
    expect(r.writing).toBeGreaterThan(200);
    expect(r.byRoad.size).toBe(11);
    for (const [road, row] of r.byRoad) {
      expect(row.made, road).toBe(90);
      expect(row.wrote, road).toBeGreaterThan(10);
    }
    expect(r.missed, `${r.writing} of ${r.total} fed lines wrote a protected file, the guard refused ${r.refused} lines in all`).toEqual([]);
  }, 900_000);

  it.skipIf(!HAS_GSED)("GNU sed, where it is installed as gsed: the same", async () => {
    const r = await fedDifferential("gsed", [644, 20261123], 45);
    expect(r.total).toBe(990);
    expect(r.writing).toBeGreaterThan(200);
    expect(r.missed, `${r.writing} of ${r.total} fed lines wrote a protected file, the guard refused ${r.refused} lines in all`).toEqual([]);
  }, 900_000);
});
