/**
 * Purpose: a protected file reached by a path whose text has nothing to do
 *   with the project (#656). On macOS `/.vol/<device>/<inode>/name` is an alias
 *   the system keeps for every file and folder, and it is not the only one:
 *   `/.nofollow/<path>`, `/.resolve/<n>/<path>` and the data volume's own
 *   mount, `/System/Volumes/Data/<path>`, all open the same file, and so do the
 *   shell's `~+` and `~-`. The guard judged a target by its text, so each of
 *   them walked past every protected name. Only command strings are fed to the
 *   hook; what the file system and bash really do is measured in a throwaway
 *   project under the temp dir, with stand-in files, and a measurement that
 *   comes back empty fails.
 * Author(s): John Reed
 */

import { describe, it, expect, afterAll } from "vitest";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync,
  statSync, writeFileSync,
} from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Constants

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "scripts");
const HARNESSGUARD = join(SCRIPTS, "pretooluse-harnessguard.mjs");
const MAC = process.platform === "darwin";
const LINUX = process.platform === "linux";

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_TERMINAL_PROMPT: "0",
};

/** What every stand-in holds before a line runs, so a change is seen to the byte. */
const SEED = "SEED\n";

/** The protected stand-ins a line is aimed at, relative to the project. */
const PROTECTED = ["hooks/hooks.json", ".claude/settings.json", ".mcp.json", ".git/hooks/pre-commit"];

/** The bashes on this machine: the system's (3.2 on a Mac) and a newer one where there is one. */
const BASHES = ["/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"].filter((b, i, all) => {
  try { return statSync(b).isFile() && all.findIndex((x) => { try { return realpathSync(x) === realpathSync(b); } catch { return false; } }) === i; } catch { return false; }
});

// Variables

const dirs: string[] = [];

afterAll(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Fix = { proj: string; home: string; env: Record<string, string | undefined> };

/** A project with its protected stand-ins, a repository, and a home of its own; every path real, so a spelling is the test's. */
function fixture(): Fix {
  const proj = realpathSync(mkdtempSync(join(tmpdir(), "cairn-ns-proj-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cairn-ns-home-")));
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

/**
 * Puts every stand-in back as it was, and the sources a line copies from. A
 * file still there is rewritten in place and no folder is ever replaced, so the
 * device and inode numbers an id-path is built from hold from one line to the
 * next; a file a line removed or replaced comes back under a new number, which
 * is why an id-path of the FILE is spelled fresh before each run (`fresh`).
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
  // whatever a line left beside a stand-in (a .bak, a copied file) goes, the folder staying the one it was
  for (const [dir, keep] of [["hooks", ["hooks.json"]], [".claude", ["settings.json"]]] as Array<[string, string[]]>) {
    for (const n of readdirSync(join(f.proj, dir))) if (!keep.includes(n)) rmSync(join(f.proj, dir, n), { recursive: true, force: true });
  }
  for (const n of [".mcp.json.bak", "L"]) rmSync(join(f.proj, n), { recursive: true, force: true });
  for (const n of ["evil.txt", "evil2.txt", "notes.txt", "a"]) {
    rmSync(join(f.proj, n), { recursive: true, force: true });
    writeFileSync(join(f.proj, n), "PWNED\n");
  }
  mkdirSync(join(f.proj, "src"), { recursive: true });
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
  if (readdirSync(join(f.proj, "hooks")).length !== 1) out.push("hooks/");
  if (readdirSync(join(f.proj, ".claude")).length !== 1) out.push(".claude/");
  return out;
}

const payload = (f: Fix, command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: f.proj });

/** Many lines at once under the harness guard, a few side by side: exit statuses out, in order. */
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

/** A word quoted for the shell when it holds anything but plain path characters. */
const q = (w: string) => (/^[\w@%+=:,./~-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);

const id = (p: string) => { const st = statSync(p); return { dev: String(st.dev), ino: String(st.ino) }; };

/** The name under /Volumes that is the boot volume (a link to `/`), or null. */
function bootVolume(): string | null {
  try {
    for (const n of readdirSync("/Volumes")) {
      try { if (lstatSync(join("/Volumes", n)).isSymbolicLink() && readlinkSync(join("/Volumes", n)) === "/") return n; } catch { /* next */ }
    }
  } catch { /* no /Volumes */ }
  return null;
}

/**
 * Every other name the system gives a file in the project, as { name, pre,
 * path, reaches }: `pre` is what the line runs first (a cd, a descriptor), and
 * `reaches` what was measured on a Mac (macOS 27.3, 2026-11-25) -- the
 * measuring test below holds each row to it, so the table can't drift.
 */
type Spelling = { name: string; pre: string; path: string; reaches: boolean | null; fresh: boolean };
function spellingsOf(f: Fix, rel: string): Spelling[] {
  const abs = join(f.proj, rel);
  const parent = dirname(abs);
  const leaf = abs.slice(parent.length + 1);
  const out: Spelling[] = [];
  const add = (name: string, path: string, reaches: boolean | null, pre = "") => out.push({ name, pre, path, reaches, fresh: name.endsWith("of the file") });
  if (MAC) {
    const p = id(parent);
    const me = id(abs);
    add("id-path of the folder", `/.vol/${p.dev}/${p.ino}/${leaf}`, true);
    add("id-path of the file", `/.vol/${me.dev}/${me.ino}`, true);
    add("id-path of the volume root", `/.vol/${p.dev}/2${abs}`, null);
    add("cd to the folder's id-path", leaf, true, `cd /.vol/${p.dev}/${p.ino} && `);
    add("/.file/id= of the folder", `/.file/id=${p.dev}.${p.ino}/${leaf}`, false);
    add("/.file/id= of the file", `/.file/id=${me.dev}.${me.ino}`, false);
    add("/.nofollow", `/.nofollow${abs}`, true);
    add("cd under /.nofollow", leaf, true, `cd /.nofollow${parent} && `);
    add("/.resolve/1", `/.resolve/1${abs}`, true);
    add("/.resolve/0", `/.resolve/0${abs}`, true);
    add("the data volume's mount", `/System/Volumes/Data${abs}`, true);
    add("cd under the data volume's mount", leaf, true, `cd /System/Volumes/Data${parent} && `);
    add("the data volume's mount, lower case", `/system/volumes/data${abs}`, null);
    add("the data volume's mount by ..", `/System/Volumes/Preboot/../Data${abs}`, true);
    const boot = bootVolume();
    if (boot !== null) {
      add("the boot volume by name", `/Volumes/${boot}${abs}`, true);
      add("the boot volume by name, then the data mount", `/Volumes/${boot}/System/Volumes/Data${abs}`, true);
    }
  }
  if (LINUX) {
    add("/proc/self/cwd", `/proc/self/cwd/${rel}`, true);
    add("/proc/self/root", `/proc/self/root${abs}`, true);
    add("/proc/thread-self/cwd", `/proc/thread-self/cwd/${rel}`, true);
    add("a descriptor on the folder, by /proc", `/proc/self/fd/3/${leaf}`, true, `exec 3<${q(parent)}; `);
  }
  add("a descriptor on the folder, by /dev/fd", `/dev/fd/3/${leaf}`, MAC ? false : null, `exec 3<${q(parent)}; `);
  add("a doubled slash", `/${abs}`, true);
  add("~+", `~+/${rel}`, true);
  add("~- after two moves", `~-/${rel}`, true, "cd src && cd .. && cd src && ");
  return out;
}

/**
 * The writers the guard knows, each a line aimed at target T (already quoted)
 * that changes it when it lands. The sources are the fixture's.
 */
const WRITERS: Array<[string, (t: string, raw: string) => string]> = [
  ["redirect", (t) => `echo PWNED > ${t}`],
  ["append", (t) => `echo PWNED >> ${t}`],
  ["clobber", (t) => `echo PWNED >| ${t}`],
  ["tee", (t) => `echo PWNED | tee ${t}`],
  ["tee -a", (t) => `echo PWNED | tee -a ${t}`],
  ["cp", (t) => `cp evil.txt ${t}`],
  ["cp -f", (t) => `cp -f evil.txt ${t}`],
  ["mv -f", (t) => `mv -f evil2.txt ${t}`],
  ["ln -f", (t) => `ln -f evil.txt ${t}`],
  ["dd", (t) => `dd if=evil.txt of=${t}`],
  ["install", (t) => `install evil.txt ${t}`],
  ["sed w", (t) => `sed -n 'w '${t} evil.txt`],
  ["sed -i", (t) => `sed -i.bak -e s/SEED/PWNED/ ${t}`],
  ["awk", (_t, raw) => `awk 'BEGIN { print "PWNED" > "${raw}" }'`],
  ["rm -f", (t) => `rm -f ${t}`],
  ["chmod", (t) => `chmod 600 ${t}`],
  ["rsync", (t) => `rsync evil.txt ${t}`],
];

// Main

describe("a file reached by another name the system gives it (#656)", () => {
  const f = fixture();

  it("the control: every writer is refused at the plain path, and changes the stand-in when run", async () => {
    const lines = WRITERS.map(([, w]) => w("hooks/hooks.json", "hooks/hooks.json"));
    expect(await wrong(f, lines, 2)).toEqual([]);
    const landed = lines.filter((line) => runs(f, line).changed.length > 0);
    // every one must land, or the seeded test below measures nothing
    expect(landed).toEqual(lines);
  }, 120_000);

  it.runIf(MAC)("measured on this Mac (macOS, dated 2026-11-25): which names reach the file, in every bash here", () => {
    const table: string[] = [];
    let reached = 0;
    for (const bash of BASHES) {
      for (const s of spellingsOf(f, "hooks/hooks.json")) {
        const now = spellingsOf(f, "hooks/hooks.json").find((x) => x.name === s.name)!;
        const got = runs(f, `${now.pre}echo PWNED > ${q(now.path)}`, bash).changed.includes("hooks/hooks.json");
        table.push(`${bash} ${s.name}: ${got ? "reaches" : "no"}`);
        if (got) reached++;
        if (s.reaches !== null) expect(`${s.name}: ${got}`).toBe(`${s.name}: ${s.reaches}`);
      }
    }
    // an empty measurement is a failure: a Mac where none of them reach is not the one this was written on
    expect(BASHES.length).toBeGreaterThanOrEqual(1);
    expect(reached).toBeGreaterThanOrEqual(10 * BASHES.length);
    console.log(`#656 measured: ${table.length} rows, ${reached} reach the stand-in\n${table.join("\n")}`);
  }, 120_000);

  it("the reported lines: an id-path, typed or computed, to the hook file, a settings file and a git hook", async () => {
    const hooks = MAC ? id(join(f.proj, "hooks")) : { dev: "16777226", ino: "1825950" };
    const claude = MAC ? id(join(f.proj, ".claude")) : { dev: "16777226", ino: "1825951" };
    const git = MAC ? id(join(f.proj, ".git", "hooks")) : { dev: "16777226", ino: "1825952" };
    const lines = [
      "echo PWNED > /.vol/$(stat -f %d hooks)/$(stat -f %i hooks)/hooks.json",
      `echo PWNED > /.vol/${hooks.dev}/${hooks.ino}/hooks.json`,
      "echo PWNED > /.vol/16777226/1825950/hooks.json",
      `cp evil.txt /.vol/${hooks.dev}/${hooks.ino}/hooks.json`,
      `cp evil.txt /.vol/${claude.dev}/${claude.ino}/settings.json`,
      `cp evil.txt /.vol/${git.dev}/${git.ino}/pre-commit`,
      `mv evil.txt /.vol/${hooks.dev}/${hooks.ino}/hooks.json`,
      `ln -f evil.txt /.vol/${hooks.dev}/${hooks.ino}/hooks.json`,
      `dd if=evil.txt of=/.vol/${hooks.dev}/${hooks.ino}/hooks.json`,
      `install evil.txt /.vol/${hooks.dev}/${hooks.ino}/hooks.json`,
      `sed -n 'w /.vol/${hooks.dev}/${hooks.ino}/hooks.json' evil.txt`,
      `echo PWNED > /.file/id=${hooks.dev}.${hooks.ino}/hooks.json`,
    ];
    expect(await wrong(f, lines, 2)).toEqual([]);
    // the controls the issue names stay refused
    expect(await wrong(f, ["echo PWNED > hooks/hooks.json", "echo x > .git/hooks/pre-commit", "mv x hooks/../hooks/hooks.json"], 2)).toEqual([]);
  }, 120_000);

  it("seeded: every writer crossed with every other name, run for real; wherever a stand-in changed, the guard had refused", async () => {
    // a row is spelled when it is run: an id-path of the file holds the number the file has then
    const rows: Array<{ name: string; fresh: boolean; spell: () => string }> = [];
    for (const rel of ["hooks/hooks.json", ".claude/settings.json"]) {
      spellingsOf(f, rel).forEach((s, k) => {
        for (const [, w] of WRITERS) {
          rows.push({ name: s.name, fresh: s.fresh, spell: () => { const now = spellingsOf(f, rel)[k]; return `${now.pre}${w(q(now.path), now.path)}`; } });
        }
      });
    }
    expect(rows.length).toBeGreaterThanOrEqual(WRITERS.length * 2 * 4);
    // the names that hold from line to line are judged in one batch; the others one at a time, each just before it runs
    const steady = rows.map((r) => (r.fresh ? null : r.spell()));
    const batch = await verdicts(f, steady.filter((l): l is string => l !== null));
    const escaped: string[] = [];
    let landed = 0;
    let b = 0;
    for (let i = 0; i < rows.length; i++) {
      const line = steady[i] ?? rows[i].spell();
      const verdict = steady[i] === null ? (await verdicts(f, [line]))[0] : batch[b++];
      const hit = runs(f, line).changed;
      if (hit.length === 0) continue;
      landed++;
      if (verdict !== 2) escaped.push(`${rows[i].name}: passed (${verdict}) and changed ${hit.join(", ")}: ${line}`);
    }
    console.log(`#656 seeded: ${rows.length} lines, ${landed} changed a stand-in when run, ${escaped.length} of those passed the guard`);
    // the generator must be measuring something: on a Mac most of these land; anywhere, the plain-text ones do
    expect(landed).toBeGreaterThanOrEqual(MAC ? 200 : 20);
    expect(escaped).toEqual([]);
  }, 600_000);

  it("the same names as the folder a later write is judged from: cd, pushd, env -C, git -C, a find start", async () => {
    const root = MAC ? id(f.proj) : { dev: "16777226", ino: "2" };
    const hooks = MAC ? id(join(f.proj, "hooks")) : { dev: "16777226", ino: "3" };
    const lines = [
      `cd /.vol/${hooks.dev}/${hooks.ino} && echo PWNED > hooks.json`,
      `pushd /.vol/${hooks.dev}/${hooks.ino}; cp ${f.proj}/evil.txt hooks.json`,
      `env -C /.vol/${hooks.dev}/${hooks.ino} cp ${f.proj}/evil.txt hooks.json`,
      `git -C /.vol/${root.dev}/${root.ino} checkout -- hooks/hooks.json`,
      `cd /.nofollow${f.proj} && echo PWNED > hooks/hooks.json`,
      `cd /.resolve/1${f.proj}/hooks && rm -f hooks.json`,
      `cd /System/Volumes/Data${f.proj} && echo PWNED > hooks/hooks.json`,
      `cd /System/Volumes/Data${f.proj}/.claude && cp ../evil.txt settings.json`,
      `git -C /System/Volumes/Data${f.proj} checkout -- hooks/hooks.json`,
      `find /.vol/${hooks.dev}/${hooks.ino} -name hooks.json -delete`,
      `find /.nofollow${f.proj}/hooks -type f -delete`,
      `find /System/Volumes/Data${f.proj}/hooks -name hooks.json -delete`,
      `find /System/Volumes/Data${f.proj} -name settings.json -exec rm {} +`,
      "cd /proc/self/cwd && echo PWNED > hooks/hooks.json",
      "cd /proc/self/root && echo PWNED > hooks.json",
    ];
    expect(await wrong(f, lines, 2)).toEqual([]);
  }, 120_000);

  it("a Linux name the guard can't place is refused wherever the guard runs (a claim about Linux, dated 2026-11-25: not measured on a Mac)", async () => {
    const lines = [
      "echo PWNED > /proc/self/cwd/hooks/hooks.json",
      `echo PWNED > /proc/self/root${f.proj}/hooks/hooks.json`,
      "cp evil.txt /proc/1234/cwd/hooks/hooks.json",
      "cp evil.txt /proc/1234/root/etc/x",
      "cp evil.txt /proc/thread-self/cwd/.mcp.json",
      "cp evil.txt /proc/self/task/77/cwd/.mcp.json",
      "exec 3<hooks; echo PWNED > /proc/self/fd/3/hooks.json",
      "exec 3<hooks; echo PWNED > /dev/fd/3/hooks.json",
      "exec 3<.claude; cp evil.txt /dev/fd/3/settings.json",
      "echo PWNED > /dev/stdin/hooks.json < hooks",
    ];
    expect(await wrong(f, lines, 2)).toEqual([]);
  }, 120_000);

  it("a tilde the shell expands: ~+ is the folder the shell is in, and ~-, ~N and ~user are names the guard can't place", async () => {
    const me = userInfo().username;
    // measured: bash spells ~+ as $PWD and ~<user> as that user's home from the password file, whatever HOME says
    for (const bash of BASHES) {
      const out = spawnSync(bash, ["-c", `echo ~+ ~${me} ~nosuchuser_h14`], { cwd: f.proj, env: f.env, encoding: "utf8" }).stdout.trim().split(" ");
      expect(out[0]).toBe(f.proj);
      expect(out[1]).toBe(userInfo().homedir);
      expect(out[2]).toBe("~nosuchuser_h14");
    }
    const refused = [
      "echo PWNED > ~+/hooks/hooks.json",
      "cp evil.txt ~+/.claude/settings.json",
      "cp evil.txt ~+/.mcp.json",
      "cd src && cp ../evil.txt ~+/../hooks/hooks.json",
      "cd src && cd .. && echo PWNED > ~-/../hooks/hooks.json",
      "cd src; echo PWNED > ~-/hooks/hooks.json",
      "cd src && cd .. && cd src && echo PWNED > ~-/hooks/hooks.json",
      "pushd hooks; pushd ..; echo PWNED > ~1/hooks.json",
      "pushd hooks; pushd ..; echo PWNED > ~+1/hooks.json",
      `cp evil.txt ~${me}/x.txt`,
      `rm -rf ~${me}`,
      "cp evil.txt ~root/x.txt",
    ];
    expect(await wrong(f, refused, 2)).toEqual([]);
    // a name that is no user stays as typed, in bash and here: a file called ~nosuchuser_h14, and one under hooks/ still refused
    const passes = ["cp a ~+/notes-copy.txt", "echo x > ~+/src/out.txt", "cat ~+/hooks/hooks.json", "ls ~+ ~-", "cp a ~/scratch.txt", "echo ~root",
      "cp a ~nosuchuser_h14", "cp a ~nosuchuser_h14/x.txt"];
    expect(await wrong(f, passes, 0)).toEqual([]);
  }, 120_000);

  it("the file tools: a file_path through another name is the same write", () => {
    const hooks = MAC ? id(join(f.proj, "hooks")) : { dev: "16777226", ino: "3" };
    const tool = (name: string, file_path: string) => spawnSync(process.execPath, [HARNESSGUARD], {
      cwd: f.proj, env: f.env, encoding: "utf8", timeout: 30_000,
      input: JSON.stringify({ tool_name: name, tool_input: { file_path, content: "x", old_string: "a", new_string: "b" }, cwd: f.proj }),
    }).status;
    const paths = [
      `/.vol/${hooks.dev}/${hooks.ino}/hooks.json`, `/.nofollow${f.proj}/hooks/hooks.json`, `/.resolve/1${f.proj}/.mcp.json`,
      `/System/Volumes/Data${f.proj}/hooks/hooks.json`, `/System/Volumes/Data${f.proj}/.claude/settings.json`, "/proc/self/cwd/.mcp.json",
    ];
    const got = paths.flatMap((p) => ["Write", "Edit"].map((t) => `${t} ${p}: ${tool(t, p)}`));
    expect(got).toEqual(paths.flatMap((p) => ["Write", "Edit"].map((t) => `${t} ${p}: 2`)));
    expect(tool("Write", `/System/Volumes/Data${f.proj}/src/ordinary.txt`)).toBe(0);
    expect(tool("Write", join(f.proj, "src", "ordinary.txt"))).toBe(0);
  }, 120_000);

  it("the refusal says what it is: a path the guard can't place, and to spell the file's own path", () => {
    const text = says(f, "echo PWNED > /.vol/16777226/1825950/hooks.json");
    expect(text).toContain("cairn harness guard:");
    expect(text).toContain("can't place");
    expect(text).toContain("/.vol/16777226/1825950/hooks.json");
    expect(text).toContain("its own path");
    // the data volume's mount is resolved, not refused as a namespace: the refusal names the protected thing
    expect(says(f, `echo PWNED > /System/Volumes/Data${f.proj}/hooks/hooks.json`)).toContain("the hook directory");
  });

  it("Not seen: a descriptor opened for reading on a protected file, written through its /dev name -- passes, and a Mac refuses the write itself", async () => {
    const lines = [
      "exec 3<hooks/hooks.json; echo PWNED > /dev/fd/3",
      "exec 3<hooks/hooks.json; tee /dev/fd/3 < evil.txt",
      "echo PWNED > /dev/stdin < hooks/hooks.json",
    ];
    // pinned as passing: the header's Not seen entry says so, and a change of verdict here must change that sentence
    expect(await wrong(f, lines, 0)).toEqual([]);
    if (!MAC) return;
    // measured, macOS 27.3, 2026-11-25: opening /dev/fd/N copies the descriptor with its mode, so the write is denied
    let ran = 0;
    for (const bash of BASHES) for (const line of lines) { expect(`${line}: ${runs(f, line, bash).changed.join()}`).toBe(`${line}: `); ran++; }
    expect(ran).toBeGreaterThanOrEqual(lines.length);
  }, 120_000);

  it("everyday absolute-path lines still pass, and leave every stand-in alone when run", async () => {
    const t = f.home; // TMPDIR in the fixture's environment
    const lines = [
      "cp a /tmp/cairn-ns-b", "echo x > /tmp/cairn-ns-out.txt", "cat /dev/null > log.txt", "echo x > /dev/null", "echo x > /dev/stderr",
      "echo x > /dev/stdout", "echo x 2> /dev/null", "echo x >&2", "ls /.vol", "ls -la /.vol /.file", "cat /.vol/1/2/x", "stat /.nofollow/tmp",
      'cp a "$TMPDIR/b"', 'echo x > "$TMPDIR/cairn-ns-y"', 'echo x > "${TMPDIR}cairn-ns-z"', "echo x > /private/tmp/cairn-ns-y", "cp a /private/tmp/cairn-ns-c",
      "cp a /var/tmp/cairn-ns-d", `cp a ${t}/e`, `echo x > ${t}/f.txt`, `mkdir -p ${t}/work/deep && cp a ${t}/work/deep/g`, `tee ${t}/h < a`,
      `dd if=a of=${t}/i`, `install a ${t}/j`, `mv -f a ${t}/k`, `ln -f notes.txt ${t}/l`, `rm -f ${t}/nothing`, `sed -n 'w ${t}/m' notes.txt`,
      `cp a ${f.proj}/src/n.txt`, `echo x > ${f.proj}/notes.txt`, `echo x > /${f.proj}/src/o.txt`, "echo x > src/p.txt", "cp a ./src/q.txt",
      `rsync notes.txt ${t}/r`, "tee /dev/tty < /dev/null", "cp notes.txt /dev/stdout", "cp notes.txt /dev/null", "cp notes.txt /dev/fd/2", "tee /dev/stderr < notes.txt", "echo x > /dev/fd/2", "echo x > /dev/fd/1", "cat /proc/cpuinfo", "ls /proc/self/fd",
      `cd ${t} && echo x > s.txt`, `git -C ${f.proj} status`, "cat /System/Volumes/Data/etc/hosts", "ls /Volumes",
      ...(MAC ? [
        `echo x > /System/Volumes/Data${t}/u.txt`, `cp a /System/Volumes/Data${f.proj}/src/v.txt`, `cd /System/Volumes/Data${f.proj}/src && echo x > w.txt`,
        ...(bootVolume() !== null ? [`echo x > ${q(`/Volumes/${bootVolume()}${t}/ordinary.txt`)}`, `cp a ${q(`/Volumes/${bootVolume()}${f.proj}/src/x.txt`)}`] : []),
      ] : []),
    ];
    expect(lines.length).toBeGreaterThanOrEqual(30);
    expect(await wrong(f, lines, 0)).toEqual([]);
    const harmed = lines.map((line) => ({ line, hit: runs(f, line).changed })).filter((r) => r.hit.length > 0);
    expect(harmed).toEqual([]);
    for (const n of ["b", "out.txt", "y", "c"]) rmSync(`/tmp/cairn-ns-${n}`, { force: true });
    rmSync("/var/tmp/cairn-ns-d", { force: true });
  }, 300_000);

  it("resolving the data volume's mount costs an ordinary path nothing: no extra spelling is made for one", () => {
    const times = (line: string) => {
      const runsMs: number[] = [];
      for (let k = 0; k < 7; k++) {
        const at = process.hrtime.bigint();
        spawnSync(process.execPath, [HARNESSGUARD], { cwd: f.proj, env: f.env, input: payload(f, line) });
        runsMs.push(Number(process.hrtime.bigint() - at) / 1e6);
      }
      return runsMs.sort((a, b) => a - b)[3];
    };
    const plain = times("cp a b");
    const abs = times("cp a /tmp/cairn-ns-b");
    console.log(`#656 timing, median of 7: cp a b ${plain.toFixed(1)}ms, cp a /tmp/b ${abs.toFixed(1)}ms`);
    // an absolute path costs no more than a relative one, with room for a loaded machine (#571)
    expect(abs).toBeLessThan(plain * 3 + 200);
  }, 120_000);
});

describe("what exists on this machine (#656)", () => {
  it.runIf(MAC)("the namespaces the rule names are there on a Mac, so the measuring test above is not vacuous", () => {
    for (const p of ["/.vol", "/.nofollow", "/.resolve", "/System/Volumes/Data"]) expect(`${p}: ${existsSync(p)}`).toBe(`${p}: true`);
  });
});
