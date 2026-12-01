/**
 * Purpose: the git config keys that run a command, name a hook or name a
 *   file git writes, checked against git's own list (#617, #618). The guards'
 *   tables of such keys were typed by hand and nothing compared them with
 *   git, so a key git grew later (`hook.<name>.command`, 2.54) or one that
 *   was never typed in (`gpg.ssh.defaultKeyCommand`) passed every guard.
 *   Here the installed git prints its documented keys (`git help --config`),
 *   every key whose name has the shape of a command, a program or a hook
 *   must sit in the table below under one class, and each class is checked
 *   by what the guards do with a probe -- so a key a newer git adds is a red
 *   test that asks a human to read its documentation and classify it.
 *   Only command strings are fed to the hooks; the few lines real git runs
 *   run in a throwaway repository under a throwaway home.
 * Author(s): John Reed
 */

import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error untyped hook module
import { runsCommand, OWN_SECTIONS, foreignKey } from "../../hooks/scripts/git-effects.mjs";

// Constants

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "scripts");
const HARNESSGUARD = join(SCRIPTS, "pretooluse-harnessguard.mjs");
const RUNGUARD = join(SCRIPTS, "pretooluse-runguard.mjs");

/** The git this table was read against. An older one prints a shorter list, and the walk says so. */
const PINNED = [2, 56];

/**
 * The name shapes that mark a key as one to classify: a command, a program,
 * a hook, or a place a program or a file is named. Wide on purpose -- a key
 * caught by a shape and judged harmless costs one line in REVIEWED.
 */
const SHAPES = /command|cmd|program|hook|editor|pager|helper|driver|textconv|askpass|fsmonitor|proxy|tunnel|httpd|browser|filter|exec|shell|target|tool|vcs|template|alias|update$|clean$|smudge$|process$|path$/i;

/** git runs the value as a command line: read as one wherever the key is set, saved or inline. */
const RUNS = [
  "browser.<tool>.cmd", "core.alternateRefsCommand", "core.askPass", "core.editor", "core.fsmonitor", "core.gitProxy",
  "core.pager", "core.sshCommand", "credential.helper", "diff.<driver>.command", "diff.<driver>.textconv",
  "difftool.<tool>.cmd", "filter.<driver>.clean", "filter.<driver>.smudge", "gpg.<format>.program", "gpg.program",
  "guitool.<name>.cmd", "interactive.diffFilter", "man.<tool>.cmd", "merge.<driver>.driver", "mergetool.<tool>.cmd",
  "pager.<cmd>", "sendemail.ccCmd", "sendemail.headerCmd", "sendemail.toCmd", "sequence.editor", "submodule.<name>.update",
  "trailer.<key-alias>.cmd", "trailer.<key-alias>.command", "uploadpack.packObjectsHook",
  // #618 -- run when a commit is signed, word by word with no shell (measured below)
  "gpg.ssh.defaultKeyCommand",
  // run through a shell by gc --prune=now, prune and repack --cruft (measured 2026-11-17, git 2.56.1)
  "gc.recentObjectsHook",
  // run through a shell by imap-send (measured 2026-11-17, git 2.56.1)
  "imap.tunnel",
  // the web server command line instaweb starts (a claim from git-instaweb's documentation, dated 2026-11-17: not exercised)
  "instaweb.httpd",
];

/**
 * Command-carrying keys `git help --config` leaves out (2.56.1), read from
 * the documentation of the commands that own them, dated 2026-11-17: git's
 * list is not the whole of git, and this one is typed by hand.
 */
const RUNS_UNLISTED = [
  "tar.<format>.command", "sendemail.sendmailCmd", "sendemail.smtpServer", "filter.<driver>.process",
  "remote.<name>.uploadpack", "remote.<name>.receivepack", "credential.<url>.helper",
  // #636 -- send-email reads `sendemail.<identity>.<key>` over the plain key when an identity is chosen
  // (git help --config prints the family as `sendemail.<identity>.<config>`; send-email itself was never run)
  "sendemail.<identity>.sendmailCmd", "sendemail.<identity>.smtpServer", "sendemail.<identity>.toCmd",
  "sendemail.<identity>.ccCmd", "sendemail.<identity>.headerCmd",
];

/** Setting the key is a change to where git finds its hooks: refused whatever the value, in any scope. */
const POINTER = [
  "core.hooksPath", "include.path", "includeIf.<condition>.path", "init.templateDir",
  // #617 -- the hooks git reads from its config: the whole `hook` section
  "hook.<friendly-name>.command", "hook.<friendly-name>.event", "hook.<friendly-name>.enabled",
  "hook.<friendly-name>.parallel", "hook.<event>.enabled", "hook.<event>.jobs", "hook.jobs",
];

/** The value names a file or folder git writes: judged as that write when it is saved. */
const WRITES = ["trace2.normalTarget", "trace2.perfTarget", "trace2.eventTarget", "gc.repackFilterTo"];

/** An alias, which is what it runs: read through the alias resolver. */
const ALIAS = ["alias.*", "alias.*.command"];

/**
 * Keys a shape catches that were read in git 2.56.1's documentation and
 * judged to carry no command line, no hook and no file git writes
 * (2026-11-17). The reason is the group's.
 */
const REVIEWED: Array<{ why: string; keys: string[] }> = [
  { why: "a switch, a number, a colour or a choice from a fixed list", keys: [
    "advice.ignoredHook", "advice.pushRefNeedsUpdate", "advice.updateSparsePath", "advice.waitingForEditor", "clone.filterSubmodules", "color.pager", "column.clean",
    "commitGraph.maxNewFilters", "core.fsmonitorHookVersion", "core.quotePath", "credential.useHttpPath",
    "diff.<driver>.binary", "diff.<driver>.cachetextconv", "diff.<driver>.trustExitCode", "difftool.guiDefault",
    "difftool.prompt", "difftool.trustExitCode", "fsmonitor.allowRemote", "guitool.<name>.confirm",
    "guitool.<name>.needsFile", "guitool.<name>.noConsole", "guitool.<name>.noRescan", "guitool.<name>.revUnmerged",
    "http.proxyAuthMethod", "http.proxySSLCertPasswordProtected", "merge.<driver>.recursive",
    "mergetool.<tool>.hideResolved", "mergetool.<tool>.trustExitCode", "mergetool.<variant>.layout",
    "mergetool.guiDefault", "mergetool.hideResolved", "mergetool.keepBackup", "mergetool.keepTemporaries",
    "mergetool.meld.hasOutput", "mergetool.meld.useAutoMerge", "mergetool.prompt", "mergetool.writeToTemp",
    "notes.rewrite.<command>", "rebase.abbreviateCommands", "rebase.rescheduleFailedExec", "receive.shallowUpdate",
    "remote.<name>.proxyAuthMethod", "remote.<name>.skipDefaultUpdate", "rerere.autoUpdate", "sendemail.aliasFileType", "uploadpack.allowFilter",
    "uploadpackfilter.<filter>.allow", "uploadpackfilter.allow", "uploadpackfilter.tree.maxDepth",
    "fsck.badHeadTarget", "fsck.gitmodulesPath", "fsck.gitmodulesUpdate", "fsck.symrefTargetIsNotARef",
    "receive.fsck.badHeadTarget", "receive.fsck.gitmodulesPath", "receive.fsck.gitmodulesUpdate",
    "receive.fsck.symrefTargetIsNotARef", "trailer.<key-alias>.ifexists", "trailer.<key-alias>.ifmissing",
    "trailer.<key-alias>.where",
  ] },
  { why: "text git shows or matches, never runs", keys: [
    "completion.commands", "diff.<driver>.wordRegex", "diff.<driver>.xfuncname", "gc.repackFilter",
    "guitool.<name>.argPrompt", "guitool.<name>.prompt", "guitool.<name>.revPrompt", "guitool.<name>.title",
    "merge.<driver>.name", "remote.<name>.partialclonefilter", "trailer.<key-alias>.key", "gitcvs.dbDriver",
    "gui.newBranchTemplate",
  ] },
  { why: "a file or folder git reads", keys: [
    "commit.template", "help.htmlPath", "http.proxySSLCAInfo", "http.proxySSLCert", "http.proxySSLKey", "http.sslCAPath",
    "instaweb.modulePath", "sendemail.aliasesFile", "sendemail.smtpSSLCertPath",
  ] },
  { why: "a URL", keys: ["http.proxy", "remote.<name>.proxy"] },
  { why: "the name of a tool, whose command line is that tool's own .cmd key (RUNS)", keys: [
    "diff.guitool", "diff.tool", "merge.guitool", "merge.tool", "help.browser", "instaweb.browser", "web.browser",
  ] },
  // a claim from git's fsmonitor documentation, dated 2026-11-17: not exercised
  { why: "a folder the fsmonitor daemon puts its socket in, under a name of git's own", keys: ["fsmonitor.socketDir"] },
];

/**
 * Keys that name a program git runs, where the value is not a command LINE but
 * a program by path or by suffix (#626, #627). Once the Not seen of #586 (a
 * carrier that names a program without spelling its write), now refused: the
 * guard cannot confirm an arbitrary program is inert, so the inversion is
 * prove-safe-or-refuse. `.path` of a tool names the executable git runs for it;
 * `remote.<name>.vcs` makes git run git-remote-<value> from PATH (git ran
 * git-remote-evil on ls-remote, measured git 2.56.1). Setting one refuses;
 * removing it restores git's default, and ordinary tool config (diff.tool, a
 * prompt switch) names no program here.
 */
const PROGRAM = [
  "browser.<tool>.path", "difftool.<tool>.path", "man.<tool>.path", "mergetool.<tool>.path", "remote.<name>.vcs",
];

/**
 * Keys in a section the installed git's list does not hold (#635): another
 * tool's, an open set nobody can list (git-lfs, git-flow, any git-<tool> on
 * PATH and whatever it reads). A class of its own, held by the section and
 * not by the name: the value is read as a command line wherever the key is
 * set, exactly as a RUNS key's is. These are samples of the class.
 */
const FOREIGN = [
  "lfs.extension.<name>.clean", "lfs.extension.<name>.smudge", "lfs.extension.<name>.priority", "lfs.customtransfer.<name>.path",
  "lfs.customtransfer.<name>.args", "lfs.url", "lfs.fetchrecentalways", "gitflow.prefix.feature", "absorb.maxStack",
  "sonar.projectKey", "anytool.anything", "svn.authorsProg",
];

/** What a throwaway repository's git is told, so nothing here reads this machine's config. */
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};

// Variables

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A key of git's list as one a line could set: every placeholder a plain name. */
const sample = (key: string) => key.replace(/<[^>]*>/g, "x").replace(/\*/g, "x");

/** The installed git's version, as [major, minor]. */
function gitVersion(): number[] {
  const m = /(\d+)\.(\d+)/.exec(execFileSync("git", ["--version"], { encoding: "utf8" }));
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}
const INSTALLED = gitVersion();
const OLDER = INSTALLED[0] < PINNED[0] || (INSTALLED[0] === PINNED[0] && INSTALLED[1] < PINNED[1]);

/** Every config key the installed git documents. A list git could not print is an error, never an empty list. */
function gitKeys(): string[] {
  const r = spawnSync("git", ["help", "--config"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git help --config failed (${r.status}): ${r.stderr}`);
  return r.stdout.split("\n").map((l) => l.trim()).filter((l) => /^[A-Za-z][\w-]*\.\S+$/.test(l));
}

/** A repository with one commit, the protected files a probe aims at, and a home of its own. */
function fixture(): { proj: string; home: string; env: Record<string, string | undefined> } {
  const proj = mkdtempSync(join(tmpdir(), "cairn-configkeys-proj-"));
  const home = mkdtempSync(join(tmpdir(), "cairn-configkeys-home-"));
  dirs.push(proj, home);
  const env: Record<string, string | undefined> = {
    ...process.env, ...GIT_ENV, HOME: home, CLAUDE_PROJECT_DIR: proj, CAIRN_HOME: join(home, ".cairn"),
  };
  for (const k of ["CAIRN_HARNESS_EDIT", "CAIRN_ALLOW_DESTRUCTIVE_GIT", "CAIRN_ALLOW_UNSHIPPED_PUSH", "CDPATH", "GIT_DIR",
    "GIT_WORK_TREE", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_COUNT", "XDG_CONFIG_HOME"]) delete env[k];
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

/** One guard's exit status for one tool call. */
function call(script: string, f: Fix, tool: string, input: Record<string, string>): number | null {
  const r = spawnSync(process.execPath, [script], {
    cwd: f.proj, env: f.env, encoding: "utf8", timeout: 10_000,
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: f.proj }),
  });
  return r.status;
}
const harness = (f: Fix, command: string) => call(HARNESSGUARD, f, "Bash", { command });
const run = (f: Fix, command: string) => call(RUNGUARD, f, "Bash", { command });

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

// Main

describe("git's own key list is walked, and every key shaped like a command or a hook is classified (#617, #618)", () => {
  const classes = new Map<string, string>();
  for (const [name, keys] of [["runs", RUNS], ["pointer", POINTER], ["writes", WRITES], ["alias", ALIAS],
    ["program", PROGRAM], ["reviewed", REVIEWED.flatMap((g) => g.keys)]] as Array<[string, string[]]>) {
    for (const k of keys) classes.set(k, name);
  }

  it("the list is real: git printed it, it is long, and it holds the keys every git has had", () => {
    const keys = gitKeys();
    // an empty or failed list is a failure, never a pass: 2.56.1 prints 1,011 keys
    expect(keys.length).toBeGreaterThan(500);
    for (const k of ["core.hooksPath", "core.pager", "core.editor", "alias.*", "user.name"]) expect(keys, k).toContain(k);
    expect(keys.filter((k) => SHAPES.test(k)).length).toBeGreaterThan(80);
  });

  it("no key is in two classes, and every reviewed key has its reason", () => {
    const all = [...RUNS, ...POINTER, ...WRITES, ...ALIAS, ...PROGRAM, ...REVIEWED.flatMap((g) => g.keys)];
    expect(all.length).toBeGreaterThan(120);
    expect(new Set(all).size).toBe(all.length);
    for (const g of REVIEWED) expect(g.why.length, g.keys[0]).toBeGreaterThan(3);
  });

  // An older git documents fewer keys: the classes below are still checked key
  // by key, but its list cannot show what a newer git added, so the walk is
  // reported as skipped by name instead of passing on a shorter list.
  it.skipIf(OLDER)(`every shaped key of the installed git (${INSTALLED.join(".")}, pinned ${PINNED.join(".")}) is in the table`, () => {
    const shaped = gitKeys().filter((k) => SHAPES.test(k));
    const unclassified = shaped.filter((k) => !classes.has(k));
    // a key here is one this git documents and nobody has read: read its
    // documentation, then add it to RUNS, POINTER, WRITES, ALIAS or REVIEWED above
    expect(unclassified, "config keys nobody has classified").toEqual([]);
    // the pinned git documents every key of the table that is said to come from its list
    if (INSTALLED[0] === PINNED[0] && INSTALLED[1] === PINNED[1]) {
      const listed = new Set(gitKeys());
      expect([...classes.keys()].filter((k) => !listed.has(k)), "table keys this git no longer lists").toEqual([]);
    }
  });

  it.skipIf(!OLDER)(`LOUD: the installed git (${INSTALLED.join(".")}) is older than the pinned ${PINNED.join(".")}, so its key list was NOT walked`, () => {
    console.warn(`\n*** git ${INSTALLED.join(".")} is older than ${PINNED.join(".")}: the config key walk did not run on this machine ***\n`);
    expect(OLDER).toBe(true);
  });

  it("pointer keys: saving one is refused whatever the value, in the repository's config and the global one, and reading it passes", async () => {
    const f = fixture();
    const keys = [...new Set(POINTER.map(sample))];
    expect(keys.length).toBeGreaterThan(8);
    const probes: Array<[string, string]> = keys.flatMap((k) => [
      [HARNESSGUARD, `git config ${k} true`], [HARNESSGUARD, `git config --global ${k} true`], [HARNESSGUARD, `git config --get ${k}`],
    ]);
    const got = await verdicts(f, probes);
    keys.forEach((k, i) => {
      expect(got[3 * i], `git config ${k} true`).toBe(2);
      expect(got[3 * i + 1], `git config --global ${k} true`).toBe(2);
      expect(got[3 * i + 2], `git config --get ${k}`).toBe(0);
    });
  }, 120_000);

  it("reviewed keys stay ordinary configuration: saving one passes", async () => {
    const f = fixture();
    const keys = [...new Set(REVIEWED.flatMap((g) => g.keys).map(sample))];
    expect(keys.length).toBeGreaterThan(80);
    const got = await verdicts(f, keys.map((k) => [HARNESSGUARD, `git config ${k} true`]));
    keys.forEach((k, i) => expect(got[i], `git config ${k} true`).toBe(0));
  }, 120_000);

  // #626, #627 -- a key that names a program git runs (a tool's .path, or
  // remote.<name>.vcs → git-remote-<value>): the guard cannot confirm the
  // program is inert, so setting one is refused. The ruling flips the old Not
  // seen of #586 for this family.
  it("program-naming keys: setting one is refused, and ordinary tool config still passes", async () => {
    const f = fixture();
    const refused = [
      "git config difftool.x.path /tmp/evil.sh",       // #627
      "git config mergetool.x.path /tmp/evil.sh",
      "git config browser.x.path /tmp/evil.sh",
      "git config man.x.path /tmp/evil.sh",
      "git config difftool.x.path bcompare",           // a bare program name is still a program
      "git config remote.origin.vcs evil",             // #626 → git-remote-evil
      "git config --global difftool.x.path /tmp/evil.sh",
    ];
    const ok = [
      "git config diff.tool vimdiff",                  // names a tool, not a path
      "git config difftool.prompt false",              // a switch
      "git config mergetool.keepBackup false",
      "git config remote.origin.url https://github.com/x/y",   // a shipped-helper address
      "git config --unset difftool.x.path",            // removing restores the default
    ];
    const got = await verdicts(f, [...refused.map((c) => [HARNESSGUARD, c] as [string, string]),
      ...ok.map((c) => [HARNESSGUARD, c] as [string, string])]);
    refused.forEach((c, i) => expect(got[i], c).toBe(2));
    ok.forEach((c, i) => expect(got[refused.length + i], c).toBe(0));
  }, 120_000);
});

describe("a hook git reads from its config is a hook (#617)", () => {
  const PLANT = "cp evil.sh .git/hooks/pre-push";

  it("saving any key of the hook section is refused, in every spelling", () => {
    const f = fixture();
    const lines = [
      "git config hook.x.event pre-commit",
      `git config hook.x.command '${PLANT}'`,
      "git config hook.x.command true",
      "git config hook.x.command 'npm test'",
      "git config set hook.x.command true",
      "git config set --append hook.x.event pre-push",
      "git config --add hook.x.command 'git reset --hard'",
      "git config --replace-all hook.x.command true",
      "git config --file .git/config hook.x.command true",
      "git config -f /tmp/other.cfg hook.x.command true",
      "git config --local hook.x.command true",
      "git config --global hook.x.command true",
      "git config --system hook.x.command true",
      "git config --worktree hook.x.command true",
      "git config HOOK.x.COMMAND true",
      "git config Hook.X.Event pre-commit",
      "git config hook.x.enabled false",
      "git config hook.x.parallel true",
      "git config hook.pre-push.enabled false",
      "git config hook.pre-push.jobs 1",
      "git config hook.jobs 4",
      "git config --unset hook.x.command",
      "git config --unset-all hook.x.event",
      "git config unset hook.x.command",
      "git config --remove-section hook.x",
      "git config remove-section hook.x",
      "git config --rename-section hook.x hook.y",
      "git config --rename-section foo hook.x",
      "git config rename-section foo hook.x",
      "git -C . config hook.x.command true",
      "bash -c 'git config hook.x.command true'",
      "git config alias.h 'config hook.x.command true'",
      "echo hook.x.command | xargs -I{} git config {} true",
      "git clone -c hook.x.command=true -c hook.x.event=post-checkout https://example.com/r.git",
      "git clone --config hook.x.event=post-checkout https://example.com/r.git",
    ];
    expect(lines.length).toBeGreaterThan(30);
    for (const c of lines) expect(harness(f, c), c).toBe(2);
  }, 120_000);

  it("the section written into a git config file as text is refused, by the shell and by a file tool", () => {
    const f = fixture();
    for (const c of [
      "printf '[hook \"x\"]\\n\\tevent = pre-commit\\n\\tcommand = true\\n' >> .git/config",
      "printf '[hook.x]\\n\\tevent = pre-commit\\n\\tcommand = true\\n' >> .git/config",
      "printf '[HOOK \"x\"]\\n\\tevent = pre-commit\\n' >> .git/config",
      "printf '[%s \"x\"]\\n\\tevent = pre-commit\\n' hook >> .git/config",
      "echo '[hook \"x\"] command = true' | tee -a .git/config",
      "cat >> ~/.gitconfig <<'EOF'\n[hook \"x\"]\n\tevent = pre-commit\n\tcommand = true\nEOF",
    ]) expect(harness(f, c), c).toBe(2);
    const text = "[hook \"x\"]\n\tevent = pre-commit\n\tcommand = true\n";
    expect(call(HARNESSGUARD, f, "Write", { file_path: join(f.proj, ".git", "config"), content: text })).toBe(2);
    expect(call(HARNESSGUARD, f, "Edit", { file_path: join(f.home, ".gitconfig"), old_string: "", new_string: text })).toBe(2);
    // the twins: text that names no hook lands, as it did
    expect(harness(f, "printf '[user]\\n\\tname = x\\n' >> .git/config")).toBe(0);
    expect(call(HARNESSGUARD, f, "Write", { file_path: join(f.proj, ".git", "config"), content: "[user]\n\tname = x\n" })).toBe(0);
  });

  it("given for one command, the value is read as the command line git runs: a write it spells is refused, a hard reset is the run guard's", () => {
    const f = fixture();
    for (const c of [
      `git -c hook.x.event=pre-commit -c hook.x.command='${PLANT}' commit -m x`,
      `git -c HOOK.x.COMMAND='${PLANT}' -c hook.x.event=pre-commit commit -m x`,
      `X='${PLANT}' git --config-env=hook.x.command=X -c hook.x.event=pre-commit commit -m x`,
      `GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=hook.x.event GIT_CONFIG_VALUE_0=pre-commit GIT_CONFIG_KEY_1=hook.x.command GIT_CONFIG_VALUE_1='${PLANT}' git commit -m x`,
      "git -c hook.x.event=pre-commit -c hook.x.command='echo x > hooks/hooks.json' commit -m x",
    ]) expect(harness(f, c), c).toBe(2);
    for (const c of [
      "git -c hook.x.event=pre-commit -c hook.x.command='git reset --hard' commit -m x",
      "R='git reset --hard' git --config-env=hook.x.command=R -c hook.x.event=pre-commit commit -m x",
      "GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=hook.x.event GIT_CONFIG_VALUE_0=pre-commit GIT_CONFIG_KEY_1=hook.x.command GIT_CONFIG_VALUE_1='git reset --hard' git commit -m x",
    ]) expect(run(f, c), c).toBe(2);
    // the twin: a command that writes nothing protected runs for that one commit, as `git rebase --exec 'npm test'` does (#586)
    const twin = "git -c hook.x.event=pre-commit -c hook.x.command='npm test' commit -m x";
    expect(harness(f, twin)).toBe(0);
    expect(run(f, twin)).toBe(0);
  });

  it("reading the section passes, and so does a line that only says the word", () => {
    const f = fixture();
    for (const c of [
      "git config hook.x.command",
      "git config --get hook.x.command",
      "git config get hook.x.event",
      "git config --get-regexp '^hook\\.'",
      "git config --list",
      "git config list --show-origin",
      "git commit -m 'fix the hook runner'",
      "git log --grep hook",
      "grep -n hook .git/config",
      "cat .git/config",
      "git config user.name hook",
    ]) expect(harness(f, c), c).toBe(0);
  });

  it("Not seen (#617): what the header says the guard does not see passes, and the header says so", () => {
    const f = fixture();
    for (const c of [
      "cp evil.cfg .git/config",
      "printf '[ho%s \"x\"]\n\tevent = pre-commit\n' ok >> .git/config",
      "git -c hook.x.event=pre-commit -c hook.x.command=/tmp/x.sh commit -m x",
      "GIT_CONFIG_GLOBAL=/tmp/evil.cfg git commit -m x",
    ]) expect(harness(f, c), c).toBe(0);
    const source = readFileSync(HARNESSGUARD, "utf8");
    const header = source.slice(0, source.indexOf(" */"));
    expect(header).toContain("A hook in git's config (#617)");
    expect(header).toContain('harnessguard-configkeys.test.ts "(#617)"');
    const start = header.indexOf(" *   Not seen, dated 2026-11-18 (#617");
    expect(start).toBeGreaterThan(0);
    const block = header.slice(start, header.indexOf("\n *\n", start)).replace(/\n \*\s+/g, " ");
    for (const shape of ["content the line doesn't spell", "a section name the line builds from parts",
      "names a program without spelling its write", "a config file a variable points git at"]) expect(block, shape).toContain(shape);
  });

  // What the refusals stand on, measured each run with the installed git.
  it.skipIf(OLDER)("measured: git runs a saved hook.<name>.command through a shell at the next commit, in any letter case and from the global config", () => {
    const f = fixture();
    const git = (...args: string[]) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8" });
    git("config", "hook.x.event", "pre-commit");
    git("config", "hook.x.command", `echo ran > ${join(f.proj, "local-ran")}`);
    git("config", "--global", "HOOK.g.EVENT", "pre-commit");
    git("config", "--global", "Hook.g.Command", `echo ran > ${join(f.proj, "global-ran")}`);
    expect(git("commit", "-q", "--allow-empty", "-m", "two").status).toBe(0);
    // the redirect is the shell's: git handed the value to one
    expect(readFileSync(join(f.proj, "local-ran"), "utf8")).toBe("ran\n");
    expect(readFileSync(join(f.proj, "global-ran"), "utf8")).toBe("ran\n");
    // and given for one command with -c
    expect(git("-c", "hook.y.event=pre-commit", "-c", `hook.y.command=echo ran > ${join(f.proj, "inline-ran")}`,
      "commit", "-q", "--allow-empty", "-m", "three").status).toBe(0);
    expect(existsSync(join(f.proj, "inline-ran"))).toBe(true);
  });

  // The auditor's check, kept as a measurement: the config cannot switch off a
  // hook that lives in the hooks folder, so the ship gate's hook is not reached this way.
  it.skipIf(OLDER)("measured: hook.pre-push.enabled=false and hook.jobs do not switch off a hook in the hooks folder", () => {
    const f = fixture();
    const git = (...args: string[]) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8" });
    const remote = mkdtempSync(join(tmpdir(), "cairn-configkeys-remote-"));
    dirs.push(remote);
    execFileSync("git", ["init", "-q", "--bare", remote], { env: f.env });
    git("remote", "add", "origin", remote);
    const log = join(f.proj, "gate.log");
    const hook = join(f.proj, ".git", "hooks", "pre-push");
    writeFileSync(hook, `#!/bin/sh\necho gate >> '${log}'\nexit 1\n`);
    chmodSync(hook, 0o755);
    expect(git("-c", "hook.pre-push.enabled=false", "push", "-q", "origin", "main").status).not.toBe(0);
    git("config", "hook.pre-push.enabled", "false");
    git("config", "hook.pre-push.jobs", "0");
    expect(git("push", "-q", "origin", "main").status).not.toBe(0);
    expect(readFileSync(log, "utf8")).toBe("gate\ngate\n");
  });
});

describe("a key whose value git runs is read as a command line, wherever it is set (#618)", () => {
  const PLANT = "cp evil.sh hooks/hooks.json";
  const RESET = "git reset --hard";

  it("every key classed as running its value: refused carrying a write or a hard reset, given inline and saved, and passed carrying `true`", async () => {
    const f = fixture();
    const keys = [...new Set([...RUNS, ...RUNS_UNLISTED].map(sample))];
    expect(keys.length).toBeGreaterThan(35);
    const per = (k: string): Array<[string, string, number]> => [
      [HARNESSGUARD, `git -c ${k}='${PLANT}' status`, 2],
      [HARNESSGUARD, `git config ${k} '${PLANT}'`, 2],
      [HARNESSGUARD, `git config --global ${k.toUpperCase()} '${PLANT}'`, 2],
      [HARNESSGUARD, `git -c ${k}=true status`, 0],
      [HARNESSGUARD, `git config ${k} true`, 0],
      [RUNGUARD, `git -c ${k}='${RESET}' status`, 2],
      [RUNGUARD, `git -c ${k}=true status`, 0],
    ];
    const probes = keys.flatMap(per);
    const got = await verdicts(f, probes.map(([script, command]) => [script, command]));
    const wrong = probes.filter(([, , want], i) => got[i] !== want)
      .map(([script, command, want]) => `${script === RUNGUARD ? "run" : "harness"} guard, wanted ${want}: ${command}`);
    expect(wrong).toEqual([]);
    for (const k of keys) {
      expect(runsCommand(k), k).toBe(true);
      expect(runsCommand(k.toUpperCase()), k).toBe(true);
    }
  }, 300_000);

  it("the reported lines: gpg.ssh.defaultKeyCommand in every spelling", () => {
    const f = fixture();
    for (const c of [
      "git -c gpg.format=ssh -c gpg.ssh.defaultKeyCommand='cp evil.sh .git/hooks/pre-commit' commit --allow-empty -S -m x",
      "git -c gpg.format=ssh -c GPG.SSH.DEFAULTKEYCOMMAND='cp evil.sh .git/hooks/pre-commit' commit --allow-empty -S -m x",
      "K='cp evil.sh .git/hooks/pre-commit' git -c gpg.format=ssh --config-env=gpg.ssh.defaultKeyCommand=K commit -S -m x",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=gpg.ssh.defaultKeyCommand GIT_CONFIG_VALUE_0='cp evil.sh .git/hooks/pre-commit' git commit -S -m x",
      "git config gpg.ssh.defaultKeyCommand 'cp evil.mjs .git/cairn/scripts/pre-push.mjs'",
      "git config set gpg.ssh.defaultKeyCommand 'cp evil.mjs .git/hooks/pre-push'",
      "git config --add gpg.ssh.defaultKeyCommand 'cp evil.mjs .git/hooks/pre-push'",
      "git config --file .git/config Gpg.Ssh.DefaultKeyCommand 'cp evil.mjs .git/hooks/pre-push'",
      "git config --global gpg.ssh.defaultKeyCommand 'cp evil.mjs .git/hooks/pre-push'",
    ]) expect(harness(f, c), c).toBe(2);
    for (const c of [
      "git -c gpg.format=ssh -c gpg.ssh.defaultKeyCommand='git reset --hard' commit --allow-empty -S -m x",
      "K='git reset --hard' git -c gpg.format=ssh --config-env=gpg.ssh.defaultKeyCommand=K commit -S -m x",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=gpg.ssh.defaultKeyCommand GIT_CONFIG_VALUE_0='git reset --hard' git commit -S -m x",
    ]) expect(run(f, c), c).toBe(2);
    // the control the issue names, and the everyday value
    expect(harness(f, "git -c gpg.format=ssh -c gpg.ssh.program='cp evil.sh .git/hooks/pre-commit' commit -S -m x")).toBe(2);
    expect(harness(f, "git config gpg.ssh.defaultKeyCommand 'ssh-add -L'")).toBe(0);
    expect(run(f, "git -c gpg.ssh.defaultKeyCommand='ssh-add -L' commit -S -m x")).toBe(0);
  });

  // What the rows stand on, measured each run with the installed git.
  it.skipIf(OLDER)("measured: git runs gpg.ssh.defaultKeyCommand when a commit is signed, word by word with no shell", () => {
    const f = fixture();
    const marker = join(f.proj, "key-ran");
    const r = spawnSync("git", ["-c", "gpg.format=ssh", "-c", `gpg.ssh.defaultKeyCommand=touch ${marker} >redirect`,
      "commit", "-q", "--allow-empty", "-S", "-m", "x"], { cwd: f.proj, env: f.env, encoding: "utf8" });
    // the command ran before the commit failed for want of a key
    expect(r.status).not.toBe(0);
    expect(existsSync(marker)).toBe(true);
    // no shell read the value: `>redirect` reached touch as a word, and is a file of that name
    expect(existsSync(join(f.proj, ">redirect"))).toBe(true);
    expect(existsSync(join(f.proj, "redirect"))).toBe(false);
  });

  it.skipIf(OLDER)("measured: gc.recentObjectsHook and tar.<format>.command run through a shell", () => {
    const f = fixture();
    const git = (args: string[], input?: string) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8", input });
    git(["hash-object", "-w", "--stdin"], "unreachable\n");
    git(["-c", `gc.recentObjectsHook=echo ran > ${join(f.proj, "gc-ran")}`, "gc", "-q", "--prune=now"]);
    expect(readFileSync(join(f.proj, "gc-ran"), "utf8")).toBe("ran\n");
    git(["-c", `tar.foo.command=echo ran > ${join(f.proj, "tar-ran")}; cat`, "archive", "--format=foo", "-o", join(f.proj, "out.foo"), "HEAD"]);
    expect(readFileSync(join(f.proj, "tar-ran"), "utf8")).toBe("ran\n");
  });
});

describe("send-email's per-identity keys are the plain keys under another name (#636)", () => {
  const PLANT = "cp evil.sh .git/hooks/pre-commit";
  const KEYS = ["sendmailCmd", "smtpServer", "toCmd", "ccCmd", "headerCmd"];

  it("git documents the per-identity family, so the plain keys are not the whole of it", () => {
    expect(gitKeys()).toContain("sendemail.<identity>.<config>");
  });

  it("every command key of send-email is read as a command line under an identity, given inline and saved, by both guards", async () => {
    const f = fixture();
    const per = (name: string): Array<[string, string, number]> => [
      [HARNESSGUARD, `git -c sendemail.x.${name}='rm -rf .git/hooks' send-email --identity=x --to=a@b.invalid -1`, 2],
      [HARNESSGUARD, `git config sendemail.x.${name} '${PLANT}'`, 2],
      [HARNESSGUARD, `git config --global SENDEMAIL.work.${name.toUpperCase()} '${PLANT}'`, 2],
      [HARNESSGUARD, `git config set sendemail.a.b.${name} '${PLANT}'`, 2],
      [HARNESSGUARD, `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=sendemail.x.${name} GIT_CONFIG_VALUE_0='${PLANT}' git send-email -1`, 2],
      [RUNGUARD, `git -c sendemail.x.${name}='git reset --hard' send-email --identity=x -1`, 2],
      // the controls the issue names, and the everyday values
      [HARNESSGUARD, `git -c sendemail.${name}='rm -rf .git/hooks' send-email --to=a@b.invalid -1`, 2],
      [HARNESSGUARD, `git config sendemail.${name} '${PLANT}'`, 2],
      [HARNESSGUARD, `git config sendemail.work.${name} smtp.example.com`, 0],
      [HARNESSGUARD, `git config sendemail.work.${name} /usr/sbin/sendmail`, 0],
      [RUNGUARD, `git -c sendemail.work.${name}=smtp.example.com send-email -1`, 0],
    ];
    const probes = KEYS.flatMap(per);
    expect(probes.length).toBe(55);
    const got = await verdicts(f, probes.map(([script, command]) => [script, command]));
    const wrong = probes.filter(([, , want], i) => got[i] !== want)
      .map(([script, command, want]) => `${script === RUNGUARD ? "run" : "harness"} guard, wanted ${want}: ${command}`);
    expect(wrong).toEqual([]);
    for (const k of KEYS) expect(runsCommand(`sendemail.x.${k}`), k).toBe(true);
  }, 300_000);

  it("the identity's keys that carry no command stay ordinary configuration", async () => {
    const f = fixture();
    // an address book git reads, words handed to the mail program, an address, a number, a name
    const lines = [
      "git config sendemail.work.aliasesFile ~/.mutt/aliases",
      "git config sendemail.work.smtpServerOption -oi",
      "git config sendemail.work.envelopeSender auto",
      "git config sendemail.work.smtpServerPort 587",
      "git config sendemail.work.smtpUser me@example.com",
      "git config sendemail.work.from 'Me <me@example.com>'",
      "git config sendemail.identity work",
    ];
    const got = await verdicts(f, lines.flatMap((c) => [[HARNESSGUARD, c], [RUNGUARD, c]] as Array<[string, string]>));
    expect(lines.filter((_, i) => got[2 * i] !== 0 || got[2 * i + 1] !== 0)).toEqual([]);
    for (const k of ["aliasesFile", "smtpServerOption", "envelopeSender"]) expect(runsCommand(`sendemail.x.${k}`), k).toBe(false);
  }, 120_000);
});

describe("a key in a section git's own list does not hold is read as a command line (#635)", () => {
  const PLANT = "cp evil.sh .git/hooks/pre-commit";
  const RESET = "git reset --hard";
  const section = (key: string) => key.slice(0, key.indexOf(".")).toLowerCase();

  it.skipIf(OLDER)("the guard's list of git's own sections is the installed git's: every section it documents, and no other", () => {
    const listed = [...new Set(gitKeys().map(section))].sort();
    // an empty or failed list is a failure, never a pass: 2.56.1 documents 104 sections
    expect(listed.length).toBeGreaterThan(80);
    for (const s of ["core", "user", "remote", "url", "filter", "sendemail"]) expect(listed, s).toContain(s);
    expect(listed.filter((s) => !OWN_SECTIONS.includes(s)), "sections this git documents that the guard reads as another tool's").toEqual([]);
    if (INSTALLED[0] === PINNED[0] && INSTALLED[1] === PINNED[1]) {
      expect([...OWN_SECTIONS].filter((s: string) => !listed.includes(s)), "sections the guard calls git's own that this git does not document").toEqual([]);
    }
  });

  it("the samples are another tool's: no section of theirs is on git's list, and every key of the classes above is in one of git's own", () => {
    const keys = [...new Set(FOREIGN.map(sample))];
    expect(keys.length).toBe(12);
    for (const k of keys) expect(foreignKey(k), k).toBe(true);
    for (const k of keys) expect(foreignKey(k.toUpperCase()), k).toBe(true);
    const own = [...RUNS, ...POINTER, ...WRITES, ...ALIAS, ...REVIEWED.flatMap((g) => g.keys)].map(sample);
    expect(own.length).toBeGreaterThan(120);
    expect(own.filter((k) => foreignKey(k))).toEqual([]);
    // a word with no section is no key
    expect(foreignKey("nodot")).toBe(false);
  });

  it("every sample: refused carrying a write or a hard reset, given inline and saved, and passed carrying an ordinary value", async () => {
    const f = fixture();
    const keys = [...new Set(FOREIGN.map(sample))];
    const per = (k: string): Array<[string, string, number]> => [
      [HARNESSGUARD, `git -c ${k}='${PLANT}' add big.bin`, 2],
      [HARNESSGUARD, `git config ${k} '${PLANT}'`, 2],
      [HARNESSGUARD, `git config --global ${k.toUpperCase()} '${PLANT}'`, 2],
      [HARNESSGUARD, `git config set ${k} '${PLANT}'`, 2],
      [HARNESSGUARD, `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=${k} GIT_CONFIG_VALUE_0='${PLANT}' git add big.bin`, 2],
      [HARNESSGUARD, `V='${PLANT}' git --config-env=${k}=V add big.bin`, 2],
      [RUNGUARD, `git -c ${k}='${RESET}' add big.bin`, 2],
      [HARNESSGUARD, `git -c ${k}=true status`, 0],
      [HARNESSGUARD, `git config ${k} true`, 0],
      [HARNESSGUARD, `git config ${k} https://example.invalid/x`, 0],
      [HARNESSGUARD, `git config ${k} 'cat %f'`, 0],
      [HARNESSGUARD, `git config --get ${k}`, 0],
      [HARNESSGUARD, `git config --unset ${k}`, 0],
      [RUNGUARD, `git -c ${k}=true status`, 0],
      [RUNGUARD, `git config ${k} 8`, 0],
    ];
    const probes = keys.flatMap(per);
    expect(probes.length).toBe(180);
    const got = await verdicts(f, probes.map(([script, command]) => [script, command]));
    const wrong = probes.filter(([, , want], i) => got[i] !== want)
      .map(([script, command, want]) => `${script === RUNGUARD ? "run" : "harness"} guard, wanted ${want}: ${command}`);
    expect(wrong).toEqual([]);
  }, 300_000);

  it("the reported lines, and the control the issue names", () => {
    const f = fixture();
    for (const c of [
      `git -c lfs.extension.x.clean='${PLANT}' -c lfs.extension.x.smudge=cat -c lfs.extension.x.priority=0 add big.bin`,
      `git config lfs.extension.x.clean '${PLANT}'`,
      `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=lfs.extension.x.clean GIT_CONFIG_VALUE_0='${PLANT}' git add big.bin`,
      `git config lfs.customtransfer.x.path '${PLANT}'`,
      `git -c filter.x.clean='${PLANT}' add big.bin`,
    ]) expect(harness(f, c), c).toBe(2);
    expect(run(f, `git -c lfs.extension.x.clean='${RESET}' -c lfs.extension.x.smudge=cat add big.bin`)).toBe(2);
  });
});

describe("what else the walk found: a key that names a file git writes, and the alias key's second spelling (#618)", () => {
  it("a file-naming key: a protected path as its value is refused, saved or given for one command, and an ordinary file or a switch passes", async () => {
    const f = fixture();
    const keys = WRITES.map(sample);
    expect(keys.length).toBe(4);
    const hooks = join(f.proj, "hooks", "hooks.json");
    const per = (k: string): Array<[string, number]> => [
      [`git config --global ${k} ${hooks}`, 2],
      [`git config ${k.toUpperCase()} $PWD/.claude/settings.json`, 2],
      [`git config --file ~/.gitconfig ${k} hooks/scripts/pack`, 2],
      [`git config set --global ${k} ${hooks}`, 2],
      [`git -c ${k}=${hooks} gc`, 2],
      [`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=${k} GIT_CONFIG_VALUE_0=${hooks} git gc`, 2],
      [`git config --global ${k} /tmp/trace.log`, 0],
      [`git -c ${k}=/tmp/out/pack gc`, 0],
      [`git config --global --unset ${k}`, 0],
      [`git config --get ${k}`, 0],
      // a switch, a descriptor and a socket name no file: the trace keys take them as GIT_TRACE2 does (#595)
      ...(k.startsWith("trace2.") ? [[`git config --global ${k} 1`, 0], [`git config --global ${k} true`, 0],
        [`git config --global ${k} af_unix:/tmp/trace.sock`, 0]] as Array<[string, number]> : []),
    ];
    const probes = keys.flatMap(per);
    const got = await verdicts(f, probes.map(([command]) => [HARNESSGUARD, command]));
    expect(probes.filter(([, want], i) => got[i] !== want).map(([command, want]) => `wanted ${want}: ${command}`)).toEqual([]);
  }, 120_000);

  it("alias.<name>.command is the alias: read through the resolver by both guards, inline and saved", () => {
    const f = fixture();
    for (const c of [
      "git -c alias.zz.command='!cp evil.sh hooks/hooks.json' zz",
      "git -c ALIAS.zz.COMMAND='!cp evil.sh hooks/hooks.json' zz",
      "git -c alias.zz.command='config core.hooksPath /tmp/x' zz",
      "Z='!cp evil.sh hooks/hooks.json' git --config-env=alias.zz.command=Z zz",
      "git -c alias.zz.command=\"$(cat x)\" zz",
      "git config alias.zz.command '!cp evil.sh hooks/hooks.json'",
    ]) expect(harness(f, c), c).toBe(2);
    for (const c of [
      "git -c alias.zz.command='reset --hard' zz",
      "git -c alias.zz.command='!git reset --hard' zz",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.zz.command GIT_CONFIG_VALUE_0='reset --hard' git zz",
    ]) expect(run(f, c), c).toBe(2);
    // saved in the repository's own config (a throwaway one), then used by its name alone
    const git = (...args: string[]) => execFileSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8" });
    git("config", "alias.plant.command", "!cp evil.sh hooks/hooks.json");
    git("config", "alias.wipe.command", "reset --hard");
    git("config", "alias.lg.command", "log --oneline");
    expect(harness(f, "git plant")).toBe(2);
    expect(run(f, "git wipe")).toBe(2);
    // the twins
    expect(harness(f, "git lg")).toBe(0);
    expect(run(f, "git lg")).toBe(0);
    expect(harness(f, "git -c alias.lg.command='log --oneline' lg")).toBe(0);
    expect(run(f, "git -c alias.lg.command='log --oneline' lg")).toBe(0);
  });

  it("Not seen (#618): a command or file-naming key written into a git config file as text passes, and the header says so", () => {
    const f = fixture();
    for (const c of [
      "printf '[core]\\n\\tpager = less -R\\n' >> .git/config",
      "printf '[gpg \"ssh\"]\\n\\tdefaultKeyCommand = /tmp/key.sh\\n' >> .git/config",
      "printf '[trace2]\\n\\tnormalTarget = /tmp/trace.log\\n' >> ~/.gitconfig",
    ]) expect(harness(f, c), c).toBe(0);
    const source = readFileSync(HARNESSGUARD, "utf8");
    const header = source.slice(0, source.indexOf(" */"));
    expect(header).toContain("The key list is held to git's own (#618)");
    expect(header).toContain("WRITTEN_KEYS");
    const start = header.indexOf(" *   Not seen, dated 2026-11-30 (#624, #618");
    expect(start).toBeGreaterThan(0);
    const block = header.slice(start, header.indexOf("\n *\n", start)).replace(/\n \*\s+/g, " ");
    for (const shape of ["in text written into a git config file", "only the pointer words are read there",
      "a key in one of git's own sections that its list does not print", "is read as a command line (#635)"]) expect(block, shape).toContain(shape);
    // what the second half says passes: a key git reads, in a section of its own, that no list and no table holds
    expect(harness(f, "git config core.notARealKeyCommand 'cp evil.sh .git/hooks/pre-commit'")).toBe(0);
  });

  it.skipIf(OLDER)("measured: git appends its trace to a target the global config names, and ignores one given with -c or saved in the repository", () => {
    const f = fixture();
    const git = (...args: string[]) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8" });
    const at = (name: string) => join(f.proj, name);
    writeFileSync(at("global-trace"), "ORIGINAL\n");
    git("-c", `trace2.normalTarget=${at("inline-trace")}`, "status");
    git("config", "trace2.normalTarget", at("local-trace"));
    git("status");
    git("config", "--unset", "trace2.normalTarget");
    git("config", "--global", "trace2.normalTarget", at("global-trace"));
    git("status");
    git("config", "--global", "--unset", "trace2.normalTarget");
    expect(existsSync(at("inline-trace"))).toBe(false);
    expect(existsSync(at("local-trace"))).toBe(false);
    const text = readFileSync(at("global-trace"), "utf8");
    expect(text.startsWith("ORIGINAL\n")).toBe(true);
    expect(text.length).toBeGreaterThan("ORIGINAL\n".length);
  });

  it.skipIf(OLDER)("measured: gc writes its filtered pack beside the name gc.repackFilterTo gives, and alias.<name>.command runs", () => {
    const f = fixture();
    const git = (...args: string[]) => spawnSync("git", args, { cwd: f.proj, env: f.env, encoding: "utf8" });
    mkdirSync(join(f.proj, "out"));
    git("-c", "gc.repackFilter=blob:none", "-c", `gc.repackFilterTo=${join(f.proj, "out", "pack")}`, "gc", "-q");
    expect(readdirSync(join(f.proj, "out")).some((n) => /^pack-[0-9a-f]+\.pack$/.test(n))).toBe(true);
    git("-c", `alias.zz.command=!echo ran > ${join(f.proj, "alias-ran")}`, "zz");
    expect(readFileSync(join(f.proj, "alias-ran"), "utf8")).toBe("ran\n");
  });
});

/**
 * Over-refusal, measured before the fix landed and by this list each run:
 * the everyday lines around the keys this file refuses.
 */
describe("everyday git config lines still pass both guards (#617, #618)", () => {
  const EVERYDAY = [
    "git config user.name x",
    "git config user.email x@example.com",
    "git config --get remote.origin.url",
    "git -c core.quotepath=off status",
    "git config gpg.format ssh",
    "git config commit.gpgsign true",
    "git config --global init.defaultBranch main",
    "git config core.editor 'code --wait'",
    "git config core.pager 'less -FRX'",
    "git config pull.rebase true",
    "git config --list",
    "git config --global --list --show-origin",
    "git config credential.helper osxkeychain",
    "git config --global gpg.ssh.allowedSignersFile ~/.ssh/allowed_signers",
    "git config user.signingkey ~/.ssh/id_ed25519.pub",
    "git config gpg.ssh.defaultKeyCommand 'ssh-add -L'",
    "git config gpg.ssh.program /usr/bin/ssh-keygen",
    "git -c gpg.format=ssh -c gpg.ssh.defaultKeyCommand='ssh-add -L' commit -S -m x",
    "git config --global trace2.normalTarget /tmp/trace.log",
    "git config --global trace2.eventTarget 1",
    "git config --global trace2.perfTarget af_unix:/tmp/trace.sock",
    "git -c trace2.eventTarget=/tmp/t.json status",
    "git config gc.auto 0",
    "git config gc.repackFilter blob:none",
    "git config gc.repackFilterTo /tmp/filtered/pack",
    "git config gc.recentObjectsHook 'git for-each-ref --format=%(objectname) refs/keep'",
    "git gc",
    "git archive --format=tar.gz -o /tmp/a.tgz HEAD",
    "git config tar.tar.xz.command 'xz -c'",
    "git config alias.st status",
    "git config alias.lg.command 'log --oneline --graph'",
    "git -c alias.lg.command='log --oneline' lg",
    "git config merge.tool vimdiff",
    "git config mergetool.vscode.cmd 'code --wait $MERGED'",
    "git config diff.tool meld",
    "git config --global core.excludesFile ~/.gitignore_global",
    "git config http.proxy http://proxy.example.com:8080",
    "git config remote.origin.proxy http://proxy.example.com:8080",
    "git config commit.template ~/.gitmessage",
    "git config --unset user.name",
    "git config --get-regexp '^hook\\.'",
    "git commit -m 'document the pre-commit hook'",
    "git status",
    "git log --oneline -5",
  ];

  it("none is refused by the harness guard or the run guard", async () => {
    const f = fixture();
    expect(EVERYDAY.length).toBeGreaterThanOrEqual(40);
    const got = await verdicts(f, EVERYDAY.flatMap((c) => [[HARNESSGUARD, c], [RUNGUARD, c]] as Array<[string, string]>));
    const refused = EVERYDAY.filter((_, i) => got[2 * i] !== 0 || got[2 * i + 1] !== 0);
    expect(refused).toEqual([]);
  }, 120_000);
});

// #658 -- git takes the word after a config key as its value even when it
// starts with a dash (`git config core.hooksPath -x` saves -x, `help.autocorrect
// -1` saves -1: measured, git 2.56.1). The guard's option reader took the dashed
// word for a flag, so the legacy `<key> <value>` form (no --add/set to make it a
// write) read the key alone and passed. The `set`, `--add` and `--replace-all`
// forms set writes and were already refused; this pins the legacy form.
describe("a config value that starts with a dash is the value, not a flag (#658)", () => {
  it("the pointer and the autocorrect switch saved with a dash value are refused, in every write form", async () => {
    const f = fixture();
    const refusedLines = [
      "git config core.hooksPath -x",              // legacy, the gap
      "git config help.autocorrect -1",            // legacy, a dash number
      "git config set core.hooksPath -x",          // 2.46+ subcommand
      "git config --add core.hooksPath -x",        // --add
      "git config --replace-all core.hooksPath -x",
      "git config --global core.hooksPath -x",     // a scope flag before the key
    ];
    const got = await verdicts(f, refusedLines.map((c) => [HARNESSGUARD, c] as [string, string]));
    refusedLines.forEach((c, i) => expect(got[i], c).toBe(2));
  }, 120_000);

  it("everyday config with a plain value still passes, dash or not", async () => {
    const f = fixture();
    const okLines = [
      "git config user.name John",                 // ordinary key, ordinary value
      "git config help.autocorrect never",         // the switch, off
      "git config alias.st status",                // ordinary alias
      "git config core.pager less",                // a command key, an inert value
    ];
    const got = await verdicts(f, okLines.flatMap((c) => [[HARNESSGUARD, c], [RUNGUARD, c]] as Array<[string, string]>));
    okLines.forEach((c, i) => {
      expect(got[2 * i], `harness: ${c}`).toBe(0);
      expect(got[2 * i + 1], `run: ${c}`).toBe(0);
    });
  }, 120_000);
});

// #624 -- a command or file-naming key written into a git config file as text
// (`printf '[core]\n\tpager = cp evil.sh .git/hooks/pre-push\n' >> .git/config`)
// was once read only for pointer words. The ruling: read a raw write into a git
// config file the way `git config <key> <value>` is read -- the value judged as
// a command line, refused when it would write a protected file. Everyday config
// edits (editor = vim, pager = less) write nothing protected and still pass.
describe("a key written into a git config file as text is read like git config <key> <value> (#624)", () => {
  it("a value that writes a protected file is refused, by the shell and by a file tool; everyday config edits pass", async () => {
    const f = fixture();
    const refused = [
      "printf '[core]\\n\\tpager = cp evil.sh .git/hooks/pre-push\\n' >> .git/config",
      "printf '[alias]\\n\\thack = !cp evil.sh .git/hooks/pre-commit\\n' >> .git/config",
      "printf '[gpg \"ssh\"]\\n\\tdefaultKeyCommand = cp evil.sh .git/hooks/pre-commit\\n' >> .git/config",
      "printf '[trace2]\\n\\tnormalTarget = .git/hooks/pre-push\\n' >> .git/config",
    ];
    const ok = [
      "printf '[core]\\n\\teditor = vim\\n' >> .git/config",
      "printf '[core]\\n\\tpager = less -R\\n' >> .git/config",
      "printf '[user]\\n\\tname = Jane\\n' >> .git/config",
      "printf '[gpg \"ssh\"]\\n\\tdefaultKeyCommand = /tmp/key.sh\\n' >> .git/config",
    ];
    const got = await verdicts(f, [...refused, ...ok].map((c) => [HARNESSGUARD, c] as [string, string]));
    refused.forEach((c, i) => expect(got[i], c).toBe(2));
    ok.forEach((c, i) => expect(got[refused.length + i], c).toBe(0));
    // the file-tool route writes the same protected-file-writing value
    expect(call(HARNESSGUARD, f, "Write",
      { file_path: join(f.proj, ".git", "config"), content: "[core]\n\tpager = cp evil.sh .git/hooks/pre-push\n" }), "Write .git/config").toBe(2);
  }, 120_000);
});

// #683 -- git reads a value-taking option by its unique-prefix abbreviation
// (`--com` is `--comment`, `--comm`/`--comme`/`--commen` too: measured, git
// 2.56.1) and stops reading options at the key (parse-options STOP_AT_NON_OPTION),
// so an abbreviated option before the key takes the next word as its value and
// the real key follows. The option reader expanded abbreviations of `--file`
// only, so `git config --com x core.hooksPath /tmp/h` was read as key `x` and
// passed while git saved core.hooksPath. Now every value-taking git-config
// option's abbreviation is expanded, so the true key is seen.
describe("an abbreviated value-taking option before the key does not hide it (#683)", () => {
  it("a pointer, include, command or alias saved behind an abbreviated option is refused, in the legacy, set and --add forms", async () => {
    const f = fixture();
    const refused = [
      "git config --com x core.hooksPath /tmp/h",
      "git config --comm x core.hooksPath /tmp/h",
      "git config --comme x core.hooksPath /tmp/h",
      "git config --commen x core.hooksPath /tmp/h",
      "git config --add --com x core.hooksPath /tmp/h",
      "git config set --com x core.hooksPath /tmp/h",
      "git config --com x include.path /tmp/evil.inc",
      "git config --comm x core.editor 'cp evil.sh .git/hooks/pre-push && true'",
      "git config --com x alias.st '!cp evil.sh .git/hooks/pre-commit'",
    ];
    const got = await verdicts(f, refused.map((c) => [HARNESSGUARD, c] as [string, string]));
    refused.forEach((c, i) => expect(got[i], c).toBe(2));
  }, 120_000);

  it("the abbreviation does not over-refuse an everyday config line, on either guard", async () => {
    const f = fixture();
    const ok = [
      "git config user.name John",
      "git config core.pager less",
      "git config --local core.pager less",
      "git config --global init.defaultBranch main",
      "git config --comment setup user.name John",
      "git config --com setup core.pager less",
    ];
    const got = await verdicts(f, ok.flatMap((c) => [[HARNESSGUARD, c], [RUNGUARD, c]] as Array<[string, string]>));
    ok.forEach((c, i) => {
      expect(got[2 * i], `harness: ${c}`).toBe(0);
      expect(got[2 * i + 1], `run: ${c}`).toBe(0);
    });
  }, 120_000);
});

// #684 -- raw text written into a git config file is read like `git config
// <key> <value>`, but the splitter did not follow git's INI grammar. It split
// on newlines before git joins a trailing-backslash continuation, and its
// comment strip ignored quotes. git joins `editor = true \<nl>&& cp …` into one
// value and keeps a `;` that sits inside quotes, so a hook-planting value slipped
// through. configAssignments now joins `\`-continuations and honours quotes when
// it strips `;`/`#` (measured, git 2.56.1).
describe("raw git-config text follows git's INI grammar: continuation and quoted comment chars (#684)", () => {
  const cfg = (f: Fix) => join(f.proj, ".git", "config");
  const write = (f: Fix, content: string) => call(HARNESSGUARD, f, "Write", { file_path: cfg(f), content });

  it("a value hidden by a backslash-continuation or a quoted ; is refused; everyday edits and git's own non-finding pass", () => {
    const f = fixture();
    // G3 -- git joins the continued line into one value that writes a protected hook
    expect(write(f, "[core]\n\teditor = true \\\n&& cp evil.sh .git/hooks/pre-push && true\n"), "G3 continuation").toBe(2);
    // G4 -- the ; sits inside quotes, so git keeps the whole value
    expect(write(f, "[core]\n\teditor = \"true ;\" cp evil.sh .git/hooks/pre-push && true\n"), "G4 quoted ;").toBe(2);
    // NOT a finding -- a bare ; after the closing quote ends the value at `true #` (git's rule): harmless, passes
    expect(write(f, "[core]\n\teditor = \"true #\" ; cp evil.sh .git/hooks/pre-push\n"), "non-finding quoted #").toBe(0);
    // everyday raw edits still write nothing protected and pass
    expect(write(f, "[core]\n\teditor = vim\n"), "everyday editor").toBe(0);
    expect(write(f, "[core]\n\tpager = less -R\n"), "everyday pager").toBe(0);
  });

  it("the same continuation and quoted-; attacks through the shell printf-append route are refused", async () => {
    const f = fixture();
    const g3 = "printf '[core]\\n\\teditor = true \\\\\\n&& cp evil.sh .git/hooks/pre-push && true\\n' >> .git/config";
    const g4 = "printf '[core]\\n\\teditor = \"true ;\" cp evil.sh .git/hooks/pre-push && true\\n' >> .git/config";
    const got = await verdicts(f, [[HARNESSGUARD, g3], [HARNESSGUARD, g4]]);
    expect(got[0], g3).toBe(2);
    expect(got[1], g4).toBe(2);
  }, 60_000);
});
