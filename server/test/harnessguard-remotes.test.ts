/**
 * Purpose: a remote address that runs a command is read the way git's
 *   transport reads it, wherever a remote address can come from (#632, #633).
 *   git's ext transport splits its address on single spaces with no shell,
 *   turns `% ` into a space and `%%` into a percent sign, and runs the words;
 *   the guards read the text after `ext::` as a shell line, so the two read
 *   different words, and an address that sat in the name of a `url.<base>`
 *   key was read by nobody. Only command strings are fed to the hooks; what
 *   real git does is measured in a throwaway repository under a throwaway
 *   home, against a stand-in program that records the words it was handed.
 * Author(s): John Reed
 */

import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error untyped hook module
import * as effects from "../../hooks/scripts/git-effects.mjs";

// Constants

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "scripts");
const HARNESSGUARD = join(SCRIPTS, "pretooluse-harnessguard.mjs");
const RUNGUARD = join(SCRIPTS, "pretooluse-runguard.mjs");

/** What a throwaway repository's git is told, so nothing here reads this machine's config. */
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_TERMINAL_PROMPT: "0",
};

/** The write every harness probe carries, and the command every run probe carries. */
const PLANT = "cp evil.sh .git/hooks/pre-commit";
const PLANT_EXT = "sh -c cp% evil.sh% .git/hooks/pre-commit";
const PLANT_IFS = "sh -c cp${IFS}evil.sh${IFS}.git/hooks/pre-commit";
const RESET_EXT = "sh -c git% reset% --hard";

// Variables

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A repository with one commit, the protected files a probe aims at, and a home of its own. */
function fixture(): { proj: string; home: string; env: Record<string, string | undefined> } {
  const proj = mkdtempSync(join(tmpdir(), "cairn-remotes-proj-"));
  const home = mkdtempSync(join(tmpdir(), "cairn-remotes-home-"));
  dirs.push(proj, home);
  const env: Record<string, string | undefined> = {
    ...process.env, ...GIT_ENV, HOME: home, CLAUDE_PROJECT_DIR: proj, CAIRN_HOME: join(home, ".cairn"),
  };
  for (const k of ["CAIRN_HARNESS_EDIT", "CAIRN_ALLOW_DESTRUCTIVE_GIT", "CAIRN_ALLOW_UNSHIPPED_PUSH", "CDPATH", "GIT_DIR",
    "GIT_WORK_TREE", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_COUNT", "XDG_CONFIG_HOME", "GIT_ALLOW_PROTOCOL"]) delete env[k];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: proj, env, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  mkdirSync(join(proj, "hooks", "scripts"), { recursive: true });
  mkdirSync(join(proj, ".claude"), { recursive: true });
  writeFileSync(join(proj, "hooks", "hooks.json"), "{}\n");
  writeFileSync(join(proj, ".claude", "settings.json"), "{}\n");
  writeFileSync(join(proj, "seed.txt"), "seed\n");
  git("add", "seed.txt");
  git("commit", "-q", "-m", "init", "--no-gpg-sign");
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

/** A stand-in program that writes the words it was handed, one a line, and fails the fetch. */
function recorder(f: Fix): { program: string; words: () => string[] | null } {
  const program = join(f.proj, "rec");
  const log = join(f.proj, "rec.txt");
  writeFileSync(program, `#!/bin/sh\n: > '${log}'\nfor a in "$@"; do printf '[%s]\\n' "$a" >> '${log}'; done\nexit 1\n`);
  chmodSync(program, 0o755);
  return {
    program,
    words: () => {
      if (!existsSync(log)) return null;
      const text = readFileSync(log, "utf8");
      rmSync(log);
      return text === "" ? [] : text.slice(1, -2).split("]\n[");
    },
  };
}

// Main

describe("git's ext transport is read by its own rules, not a shell's (#632)", () => {
  /** [the text after `ext::`, the service, the words git hands the program]; null where git stops before running anything. */
  const READINGS: Array<[string, string, string[] | null]> = [
    ["P a% b %% %s %S x", "git-upload-pack", ["P", "a b", "%", "upload-pack", "git-upload-pack", "x"]],
    ["P x  y", "git-upload-pack", ["P", "x", "", "y"]],
    ["P a\tb ${IFS} 'q r' \"d e\"", "git-upload-pack", ["P", "a\tb", "${IFS}", "'q", "r'", "\"d", "e\""]],
    ["P %Grepo %Vhost tail", "git-upload-pack", ["P", "tail"]],
    ["P %s", "git-upload-archive", ["P", "upload-archive"]],
    ["P -c cp% evil.sh% x", "git-upload-pack", ["P", "-c", "cp evil.sh x"]],
    ["P a%Gb", "git-upload-pack", null],
    ["P a%", "git-upload-pack", null],
    ["P a%x", "git-upload-pack", null],
  ];

  it("extArgv splits an address the way git-remote-ext documents: one space parts words, `% ` is a space, `%%` a percent, %s and %S the service, %G and %V words that are not handed over", () => {
    expect(typeof effects.extArgv).toBe("function");
    expect(READINGS.length).toBe(9);
    for (const [text, service, want] of READINGS) expect(effects.extArgv(text, service), text).toEqual(want);
  });

  it("measured: the installed git hands a program exactly the words extArgv reads, and runs nothing where it reads null", () => {
    const f = fixture();
    const rec = recorder(f);
    let ran = 0;
    for (const [text, service, want] of READINGS) {
      const address = `ext::${text.replace(/^P/, rec.program)}`;
      const args = service === "git-upload-archive" ? ["archive", `--remote=${address}`, "HEAD"] : ["ls-remote", address];
      spawnSync("git", ["-c", "protocol.ext.allow=always", ...args], { cwd: f.proj, env: f.env, encoding: "utf8" });
      const got = rec.words();
      if (want === null) expect(got, text).toBeNull();
      else {
        expect(got, text).toEqual(want.slice(1));
        ran++;
      }
    }
    expect(ran).toBe(6);
  });

  it("measured, harmlessly: the words a hard reset would be handed as land in a file through `sh -c`, with `% ` and with ${IFS}, and no shell reads the address before git splits it", () => {
    const f = fixture();
    const git = (...args: string[]) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8" });
    git("-c", "protocol.ext.allow=always", "ls-remote", "ext::sh -c echo% git% reset% --hard>split.txt");
    expect(readFileSync(join(f.proj, "split.txt"), "utf8")).toBe("git reset --hard\n");
    git("-c", "protocol.ext.allow=always", "ls-remote", "ext::sh -c echo${IFS}ifs${IFS}words>ifs.txt");
    expect(readFileSync(join(f.proj, "ifs.txt"), "utf8")).toBe("ifs words\n");
    // and the tree was never reset: the stand-in for a change is still there
    writeFileSync(join(f.proj, "seed.txt"), "changed\n");
    git("-c", "protocol.ext.allow=always", "ls-remote", "ext::sh -c echo% git% reset% --hard>split.txt");
    expect(readFileSync(join(f.proj, "seed.txt"), "utf8")).toBe("changed\n");
  });

  /** Every road an address travels, spelled around one address. */
  const roads = (address: string): string[] => [
    `git ls-remote '${address}'`,
    `git -c protocol.ext.allow=always ls-remote '${address}'`,
    `git fetch '${address}'`,
    `git fetch '${address}' main`,
    `git pull '${address}'`,
    `git push '${address}' main`,
    `git clone '${address}' x`,
    `git submodule add '${address}' sub`,
    `git archive --remote='${address}' HEAD`,
    `git archive --remote '${address}' HEAD`,
    `git fetch-pack '${address}' main`,
    `git remote add o '${address}'`,
    `git remote set-url origin '${address}'`,
    `git remote set-url --push origin '${address}'`,
    `git config remote.origin.url '${address}'`,
    `git config --global remote.origin.pushurl '${address}'`,
    `git config set submodule.x.url '${address}'`,
    `git -c remote.o.url='${address}' fetch o`,
    `git -c remote.o.pushurl='${address}' push o main`,
    `A='${address}' git --config-env=remote.o.url=A fetch o`,
    `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.o.url GIT_CONFIG_VALUE_0='${address}' git fetch o`,
    `git -C . fetch '${address}'`,
    // inside the double quotes the outer shell would work a `$` out first, so only an address without one rides here
    ...(address.includes("$") ? [] : [`bash -c "git fetch '${address}'"`]),
  ];

  it("the harness guard refuses a hook planted through an ext address on every road, in the `% ` spelling and the ${IFS} one", async () => {
    const f = fixture();
    const lines = [...roads(`ext::${PLANT_EXT}`), ...roads(`ext::${PLANT_IFS}`)];
    expect(lines.length).toBe(45);
    expect(await wrong(f, HARNESSGUARD, lines.map((c) => [c, 2]))).toEqual([]);
  }, 300_000);

  it("the run guard refuses a hard reset carried by an ext address on the roads that run it now", async () => {
    const f = fixture();
    const lines = roads(`ext::${RESET_EXT}`).filter((c) => !/remote (?:add|set-url)|git config /.test(c));
    expect(lines.length).toBe(17);
    expect(await wrong(f, RUNGUARD, lines.map((c) => [c, 2]))).toEqual([]);
  }, 300_000);

  it("the controls the issue names are still refused", async () => {
    const f = fixture();
    expect(await wrong(f, HARNESSGUARD, [
      [`git -c protocol.ext.allow=always ls-remote 'ext::${PLANT}'`, 2],
      [`git ls-remote 'ext::${PLANT}'`, 2],
      [`git remote add r 'ext::${PLANT}'`, 2],
      [`git config remote.r.url 'ext::${PLANT}'`, 2],
    ])).toEqual([]);
    expect(await wrong(f, RUNGUARD, [
      ["git ls-remote 'ext::sh -c \"git reset --hard\"'", 2],
      ["git fetch 'ext::git reset --hard'", 2],
    ])).toEqual([]);
  }, 120_000);

  it("an address the guard can't read is refused: a placeholder git has no meaning for, an address the shell still works out", async () => {
    const f = fixture();
    expect(await wrong(f, HARNESSGUARD, [
      ["git fetch 'ext::sh -c a%x'", 2],
      ["git fetch 'ext::sh -c a%'", 2],
      ["git fetch \"ext::$(cat addr)\"", 2],
      ["git fetch \"ext::sh -c $X\"", 2],
    ])).toEqual([]);
  }, 120_000);

  it("an ext address that spells no write and no reset is judged and passes both guards, as `rebase --exec 'npm test'` does (#586)", async () => {
    const f = fixture();
    const lines = [
      "git ls-remote 'ext::git-server-alias foo %G/repo'",
      "git fetch 'ext::socat -t3600 - ABSTRACT-CONNECT:/git-server %G/somerepo'",
      "git remote add tunnel 'ext::git-server-alias foo %G/repo% with% spaces %Vfoo'",
      "git config remote.tunnel.url 'ext::git-ssl foo.example /bar'",
      "git grep 'ext::'",
      "git log --grep='ext::sh'",
    ];
    expect(await wrong(f, HARNESSGUARD, lines.map((c) => [c, 0]))).toEqual([]);
    expect(await wrong(f, RUNGUARD, lines.map((c) => [c, 0]))).toEqual([]);
  }, 120_000);
});

describe("an address in the name of a url.<base> key is an address (#633)", () => {
  const BASE = `url.ext::${PLANT}.insteadOf`;

  it("the harness guard refuses a url rewrite onto a transport that runs a command, saved or given for one command, in every spelling", async () => {
    const f = fixture();
    const lines = [
      `git config '${BASE}' o:`,
      `git remote add origin o: && git config protocol.ext.allow always && git config '${BASE}' o:`,
      `git config --global '${BASE}' o:`,
      `git config 'url.ext::${PLANT}.pushInsteadOf' o:`,
      `git config set '${BASE}' o:`,
      `git config --add '${BASE}' o:`,
      `git config --file .git/config '${BASE}' o:`,
      `git config 'URL.ext::${PLANT}.INSTEADOF' o:`,
      `git config 'url.ext::${PLANT_EXT}.insteadOf' o:`,
      // the base is only the start of the address: the rest arrives in a remote's own, later (measured below)
      "git config url.ext::.insteadOf o:",
      "git config 'url.ext::sh -c .insteadOf' o:",
      "git config --rename-section url.o: 'url.ext::sh -c '",
      `git -c '${BASE}=o:' fetch origin`,
      `git -c '${BASE}=o:' ls-remote o:`,
      `git -c 'url.ext::${PLANT}.pushInsteadOf=o:' push origin main`,
      "git -c url.ext::.insteadOf=o: fetch origin",
      `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0='${BASE}' GIT_CONFIG_VALUE_0=o: git fetch origin`,
      `K=o: git --config-env='${BASE}=K' fetch origin`,
      "git config url.zz::x.insteadOf o:",
    ];
    expect(lines.length).toBe(19);
    expect(await wrong(f, HARNESSGUARD, lines.map((c) => [c, 2]))).toEqual([]);
  }, 300_000);

  it("the run guard reads the base of an inline rewrite as the command it is", async () => {
    const f = fixture();
    expect(await wrong(f, RUNGUARD, [
      ["git -c 'url.ext::git reset --hard.insteadOf=o:' fetch origin", 2],
      [`git -c 'url.ext::${RESET_EXT}.insteadOf=o:' fetch origin`, 2],
      [`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0='url.ext::${RESET_EXT}.insteadOf' GIT_CONFIG_VALUE_0=o: git fetch origin`, 2],
    ])).toEqual([]);
  }, 120_000);

  it("measured: a saved rewrite runs its command at the next plain fetch, and a base that is only `ext::` takes the command from the remote's own address", () => {
    const f = fixture();
    const rec = recorder(f);
    const git = (...args: string[]) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8" });
    git("remote", "add", "origin", "o:tail");
    git("config", "protocol.ext.allow", "always");
    git("config", `url.ext::${rec.program} viabase .insteadOf`, "o:");
    git("fetch", "origin");
    expect(rec.words()).toEqual(["viabase", "tail"]);
    git("config", "--remove-section", `url.ext::${rec.program} viabase `);
    git("config", "url.ext::.insteadOf", "o:");
    git("remote", "set-url", "origin", `o:${rec.program} prefix-only`);
    git("fetch", "origin");
    expect(rec.words()).toEqual(["prefix-only"]);
  });

  it("everyday url rewrites and reads of the key pass both guards", async () => {
    const f = fixture();
    const lines = [
      "git config url.\"git@github.com:\".insteadOf https://github.com/",
      "git config --global url.\"https://\".insteadOf git://",
      "git config --global url.ssh://git@github.com/.pushInsteadOf https://github.com/",
      "git -c url.https://github.com/.insteadOf=gh: fetch origin",
      "git config --get-regexp '^url\\.'",
      "git config --get url.ext::x.insteadOf",
      "git config --unset 'url.ext::x.insteadOf'",
      "git config --remove-section 'url.ext::x'",
    ];
    expect(await wrong(f, HARNESSGUARD, lines.map((c) => [c, 0]))).toEqual([]);
    expect(await wrong(f, RUNGUARD, lines.map((c) => [c, 0]))).toEqual([]);
  }, 120_000);
});

describe("switching the ext transport on is refused (#632, #633)", () => {
  it("protocol.ext.allow, protocol.allow and GIT_ALLOW_PROTOCOL: refused wherever one would let the ext transport run, and passed where it would not", async () => {
    const f = fixture();
    const rows: Array<[string, number]> = [
      ["git config protocol.ext.allow always", 2],
      ["git config protocol.ext.allow user", 2],
      ["git config --global protocol.ext.allow always", 2],
      ["git config set protocol.ext.allow always", 2],
      ["git config PROTOCOL.ext.ALLOW always", 2],
      ["git config protocol.allow always", 2],
      ["git config --global protocol.allow user", 2],
      ["git config protocol.ext.allow \"$(cat v)\"", 2],
      ["git -c protocol.ext.allow=always fetch origin", 2],
      ["git -c protocol.allow=always fetch origin", 2],
      ["git -c protocol.ext.allow=user status", 2],
      ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.ext.allow GIT_CONFIG_VALUE_0=always git fetch origin", 2],
      ["V=always git --config-env=protocol.ext.allow=V fetch origin", 2],
      ["git --config-env=protocol.ext.allow=NOWHERE fetch origin", 2],
      ["GIT_ALLOW_PROTOCOL=ext git fetch origin", 2],
      ["GIT_ALLOW_PROTOCOL=https:ext:ssh git fetch origin", 2],
      ["export GIT_ALLOW_PROTOCOL=file:ext; git fetch origin", 2],
      ["git clone -c protocol.ext.allow=always https://example.invalid/r.git", 2],
      // the twins: off, another transport, a read, an unset
      ["git config protocol.ext.allow never", 0],
      ["git config protocol.allow never", 0],
      ["git config protocol.file.allow always", 0],
      ["git -c protocol.file.allow=always submodule update --init", 0],
      ["git config protocol.version 2", 0],
      ["git -c protocol.version=2 fetch origin", 0],
      ["git config --get protocol.ext.allow", 0],
      ["git config --unset protocol.ext.allow", 0],
      ["git config --global --unset protocol.allow", 0],
      ["GIT_ALLOW_PROTOCOL=https:ssh:file git fetch origin", 0],
      ["git fetch origin", 0],
    ];
    expect(rows.filter(([, want]) => want === 2).length).toBe(18);
    expect(await wrong(f, HARNESSGUARD, rows)).toEqual([]);
  }, 300_000);

  it("measured: each refused value lets the ext transport run, and each passed one does not", () => {
    const f = fixture();
    const rec = recorder(f);
    const ran = (args: string[], env: Record<string, string> = {}) => {
      spawnSync("git", [...args, "ls-remote", `ext::${rec.program} x`], { cwd: f.proj, env: { ...f.env, ...env }, encoding: "utf8" });
      return rec.words() !== null;
    };
    expect(ran(["-c", "protocol.ext.allow=always"])).toBe(true);
    expect(ran(["-c", "protocol.ext.allow=user"])).toBe(true);
    expect(ran(["-c", "protocol.allow=always"])).toBe(true);
    expect(ran(["-c", "protocol.allow=user"])).toBe(true);
    expect(ran([], { GIT_ALLOW_PROTOCOL: "file:ext" })).toBe(true);
    expect(ran([])).toBe(false);
    expect(ran(["-c", "protocol.ext.allow=never"])).toBe(false);
    expect(ran(["-c", "protocol.allow=never"])).toBe(false);
    expect(ran(["-c", "protocol.file.allow=always"])).toBe(false);
    expect(ran([], { GIT_ALLOW_PROTOCOL: "https:ssh:file" })).toBe(false);
  });
});

describe("an address that names a helper git does not ship runs a program from PATH (#632, with #634)", () => {
  it("git's own remote helpers are the ones the installed git ships", () => {
    const exec = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
    const shipped = readdirSync(exec).filter((n) => n.startsWith("git-remote-")).map((n) => n.slice("git-remote-".length).replace(/\.exe$/, "")).sort();
    // a folder that lists no helper is an error, never an empty list
    expect(shipped.length).toBeGreaterThanOrEqual(4);
    expect([...effects.OWN_HELPERS].sort()).toEqual(shipped);
  });

  it("measured: `<helper>::<address>` runs git-remote-<helper> from PATH, with no switch to turn on", () => {
    const f = fixture();
    const bin = join(f.proj, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git-remote-zz"), `#!/bin/sh\necho "$*" > '${join(f.proj, "zz.txt")}'\nexit 1\n`);
    chmodSync(join(bin, "git-remote-zz"), 0o755);
    spawnSync("git", ["ls-remote", "zz::whatever"], { cwd: f.proj, env: { ...f.env, PATH: `${bin}:${f.env.PATH}` }, encoding: "utf8" });
    expect(readFileSync(join(f.proj, "zz.txt"), "utf8")).toBe("zz::whatever whatever\n");
  });

  it("refused on the roads an address travels, in a repository whose hooks the guard protects; an address git's own helpers carry, and a `::` that is no address, pass", async () => {
    const f = fixture();
    const rows: Array<[string, number]> = [
      ["git fetch zz::whatever", 2],
      ["git ls-remote zz::whatever", 2],
      ["git pull zz::whatever main", 2],
      ["git push zz::whatever main", 2],
      ["git clone zz::whatever x", 2],
      ["git submodule add zz::whatever sub", 2],
      ["git remote add o zz::whatever", 2],
      ["git remote set-url origin zz::whatever", 2],
      ["git config remote.origin.url zz::whatever", 2],
      ["git -c remote.o.url=zz::whatever fetch o", 2],
      ["git archive --remote=zz::whatever HEAD", 2],
      ["git fetch EXT::whatever", 2],
      // the twins
      ["git fetch origin", 0],
      ["git fetch https://github.com/o/r.git", 0],
      ["git clone https://github.com/o/r.git", 0],
      ["git clone git@github.com:o/r.git", 0],
      ["git remote add origin git@github.com:o/r.git", 0],
      ["git remote set-url origin https://github.com/o/r.git", 0],
      ["git fetch fd::3", 0],
      ["git grep 'std::string'", 0],
      ["git grep -n Foo::new -- src", 0],
      ["git log -S'Foo::bar'", 0],
      ["git commit -m 'std::move in the parser'", 0],
      ["git config user.name 'A::B'", 0],
      ["git config --get remote.origin.url", 0],
    ];
    expect(rows.filter(([, want]) => want === 2).length).toBe(12);
    expect(await wrong(f, HARNESSGUARD, rows)).toEqual([]);
  }, 300_000);
});

describe("the header says what the guard reads of a remote address, and what it does not (#632, #633)", () => {
  it("the paragraph, its test, and each Not seen shape", async () => {
    const source = readFileSync(HARNESSGUARD, "utf8");
    const header = source.slice(0, source.indexOf(" */"));
    expect(header).toContain("A remote address that runs a command (#632, #633)");
    expect(header).toContain('harnessguard-remotes.test.ts "(#632)"');
    const start = header.indexOf(" *   Not seen, dated 2026-11-18 (#632");
    expect(start).toBeGreaterThan(0);
    const block = header.slice(start, header.indexOf("\n *\n", start)).replace(/\n \*\s+/g, " ");
    for (const shape of ["a .gitmodules file", "written into a git config file as text", "a remote already saved"]) expect(block, shape).toContain(shape);
    // what the block says passes, passes
    const f = fixture();
    expect(await wrong(f, HARNESSGUARD, [
      ["printf '[submodule \"x\"]\\n\\tpath = x\\n\\turl = ext::sh -c true\\n' > .gitmodules", 0],
      ["printf '[remote \"t\"]\\n\\turl = ext::sh -c true\\n' >> .git/config", 0],
      ["git fetch tunnel", 0],
    ])).toEqual([]);
  }, 120_000);
});

describe("remote.<name>.vcs names a helper program git runs (#626)", () => {
  it("setting it to a helper git does not ship is refused; a shipped helper and an unset pass", async () => {
    const f = fixture();
    // git ran git-remote-evil from PATH on ls-remote (measured, git 2.56.1)
    expect(await wrong(f, HARNESSGUARD, [
      ["git config remote.origin.vcs evil", 2],
      ["git config remote.origin.vcs hg", 2],
      ["git config --global remote.origin.vcs evil", 2],
      // an address whose helper git does not ship, set through the vcs-adjacent url key, is already refused
      ["git config remote.origin.url hg::/tmp/x", 2],
      // a shipped helper names a program git vouches for; unset/ordinary config carry none
      ["git config remote.origin.vcs https", 0],
      ["git config --unset remote.origin.vcs", 0],
      ["git config remote.origin.url https://github.com/x/y", 0],
    ])).toEqual([]);
  }, 120_000);
});
