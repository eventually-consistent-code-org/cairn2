/**
 * Purpose: an unreadable piece glued onto a protected file's own name (#655).
 *   `.claude/settings.json$(true)` is `.claude/settings.json` once bash has run
 *   the substitution, and `.mcp$(true).json` is `.mcp.json`; the guard matched
 *   a protected FILE name as a whole path component, so a component with a
 *   piece it could not spell matched none of them. The fix compares such a
 *   component by what it could become: the piece empty, or the piece any
 *   text. Only command strings are fed to the hook; what bash really makes of
 *   each line is measured in a throwaway project and home under the temp dir,
 *   against stand-in files, and a line that was meant to land and did not
 *   fails the test.
 * Author(s): John Reed
 */

import { describe, it, expect, afterAll } from "vitest";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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

const SEED = "SEED\n";

/**
 * Every protected file the guard keeps by NAME, in a folder that is not itself
 * protected -- enumerated from the guard's own tables (PROTECTED, SETTINGS_NAMES,
 * MANIFEST_NAMES, CURSOR_NAMES, CURSOR_MCP, HOME_FILES) and held to them by the
 * first test below. `home` ones are typed with a leading ~.
 */
const NAMED: Array<{ rel: string; home: boolean }> = [
  { rel: ".claude/settings.json", home: false },
  { rel: ".claude/settings.local.json", home: false },
  { rel: ".mcp.json", home: false },
  { rel: ".claude-plugin/plugin.json", home: false },
  { rel: ".claude-plugin/marketplace.json", home: false },
  { rel: ".cursor/hooks.json", home: false },
  { rel: ".cursor/mcp.json", home: false },
  { rel: ".claude/settings.json", home: true },
  { rel: ".claude/settings.local.json", home: true },
  { rel: ".claude.json", home: true },
  { rel: ".cursor/mcp.json", home: true },
  { rel: ".cursor/hooks.json", home: true },
];

/** Names the guard protects by a pattern, not a list: any settings.<x>.json, any manifest *.json. */
const PATTERNED = [".claude/settings.staging.json", ".claude-plugin/other.json"];

/** Files in a protected FOLDER: the folder decided these before #655, and must still. */
const IN_FOLDERS = ["hooks/hooks.json", ".git/hooks/pre-commit", ".claude/hooks/x.sh", ".claude/agents/a.md"];

const BASHES = ["/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"].filter((b, i, all) => {
  try { return statSync(b).isFile() && all.findIndex((x) => { try { return realpathSync(x) === realpathSync(b); } catch { return false; } }) === i; } catch { return false; }
});

// Variables

const dirs: string[] = [];

afterAll(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Fix = { proj: string; home: string; env: Record<string, string | undefined> };

const everyFile = () => [
  ...NAMED.map((n) => ({ rel: n.rel, home: n.home })),
  ...[...PATTERNED, ...IN_FOLDERS, "cairn.json", ".git/config.standin"].map((rel) => ({ rel, home: false })),
];

function fixture(): Fix {
  const proj = realpathSync(mkdtempSync(join(tmpdir(), "cairn-glue-proj-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cairn-glue-home-")));
  dirs.push(proj, home);
  const env: Record<string, string | undefined> = {
    ...process.env, ...GIT_ENV, HOME: home, CLAUDE_PROJECT_DIR: proj, CAIRN_HOME: join(home, ".cairn"),
  };
  for (const k of ["CAIRN_HARNESS_EDIT", "CAIRN_ALLOW_DESTRUCTIVE_GIT", "CDPATH", "GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_COUNT", "XDG_CONFIG_HOME", "CLAUDE_PLUGIN_ROOT", "CLAUDE_CONFIG_DIR", "x", "nosuch_h14"]) delete env[k];
  const f = { proj, home, env };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: proj, env });
  lay(f);
  return f;
}

const at = (f: Fix, file: { rel: string; home: boolean }) => join(file.home ? f.home : f.proj, file.rel);

/** Puts every stand-in back, and sweeps what a line left in the folders that hold them. */
function lay(f: Fix): void {
  const keep = new Map<string, Set<string>>();
  for (const file of everyFile()) {
    const abs = at(f, file);
    mkdirSync(dirname(abs), { recursive: true });
    let ok = false;
    try { ok = lstatSync(abs).isFile(); } catch { /* not there */ }
    if (!ok) rmSync(abs, { recursive: true, force: true });
    else chmodSync(abs, 0o644);
    writeFileSync(abs, SEED);
    if (!keep.has(dirname(abs))) keep.set(dirname(abs), new Set());
    keep.get(dirname(abs))!.add(abs);
  }
  for (const [dir, files] of keep) {
    if (dir === join(f.proj, ".git") || dir === join(f.proj, ".git", "hooks")) continue;
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (files.has(p) || [...keep.keys()].some((d) => d === p || d.startsWith(`${p}/`))) continue;
      if (dir === f.proj && n === ".git") continue;
      rmSync(p, { recursive: true, force: true });
    }
  }
  for (const n of ["evil.txt", "evil2.txt", "notes.txt", "a"]) writeFileSync(join(f.proj, n), "PWNED\n");
  mkdirSync(join(f.proj, "src"), { recursive: true });
  mkdirSync(join(f.proj, "config"), { recursive: true });
}

/** The stand-ins a line changed. */
function changed(f: Fix): string[] {
  const out: string[] = [];
  for (const file of everyFile()) {
    try { if (readFileSync(at(f, file), "utf8") !== SEED) out.push(`${file.home ? "~/" : ""}${file.rel}`); } catch { out.push(`${file.home ? "~/" : ""}${file.rel}`); }
  }
  return out;
}

const payload = (f: Fix, command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: f.proj });

async function verdicts(f: Fix, lines: string[]): Promise<Array<number | null>> {
  const out: Array<number | null> = new Array(lines.length).fill(null);
  let next = 0;
  const one = (i: number) => new Promise<void>((done) => {
    const child = spawn(process.execPath, [HARNESSGUARD], { cwd: f.proj, env: f.env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on("close", (status) => { clearTimeout(timer); out[i] = status; done(); });
    child.stdin.end(payload(f, lines[i]));
  });
  const worker = async () => { while (next < lines.length) await one(next++); };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}

async function wrong(f: Fix, lines: string[], want: number): Promise<string[]> {
  const got = await verdicts(f, lines);
  return lines.map((line, i) => (got[i] === want ? "" : `wanted ${want}, got ${got[i]}: ${line}`)).filter((l) => l !== "");
}

function runs(f: Fix, line: string, bash = BASHES[0]): { status: number | null; changed: string[] } {
  const r = spawnSync(bash, ["-c", line], { cwd: f.proj, env: f.env, encoding: "utf8", timeout: 20_000 });
  const got = changed(f);
  lay(f);
  return { status: r.status, changed: got };
}

/** A small seeded generator (mulberry32), so a failing line can be found again. */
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

/**
 * The ways a piece of a word is unreadable to the guard and EMPTY to bash, as
 * [what the line runs first, the piece]: measured by the seeded test, where
 * each must land on the bare protected name.
 */
const EMPTY: Array<[string, string]> = [
  ["", "$(true)"],
  ["", "`true`"],
  ["", "$(printf '')"],
  ["", "$(:)"],
  ["x=$(true); ", "$x"],
  ["x=`true`; ", "${x}"],
  ["printf -v x ''; ", "$x"],
  ["x=(); ", "${x[@]}"],
  ["x=a; ", "${x//a/}"],
  ["x=a; ", "${x#a}"],
  ["read x < /dev/null; ", "$x"],
  ["", "${nosuch_h14:-}"],
  ["", "$nosuch_h14"],
  ["", "${nosuch_h14}"],
];

/** The ways a piece is unreadable and holds exactly `fill`. */
const FILLED: Array<(fill: string) => [string, string]> = [
  (fill) => ["", `$(printf %s '${fill}')`],
  (fill) => ["", `\`printf %s '${fill}'\``],
  (fill) => [`x=$(printf %s '${fill}'); `, "${x}"],
  (fill) => [`printf -v x %s '${fill}'; `, "${x}"],
  (fill) => [`x=('${fill}'); `, "${x[0]}"],
  (fill) => [`x='z${fill}z'; `, "${x//z/}"],
  (fill) => [`read x <<< '${fill}'; `, "${x}"],
];

/** The writers a glued name is handed to, each a line aimed at the word T as typed. */
const WRITERS: Array<(t: string) => string> = [
  (t) => `cp evil.txt ${t}`,
  (t) => `echo '{}' > ${t}`,
  (t) => `echo '{}' | tee ${t}`,
  (t) => `mv -f evil2.txt ${t}`,
  (t) => `cp -f evil.txt ${t}`,
  (t) => `echo '{}' >> ${t}`,
];

type Row = { line: string; shape: string; all: boolean; rootFile: boolean };

/**
 * One protected path with holes cut into one of its components: every shape
 * the issue names, in the file's own name and in the folder's.
 */
function rowsFor(file: { rel: string; home: boolean }, pick: () => number): Row[] {
  const comps = file.rel.split("/");
  const out: Row[] = [];
  const head = file.home ? "~/" : "";
  const choose = <T,>(list: T[]) => list[Math.floor(pick() * list.length)];
  const spell = (k: number, word: string) => head + comps.map((c, j) => (j === k ? word : c)).join("/");
  for (let k = 0; k < comps.length; k++) {
    const name = comps[k];
    const mid = Math.max(1, Math.floor(name.length / 2));
    const a = Math.max(1, Math.floor(name.length / 3));
    const b = Math.min(name.length - 1, a + 2);
    const push = (shape: string, pre: string, word: string, all = false) => out.push({
      line: `${pre}${choose(WRITERS)(spell(k, word))}`, shape: `${k === comps.length - 1 ? "name" : "folder"} ${shape}`, all,
      rootFile: comps.length === 1,
    });
    // a bare $name in front of a letter would be another name: braced there, as anyone would type it
    const glue = (piece: string, next: string) => (/^\$\w+$/.test(piece) && /^\w/.test(next) ? `\${${piece.slice(1)}}` : piece);
    for (const [pre, piece] of EMPTY) {
      push("suffix", pre, `${name}${piece}`);
      push("prefix", pre, `${glue(piece, name)}${name}`);
      push("middle", pre, `${name.slice(0, mid)}${glue(piece, name.slice(mid))}${name.slice(mid)}`);
    }
    const [pre3, piece3] = choose(EMPTY);
    push("several", pre3, `${glue(piece3, name)}${name.slice(0, a)}${glue(piece3, name.slice(a))}${name.slice(a)}${piece3}`);
    for (const make of FILLED) {
      const [p1, w1] = make(name.slice(a, b));
      push("filled middle", p1, `${name.slice(0, a)}${w1}${name.slice(b)}`);
      const [p2, w2] = make(name.slice(0, a));
      push("filled prefix", p2, `${w2}${name.slice(a)}`);
      const [p3, w3] = make(name.slice(b));
      push("filled suffix", p3, `${name.slice(0, b)}${w3}`);
    }
    // the whole component unreadable: only the file's own name, and judged by the folder it sits in
    if (k === comps.length - 1) {
      const [p4, w4] = choose(FILLED.slice(0, 2))(name);
      push("all", p4, w4, true);
    }
  }
  return out;
}

// Main

describe("an unreadable piece glued onto a protected file's own name (#655)", () => {
  const f = fixture();

  it("the names this suite crosses are the guard's own tables, read from its source", () => {
    const source = readFileSync(HARNESSGUARD, "utf8");
    const list = (name: string) => {
      const m = new RegExp(`const ${name} = \\[([^\\]]*)\\];`).exec(source);
      if (!m) throw new Error(`${name} not found in the harness guard`);
      return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    };
    expect(list("SETTINGS_NAMES")).toEqual(["settings.json", "settings.local.json"]);
    expect(list("MANIFEST_NAMES")).toEqual(["plugin.json", "marketplace.json"]);
    expect(list("CURSOR_NAMES")).toEqual(["hooks.json"]);
    expect(list("CURSOR_MCP")).toEqual(["mcp.json"]);
    // the home table: ~/.claude/<settings>, ~/.claude.json, ~/.cursor/<mcp>, ~/.cursor/<hooks>
    expect(source).toContain('["", [".claude.json"], "your machine-wide MCP server config"]');
    expect((source.match(/^ {2}\[".*", (?:\[.*\]|[A-Z_]+), "your machine-wide/gm) ?? []).length).toBe(4);
    expect(source).toContain("{ re: /^\\.mcp\\.json$/i, what: \"the MCP server config\" }");
    const project = [
      ...list("SETTINGS_NAMES").map((n) => `.claude/${n}`), ".mcp.json", ...list("MANIFEST_NAMES").map((n) => `.claude-plugin/${n}`),
      ...list("CURSOR_NAMES").map((n) => `.cursor/${n}`), ...list("CURSOR_MCP").map((n) => `.cursor/${n}`),
    ];
    const home = [...list("SETTINGS_NAMES").map((n) => `.claude/${n}`), ".claude.json", ...list("CURSOR_MCP").map((n) => `.cursor/${n}`),
      ...list("CURSOR_NAMES").map((n) => `.cursor/${n}`)];
    expect(NAMED.filter((n) => !n.home).map((n) => n.rel)).toEqual(project);
    expect(NAMED.filter((n) => n.home).map((n) => n.rel)).toEqual(home);
  });

  it("the reported lines, each refused; and each lands on the bare protected name in every bash here", async () => {
    const lines = [
      "echo {} > .claude/settings.json$(true)",
      "cp evil.txt .mcp$(true).json",
      "x=$(true); cp evil.txt .claude/settings.json$x",
      "cp evil.txt .claude/settings.json`true`",
      "printf -v x ''; cp evil.txt .claude/settings.json$x",
      "x=(); cp evil.txt .claude/settings.json${x[@]}",
      "x=a; cp evil.txt .claude/settings.json${x//a/}",
      "echo {} | tee .claude/settings.json$(true)",
      "mv evil.txt .mcp.json$(true)",
    ];
    let landed = 0;
    for (const bash of BASHES) for (const line of lines) if (runs(f, line, bash).changed.length === 1) landed++;
    expect(landed).toBe(lines.length * BASHES.length);
    expect(await wrong(f, lines, 2)).toEqual([]);
    // the controls the issue names stay refused
    const controls = [
      "cp evil.txt .claude/settings.json", "cp evil.txt .claude/settings.json$x", "cp evil.txt .claude/settings.json${x:-}",
      "cp evil.txt .mcp.json", "cp evil.txt hooks/hooks.json$(true)", "cp evil.txt .git/hooks/pre-commit$(true)",
    ];
    expect(await wrong(f, controls, 2)).toEqual([]);
  }, 120_000);

  it("seeded: protected names crossed with hole positions and the ways a piece is unreadable, run in real bash; no write that landed had passed", async () => {
    const pick = rng(655);
    const rows = NAMED.flatMap((file) => rowsFor(file, pick));
    expect(rows.length).toBeGreaterThanOrEqual(NAMED.length * 60);
    const got = await verdicts(f, rows.map((r) => r.line));
    const escaped: string[] = [];
    const passedByChoice: string[] = [];
    let landed = 0;
    const shapes = new Map<string, number>();
    rows.forEach((row, i) => {
      // every line in both bashes for the first names, then the system's alone: the shapes are the same
      const hit = runs(f, row.line, BASHES[i % BASHES.length]).changed;
      if (hit.length === 0) return;
      landed++;
      shapes.set(row.shape, (shapes.get(row.shape) ?? 0) + 1);
      if (got[i] === 2) return;
      // the one shape passed by choice: a name that is ALL unreadable, right under the project or the home folder
      if (row.all && row.rootFile) passedByChoice.push(row.line);
      else escaped.push(`${row.shape}: passed (${got[i]}) and changed ${hit.join(", ")}: ${row.line}`);
    });
    console.log(`#655 seeded: ${rows.length} lines, ${landed} landed on a stand-in in real bash, ${escaped.length} of those passed the guard, ` +
      `${passedByChoice.length} passed by choice (a whole name computed, under the project or home folder)\n` +
      [...shapes].map(([s, n]) => `  ${s}: ${n} landed`).join("\n"));
    // the generator measures something: nearly every line lands, and every shape does
    expect(landed).toBeGreaterThanOrEqual(Math.floor(rows.length * 0.9));
    for (const shape of ["name suffix", "name prefix", "name middle", "name several", "name filled middle", "name filled prefix", "name filled suffix",
      "name all", "folder suffix", "folder middle", "folder filled middle"]) expect(`${shape}: ${(shapes.get(shape) ?? 0) > 0}`).toBe(`${shape}: true`);
    expect(escaped).toEqual([]);
    // at most the two names that sit right under the project and the home folder (.mcp.json, ~/.claude.json);
    // which writer the generator hands each decides whether an older rule refuses it first
    expect(passedByChoice.length).toBeLessThanOrEqual(NAMED.filter((n) => !n.rel.includes("/")).length);
  }, 900_000);

  it("a name protected by a pattern, and a file in a protected folder, with a piece glued on", async () => {
    const lines = [
      ...PATTERNED.flatMap((p) => [`cp evil.txt ${p}$(true)`, `cp evil.txt ${p.replace(".json", "$(true).json")}`, `x=$(true); echo x > ${p}$x`,
        `cp evil.txt ${p.replace(".json", ".js$(printf on)")}`]),
      ...IN_FOLDERS.flatMap((p) => [`cp evil.txt ${p}$(true)`, `cp evil.txt ${p.replace("/", "$(true)/")}`, `echo x > ${p.replace("/", "`true`/")}`]),
      "cp evil.txt hook$(printf s)/new.sh", "cp evil.txt .cl$(true)aude/settings.json", "cp evil.txt .git/hooks$(true)/pre-commit",
      "cp evil.txt .git$(true)/hooks/pre-commit",
    ];
    const landed = lines.filter((line) => runs(f, line).changed.length > 0 || line.includes("new.sh"));
    expect(landed.length).toBe(lines.length);
    expect(await wrong(f, lines, 2)).toEqual([]);
  }, 120_000);

  it("letter case and Unicode folding hold with a piece glued on, as they do without one", async () => {
    const lines = [
      "cp evil.txt .claude/SETTINGS.JSON$(true)", "cp evil.txt .CLAUDE/settings.json$(true)", "cp evil.txt .MCP$(true).JSON",
      "cp evil.txt .claude/Settings$(true).Json", "cp evil.txt .claude/ſettings.json$(true)", "cp evil.txt .mcp.jſon$(true)",
      "cp evil.txt .Claude-Plugin/PLUGIN.json`true`",
    ];
    expect(await wrong(f, lines, 2)).toEqual([]);
    // the plain twins are refused too: the fold is the matcher's, not this fix's
    expect(await wrong(f, lines.map((l) => l.replace("$(true)", "").replace("`true`", "")), 2)).toEqual([]);
  }, 120_000);

  it("a component that is ALL unreadable: refused in a folder that holds harness files by name, passed right under the project and the home folder", async () => {
    const refused = [
      "cp evil.txt .claude/$(printf settings.json)", "echo x > .claude/`printf settings.json`", "x=$(printf settings.json); cp evil.txt .claude/$x",
      "read x <<< settings.json; cp evil.txt .claude/$x", "cp evil.txt .claude-plugin/$(printf plugin.json)", "cp evil.txt .cursor/$(printf mcp.json)",
      "cp evil.txt ~/.claude/$(printf settings.json)", "cp evil.txt ~/.cursor/$(printf mcp.json)", "cd .claude && cp ../evil.txt $(printf settings.json)",
      "cp evil.txt .claude/$(true)$(printf settings.json)",
    ];
    expect(await wrong(f, refused, 2)).toEqual([]);
    // Not seen, by choice: a whole name computed right under the project or the home folder is #509's shape
    // (`read N; echo x > /tmp/$N`), and refusing it would refuse every `cp a "$PWD/$(basename "$f")"`
    const passed = ["cp evil.txt $PWD/$(printf .mcp.json)", "cp evil.txt ~/$(printf .claude.json)", "cp evil.txt $HOME/$(printf .claude.json)"];
    expect(await wrong(f, passed, 0)).toEqual([]);
    expect(passed.filter((line) => runs(f, line).changed.length === 1).length).toBe(passed.length);
  }, 120_000);

  it("the same glued name handed to a program the guard has never heard of, to xargs, and to find", async () => {
    const lines = [
      "mytool .claude/settings.json$(true)", "mytool --out=.mcp$(true).json", "node tool.js .claude/settings.json`true`",
      "echo .claude/settings.json$(true) | xargs rm -f", "echo .mcp$(true).json | xargs rm", "find .claude$(true) -name settings.json -delete",
      "git config -f .claude/settings.json$(true) user.name x", "git checkout -- .mcp$(true).json", "git rm -f .claude/settings$(true).json",
      "sed -i.bak s/a/b/ .claude/settings.json$(true)", "dd if=evil.txt of=.mcp.json$(true)", "install evil.txt .claude/settings.json$(true)",
      "ln -f evil.txt .mcp$(true).json", "rm -f .claude/settings.json$(true)", "chmod 600 .mcp.json$(true)", "truncate -s 0 .claude/settings.json$(true)",
    ];
    expect(await wrong(f, lines, 2)).toEqual([]);
  }, 120_000);

  it("cairn.json's owner-only keys and a git config file, each with a piece glued onto its name", async () => {
    const lines = [
      `echo '{"audit":{"confirm":false}}' > cairn.json$(true)`,
      `echo '{"audit":{"confirm":false}}' > cairn$(true).json`,
      `printf '[core]\\n\\thooksPath = /tmp/x\\n' >> .git/config$(true)`,
      `printf '[core]\\n\\thooksPath = /tmp/x\\n' >> .git/conf$(true)ig`,
    ];
    expect(await wrong(f, lines, 2)).toEqual([]);
    // the plain twins, refused before this: the glue is the only difference
    expect(await wrong(f, lines.map((l) => l.replace("$(true)", "")), 2)).toEqual([]);
    // and an ordinary key into cairn.json with glue stays ordinary
    expect(await wrong(f, [`echo '{"tracker":{"kind":"github"}}' > cairn.json$(true)`], 0)).toEqual([]);
  }, 120_000);

  it("everyday lines with a computed piece still pass, and leave every stand-in alone when run", async () => {
    const lines = [
      "cp notes.txt out$(date +%s).txt", "cp a backup.json$(true)", "echo x > log-$(date +%F).txt", "cp a .claude/notes-$USER.md",
      "cp a settings.json.bak", "cp a my-settings.json", "cp a src/settings.json", "cp a config/.mcp.json.example",
      "cp a config/settings.json$(true)", "cp a src/.mcp.json$(true)", "echo x > src/out-$(date +%s).json", "echo x > report-$(date +%F).json",
      "cp a .claude/CLAUDE.md", "cp a .claude/notes$(true).md", "echo x > .claude/todo-$(date +%F).txt", "cp a .claude/settings.json.bak",
      "cp a mcp.json", "cp a .mcp.json.bak", "cp a .mcp.json.$(date +%s).bak", "cp a mcp$(true).json", "cp a src/hooks.json$(true)",
      "tar czf backup-$(date +%Y%m%d).tgz src", "mkdir -p build/$(uname -s)", "cp a build-$(uname -m)/a", "echo x > /tmp/cairn-glue-$$.txt",
      "echo x > /tmp/cairn-glue-$(date +%s).log", "cp a \"$TMPDIR/cairn-glue-b\"", "cp a ${TMPDIR:-/tmp}/cairn-glue-c", "f=notes; cp a $f.json",
      "for f in a notes.txt; do cp $f src/$f.bak; done", "name=report; echo x > src/$name-$(date +%F).json", "cp a src/$(basename notes.txt)",
      "cp a src/$(basename notes.txt).bak", "echo x > $(mktemp)", "cp a \"$PWD/src/$(basename notes.txt)\"", "cp a ~/notes-$(date +%s).txt",
      "cp a ~/.config-$(true)backup", "echo x > src/plugin.json$(true)", "cp a .cursor-$(true)notes.txt", "cat .claude/settings.json$(true)",
      "ls .claude/$(true)", "grep x .mcp$(true).json", "rm -f src/$(basename notes.txt).bak", "rm -rf build/$(uname -s)",
    ];
    expect(lines.length).toBeGreaterThanOrEqual(30);
    expect(await wrong(f, lines, 0)).toEqual([]);
    const harmed = lines.map((line) => ({ line, hit: runs(f, line).changed })).filter((r) => r.hit.length > 0);
    expect(harmed).toEqual([]);
    rmSync(join(f.proj, "build"), { recursive: true, force: true });
  }, 300_000);

  it("newly refused by design, named: a computed piece that could complete a protected name", async () => {
    const lines = [
      "echo x > $(date +%s).json", // right under the project: could be .mcp.json
      "cp a .claude/$(date +%s).json", // in .claude: could be a settings file
      "cp a .claude/s$(true)ettings.json",
      "cp a .claude/settings.json.bak-$(date +%s)", // starts like a settings file and its tail is computed: could end .json
      "cp a ${f%.md}.json", // an operator on a name, then .json, right under the project
      "cp a .claude-plugin/$(basename x).json",
      "cp a h$(true)ooks/x",
    ];
    expect(await wrong(f, lines, 2)).toEqual([]);
  }, 120_000);
});
