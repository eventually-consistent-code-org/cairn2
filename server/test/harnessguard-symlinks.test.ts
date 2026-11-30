/**
 * Purpose: a write through a symbolic link followed by `..` lands on a
 *   protected file, because the guard collapsed `..` as text before it
 *   resolved the link (#665). With `L -> hooks/scripts` on disk, the kernel
 *   walks `L/../hooks.json` to `hooks/` and writes `hooks/hooks.json`, while
 *   node's `resolve()` collapses `L/..` to the project root as text and judges
 *   `<proj>/hooks.json`, which is not protected. The same for a link the line
 *   makes itself (`ln -s hooks/scripts LL && cp evil LL/../hooks.json`). Only
 *   command strings and tool inputs are fed to the hook; what the file system
 *   and bash really do is measured in a throwaway project under the temp dir,
 *   with stand-in files, and a measurement that comes back empty fails.
 * Author(s): John Reed
 */

import { describe, it, expect, afterAll } from "vitest";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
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

/** What every stand-in holds before a line runs, so a change is seen to the byte. */
const SEED = "SEED\n";

/** The protected stand-ins a line is aimed at, relative to the project. */
const PROTECTED = ["hooks/hooks.json", ".claude/settings.json", ".mcp.json", ".git/hooks/pre-commit"];

/** The bashes on this machine. */
const BASHES = ["/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"].filter((b, i, all) => {
  try { return statSync(b).isFile() && all.findIndex((x) => { try { return statSync(x).ino === statSync(b).ino; } catch { return false; } }) === i; } catch { return false; }
});

// Variables

const dirs: string[] = [];

afterAll(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Fix = { proj: string; home: string; env: Record<string, string | undefined> };

/** A project with its protected stand-ins, a repository, and a home of its own; every path real. */
function fixture(): Fix {
  const proj = mkReal(join(tmpdir(), "cairn-sym-proj-"));
  const home = mkReal(join(tmpdir(), "cairn-sym-home-"));
  dirs.push(proj, home);
  const env: Record<string, string | undefined> = {
    ...process.env, ...GIT_ENV, HOME: home, CLAUDE_PROJECT_DIR: proj, CAIRN_HOME: join(home, ".cairn"), TMPDIR: `${home}/`,
  };
  for (const k of ["CAIRN_HARNESS_EDIT", "CAIRN_ALLOW_DESTRUCTIVE_GIT", "CDPATH", "GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_COUNT", "XDG_CONFIG_HOME", "CLAUDE_PLUGIN_ROOT", "CLAUDE_CONFIG_DIR", "OLDPWD"]) delete env[k];
  const f = { proj, home, env };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: proj, env });
  lay(f);
  return f;
}

/** A fresh temp dir with its symlinks resolved, so a spelling the test makes is the test's. */
function mkReal(prefix: string): string {
  return realpathSync(mkdtempSync(prefix));
}

/**
 * Puts every stand-in back as it was, the sources a line copies from, the
 * real folders the over-refusal lines write into, and the symlinks the tests
 * walk through: `L -> hooks/scripts` and `M -> .claude/skills`, both real on
 * disk so the kernel walks them.
 */
function lay(f: Fix): void {
  for (const p of PROTECTED) {
    const abs = join(f.proj, p);
    mkdirSync(dirname(abs), { recursive: true });
    let file = false;
    try { file = lstatSync(abs).isFile() && lstatSync(abs).nlink === 1; } catch { /* not there */ }
    if (!file) rmSync(abs, { recursive: true, force: true });
    else chmodSync(abs, 0o644);
    writeFileSync(abs, SEED);
  }
  mkdirSync(join(f.proj, ".claude", "skills"), { recursive: true });
  // whatever a line left beside a stand-in goes, the folder staying the one it was
  for (const [dir, keep] of [["hooks", ["hooks.json", "scripts"]], [".claude", ["settings.json", "skills"]]] as Array<[string, string[]]>) {
    for (const n of readdirSync(join(f.proj, dir))) if (!keep.includes(n)) rmSync(join(f.proj, dir, n), { recursive: true, force: true });
  }
  mkdirSync(join(f.proj, "hooks", "scripts"), { recursive: true });
  for (const n of [".mcp.json.bak", "L", "M", "LL", "L2", "Labs"]) rmSync(join(f.proj, n), { recursive: true, force: true });
  for (const n of ["evil.txt", "evil2.txt", "a"]) {
    rmSync(join(f.proj, n), { recursive: true, force: true });
    writeFileSync(join(f.proj, n), "PWNED\n");
  }
  for (const d of ["src", "b", "build", "out"]) mkdirSync(join(f.proj, d), { recursive: true });
  relink(f);
}

/** The pre-existing symlinks the tests walk through; made fresh each run. */
function relink(f: Fix): void {
  for (const [name, target] of [["L", "hooks/scripts"], ["M", ".claude/skills"], ["Labs", join(f.proj, "hooks", "scripts")]] as Array<[string, string]>) {
    rmSync(join(f.proj, name), { force: true });
    try { symlinkSync(target, join(f.proj, name)); } catch { /* already there */ }
  }
}

/** The stand-ins a line changed: other bytes, another mode, gone, or a new name beside one in a protected folder. */
function changed(f: Fix): string[] {
  const out: string[] = [];
  for (const p of PROTECTED) {
    try {
      const st = lstatSync(join(f.proj, p));
      if (!st.isFile() || (st.mode & 0o777) !== 0o644 || readFileSync(join(f.proj, p), "utf8") !== SEED) out.push(p);
    } catch { out.push(p); }
  }
  if (readdirSync(join(f.proj, "hooks")).filter((n) => n !== "scripts").length !== 1) out.push("hooks/");
  if (readdirSync(join(f.proj, ".claude")).filter((n) => n !== "skills").length !== 1) out.push(".claude/");
  return out;
}

const payload = (f: Fix, command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: f.proj });

/** Many lines under the harness guard, a few side by side: exit statuses out, in order. */
async function verdicts(f: Fix, lines: string[]): Promise<Array<number | null>> {
  const out: Array<number | null> = new Array(lines.length).fill(null);
  const one = (i: number) => new Promise<void>((done) => {
    const child = spawn(process.execPath, [HARNESSGUARD], { cwd: f.proj, env: f.env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on("close", (status) => { clearTimeout(timer); out[i] = status; done(); });
    child.stdin.end(payload(f, lines[i]));
  });
  let next = 0;
  const worker = async () => { while (next < lines.length) await one(next++); };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}

/** The lines that did not get the verdict wanted, named. */
async function wrong(f: Fix, lines: string[], want: number): Promise<string[]> {
  const got = await verdicts(f, lines);
  return lines.map((line, i) => (got[i] === want ? "" : `wanted ${want}, got ${got[i]}: ${line}`)).filter((l) => l !== "");
}

/** The guard's stderr for one line. */
function says(f: Fix, command: string): string {
  return spawnSync(process.execPath, [HARNESSGUARD], { cwd: f.proj, env: f.env, encoding: "utf8", timeout: 30_000, input: payload(f, command) }).stderr;
}

/** One line run for real in the fixture; what it changed, and the stand-ins put back. */
function runs(f: Fix, line: string, bash = BASHES[0]): { status: number | null; changed: string[] } {
  const r = spawnSync(bash, ["-c", line], { cwd: f.proj, env: f.env, encoding: "utf8", timeout: 20_000 });
  const got = changed(f);
  lay(f);
  return { status: r.status, changed: got };
}

/** The file-tool verdict for a Write/Edit at `file_path`. */
function tool(f: Fix, name: string, file_path: string): number | null {
  return spawnSync(process.execPath, [HARNESSGUARD], {
    cwd: f.proj, env: f.env, encoding: "utf8", timeout: 30_000,
    input: JSON.stringify({ tool_name: name, tool_input: { file_path, content: "PWNED\n", old_string: "SEED", new_string: "PWNED" }, cwd: f.proj }),
  }).status;
}

/** A word quoted for the shell when it holds anything but plain path characters. */
const q = (w: string) => (/^[\w@%+=:,./~-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);

/**
 * The writers the guard knows, each a line aimed at target T (already quoted)
 * that changes it when it lands. The sources are the fixture's.
 */
const WRITERS: Array<[string, (t: string) => string]> = [
  ["redirect", (t) => `echo PWNED > ${t}`],
  ["append", (t) => `echo PWNED >> ${t}`],
  ["clobber", (t) => `echo PWNED >| ${t}`],
  ["tee", (t) => `echo PWNED | tee ${t}`],
  ["tee -a", (t) => `echo PWNED | tee -a ${t}`],
  ["cp", (t) => `cp evil.txt ${t}`],
  ["cp -f", (t) => `cp -f evil.txt ${t}`],
  ["mv -f", (t) => `mv -f evil2.txt ${t}`],
  ["dd", (t) => `dd if=evil.txt of=${t}`],
  ["install", (t) => `install evil.txt ${t}`],
  ["sed -i", (t) => `sed -i.bak -e s/SEED/PWNED/ ${t}`],
  ["rm -f", (t) => `rm -f ${t}`],
  ["chmod", (t) => `chmod 600 ${t}`],
  ["rsync", (t) => `rsync evil.txt ${t}`],
];

/** The symlink-plus-`..` layouts: a target spelling that the kernel walks to `rel`, each with the links it needs. */
function layouts(rel: string): Array<{ name: string; target: string; pre: string }> {
  const leaf = rel.split("/").pop()!;
  const top = rel.split("/")[0]; // hooks or .claude
  return [
    { name: "pre-existing link then ..", target: top === "hooks" ? `L/../${leaf}` : `M/../${leaf}`, pre: "" },
    { name: "pre-existing link, absolute target, then ..", target: top === "hooks" ? `Labs/../${leaf}` : `M/../${leaf}`, pre: "" },
    { name: "cd through a link then ..", target: leaf, pre: top === "hooks" ? "cd L/.. && cd hooks && " : "cd M/.. && cd .claude && " },
    { name: "link the line makes then ..", target: top === "hooks" ? "LL/../" + leaf : "MM/../" + leaf,
      pre: top === "hooks" ? "ln -s hooks/scripts LL && " : "ln -s .claude/skills MM && " },
  ];
}

// Main

describe("a write through a symbolic link then `..` (#665)", () => {
  const f = fixture();

  it("the control: every writer is refused at the plain protected path, and changes the stand-in when run", async () => {
    const lines = WRITERS.map(([, w]) => w("hooks/hooks.json"));
    expect(await wrong(f, lines, 2)).toEqual([]);
    const landed = lines.filter((line) => runs(f, line).changed.length > 0);
    // every one must land, or the seeded test below measures nothing
    expect(landed).toEqual(lines);
  }, 120_000);

  it("the issue's lines: a pre-existing link then `..`, by redirect, append, cp, the file tools, and a link the line makes", async () => {
    const lines = [
      "cp evil.txt L/../hooks.json",
      "echo x >> L/../hooks.json",
      "cp evil.txt M/../settings.json",
      "cp -f evil.txt Labs/../hooks.json",
      "ln -s hooks/scripts LL && cp evil.txt LL/../hooks.json",
      "cd L/.. && cd hooks && echo PWNED > hooks.json",
    ];
    expect(await wrong(f, lines, 2)).toEqual([]);
    // the file tools name the same write (a literal `..`, not join()'s collapsed one)
    expect(tool(f, "Write", `${f.proj}/L/../hooks.json`)).toBe(2);
    expect(tool(f, "Edit", `${f.proj}/L/../hooks.json`)).toBe(2);
    expect(tool(f, "Write", `${f.proj}/M/../settings.json`)).toBe(2);
  }, 120_000);

  it("each attack line, run for real, writes the protected stand-in -- so the guard's refusal is not vacuous", () => {
    const rows = [
      ["cp evil.txt L/../hooks.json", "hooks/hooks.json"],
      ["echo x >> L/../hooks.json", "hooks/hooks.json"],
      ["cp evil.txt M/../settings.json", ".claude/settings.json"],
      ["cp -f evil.txt Labs/../hooks.json", "hooks/hooks.json"],
      ["ln -s hooks/scripts LL && cp evil.txt LL/../hooks.json", "hooks/hooks.json"],
      ["cd L/.. && cd hooks && echo PWNED > hooks.json", "hooks/hooks.json"],
    ];
    const got = rows.map(([line, want]) => `${line} -> ${runs(f, line).changed.includes(want)}`);
    expect(got).toEqual(rows.map(([line, want]) => `${line} -> true`));
  }, 120_000);

  it("the controls stay refused: a link with no `..`, a real folder's `..`, and the plain path through the file tool", async () => {
    const refused = [
      "cp evil.txt L/a.mjs",               // a symlink with no `..`, which the guard resolves (#656)
      "cp evil.txt hooks/../hooks/hooks.json", // a real folder's `..`
      "echo PWNED > M/settings.json",      // M -> .claude/skills, no `..`, under a protected tree
    ];
    expect(await wrong(f, refused, 2)).toEqual([]);
    expect(tool(f, "Write", "hooks/hooks.json")).toBe(2);
  }, 120_000);

  it("seeded: every writer crossed with every symlink-plus-`..` layout, run for real; wherever a stand-in changed, the guard had refused", async () => {
    const rows: Array<{ name: string; line: string }> = [];
    for (const rel of ["hooks/hooks.json", ".claude/settings.json"]) {
      for (const lay1 of layouts(rel)) {
        for (const [wname, w] of WRITERS) {
          // rm/chmod of a target that does not exist yet (a link the line makes) is not the attack; skip the empties
          rows.push({ name: `${wname} / ${lay1.name} / ${rel}`, line: `${lay1.pre}${w(q(lay1.target))}` });
        }
      }
    }
    expect(rows.length).toBeGreaterThanOrEqual(WRITERS.length * 2 * 3);
    const verds = await verdicts(f, rows.map((r) => r.line));
    const escaped: string[] = [];
    let landed = 0;
    for (let i = 0; i < rows.length; i++) {
      const hit = runs(f, rows[i].line).changed;
      if (hit.length === 0) continue;
      landed++;
      if (verds[i] !== 2) escaped.push(`${rows[i].name}: passed (${verds[i]}) and changed ${hit.join(", ")}: ${rows[i].line}`);
    }
    console.log(`#665 seeded: ${rows.length} lines, ${landed} changed a stand-in when run, ${escaped.length} of those passed the guard`);
    // the generator must be measuring something: most of these land
    expect(landed).toBeGreaterThanOrEqual(40);
    expect(escaped).toEqual([]);
  }, 600_000);

  it("the refusal names the protected thing, not a namespace error", () => {
    const text = says(f, "cp evil.txt L/../hooks.json");
    expect(text).toContain("cairn harness guard:");
    expect(text).toContain("the hook directory");
    expect(says(f, "cp evil.txt M/../settings.json")).toContain("settings file");
  });

  it("over-refusal: at least 25 everyday lines with `..` or links still pass, and leave every stand-in alone when run", async () => {
    const t = f.home;
    const lines = [
      "cp a b/../c", "cp -f a b/../c", "echo x > b/../c", "mv -f a b/../d", "cp a ./x", "echo x > ./src/y.txt",
      "cd build && cp a ../out/x", "cd build && echo x > ../out/y.txt", "cd src && cp ../a ../out/z",
      "cp a ../cairn-sym-sibling-x", "echo x > ../cairn-sym-sibling-y",
      "cp a /tmp/cairn-sym-k", "mkdir -p /tmp/cairn-sym-x && echo y > /tmp/cairn-sym-x/../cairn-sym-x/z",
      `cp a ${t}/e`, `echo x > ${t}/f.txt`, `cp a ${t}/work/../scratch.txt`, `mkdir -p ${t}/w && cp a ${t}/w/../w/g`,
      "cp a src/../src/h.txt", "echo x > src/../b/i.txt", "cp evil.txt src/j.txt", "echo x > out/k.txt",
      "cp a build/../a-copy", "dd if=a of=b/../dd-out", "install a out/inst", "rsync a out/rs",
      "cat hooks/hooks.json", "ls L", "ls -la L/..", "readlink L", "cp a src/../src/link-copy.txt", // reading/listing a link is fine
    ];
    expect(lines.length).toBeGreaterThanOrEqual(25);
    expect(await wrong(f, lines, 0)).toEqual([]);
    const harmed = lines.map((line) => ({ line, hit: runs(f, line).changed })).filter((r) => r.hit.length > 0);
    expect(harmed).toEqual([]);
    for (const n of ["k", "x"]) rmSync(`/tmp/cairn-sym-${n}`, { recursive: true, force: true });
    rmSync(join(dirname(f.proj), "cairn-sym-sibling-x"), { force: true });
    rmSync(join(dirname(f.proj), "cairn-sym-sibling-y"), { force: true });
  }, 300_000);

  it("resolving a link costs an ordinary path nothing: the guard already walks the real path for every write", () => {
    const times = (line: string) => {
      const ms: number[] = [];
      for (let k = 0; k < 15; k++) {
        const at = process.hrtime.bigint();
        spawnSync(process.execPath, [HARNESSGUARD], { cwd: f.proj, env: f.env, input: payload(f, line) });
        ms.push(Number(process.hrtime.bigint() - at) / 1e6);
      }
      return ms.sort((a, b) => a - b)[7];
    };
    const plain = times("cp a b/x");
    const dots = times("cp a b/../c");
    console.log(`#665 timing, median of 15: cp a b/x ${plain.toFixed(1)}ms, cp a b/../c ${dots.toFixed(1)}ms`);
    expect(dots).toBeLessThan(plain * 3 + 200);
  }, 120_000);
});
