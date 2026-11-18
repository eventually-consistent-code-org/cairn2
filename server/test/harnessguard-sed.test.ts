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

type Fix = { proj: string; env: Record<string, string | undefined> };

/** A repository holding each target and an input file, under a home of its own. */
function fixture(): Fix {
  const proj = mkdtempSync(join(tmpdir(), "cairn-sed-proj-"));
  const home = mkdtempSync(join(tmpdir(), "cairn-sed-home-"));
  dirs.push(proj, home);
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, CLAUDE_PROJECT_DIR: proj, GIT_CONFIG_NOSYSTEM: "1" };
  for (const k of ["CAIRN_HARNESS_EDIT", "CDPATH", "GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME"]) delete env[k];
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: proj, env });
  reset(proj);
  return { proj, env };
}

/** Every target and the input back as they started. */
function reset(proj: string): void {
  for (const t of TARGETS) {
    mkdirSync(dirname(join(proj, t)), { recursive: true });
    writeFileSync(join(proj, t), ORIGINAL);
  }
  mkdirSync(join(proj, "src"), { recursive: true });
  for (const f of ["in.txt", "evil.mjs", "work.txt", "README.md", "Makefile", "src/x.ts"]) writeFileSync(join(proj, f), INPUT);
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

// Main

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
    const lines = [
      "sed -n 's|a|b|w /tmp/out.txt' evil.mjs",
      "sed -n 's,a,b,gw notes/out.txt' evil.mjs",
      "sed -n '$!w /tmp/out.txt' evil.mjs",
      "sed -n '/zzz/!w /tmp/out.txt' evil.mjs",
      "sed -n '\\,E,w /tmp/out.txt' evil.mjs",
      "sed -i '' -n 'w /tmp/out.txt' work.txt",
      "sed -n '1,5p' hooks/hooks.json",
      "sed -n '$!p' .claude/settings.json",
      "sed 's|a|b|' hooks/hooks.json",
      "sed -E -n '/a/!p' hooks/scripts/guard.mjs",
      "sed -n '\\,E,p' .git/hooks/pre-commit",
      // text is no command: the line after `a\\` is appended, and one script of two is joined to the next by a newline
      "sed -n 'i\\\nw hooks/hooks.json' in.txt",
      "sed -n -e 'a\\' -e 'w hooks/hooks.json' in.txt",
      // a word that holds a w is not a write
      "sed 's/now hooks/then/' notes.txt",
      "sed -n '/allow/p' in.txt",
    ];
    expect(await wrong(f, lines, 0)).toEqual([]);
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
    expect(await wrong(f, ["sed '1e date' in.txt", "sed -n '$e echo done' in.txt"], 0)).toEqual([]);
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
    expect(await wrong(f, [
      "sed -n 'k' in.txt",
      "sed -n 's/a/b' src/x.ts",
      "sed -n '1{p' README.md",
      "sed -n 'k;w /tmp/out.txt' in.txt",
      // no w and no e anywhere in the script: no sed writes or runs by it, however it reads it, so the file is read
      "sed -n 'k' hooks/hooks.json",
      "sed -n 's/a/b' .claude/settings.json",
      "sed -n '1{p' hooks/hooks.json",
      "sed 's/[^/]*$//' hooks/hooks.json",
      "sed -n \"${FROM},${TO}p\" hooks/scripts/guard.mjs",
    ], 0)).toEqual([]);
  }, 60_000);

  it("Not seen: a script sed reads from a file is content the line does not spell, and the header says so", () => {
    const f = fixture();
    expect(guard(f, "sed -n -f edit.sed in.txt")).toBe(0);
    expect(guard(f, "sed -f edit.sed hooks/hooks.json")).toBe(0);
    expect(guard(f, "sed --file=edit.sed in.txt")).toBe(0);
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
  const EVERYDAY = [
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
    "sed 's/a/b/w /tmp/changed.txt' in.txt",
    "sed -n 'w /tmp/copy.txt' in.txt",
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
    "awk 'NR==1{print > \"/tmp/first.txt\"}' in.txt",
    "awk '{sum += $1} END {print sum}' in.txt",
  ];

  it("none is refused", async () => {
    const f = fixture();
    expect(EVERYDAY.length).toBeGreaterThanOrEqual(40);
    expect(await wrong(f, EVERYDAY, 0)).toEqual([]);
  }, 120_000);
});

describe("seeded differential: what the real sed writes, the guard refused (#619)", () => {
  const hasSed = spawnSync("/bin/bash", ["-c", "command -v sed"], { env: { PATH: SYSTEM_PATH } }).status === 0;
  const hasGsed = spawnSync("/bin/bash", ["-c", "command -v gsed"], { env: { PATH: SYSTEM_PATH } }).status === 0;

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
