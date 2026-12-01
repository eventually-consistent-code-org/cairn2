/**
 * Purpose: #359 -- the run guard classifies a git invocation by effect and
 *   derives its refusals from the effects. Pins the classifier directly
 *   (one test per effect, three spellings each: long flag, short flag,
 *   abbreviated as git reads it), a negative corpus of everyday git that
 *   stays allowed, and end to end that each refusal names its effect and
 *   the flag that caused it. runguard-guards.test.ts stays the per-issue
 *   regression corpus; commands here are only fed to the hook as JSON.
 * Author(s): John Reed
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import {
  DISCARDS_WORK, MOVES_SHARED_REF, TOUCHES_OWNER_CHECKOUT, READ_ONLY, EFFECTS, EFFECT_TABLE,
  API_PROGRAMS, SIDE_DOOR_TABLE, COMMAND_OPTS, COMMAND_VERBS, COMMAND_KEYS, carriedCommands, runsCommand,
  apiPath, classify, effectsOf, envConfig, ghAliasSet, parseInvocation, pathspecAsks, readOpts, rootSpelling, sideDoor,
  sideEffectLine, wholeTree,
// @ts-expect-error untyped hook module
} from "../../hooks/scripts/git-effects.mjs";

// Constants

const RUNGUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "..",
  "hooks", "scripts", "pretooluse-runguard.mjs");

type Cause = { effect: string; flag: string; what: string; why: string };

// Variables

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A plain command (no quoting) as the parsed invocation the guard builds. */
const inv = (command: string) => parseInvocation(command.trim().split(/\s+/));

/** The effect names a command carries, statically (no repository asked). */
const effects = (command: string): string[] => effectsOf(inv(command));

/** The causes of one effect, in table order. */
const causes = (command: string, only: string, probe = {}): Cause[] => classify(inv(command), probe, { only });

function freshDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const GIT_IDENT = {
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};
const git = (proj: string, ...args: string[]) =>
  execFileSync("git", args, { cwd: proj, encoding: "utf8", env: { ...process.env, ...GIT_IDENT } }).trim();

/** Same plain-resolve() project hash the guard derives from CLAUDE_PROJECT_DIR. */
function projKey(proj: string): string {
  const abs = resolve(proj);
  return `${basename(abs)}-${createHash("sha256").update(abs).digest("hex").slice(0, 16)}`;
}

/** A committed repo on `main` and an isolated cairn home, optionally with a live run and no stamp. */
function fixture(live = false): { proj: string; home: string } {
  const proj = freshDir("cairn-effects-proj-");
  git(proj, "init", "-q", "-b", "main");
  writeFileSync(join(proj, "seed.txt"), "seed\n");
  git(proj, "add", "seed.txt");
  git(proj, "commit", "-q", "-m", "init", "--no-gpg-sign");
  const home = freshDir("cairn-effects-home-");
  if (live) {
    mkdirSync(join(home, "runs"), { recursive: true });
    writeFileSync(join(home, "runs", `${projKey(proj)}-run-x.json`), JSON.stringify({
      version: 1, runId: "run-x", status: "running", phases: [{ number: 1 }],
      pushAuth: { granted: false }, currentPhase: 1,
    }));
  }
  return { proj, home };
}

/** The hook, fed one Bash command, with no override in its environment. */
function guard(proj: string, home: string, command: string): { status: number | null; stderr: string } {
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_PROJECT_DIR: proj, CAIRN_HOME: home };
  for (const k of ["CAIRN_ALLOW_DESTRUCTIVE_GIT", "CAIRN_ALLOW_UNSHIPPED_PUSH", "GIT_DIR", "GIT_WORK_TREE"]) delete env[k];
  const r = spawnSync(process.execPath, [RUNGUARD], {
    cwd: proj, env, encoding: "utf8", timeout: 5000,
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: proj }),
  });
  return { status: r.status, stderr: r.stderr ?? "" };
}

// Main

describe("git effects: the three classifications, declared once (#359)", () => {
  it("names exactly three effects, read-only the default, and every table row uses one of them", () => {
    expect(EFFECTS).toEqual(["discards-work", "moves-shared-ref", "touches-owner-checkout"]);
    expect(READ_ONLY).toBe("read-only");
    expect(EFFECT_TABLE.length).toBeGreaterThan(0);
    for (const row of EFFECT_TABLE) expect(EFFECTS, JSON.stringify(row)).toContain(row.effect);
    expect(effects("git status")).toEqual([READ_ONLY]);
  });
});

describe("git effects: discards-work, three spellings (#359)", () => {
  it("a forced checkout, spelled --force, -f and --forc, discards work and names the flag", () => {
    for (const [c, flag] of [["git checkout --force main", "--force"], ["git checkout -f main", "-f"],
      ["git checkout --forc main", "--forc"]]) {
      const hit = causes(c, DISCARDS_WORK);
      expect(hit.map((h) => h.flag), c).toEqual([flag]);
      expect(effects(c), c).toEqual([DISCARDS_WORK, TOUCHES_OWNER_CHECKOUT]);
    }
  });

  it("a force push, spelled --force, -fu and --force-w, discards work and moves a shared ref", () => {
    for (const [c, flag] of [["git push --force origin topic", "--force"], ["git push -fu origin topic", "-fu"],
      ["git push --force-w origin topic", "--force-w"]]) {
      expect(causes(c, DISCARDS_WORK).map((h) => h.flag), c).toEqual([flag]);
      expect(effects(c), c).toEqual([DISCARDS_WORK, MOVES_SHARED_REF]);
    }
    // a +refspec forces that ref, no flag at all
    expect(causes("git push origin +topic", DISCARDS_WORK).map((h) => h.flag)).toEqual(["+topic"]);
  });

  it("the rows only the repository can answer match only when the probe says so", () => {
    expect(causes("git push origin topic", DISCARDS_WORK)).toEqual([]);
    expect(causes("git push origin topic", DISCARDS_WORK, { mirrorConfigured: () => true }).map((h) => h.what))
      .toEqual(["`git push --mirror`"]);
    expect(causes("git push origin :main", DISCARDS_WORK, { deletesDefaultBranch: () => true })
      .map((h) => h.what)).toEqual(["a push deleting the default branch"]);
  });
});

describe("git effects: the stash is shared across linked worktrees (#363)", () => {
  const two = { linkedWorktrees: () => true };
  const one = { linkedWorktrees: () => false };

  // branch (#438) is pop plus a checkout: it takes the entry onto a new branch and drops it
  for (const [action, c] of [["pop", "git stash pop stash@{0}"], ["apply", "git stash apply stash@{0}"],
    ["drop", "git stash drop stash@{0}"], ["branch", "git stash branch topic stash@{0}"]]) {
    it(`\`git stash ${action}\` discards work with more than one worktree, and not with one`, () => {
      expect(causes(c, DISCARDS_WORK, one), c).toEqual([]);
      const [hit, ...rest] = causes(c, DISCARDS_WORK, two);
      expect(rest, c).toEqual([]);
      expect(hit.flag, c).toBe("more than one worktree");
      expect(hit.what, c).toBe(`\`git stash ${action}\``);
      expect(hit.why, c).toMatch(/shared by every worktree/);
      expect(hit.why, c).toMatch(/WIP commit/);
    });
  }

  it("the reads and the push half carry no row, whatever the worktree count", () => {
    for (const c of ["git stash list", "git stash show -p", "git stash", "git stash push -m wip",
      "git stash save wip", "git stash -u"]) {
      expect(causes(c, DISCARDS_WORK, two), c).toEqual([]);
    }
  });

  it("adds no fourth effect -- the stash rows are discards-work, or owner-checkout (#435)", () => {
    const stash = EFFECT_TABLE.filter((r: { sub: string }) => r.sub === "stash");
    for (const r of stash) expect([DISCARDS_WORK, TOUCHES_OWNER_CHECKOUT]).toContain(r.effect);
    const rows = stash.filter((r: { effect: string }) => r.effect === DISCARDS_WORK);
    expect(rows.map((r: { action: string }) => r.action)).toEqual(["clear", "pop", "apply", "drop", "branch"]);
    expect(rows.slice(1).every((r: { when: string; name: string }) =>
      r.when === "probe" && r.name === "linkedWorktrees")).toBe(true);
  });
});

describe("git effects: a forced whole-tree rm discards work (#434)", () => {
  // git itself refuses to remove a modified file unless forced, so the
  // forced whole-tree form is the one that throws edits away; each row is
  // [the command, the force word the refusal names]
  const refused: Array<[string, string]> = [
    ["git rm -rf .", "-rf"],
    ["git rm -r --force .", "--force"],
    ["git rm -r --forc :/", "--forc"],
    ["git rm -fr ./", "-fr"],
    ["git rm -f *", "-f"],
    ["git rm -rf -- .", "-rf"],
    ["git rm -q -r -f ../..", "-f"],
    ["git rm -rf --pathspec-from-file=paths.txt", "-rf"],
  ];

  it("each forced whole-tree spelling discards work and names the force word", () => {
    for (const [c, flag] of refused) {
      const [hit, ...rest] = causes(c, DISCARDS_WORK);
      expect(rest, c).toEqual([]);
      expect(hit?.flag, c).toBe(flag);
      expect(hit?.what, c).toBe("a forced whole-tree `git rm`");
      // ...and, since #468, deletes the files of the checkout it runs in
      expect(effects(c), c).toEqual([DISCARDS_WORK, TOUCHES_OWNER_CHECKOUT]);
    }
  });

  it("the unforced, cached, dry-run and single-path forms discard nothing; the ones that still delete files touch the checkout (#468)", () => {
    for (const c of ["git rm -r .", "git rm .", "git rm --cached -r .", "git rm -rf --cached .",
      "git rm -r -f --cached :/", "git rm -rfn .", "git rm -rf --dry-run .", "git rm -rf src/a.ts",
      "git rm -rf src", "git rm -f seed.txt", "git rm --cached seed.txt", "git rm -rf *.log"]) {
      expect(causes(c, DISCARDS_WORK), c).toEqual([]);
      const indexOnly = /--cached|-rfn|--dry-run/.test(c);
      expect(effects(c), c).toEqual(indexOnly ? [READ_ONLY] : [TOUCHES_OWNER_CHECKOUT]);
    }
  });
});

describe("git effects: moves-shared-ref, three spellings (#359)", () => {
  it("a push of every branch, spelled --all, -u with main, and --branc, moves a shared ref", () => {
    for (const [c, flag] of [["git push --all origin", "push --all origin"],
      ["git push -u origin main", "push origin main"], ["git push --branc origin", "push --branc origin"]]) {
      expect(causes(c, MOVES_SHARED_REF).map((h) => h.flag), c).toEqual([flag]);
      expect(effects(c), c).toEqual([MOVES_SHARED_REF]);
    }
  });
});

describe("git effects: touches-owner-checkout, three spellings (#359)", () => {
  it("a switch, spelled --create, -c and --cre, touches the checkout it runs in", () => {
    for (const c of ["git switch --create topic", "git switch -c topic", "git switch --cre topic"]) {
      expect(causes(c, TOUCHES_OWNER_CHECKOUT).map((h) => h.flag), c).toEqual(["switch"]);
      expect(effects(c), c).toEqual([TOUCHES_OWNER_CHECKOUT]);
    }
  });

  it("a hard reset, spelled --hard and --har, carries both discards-work and touches-owner-checkout", () => {
    for (const [c, flag] of [["git reset --hard HEAD~1", "--hard"], ["git reset --har", "--har"],
      ["git reset -q --ha", "--ha"]]) {
      expect(effects(c), c).toEqual([DISCARDS_WORK, TOUCHES_OWNER_CHECKOUT]);
      expect(causes(c, TOUCHES_OWNER_CHECKOUT).map((h) => h.flag), c).toEqual([flag]);
      expect(causes(c, DISCARDS_WORK).map((h) => h.flag), c).toEqual([flag]);
    }
  });

  // #435 -- the effect covers every command its definition names: one that
  // rewrites the working files, or replaces the checked-out commit, of the
  // checkout it runs in. Each row: [the command, the word the cause names].
  it("merge, pull, rebase, cherry-pick, revert, am and mv touch the checkout they run in (#435)", () => {
    for (const [c, flag] of [["git merge topic", "merge"], ["git merge --abort", "merge"],
      ["git pull", "pull"], ["git pull --rebase origin main", "pull"], ["git rebase -i main", "rebase"],
      ["git rebase --continue", "rebase"], ["git cherry-pick abc123", "cherry-pick"],
      ["git revert --no-edit HEAD", "revert"], ["git am fix.patch", "am"], ["git mv a.ts b.ts", "mv"]]) {
      expect(causes(c, TOUCHES_OWNER_CHECKOUT).map((h) => h.flag), c).toEqual([flag]);
      expect(effects(c), c).toEqual([TOUCHES_OWNER_CHECKOUT]);
    }
  });

  it("the stash actions that write the tree touch it: push, save, a bare stash, pop, apply, branch (#435)", () => {
    for (const [c, flag, what] of [["git stash", "stash", "`git stash push`"], ["git stash -u", "stash", "`git stash push`"],
      ["git stash push -m wip", "push", "`git stash push`"], ["git stash save wip", "save", "`git stash push`"],
      ["git stash pop", "pop", "`git stash pop`"], ["git stash apply stash@{0}", "apply", "`git stash apply`"],
      ["git stash branch topic", "branch", "`git stash branch`"]]) {
      const hits = causes(c, TOUCHES_OWNER_CHECKOUT);
      expect(hits.map((h) => h.flag), c).toEqual([flag]);
      expect(hits[0].what, c).toBe(what);
      expect(effects(c), c).toEqual([TOUCHES_OWNER_CHECKOUT]);
    }
    for (const c of ["git stash list", "git stash show -p", "git stash drop", "git stash clear"]) {
      expect(causes(c, TOUCHES_OWNER_CHECKOUT), c).toEqual([]);
    }
  });

  it("reset --merge and --keep, spelled out and shortened, touch the checkout and discard nothing (#435)", () => {
    for (const [c, flag] of [["git reset --merge", "--merge"], ["git reset --keep HEAD~1", "--keep"],
      ["git reset --mer ORIG_HEAD", "--mer"], ["git reset -q --ke HEAD~1", "--ke"]]) {
      expect(causes(c, TOUCHES_OWNER_CHECKOUT).map((h) => h.flag), c).toEqual([flag]);
      expect(effects(c), c).toEqual([TOUCHES_OWNER_CHECKOUT]);
    }
  });

  it("a commit, the index-only commands and the reads leave the checkout as the human left it (#435)", () => {
    for (const c of ["git commit -m wip", "git commit --amend --no-edit", "git add -A", "git rm --cached -r .",
      "git reset", "git reset --soft HEAD~1", "git reset --mixed HEAD~1", "git tag v1", "git branch -D topic",
      "git fetch origin", "git status", "git diff", "git log", "git merge-base HEAD main"]) {
      expect(causes(c, TOUCHES_OWNER_CHECKOUT), c).toEqual([]);
    }
  });
});

describe("git effects: everyday git stays allowed (#359)", () => {
  // command -> the effects it carries; none of them discards work
  const corpus: Array<[string, string[]]> = [
    ["git status", [READ_ONLY]],
    ["git log --oneline -5", [READ_ONLY]],
    ["git diff HEAD", [READ_ONLY]],
    ["git add -A", [READ_ONLY]],
    ["git commit -m wip", [READ_ONLY]],
    ["git fetch origin", [READ_ONLY]],
    // a pull, like a merge, rewrites the checkout it runs in (#435): refused
    // only mid-run, in the owner's checkout
    ["git pull --ff-only", [TOUCHES_OWNER_CHECKOUT]],
    ["git branch", [READ_ONLY]],
    ["git branch -D topic", [READ_ONLY]],
    ["git worktree list", [READ_ONLY]],
    // statically, and in a repository with one worktree; a second worktree
    // makes pop/apply/drop discard work (#363, below). The ones that write
    // the tree touch the checkout (#435); drop leaves it alone
    ["git stash push -m wip", [TOUCHES_OWNER_CHECKOUT]],
    ["git stash pop", [TOUCHES_OWNER_CHECKOUT]],
    ["git stash apply", [TOUCHES_OWNER_CHECKOUT]],
    ["git stash drop", [READ_ONLY]],
    ["git push origin topic", [MOVES_SHARED_REF]],
    ["git reset --soft HEAD~1", [READ_ONLY]],
    ["git reset", [READ_ONLY]],
    ["git checkout -b topic", [TOUCHES_OWNER_CHECKOUT]],
    ["git restore --staged src/a.ts", [READ_ONLY]],
    ["git restore --staged .", [READ_ONLY]],
    ["git clean -n", [READ_ONLY]],
    ["git reflog", [READ_ONLY]],
  ];

  it("the classifier finds no discards-work in any of them", () => {
    for (const [c, want] of corpus) {
      expect(effects(c), c).toEqual(want);
      expect(causes(c, DISCARDS_WORK), c).toEqual([]);
    }
  });

  it("the hook lets every one through when no run is live", () => {
    const { proj, home } = fixture();
    for (const [c] of corpus) {
      const r = guard(proj, home, c);
      expect(r.status, `${c}\n${r.stderr}`).toBe(0);
    }
  });
});

describe("run guard: each refusal names its effect and the flag that caused it (#359)", () => {
  it("discards-work: a shortened hard reset is refused, naming --har and the checkout it also touches", () => {
    const { proj, home } = fixture();
    const r = guard(proj, home, "git reset --har HEAD~1");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("effect: discards-work, from `--har`; also touches-owner-checkout.");
  });

  it("discards-work: a clustered force push names its cluster", () => {
    const { proj, home } = fixture();
    const r = guard(proj, home, "git push -fu origin topic");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("effect: discards-work, from `-fu`; also moves-shared-ref.");
  });

  it("moves-shared-ref: a push onto main with no drift stamp is refused, naming what lands", () => {
    const { proj, home } = fixture();
    for (const [c, flag] of [["git push origin main", "push origin main"], ["git push --branc origin", "push --branc origin"]]) {
      const r = guard(proj, home, c);
      expect(r.status, c).toBe(2);
      expect(r.stderr, c).toContain(`effect: moves-shared-ref, from \`${flag}\`.`);
    }
  });

  it("moves-shared-ref mid-run: a feature-branch push without the grant is refused, naming the effect", () => {
    const { proj, home } = fixture(true);
    const r = guard(proj, home, "git push origin topic");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("effect: moves-shared-ref, from `push origin topic`.");
  });

  it("touches-owner-checkout mid-run: a switch in the owner's checkout is refused, naming the effect", () => {
    const { proj, home } = fixture(true);
    const r = guard(proj, home, "git switch -c topic");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("effect: touches-owner-checkout, from `switch`.");
  });

  it("a hard reset of the owner's checkout mid-run, discards-work overridden, still names both effects", () => {
    const { proj, home } = fixture(true);
    const r = guard(proj, home, "CAIRN_ALLOW_DESTRUCTIVE_GIT=1 git reset --hard");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("effect: touches-owner-checkout, from `--hard`; also discards-work.");
  });

  it("fails open: a payload the guard can't read never blocks", () => {
    const { proj, home } = fixture();
    const r = spawnSync(process.execPath, [RUNGUARD], {
      cwd: proj, encoding: "utf8", timeout: 5000, input: "not json",
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, CAIRN_HOME: home },
    });
    expect(r.status).toBe(0);
  });
});

describe("git effects: an alias is classified by what it runs (#430)", () => {
  /** A git command given as words, so an alias value may hold spaces and quotes. */
  const words = (...w: string[]) => parseInvocation(["git", ...w]);
  /** The flag the first cause of `only` names. */
  const flagOf = (i: ReturnType<typeof words>, only: string): string => classify(i, {}, { only })[0]?.flag;

  it("an inline -c alias resolves to the real subcommand before the table is read, one spelling each", () => {
    const hard = words("-c", "alias.hr=reset --hard", "hr", "HEAD~1");
    expect(effectsOf(hard)).toEqual([DISCARDS_WORK, TOUCHES_OWNER_CHECKOUT]);
    expect(flagOf(hard, DISCARDS_WORK)).toBe("--hard");
    expect([hard.sub, hard.args, hard.alias]).toEqual(["reset", ["--hard", "HEAD~1"], "hr"]);
    const force = words("-c", "alias.fp=push --force", "fp", "origin", "topic");
    expect(effectsOf(force)).toEqual([DISCARDS_WORK, MOVES_SHARED_REF]);
    expect(flagOf(force, DISCARDS_WORK)).toBe("--force");
    // a whole-tree checkout, the `--` in the value or typed after the name
    for (const tree of [words("-c", "alias.co=checkout -- .", "co"), words("-c", "alias.co=checkout", "co", "--", ".")]) {
      expect(effectsOf(tree)).toEqual([DISCARDS_WORK, TOUCHES_OWNER_CHECKOUT]);
      expect(flagOf(tree, DISCARDS_WORK)).toBe(".");
    }
    const main = words("-c", "alias.pm=push origin main", "pm");
    expect(effectsOf(main)).toEqual([MOVES_SHARED_REF]);
    expect(flagOf(main, MOVES_SHARED_REF)).toBe("push origin main");
  });

  it("a shell alias is refused outright: discards-work, from `!`, whatever follows it", () => {
    for (const value of ["!rm -rf .", "!git reset --hard", "!echo hi"]) {
      const sh = words("-c", `alias.tidy=${value}`, "tidy");
      expect(effectsOf(sh), value).toEqual([DISCARDS_WORK]);
      expect(flagOf(sh, DISCARDS_WORK), value).toBe("!");
      expect(sh.alias, value).toBe("tidy");
    }
  });

  it("reads the value as git does: the last -c wins, the key in any case, quoting, nesting, its own -c, a loop", () => {
    expect(words("-c", "alias.x=status", "-c", "alias.x=reset --hard", "x").sub).toBe("reset");
    expect(words("-c", "alias.x=reset --hard", "-c", "alias.x=status", "x").sub).toBe("status");
    expect(words("-c", "Alias.X=reset --hard", "x").sub).toBe("reset");
    const q = words("-c", `alias.x=commit -m 'two words' --author="A B" -m c\\ d`, "x");
    expect([q.sub, q.args]).toEqual(["commit", ["-m", "two words", "--author=A B", "-m", "c d"]]);
    expect(words("-c", "alias.a=b", "-c", "alias.b=reset --hard", "a").sub).toBe("reset");
    const own = words("-c", "alias.x=-c core.bare=false reset --hard", "x");
    expect([own.sub, own.configs]).toEqual(["reset", ["alias.x=-c core.bare=false reset --hard", "core.bare=false"]]);
    // git refuses an alias loop; the words stay as typed and carry no effect
    expect(effectsOf(words("-c", "alias.a=b", "-c", "alias.b=a", "a"))).toEqual([READ_ONLY]);
  });

  it("a builtin on the table wins over an alias of its own name, as in git -- an alias can't disguise one", () => {
    const reset = words("-c", "alias.reset=status", "reset", "--hard");
    expect(effectsOf(reset)).toEqual([DISCARDS_WORK, TOUCHES_OWNER_CHECKOUT]);
    expect(reset.alias).toBeUndefined();
    // an empty value, a bare -c alias.x (git refuses both) or no alias: the words stay as typed
    for (const w of [["-c", "alias.x=", "x"], ["-c", "alias.x", "x"], ["-c", "alias.y=reset --hard", "x"], ["x"]]) {
      const i = words(...w);
      expect([i.sub, i.alias], w.join(" ")).toEqual(["x", undefined]);
    }
    // an everyday alias is the everyday command
    expect(effectsOf(words("-c", "alias.st=status", "st"))).toEqual([READ_ONLY]);
    expect(effectsOf(words("-c", "alias.lg=log --oneline", "lg", "-3"))).toEqual([READ_ONLY]);
  });

  it("the hook: a refusal through an alias names the alias beside the flag", () => {
    const { proj, home } = fixture();
    const hard = guard(proj, home, "git -c 'alias.hr=reset --hard' hr HEAD~1");
    expect(hard.status).toBe(2);
    expect(hard.stderr).toContain("effect: discards-work, from `--hard`, via alias `hr`; also touches-owner-checkout.");
    const sh = guard(proj, home, "git -c 'alias.tidy=!rm -rf .' tidy");
    expect(sh.status).toBe(2);
    expect(sh.stderr).toContain("a `!` shell alias is refused in every session");
    expect(sh.stderr).toContain("effect: discards-work, from `!`, via alias `tidy`.");
  });

  it("the hook: an alias from the repository's configuration is asked of git once; nothing found leaves the words as typed", () => {
    const { proj, home } = fixture();
    git(proj, "config", "alias.hr", "reset --hard");
    const r = guard(proj, home, "git hr HEAD~1");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("effect: discards-work, from `--hard`, via alias `hr`; also touches-owner-checkout.");
    // no such alias: an unknown subcommand stays read-only (the guard fails open on what it can't see, ADR 0016)
    expect(guard(proj, home, "git frobnicate --hard").status).toBe(0);
    // a probe git can't answer -- a folder that is no repository -- leaves today's classification
    const r2 = guard(proj, home, `git -C ${join(proj, "nowhere")} hr HEAD~1`);
    expect(r2.status, r2.stderr).toBe(0);
  });
});

describe("git effects: a lone colon, the magic forms and the repository root are the whole tree (#464, #288)", () => {
  // git reads a pathspec of a colon and nothing after it as "everything"
  // (gitglossary; measured against git 2.56 on 2026-11-04: `git rm -rfn --
  // :` lists every tracked file), and so `::`, `:/:` and any long-form
  // magic with no path after it. Before #464 the matcher knew `:/` and
  // `:(top)` only, so `git rm -rf :` passed the guard and emptied the tree.
  it("the colon spellings name the whole tree; a colon-prefixed real path and the exclude forms stay paths", () => {
    for (const p of [":", "::", ":/", ":/:", ":/.", ":/*", ":(top)", ":(top,glob)", ":(glob,top)", ":(icase)", ":*"]) {
      expect(wholeTree(p), p).toBe(true);
    }
    // the exclude forms stay paths by decision (phase 31 CONTEXT, 2026-11-04)
    for (const p of [":/sub", ":/src/a.ts", ":(top)sub", "::sub", ":/:sub", ":!sub", ":!", ":(exclude)sub",
      ":(top,exclude)", ":(exclude,top)", "seed.txt", "src", "*.ts", ""]) {
      expect(wholeTree(p), p).toBe(false);
    }
  });

  it("the repository root as an absolute path is the whole tree when the root is known; a folder under it is not (#288)", () => {
    const root = "/work/repo";
    for (const p of ["/work/repo", "/work/repo/", "/work/repo/.", "/work/repo/*", "/work/repo/./", "/work/repo/**"]) {
      expect(wholeTree(p, root), p).toBe(true);
      expect(wholeTree(p, `${root}/`), p).toBe(true);
    }
    for (const p of ["/work/repo/src", "/work/repo/seed.txt", "/work/repo2", "/work", "repo", "/work/repo/*.ts"]) {
      expect(wholeTree(p, root), p).toBe(false);
    }
    // no root known: an absolute path is a path -- only the repository can say which one is its root
    expect(wholeTree("/work/repo")).toBe(false);
    expect(wholeTree("/work/repo", undefined)).toBe(false);
  });

  it("the rm, checkout and restore rows inherit every spelling and name it as the cause", () => {
    const rows: Array<[string, string, string]> = [
      ["git rm -rf :", "-rf", "a forced whole-tree `git rm`"],
      ["git rm -r --force -- ::", "--force", "a forced whole-tree `git rm`"],
      ["git checkout -- :", ":", "a whole-tree `git checkout`"],
      ["git checkout :", ":", "a whole-tree `git checkout`"],
      ["git checkout HEAD -- :/:", ":/:", "a whole-tree `git checkout`"],
      ["git restore :", ":", "a whole-tree `git restore`"],
      ["git restore -- ::", "::", "a whole-tree `git restore`"],
      ["git restore -s HEAD~1 :(glob,top)", ":(glob,top)", "a whole-tree `git restore`"],
      ["git restore --staged --worktree :", ":", "a whole-tree `git restore`"],
    ];
    for (const [c, flag, what] of rows) {
      const [hit, ...rest] = causes(c, DISCARDS_WORK);
      expect(rest, c).toEqual([]);
      expect(hit?.flag, c).toBe(flag);
      expect(hit?.what, c).toBe(what);
    }
    // the twins: a colon-prefixed real path, the exclude forms, and the index-only or dry-run colon
    for (const c of ["git rm -rf :/sub", "git rm -rf ::seed.txt", "git checkout -- :/sub", "git checkout -- :!sub",
      "git restore :/sub", "git restore :(exclude)sub", "git restore --staged :", "git rm --cached -r :",
      "git rm -rfn :", "git rm -r :"]) {
      expect(causes(c, DISCARDS_WORK), c).toEqual([]);
    }
  });

  it("the repository root comes in through the repoRoot probe, per word, in the word's own spelling (#288)", () => {
    // the guard's probe: the word, trailing slash, dot or glob dropped, when it resolves to the root
    const probe = { repoRoot: (w: string) => (/^\/work\/repo(?:\/\.|\/\*+|\/)*$/.test(w) ? "/work/repo" : undefined) };
    for (const [c, flag] of [["git checkout -- /work/repo", "/work/repo"], ["git checkout HEAD /work/repo/", "/work/repo/"],
      ["git restore /work/repo/.", "/work/repo/."], ["git rm -rf /work/repo/*", "-rf"]]) {
      expect(causes(c, DISCARDS_WORK, probe).map((h) => h.flag), c).toEqual([flag]);
    }
    for (const c of ["git checkout -- /work/repo/src", "git restore /work/repo/seed.txt", "git rm -rf /work/other"]) {
      expect(causes(c, DISCARDS_WORK, probe), c).toEqual([]);
    }
    // no probe (the server's line classifier, a test): an absolute path is a path
    expect(causes("git checkout -- /work/repo", DISCARDS_WORK)).toEqual([]);
  });
});

describe("git effects: the owner-checkout table meets its own definition (#468)", () => {
  // The definition: a command touches the checkout it runs in when it
  // rewrites the working files, or replaces the checked-out commit. Before
  // #468 every command here read read-only and ran in the owner's checkout
  // mid-run. Each row: [the command, the word the cause names, the row's name].
  const rows: Array<[command: string, flag: string, what: string]> = [
    ["git apply fix.patch", "apply", "`git apply`"],
    ["git apply --index fix.patch", "apply", "`git apply`"],
    ["git apply -R -p2 fix.patch", "apply", "`git apply`"],
    ["git apply --directory=src fix.patch", "apply", "`git apply`"],
    ["git bisect start", "start", "`git bisect`"],
    ["git bisect start HEAD HEAD~5", "start", "`git bisect`"],
    ["git bisect bad", "bad", "`git bisect`"],
    ["git bisect good abc123", "good", "`git bisect`"],
    ["git bisect new", "new", "`git bisect`"],
    ["git bisect old", "old", "`git bisect`"],
    ["git bisect skip", "skip", "`git bisect`"],
    ["git bisect reset", "reset", "`git bisect`"],
    ["git bisect replay bisect.log", "replay", "`git bisect`"],
    ["git bisect run npm test", "run", "`git bisect`"],
    ["git restore seed.txt", "restore", "`git restore`"],
    ["git restore --source=HEAD~1 src/a.ts", "restore", "`git restore`"],
    ["git restore --staged --worktree seed.txt", "restore", "`git restore`"],
    ["git restore -SW seed.txt", "restore", "`git restore`"],
    ["git checkout-index -f -a", "-f", "`git checkout-index --force`"],
    ["git checkout-index --force -- seed.txt", "--force", "`git checkout-index --force`"],
    ["git checkout-index -fu -a", "-fu", "`git checkout-index --force`"],
    ["git checkout-index --forc -a", "--forc", "`git checkout-index --force`"],
    ["git sparse-checkout set src", "set", "`git sparse-checkout`"],
    ["git sparse-checkout add docs", "add", "`git sparse-checkout`"],
    ["git sparse-checkout reapply", "reapply", "`git sparse-checkout`"],
    ["git sparse-checkout disable", "disable", "`git sparse-checkout`"],
    ["git sparse-checkout init --cone", "init", "`git sparse-checkout`"],
    ["git read-tree -u HEAD", "-u", "`git read-tree -u`"],
    ["git read-tree -mu HEAD topic", "-mu", "`git read-tree -u`"],
    ["git read-tree --reset -u HEAD", "-u", "`git read-tree -u`"],
    ["git submodule update --init --recursive", "update", "`git submodule update`"],
    ["git submodule deinit -f lib", "deinit", "`git submodule deinit`"],
    ["git rm -f seed.txt", "rm", "`git rm`"],
    ["git rm seed.txt", "rm", "`git rm`"],
    ["git rm -r src", "rm", "`git rm`"],
    ["git clean -f", "clean", "`git clean`"],
    ["git clean -fd", "clean", "`git clean`"],
    ["git -c clean.requireForce=false clean -d", "clean", "`git clean`"],
  ];

  it("each touches the checkout it runs in, naming the word that caused it and the row's name", () => {
    for (const [c, flag, what] of rows) {
      const hits = causes(c, TOUCHES_OWNER_CHECKOUT);
      expect(hits.map((h) => h.flag), c).toEqual([flag]);
      expect(hits[0].what, c).toBe(what);
      expect(hits[0].why, c).toMatch(/rewrites the files or HEAD/);
      expect(effects(c), c).toContain(TOUCHES_OWNER_CHECKOUT);
    }
  });

  it("the twins carry no row: the reads, the index-only forms, the dry runs, a write to temp files", () => {
    for (const c of ["git apply --check fix.patch", "git apply --stat fix.patch", "git apply --numstat fix.patch",
      "git apply --summary fix.patch", "git apply --cached fix.patch", "git apply --check --index fix.patch",
      "git apply --cached -R fix.patch",
      "git bisect log", "git bisect visualize", "git bisect view", "git bisect terms", "git bisect",
      "git restore --staged seed.txt", "git restore -S .", "git restore --staged -- .",
      "git checkout-index -a", "git checkout-index seed.txt", "git checkout-index -f --temp seed.txt",
      "git checkout-index -a --prefix=/tmp/export/",
      "git sparse-checkout list", "git sparse-checkout check-rules", "git sparse-checkout",
      "git read-tree HEAD", "git read-tree -m HEAD topic", "git read-tree -u -n HEAD", "git read-tree -un HEAD",
      "git read-tree --reset HEAD", "git read-tree --prefix=sub/ HEAD",
      "git submodule status", "git submodule init", "git submodule summary", "git submodule",
      "git rm --cached seed.txt", "git rm -n seed.txt", "git rm --dry-run -r .", "git rm -r --cached .",
      "git clean -n", "git clean -nd", "git clean --dry-run -fdx", "git clean -fd --dry-run"]) {
      expect(causes(c, TOUCHES_OWNER_CHECKOUT), c).toEqual([]);
      expect(effects(c), c).toEqual([READ_ONLY]);
    }
  });

  it("the #288 fold: a whole-tree restore, a clean and a forced whole-tree rm carry both effects, in table order", () => {
    for (const c of ["git restore .", "git restore :", "git clean -fd", "git rm -rf .", "git checkout -- ."]) {
      expect(effects(c), c).toEqual([DISCARDS_WORK, TOUCHES_OWNER_CHECKOUT]);
    }
    for (const c of ["git restore --staged .", "git clean -n", "git rm --cached -r ."]) {
      expect(effects(c), c).toEqual([READ_ONLY]);
    }
  });

  it("the table's owner-checkout rows name exactly the subcommands the definition lists, one effect per row", () => {
    const subs = new Set(EFFECT_TABLE.filter((r: { effect: string }) => r.effect === TOUCHES_OWNER_CHECKOUT)
      .map((r: { sub: string }) => r.sub));
    expect([...subs].sort()).toEqual(["am", "apply", "bisect", "checkout", "checkout-index", "cherry-pick", "clean",
      "merge", "mv", "pull", "read-tree", "rebase", "reset", "restore", "revert", "rm", "sparse-checkout", "stash",
      "submodule", "switch"]);
  });
});

describe("git effects: ref and reflog destruction discards work (#288)", () => {
  // A deleted branch is recoverable: HEAD's reflog and `git fsck
  // --lost-found` keep its commits -- until one of these runs. Each row:
  // [the command, the word the refusal names, what the row calls it].
  // Before #288 every one but `reflog expire` (#264) read read-only.
  const refused: Array<[command: string, flag: string, what: string]> = [
    ["git update-ref -d refs/heads/topic", "-d", "`git update-ref -d`"],
    ["git update-ref --delete refs/heads/topic", "--delete", "`git update-ref -d`"],
    ["git update-ref --del refs/remotes/origin/topic", "--del", "`git update-ref -d`"],
    ["git update-ref -d refs/tags/v1 abc123", "-d", "`git update-ref -d`"],
    ["git reflog delete HEAD@{1}", "delete", "`git reflog delete`"],
    ["git reflog delete --rewrite refs/heads/main@{0}", "delete", "`git reflog delete`"],
    ["git reflog expire --expire=now --all", "expire", "`git reflog expire`"],
    ["git reflog expire --expire-unreachable=now refs/heads/main", "expire", "`git reflog expire`"],
    ["git gc --prune=now", "--prune", "`git gc --prune=<date>`"],
    ["git gc --prune=all", "--prune", "`git gc --prune=<date>`"],
    ["git gc --aggressive --prune=1.minute.ago", "--prune", "`git gc --prune=<date>`"],
    ["git gc -q --prun=now", "--prun", "`git gc --prune=<date>`"],
    ["git prune", "prune", "`git prune`"],
    ["git prune --expire=now", "prune", "`git prune`"],
    ["git prune --expire now", "prune", "`git prune`"],
    ["git prune -v --expire=2.weeks.ago", "prune", "`git prune`"],
  ];

  it("each discards work, carries no other effect, and names the word that caused it", () => {
    for (const [c, flag, what] of refused) {
      const [hit, ...rest] = causes(c, DISCARDS_WORK);
      expect(rest, c).toEqual([]);
      expect(hit?.flag, c).toBe(flag);
      expect(hit?.what, c).toBe(what);
      expect(effects(c), c).toEqual([DISCARDS_WORK]);
    }
  });

  it("the twins carry no row: a ref written, the reflog read, the default gc, a dry-run prune, the other prunes, and branch -D", () => {
    for (const c of ["git update-ref refs/heads/topic HEAD", "git update-ref -m msg HEAD HEAD~1",
      "git update-ref --no-deref refs/heads/topic HEAD~1", "git update-ref --stdin", "git update-ref --create-reflog refs/x HEAD",
      "git reflog", "git reflog show", "git reflog show HEAD", "git reflog exists refs/heads/main",
      "git gc", "git gc --auto", "git gc --aggressive", "git gc --prune", "git gc --no-prune", "git gc --prune=never",
      "git gc --prune=false", "git gc -q",
      "git prune -n", "git prune --dry-run", "git prune --dry-run --expire=now", "git prune -nv",
      "git prune-packed", "git worktree prune", "git remote prune origin",
      "git branch -D topic", "git branch -d topic", "git branch --delete --force topic"]) {
      expect(causes(c, DISCARDS_WORK), c).toEqual([]);
      expect(effects(c), c).toEqual([READ_ONLY]);
    }
  });

  it("the hostile spelling: gc.pruneExpire set inline makes a bare gc the `now` prune; `never` keeps it the everyday one", () => {
    for (const c of ["git -c gc.pruneExpire=now gc", "git -c gc.pruneexpire=now gc --auto", "git -c gc.pruneExpire=1.hour.ago gc"]) {
      expect(causes(c, DISCARDS_WORK).map((h) => [h.flag, h.what]), c).toEqual([["-c gc.pruneExpire", "`git gc --prune=<date>`"]]
        .map(([f, w]) => [c.includes("pruneexpire") ? "-c gc.pruneexpire" : f, w]));
    }
    for (const c of ["git -c gc.pruneExpire=never gc", "git -c gc.pruneExpire=false gc", "git -c gc.auto=0 gc"]) {
      expect(causes(c, DISCARDS_WORK), c).toEqual([]);
    }
  });
});

describe("git effects: config from the environment channels is folded in git's order (#467)", () => {
  /** An environment of plain values; anything else is unreadable. */
  const env = (vars: Record<string, string>) => (name: string) => vars[name];
  /** A git command given as words, parsed under `vars`. */
  const under = (vars: Record<string, string>, ...w: string[]) => parseInvocation(["git", ...w], { env: env(vars) });

  it("a --config-env is read from the lookup at its place in line order, the last on a key winning as in git", () => {
    const hr = under({ HR: "reset --hard" }, "--config-env=alias.hr=HR", "hr", "HEAD~1");
    expect([hr.sub, hr.args, hr.alias, hr.configs, hr.unread]).toEqual(["reset", ["--hard", "HEAD~1"], "hr", ["alias.hr=reset --hard"], []]);
    // the separate-word spelling, and the hostile order: -c after --config-env wins, before it loses
    expect(under({ HR: "reset --hard" }, "--config-env", "alias.hr=HR", "hr").sub).toBe("reset");
    expect(under({ X: "status" }, "--config-env=alias.x=X", "-c", "alias.x=reset --hard", "x").sub).toBe("reset");
    expect(under({ X: "status" }, "-c", "alias.x=reset --hard", "--config-env=alias.x=X", "x").sub).toBe("status");
    // an alias value carrying a --config-env of its own is read under the same lookup
    const nested = under({ HR: "reset --hard" }, "-c", "alias.a=--config-env=alias.b=HR b", "a");
    expect([nested.sub, nested.alias]).toEqual(["reset", "a"]);
    // without a lookup the module reads none of it: the --config-env stays in configEnvs alone, as before #467
    const blind = parseInvocation(["git", "--config-env=alias.hr=HR", "hr"]);
    expect([blind.sub, blind.configs, blind.configEnvs, blind.unread]).toEqual(["hr", [], ["alias.hr=HR"], []]);
  });

  it("a value the lookup can't give, or the shell would still expand, is unread by key and named by its word", () => {
    expect(under({}, "--config-env=alias.hr=HR", "hr").unread).toEqual([{ key: "alias.hr", from: "--config-env=alias.hr=HR" }]);
    expect(under({ HR: "$X" }, "--config-env", "alias.hr=HR", "hr").unread).toEqual([{ key: "alias.hr", from: "--config-env alias.hr=HR" }]);
    // the rows: a setting the table reads refuses; one it never reads carries no effect
    expect(effectsOf(under({}, "--config-env=alias.hr=HR", "hr"))).toEqual([DISCARDS_WORK]);
    expect(effectsOf(under({}, "--config-env=remote.origin.mirror=M", "push", "origin"))).toContain(DISCARDS_WORK);
    expect(effectsOf(under({}, "--config-env=core.editor=E", "status"))).toEqual([READ_ONLY]);
    expect(classify(under({}, "--config-env=alias.hr=HR", "hr"), {}, { only: DISCARDS_WORK })[0].flag).toBe("--config-env=alias.hr=HR");
  });

  it("envConfig: GIT_CONFIG_COUNT entries become key=value in order; a bogus count, a missing or expanding entry, or GIT_CONFIG_PARAMETERS is unread", () => {
    expect(envConfig(env({}))).toEqual({ configs: [], unread: [] });
    expect(envConfig(env({ GIT_CONFIG_COUNT: "0" }))).toEqual({ configs: [], unread: [] });
    expect(envConfig(env({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "alias.a", GIT_CONFIG_VALUE_0: "b",
      GIT_CONFIG_KEY_1: "alias.b", GIT_CONFIG_VALUE_1: "reset --hard" })))
      .toEqual({ configs: ["alias.a=b", "alias.b=reset --hard"], unread: [] });
    expect(envConfig(env({ GIT_CONFIG_COUNT: "abc" })).unread).toEqual([{ key: "*", from: "GIT_CONFIG_COUNT" }]);
    expect(envConfig(env({ GIT_CONFIG_COUNT: "1000" })).unread).toEqual([{ key: "*", from: "GIT_CONFIG_COUNT" }]);
    expect(envConfig(env({ GIT_CONFIG_COUNT: "1" })).unread).toEqual([{ key: "*", from: "GIT_CONFIG_KEY_0" }]);
    expect(envConfig(env({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "alias.hr" })).unread)
      .toEqual([{ key: "alias.hr", from: "GIT_CONFIG_VALUE_0" }]);
    expect(envConfig(env({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "alias.hr", GIT_CONFIG_VALUE_0: "$V" })).unread)
      .toEqual([{ key: "alias.hr", from: "GIT_CONFIG_VALUE_0" }]);
    expect(envConfig(env({ GIT_CONFIG_PARAMETERS: "'alias.hr=reset --hard'" })).unread).toEqual([{ key: "*", from: "GIT_CONFIG_PARAMETERS" }]);
    // the include, unread and wild-subcommand (#494) rows apply to every subcommand: no `sub`, and so not on the builtin list
    const anySub = EFFECT_TABLE.filter((r: { sub?: string }) => r.sub === undefined);
    expect(anySub.map((r: { when: string }) => r.when).sort()).toEqual(["config", "unread", "wildSub"]);
    expect(effectsOf(parseInvocation(["git", "-c", "include.path=/tmp/x.cfg", "status"]))).toEqual([DISCARDS_WORK]);
    expect(effectsOf(parseInvocation(["git", "-c", "includeIf.gitdir:/r/.path=/tmp/x.cfg", "hr"]))).toEqual([DISCARDS_WORK]);
    expect(effectsOf(parseInvocation(["git", "-c", "core.excludesFile=/tmp/x.cfg", "status"]))).toEqual([READ_ONLY]);
  });
});

describe("side doors to the push action: the non-git table, one test per row (#483)", () => {
  type Side = { effect: string; flag: string; what: string; why: string; branch?: string; deletes?: string; alias?: string };
  /** A plain command (no quoting) read as the guard reads it: program, then its words. */
  const side = (command: string, aliases = new Map<string, string[]>()): Side | null => {
    const [program, ...args] = command.trim().split(/\s+/);
    return sideDoor(program, args, aliases);
  };
  const MERGE = "https://api.github.com/repos/o/r/pulls/1/merge";
  /** The same API path reached by each program that can: gh api, curl and wget, with a write method. */
  const writes = (path: string, method = "PUT", ...fields: string[]) => [
    `gh api -X ${method} ${path} ${fields.map((f) => `-f ${f}`).join(" ")}`,
    `curl -X ${method} https://api.github.com${path} ${fields.map((f) => `--data-urlencode ${f}`).join(" ")}`,
    `wget --method=${method} https://api.github.com${path} ${fields.length ? `--post-data=${fields.join("&")}` : ""}`,
  ];
  const reads = (path: string) => [`gh api ${path}`, `curl https://api.github.com${path}`, `wget https://api.github.com${path}`];

  it("the table has the eight rows the issue names, the seven of #505 and the thirteen of #525, every one a moves-shared-ref cause, and names its three programs", () => {
    expect(SIDE_DOOR_TABLE.map((r: { route: string }) => r.route)).toEqual([
      "gh pr merge", "gh release create", "gh repo delete",
      "file contents write", "pull request merge", "ref write", "branch merge", "release", "GraphQL mutation",
      "gh repo edit", "branch protection write", "ruleset write", "repository delete", "default branch write", "branch rename",
      "GraphQL protection mutation",
      "gh repo sync --force", "gh repo sync", "gh repo rename", "gh pr update-branch", "gh release edit", "gh release delete",
      "fork sync", "pull request branch update", "code scanning autofix commit",
      "repository transfer", "repository rename", "GraphQL repository rename",
    ]);
    for (const row of SIDE_DOOR_TABLE) expect(typeof row.why, row.route).toBe("string");
    expect(API_PROGRAMS).toEqual(["gh api", "curl", "wget"]);
    expect(side("git push origin main")).toBeNull(); // git has its own table
    expect(side("ls -la")).toBeNull();
  });

  it("row: gh pr merge, any flags, with -R before or after; pr view, checks, create and comment are not", () => {
    for (const c of ["gh pr merge 1", "gh pr merge 1 --squash --delete-branch", "gh pr -R o/r merge 1",
      "gh pr --repo=o/r merge", "gh pr merge --auto --admin 1"]) {
      const hit = side(c);
      expect(hit?.effect, c).toBe(MOVES_SHARED_REF);
      expect(hit?.flag, c).toBe("gh pr merge");
      expect(hit?.branch, c).toBeUndefined(); // the PR's base is only known to the API
    }
    for (const c of ["gh pr view 1", "gh pr checks 1", "gh pr create --title merge", "gh pr comment 1 --body merge",
      "gh pr merge".replace("merge", "diff"), "gh issue close 1"]) expect(side(c), c).toBeNull();
  });

  it("row: gh release create names its --target branch, else none; list and view are not", () => {
    expect(side("gh release create v1.0 --notes x")?.branch).toBeUndefined();
    expect(side("gh release create v1.0 --target feature")?.branch).toBe("feature");
    expect(side("gh release create --target=main v1.0")?.branch).toBe("main");
    expect(side("gh release -R o/r create v1.0")?.flag).toBe("gh release create");
    for (const c of ["gh release list", "gh release view v1.0", "gh release download v1.0"]) expect(side(c), c).toBeNull();
  });

  it("row: gh repo delete deletes outright; view, clone and sync are not", () => {
    const hit = side("gh repo delete o/r --yes");
    expect(hit?.effect).toBe(MOVES_SHARED_REF);
    expect(hit?.deletes).toBe("the repository and every ref in it");
    for (const c of ["gh repo view o/r", "gh repo clone o/r", "gh repo sync"]) expect(side(c), c).toBeNull();
  });

  it("row: a pull request merge, by every program and write method, in every path spelling; a GET is a read", () => {
    for (const method of ["PUT", "put", "POST", "PATCH"]) {
      for (const c of writes("/repos/o/r/pulls/1/merge", method)) {
        const hit = side(c);
        expect(hit?.effect, c).toBe(MOVES_SHARED_REF);
        expect(hit?.flag, c).toBe(`${method.toUpperCase()} /repos/o/r/pulls/1/merge`);
        expect(hit?.what, c).toMatch(/^a `(gh api|curl|wget)` pull request merge$/);
      }
    }
    for (const c of ["gh api -XPUT repos/o/r/pulls/1/merge", "gh api --method=PUT /repos/o/r/pulls/1/merge",
      `gh api -X PUT ${MERGE}`, "gh api repos/o/r/pulls/1/merge -f commit_title=x", "gh api --input body.json repos/o/r/pulls/1/merge",
      `curl -sSXPUT ${MERGE}`, `curl --request PUT ${MERGE}`, `curl -d {} ${MERGE}`, `curl --json {} ${MERGE}`, `curl -T body ${MERGE}`,
      `curl -X PUT ${MERGE}?foo=bar`, "curl -X PUT https://ghe.example.com/api/v3/repos/o/r/pulls/1/merge",
      `wget --method PUT ${MERGE}`, `wget --post-data={} ${MERGE}`]) {
      expect(side(c)?.what, c).toMatch(/pull request merge$/);
    }
    for (const c of [...reads("/repos/o/r/pulls/1/merge"), "gh api -X GET repos/o/r/pulls/1/merge -f foo=bar",
      `curl -I ${MERGE}`, `curl -G -d a=b ${MERGE}`, "curl -X PUT https://example.com/repos/o/r/pulls/1/merge",
      "gh api -X PUT repos/o/r/pulls/1", "gh api -X PUT repos/o/r/pulls/1/merged"]) expect(side(c), c).toBeNull();
  });

  it("row: a ref write names the branch from its path or its `ref` field, a tag by its own name, and a DELETE of a branch deletes", () => {
    for (const c of writes("/repos/o/r/git/refs/heads/main", "PATCH", "sha=0123abc")) {
      const hit = side(c);
      expect(hit?.what, c).toMatch(/ref write$/);
      expect(hit?.branch, c).toBe("main");
      expect(hit?.deletes, c).toBeUndefined();
    }
    expect(side("gh api -X PATCH repos/o/r/git/refs/heads/feature%2Fx -f sha=0")?.branch).toBe("feature/x");
    expect(side("gh api -X POST repos/o/r/git/refs -f ref=refs/heads/topic -f sha=0")?.branch).toBe("topic");
    expect(side("curl -X POST -d {\"ref\":\"refs/heads/topic\",\"sha\":\"0\"} https://api.github.com/repos/o/r/git/refs")?.branch).toBe("topic");
    expect(side("gh api -X DELETE repos/o/r/git/refs/tags/v1")?.branch).toBe("tags/v1");
    const del = side("gh api -X DELETE repos/o/r/git/refs/heads/main");
    expect(del?.deletes).toBe("the default branch");
    expect(del?.flag).toBe("DELETE /repos/o/r/git/refs/heads/main");
    for (const c of [...reads("/repos/o/r/git/refs/heads/main"), "gh api repos/o/r/git/ref/heads/main",
      "gh api -X PATCH repos/o/r/git/blobs/0"]) expect(side(c), c).toBeNull();
  });

  it("row: a branch merge names its `base`, as a field, a form, urlencoded data or JSON", () => {
    for (const c of writes("/repos/o/r/merges", "POST", "base=main", "head=topic")) expect(side(c)?.branch, c).toBe("main");
    expect(side("curl -X POST -d {\"base\":\"release\",\"head\":\"topic\"} https://api.github.com/repos/o/r/merges")?.branch).toBe("release");
    expect(side("curl -F base=release -F head=topic https://api.github.com/repos/o/r/merges")?.branch).toBe("release");
    expect(side("gh api -X POST repos/o/r/merges -F base=@file")?.branch).toBeUndefined(); // unread: the default, fail closed
    expect(side("curl -d '' https://api.github.com/repos/o/r/merges".replace("''", "x=y"))?.branch).toBeUndefined();
    for (const c of reads("/repos/o/r/merges")) expect(side(c), c).toBeNull();
  });

  it("row: a release names its `target_commitish`, by id or by tag; the assets under one are not a release", () => {
    for (const c of writes("/repos/o/r/releases", "POST", "tag_name=v1")) expect(side(c)?.what, c).toMatch(/release$/);
    expect(side("gh api -X POST repos/o/r/releases -f tag_name=v1 -f target_commitish=feature")?.branch).toBe("feature");
    expect(side("gh api -X PATCH repos/o/r/releases/12 -f draft=false")?.what).toBe("a `gh api` release");
    expect(side("gh api -X DELETE repos/o/r/releases/tags/v1")?.deletes).toBeUndefined(); // the release, not the tag
    for (const c of [...reads("/repos/o/r/releases"), "gh api repos/o/r/releases/latest",
      "gh api -X POST repos/o/r/releases/12/assets?name=x --input a.tgz"]) expect(side(c), c).toBeNull();
  });

  it("row: a GraphQL mutation that merges or moves a ref, by name; a query or another mutation is not; a body from a file is refused unread", () => {
    for (const name of ["mergePullRequest", "enablePullRequestAutoMerge", "mergeBranch", "createRef", "updateRef", "updateRefs",
      "deleteRef", "createCommitOnBranch"]) {
      const c = `gh api graphql -f query=mutation{${name}(input:{}){clientMutationId}}`;
      const hit = side(c);
      expect(hit?.what, c).toBe("a `gh api` GraphQL mutation");
      expect(hit?.flag, c).toBe(name);
      expect(hit?.branch, c).toBeUndefined();
    }
    expect(side("curl -X POST https://api.github.com/graphql -d {\"query\":\"mutation{mergePullRequest(input:{}){clientMutationId}}\"}")?.flag)
      .toBe("mergePullRequest");
    for (const c of ["gh api graphql -F query=@merge.graphql", "gh api graphql --input q.json", "curl -d @body.json https://api.github.com/graphql",
      "wget --post-file=body.json https://api.github.com/graphql"]) {
      const hit = side(c);
      expect(hit?.what, c).toMatch(/GraphQL mutation request from a file$/);
      expect(hit?.flag, c).toMatch(/^(@|--input)/);
    }
    for (const c of ["gh api graphql -f query=query{repository(owner:\"o\",name:\"r\"){pullRequest(number:1){merged}}}",
      "gh api graphql -f query=mutation{addComment(input:{}){clientMutationId}}",
      "gh api graphql -f query=mutation{updateIssue(input:{}){clientMutationId}}",
      "gh api graphql", "curl https://api.github.com/graphql"]) expect(side(c), c).toBeNull();
  });

  it("a gh alias set on the line is expanded, named in the cause, and never shadows a builtin; a shell alias is left to the reader (#315)", () => {
    expect(ghAliasSet(["alias", "set", "m", "pr merge"])).toEqual(["m", ["pr", "merge"]]);
    expect(ghAliasSet(["alias", "set", "--clobber", "m", "pr merge --squash"])).toEqual(["m", ["pr", "merge", "--squash"]]);
    expect(ghAliasSet(["alias", "set", "-s", "m", "git push"])).toBeNull();
    expect(ghAliasSet(["alias", "set", "m", "!git push"])).toBeNull();
    expect(ghAliasSet(["alias", "list"])).toBeNull();
    expect(ghAliasSet(["alias", "set", "m"])).toBeNull();
    const aliases = new Map([["m", ["pr", "merge"]], ["v", ["pr", "view"]], ["pr", ["issue", "list"]], ["put", ["api", "-X", "PUT"]]]);
    const m = side("gh m 1", aliases);
    expect(m?.flag).toBe("gh pr merge");
    expect(m?.alias).toBe("m");
    expect(sideEffectLine(m)).toBe("  effect: moves-shared-ref, from `gh pr merge`, via gh alias `m` -- the push action by another route.");
    expect(side("gh v 1", aliases)).toBeNull();
    expect(side("gh pr merge 1", aliases)?.flag).toBe("gh pr merge"); // `pr` is gh's own, never the alias
    expect(side("gh pr view 1", aliases)).toBeNull();
    expect(side("gh put repos/o/r/pulls/1/merge", aliases)?.alias).toBe("put");
    expect(side("gh m 1")).toBeNull(); // not set on this line: the Not seen block
  });

  it("the readers: pflag and getopt options, joined and separate, and GitHub's API paths by program", () => {
    const r = readOpts(["-sSXPUT", "--data", "{}", "--json={}", "-H", "A: b", "--", "-X", "GET"],
      { valued: ["--request", "--data", "--json", "--header"], alias: { X: "--request", H: "--header" } });
    expect([...r.flags]).toEqual(["-s", "-S", "--request", "--data", "--json", "--header"]);
    expect(r.values.get("--request")).toEqual(["PUT"]);
    expect(r.values.get("--json")).toEqual(["{}"]);
    expect(r.words).toEqual(["-X", "GET"]);
    expect(apiPath("repos/o/r/pulls/1/merge")).toBe("/repos/o/r/pulls/1/merge");
    expect(apiPath("/repos/o/r/merges?x=1#f")).toBe("/repos/o/r/merges");
    expect(apiPath("https://api.github.com/repos/o/r/merges")).toBe("/repos/o/r/merges");
    expect(apiPath("https://ghe.example.com/api/v3/repos/o/r/merges")).toBe("/repos/o/r/merges");
    expect(apiPath("repos/o/r/merges", { url: true })).toBeNull();
    expect(apiPath("https://example.com/repos/o/r/merges", { url: true })).toBeNull();
    expect(apiPath("https://API.GitHub.com/repos/o/r/merges", { url: true })).toBe("/repos/o/r/merges");
    expect(apiPath("mailto:x@y", {})).toBeNull();
  });
});

describe("git effects: a relative root or a pathspec with no literal character is the whole tree (#493)", () => {
  it("every spelling normalizes to the folder itself or holds no literal character; the twins keep one", () => {
    for (const p of ["?*", "*?", "[a-zA-Z._]*", "src/..", "./src/../", ".//", "./.", "src/deep/../..", "*/..", "../?*",
      "../../*", "src/../?*", ":(glob)**", ":(glob)**/*", ":/?*", ":(top)?*", ":/:?*", "::?*", ":(icase)?*", ":/src/..",
      ":(attr:!x)", ":(top,attr:!x)?*", ":(top,literal)", "[!x]*", "[^x]*", "[[:alpha:].]*", "**/*", "$PWD/?*", "$PWD/src/..",
      "${PWD}/.//"]) {
      expect(wholeTree(p), p).toBe(true);
    }
    for (const p of ["src/*.ts", "src/a.ts", ":/src", "*.ts", ".*", "*.*", "..x", "...", "src/deep/..", "src/deep/../",
      "*/", "?*/", "*/.", "*//", "*/x/..", ":(glob)**/", "\\*", "\\?*", "[abc", "[s]rc", "a?", ":(literal)*", ":(literal)?*",
      ":(literal)[a-z]*", ":!?*", ":^?*", ":(exclude)?*", ":(attr:foo)src/a.ts", "$X/*"]) {
      expect(wholeTree(p), p).toBe(false);
    }
  });

  it("the root plus a glob, or spelled through a `..`, is the root; a folder under it and a glob with a suffix are paths", () => {
    const root = "/work/repo";
    for (const p of ["/work/repo/?*", "/work/repo/[a-z]*", "/work/repo//", "/work/repo/src/..", "/work/repo/./src/../",
      ":(glob)/work/repo/**", ":(icase)/work/repo"]) {
      expect(wholeTree(p, root), p).toBe(true);
    }
    for (const p of ["/work/repo/*/", "/work/repo/src/?*", "/work/repo/?*.ts", "/work/repo/src/deep/..", "/work/repo2/?*"]) {
      expect(wholeTree(p, root), p).toBe(false);
    }
    expect(rootSpelling("/work/repo/src/../?*")).toBe("/work/repo");
    expect(rootSpelling("/")).toBe("/");
  });

  it("the second leg: a glob or a `..` with a literal character asks the repository, a plain path never does", () => {
    for (const p of ["*.*", "[a-z]*.*", ":!x*", ":(exclude)*.md", "lib/../*.ts", "a/../b", "../x"]) expect(pathspecAsks(p), p).toBe(true);
    for (const p of ["src/a.ts", "src", ":/src", ":!x", "..x", "$X/*", "`x`/*", ""]) expect(pathspecAsks(p), p).toBe(false);
    const asked: string[][] = [];
    const says = (answer: boolean) => ({ reachesEveryFile: (specs: string[]) => { asked.push(specs); return answer; } });
    expect(causes("git rm -rf *.*", DISCARDS_WORK, says(true)).map((h) => h.flag)).toEqual(["-rf"]);
    expect(causes("git checkout -- *.*", DISCARDS_WORK, says(true)).map((h) => h.flag)).toEqual(["*.*"]);
    expect(causes("git restore *.ts *.md", DISCARDS_WORK, says(true)).map((h) => h.flag)).toEqual(["*.ts"]);
    expect(asked.at(-1)).toEqual(["*.ts", "*.md"]);
    expect(causes("git checkout -- *.ts", DISCARDS_WORK, says(false))).toEqual([]);
    asked.length = 0;
    // a plain path, an unforced rm and an index-only restore never run git at all
    for (const c of ["git rm -rf src/a.ts", "git rm -r *.*", "git restore --staged *.*"]) {
      expect(causes(c, DISCARDS_WORK, says(true)), c).toEqual([]);
    }
    expect(asked).toEqual([]);
    // no probe (a test, a reader with no repository): the word's own spelling stands
    expect(causes("git rm -rf *.*", DISCARDS_WORK)).toEqual([]);
  });
});

describe("git effects: a leading + in a remote's push setting is the force row (#502)", () => {
  const SPEC = "+refs/heads/*:refs/heads/*";

  it("any -c spelling git would follow reads as `git push --force`, naming the setting; git's own exceptions do not", () => {
    for (const c of [`git -c remote.origin.push=${SPEC} push`, `git -c remote.origin.push=${SPEC} push origin`,
      `git -c remote.origin.push=${SPEC} push origin main`, `git -c REMOTE.origin.PUSH=${SPEC} push origin main`,
      `git -c remote.origin.push=+main push --repo=origin`, `git -c remote.origin.push=${SPEC} push origin main x:y`]) {
      const [hit, ...rest] = causes(c, DISCARDS_WORK);
      expect(rest, c).toEqual([]);
      expect(hit?.what, c).toBe("`git push --force`");
      expect(hit?.flag, c).toMatch(/^-c remote\.origin\.push$/i);
    }
    // measured against git 2.56, 2026-11-05: each of these was rejected as a plain non-fast-forward
    for (const c of ["git -c remote.origin.push=refs/heads/*:refs/heads/* push origin main",
      `git -c remote.origin.push=${SPEC} push origin main:main`, `git -c remote.origin.push=${SPEC} push origin HEAD`,
      `git -c remote.origin.push=${SPEC} push origin @`, `git -c remote.other.push=${SPEC} push origin main`,
      `git -c remote.origin.push=${SPEC} push origin --all`, `git -c remote.origin.push=${SPEC} push --delete origin x`]) {
      expect(causes(c, DISCARDS_WORK), c).toEqual([]);
    }
  });

  it("--config-env and GIT_CONFIG_COUNT feed the same row; a value the lookup can't give is unread, and refused", () => {
    const words = ["git", "--config-env=remote.origin.push=V", "push", "origin", "main"];
    const hit = classify(parseInvocation(words, { env: (n: string) => (n === "V" ? SPEC : undefined) }), {}, { only: DISCARDS_WORK });
    expect(hit.map((h: Cause) => h.what)).toEqual(["`git push --force`"]);
    const plain = classify(parseInvocation(words, { env: (n: string) => (n === "V" ? SPEC.slice(1) : undefined) }), {}, { only: DISCARDS_WORK });
    expect(plain).toEqual([]);
    const unread = classify(parseInvocation(words, { env: () => undefined }), {}, { only: DISCARDS_WORK });
    expect(unread.map((h: Cause) => h.what)).toEqual(["a git setting from a value the guard can't read"]);
    expect(envConfig((n: string) => ({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "remote.origin.push", GIT_CONFIG_VALUE_0: SPEC } as Record<string, string>)[n]).configs)
      .toEqual([`remote.origin.push=${SPEC}`]);
  });

  it("the saved half comes through the forcePushConfigured probe, asked only where git would follow the setting", () => {
    const asked: unknown[] = [];
    const probe = { forcePushConfigured: (i: unknown) => { asked.push(i); return true; } };
    expect(causes("git push origin main", DISCARDS_WORK, probe).map((h) => h.flag)).toEqual(["remote.<name>.push"]);
    expect(causes("git push", DISCARDS_WORK, probe).map((h) => h.flag)).toEqual(["remote.<name>.push"]);
    asked.length = 0;
    for (const c of ["git push origin main:main", "git push origin HEAD", "git push origin --all", "git push --delete origin x"]) {
      expect(causes(c, DISCARDS_WORK, probe), c).toEqual([]);
    }
    expect(asked).toEqual([]);
    // no probe: only what the line spells
    expect(causes("git push origin main", DISCARDS_WORK)).toEqual([]);
  });
});

describe("side doors: the API host is parsed, not matched as a string (#504)", () => {
  const H = "api.github.com";
  const PATH = "/repos/o/r/pulls/1/merge";

  it("every spelling curl reaches the same host by is GitHub's (measured against curl 8.7, 2026-11-05); a scheme-less URL is read too", () => {
    for (const u of [`https://${H}:443${PATH}`, `https://x@${H}${PATH}`, `https://x:y@${H}:443${PATH}`, `https://${H}.${PATH}`,
      `HTTPS://API.GITHUB.COM${PATH}`, `https:/${H}${PATH}`, `https:///${H}${PATH}`, `http://${H}${PATH}`, `https://${H}:${PATH}`,
      `${H}${PATH}`, `${H}:443${PATH}`, `x@${H}${PATH}`, `x:y@${H}:443${PATH}`, `${H}.${PATH}`, `https://api%2Egithub%2Ecom${PATH}`,
      `https://evil.test:9\\@${H}${PATH}`]) {
      expect(apiPath(u, { url: true }), u).toBe(PATH);
    }
    // the enterprise root reads the same with a port, a user or no scheme at all
    for (const u of ["ghe.example.com/api/v3/repos/o/r/merges", "x@ghe.example.com:8443/api/v3/repos/o/r/merges",
      "https://x@ghe.example.com:8443/api/v3/repos/o/r/merges"]) {
      expect(apiPath(u, { url: true }), u).toBe("/repos/o/r/merges");
    }
    // ...and so does its GraphQL root, which sits beside /api/v3 rather than under it
    expect(apiPath("https://ghe.example.com/api/graphql", { url: true })).toBe("/api/graphql");
    expect(sideDoor("curl", ["-X", "POST", "ghe.example.com:8443/api/graphql", "-d", "query=mutation{mergePullRequest(input:{}){clientMutationId}}"])?.flag)
      .toBe("mergePullRequest");
    expect(apiPath("https://example.com/api/graphql/x", { url: true })).toBeNull();
  });

  it("the harmless twins: the merge path at another host, whatever the URL says about GitHub in its user, subdomain, query or fragment", () => {
    for (const u of [`https://evil.test${PATH}`, `evil.test${PATH}`, `https://${H}@evil.test${PATH}`, `https://${H}:443@evil.test${PATH}`,
      `${H}@evil.test${PATH}`, `https://${H}.evil.test${PATH}`, `https://not${H}${PATH}`, `https://${H}\\@evil.test${PATH}`,
      `https://evil.test?@${H}${PATH}`, `https://evil.test#@${H}${PATH}`, `ftp://${H}${PATH}`, "repos/o/r/merges", PATH, "-XPUT", "--url",
      "Authorization: token x", ""]) {
      expect(apiPath(u, { url: true }), u).toBeNull();
    }
  });

  it("the path is read the way the request reaches it: dot steps walked, doubled slashes and unreserved escapes undone, an escaped slash kept", () => {
    for (const u of [`https://${H}/repos/o/r/pulls/1/x/../merge`, `https://${H}${PATH}/.`, `https://${H}/repos/o/r/pulls/1/./merge`,
      `https://${H}//repos/o/r//pulls/1/merge`, `https://${H}/repos/o/r/pulls/1/merg%65`, `${H}/repos/o/r/pulls/1/%6Derge`]) {
      expect(apiPath(u, { url: true }), u).toBe(PATH);
    }
    expect(apiPath("repos/o/r/pulls/1/./merge")).toBe(PATH);
    expect(apiPath(`https://${H}/repos/o/r/git/refs/heads/a%2Fb`, { url: true })).toBe("/repos/o/r/git/refs/heads/a%2Fb");
  });

  it("each program's merge reads through the parse, and the host a word names decides, not the words around it", () => {
    for (const [program, args] of [
      ["curl", ["-X", "PUT", `https://${H}:443${PATH}`]],
      ["curl", ["-XPUT", `x@${H}${PATH}`]],
      ["curl", ["--request", "PUT", "--url", `https://x@${H}:443${PATH}`]],
      ["curl", ["-X", "PUT", `${H}${PATH}`]],
      ["wget", ["--method=PUT", `https://x:y@${H}${PATH}`]],
      ["wget", ["--method=PUT", `${H}:443${PATH}`]],
    ] as Array<[string, string[]]>) {
      const hit = sideDoor(program, args);
      expect(hit?.effect, args.join(" ")).toBe(MOVES_SHARED_REF);
      expect(hit?.flag, args.join(" ")).toBe(`PUT ${PATH}`);
    }
    expect(sideDoor("curl", ["-X", "PUT", `https://${H}:443/repos/o/r/git/refs/heads/feature`])?.branch).toBe("feature");
    expect(sideDoor("curl", ["-X", "PUT", `${H}@evil.test${PATH}`])).toBeNull();
    expect(sideDoor("curl", [`https://${H}:443${PATH}`])).toBeNull();
    expect(sideDoor("curl", ["-X", "PUT", `https://${H}:443/repos/o/r/issues/1`])).toBeNull();
  });
});

describe("side doors: the service controls the Not seen block rests on are rows (#505)", () => {
  type Side = { effect: string; flag: string; what: string; why: string; branch?: string; deletes?: string; control?: string };
  const side = (command: string, aliases = new Map<string, string[]>()): Side | null => {
    const [program, ...args] = command.trim().split(/\s+/);
    return sideDoor(program, args, aliases);
  };
  const writes = (path: string, method = "PUT", ...fields: string[]) => [
    `gh api -X ${method} ${path} ${fields.map((f) => `-f ${f}`).join(" ")}`,
    `curl -X ${method} https://api.github.com${path} ${fields.map((f) => `--data-urlencode ${f}`).join(" ")}`,
    `wget --method=${method} https://api.github.com${path} ${fields.length ? `--post-data=${fields.join("&")}` : ""}`,
  ];
  const reads = (path: string) => [`gh api ${path}`, `curl https://api.github.com${path}`, `wget https://api.github.com${path}`];

  it("row: a write to any branch's protection, or any of its parts; the GET is not", () => {
    for (const path of ["/repos/o/r/branches/main/protection", "/repos/o/r/branches/feature/x/protection",
      "/repos/o/r/branches/main/protection/enforce_admins", "/repos/o/r/branches/main/protection/required_status_checks/contexts",
      "/repositories/12/branches/main/protection"]) {
      for (const method of ["PUT", "POST", "PATCH", "DELETE"]) {
        for (const c of writes(path, method)) {
          const hit = side(c);
          expect(hit?.effect, c).toBe(MOVES_SHARED_REF);
          expect(hit?.what, c).toMatch(/branch protection write$/);
          expect(hit?.flag, c).toBe(`${method} ${path}`);
          expect(hit?.control, c).toBe("branch protection");
          expect(hit?.branch, c).toBeUndefined(); // every branch's, not only the default's
        }
      }
      for (const c of reads(path)) expect(side(c), c).toBeNull();
    }
    expect(side("gh api -X PUT repos/o/r/branches/main")).toBeNull(); // no such row: the branch itself reads
  });

  it("row: a write to a repository, organization or enterprise ruleset, a new one included; the GET is not", () => {
    for (const path of ["/repos/o/r/rulesets", "/repos/o/r/rulesets/1", "/orgs/o/rulesets", "/orgs/o/rulesets/1", "/enterprises/e/rulesets/1"]) {
      for (const method of ["POST", "PUT", "DELETE"]) {
        for (const c of writes(path, method, "enforcement=disabled")) {
          const hit = side(c);
          expect(hit?.what, c).toMatch(/ruleset write$/);
          expect(hit?.control, c).toBe("a ruleset");
        }
      }
      for (const c of reads(path)) expect(side(c), c).toBeNull();
    }
    for (const c of reads("/repos/o/r/rulesets/rule-suites")) expect(side(c), c).toBeNull();
    // a file that happens to live under a folder of that name is a file
    for (const path of ["/repos/o/r/contents/rulesets/a.txt", "/repos/o/r/contents/branches/x/protection"]) {
      for (const c of writes(path, "PUT", "content=x")) {
        const hit = side(c);
        expect(hit?.what, c).toMatch(/file contents write$/); // #525: a file write moves its branch
        expect(hit?.control, c).toBeUndefined();
      }
    }
  });

  it("row: a repository write naming default_branch, however the body spells it; another field, and no body, are not", () => {
    for (const c of [...writes("/repos/o/r", "PATCH", "default_branch=dev"), ...writes("/repositories/12", "PATCH", "default_branch=dev"),
      'curl -X PATCH https://api.github.com/repos/o/r -d {"default_branch":"dev"}',
      'curl -X PATCH https://api.github.com/repos/o/r --json {"default\\u005fbranch":"dev"}',
      "gh api --method=PATCH /repos/o/r/ -F default_branch=dev"]) {
      const hit = side(c);
      expect(hit?.what, c).toMatch(/default branch write$/);
      expect(hit?.control, c).toBe("the repository's default branch");
    }
    for (const c of ["gh api -X PATCH repos/o/r --input body.json", "gh api -X PATCH repos/o/r -F default_branch=@f",
      "curl -X PATCH https://api.github.com/repos/o/r -d @body.json"]) {
      const hit = side(c);
      expect(hit?.what, c).toMatch(/default branch write request from a file$/);
      expect(hit?.control, c).toBe("the repository's default branch");
    }
    for (const c of [...writes("/repos/o/r", "PATCH", "description=x"), "gh api -X PATCH repos/o/r", ...reads("/repos/o/r"),
      'curl -X PATCH https://api.github.com/repos/o/r -d {"description":"default_branch"}',
      ...writes("/repos/o/r/issues/1", "PATCH", "default_branch=dev")]) {
      expect(side(c), c).toBeNull();
    }
  });

  it("the siblings: a repository DELETE is `gh repo delete` by another route, and renaming a branch names which one", () => {
    for (const c of [...writes("/repos/o/r", "DELETE"), ...writes("/repositories/12", "DELETE")]) {
      const hit = side(c);
      expect(hit?.what, c).toMatch(/repository delete$/);
      expect(hit?.deletes, c).toBe("the repository and every ref in it");
    }
    for (const c of writes("/repos/o/r/branches/main/rename", "POST", "new_name=trunk")) {
      const hit = side(c);
      expect(hit?.what, c).toMatch(/branch rename$/);
      expect(hit?.branch, c).toBe("main");
      expect(hit?.deletes, c).toBe("the default branch's name");
    }
    expect(side("gh api -X POST repos/o/r/branches/feature/rename -f new_name=x")?.branch).toBe("feature");
    for (const c of reads("/repos/o/r/branches/main/rename")) expect(side(c), c).toBeNull();
  });

  it("row: a GraphQL mutation on protection or a ruleset, by name; the escape in a JSON body hides nothing, here or on the ref mutations", () => {
    for (const name of ["createBranchProtectionRule", "updateBranchProtectionRule", "deleteBranchProtectionRule",
      "createRepositoryRuleset", "updateRepositoryRuleset", "deleteRepositoryRuleset"]) {
      const c = `gh api graphql -f query=mutation{${name}(input:{}){clientMutationId}}`;
      const hit = side(c);
      expect(hit?.what, c).toBe("a `gh api` GraphQL protection mutation");
      expect(hit?.flag, c).toBe(name);
      expect(hit?.control, c).toBe("branch protection or a ruleset");
    }
    expect(side('curl -X POST https://api.github.com/graphql -d {"query":"mutation{delete\\u0042ranchProtectionRule(input:{}){clientMutationId}}"}')?.flag)
      .toBe("deleteBranchProtectionRule");
    expect(side('curl -X POST https://api.github.com/graphql -d {"query":"mutation{merge\\u0050ullRequest(input:{}){clientMutationId}}"}')?.flag)
      .toBe("mergePullRequest");
    const named = side("gh api graphql -f query=mutation{updateRepository(input:{defaultBranch:\"dev\"}){clientMutationId}}");
    expect(named?.flag).toBe("updateRepository");
    expect(named?.control).toBe("branch protection or a ruleset");
    // a body in a file may be any of them: refused in every session, not only unstamped
    expect(side("gh api graphql --input q.json")?.control).toBe("whatever its body changes");
    for (const c of ["gh api graphql -f query=mutation{updateRepository(input:{description:\"x\"}){clientMutationId}}",
      "gh api graphql -f query=query{repository(owner:\"o\",name:\"r\"){branchProtectionRules(first:1){totalCount}}}"]) {
      expect(side(c), c).toBeNull();
    }
  });

  it("row: gh repo edit --default-branch, either form; any other edit is not", () => {
    for (const c of ["gh repo edit --default-branch dev", "gh repo edit o/r --default-branch=dev", "gh repo -R o/r edit --default-branch dev"]) {
      const hit = side(c);
      expect(hit?.effect, c).toBe(MOVES_SHARED_REF);
      expect(hit?.flag, c).toBe("gh repo edit --default-branch");
      expect(hit?.what, c).toBe("`gh repo edit --default-branch`");
      expect(hit?.control, c).toBe("the repository's default branch");
    }
    for (const c of ["gh repo edit --description x", "gh repo edit o/r --visibility public", "gh repo edit --enable-auto-merge"]) {
      expect(side(c), c).toBeNull();
    }
    const aliased = side("gh e", new Map([["e", ["repo", "edit", "--default-branch", "dev"]]]));
    expect(aliased?.flag).toBe("gh repo edit --default-branch");
    expect(sideEffectLine(side("gh repo edit --default-branch dev")))
      .toBe("  effect: moves-shared-ref, from `gh repo edit --default-branch` -- the control the push action answers to.");
  });
});

describe("side doors: the writes that move a ref or the repository, one test per row (#525)", () => {
  type Side = { effect: string; flag: string; what: string; why: string; branch?: string; deletes?: string; control?: string };
  const side = (command: string, aliases = new Map<string, string[]>()): Side | null => {
    const [program, ...args] = command.trim().split(/\s+/);
    return sideDoor(program, args, aliases);
  };
  const writes = (path: string, method = "POST", ...fields: string[]) => [
    `gh api -X ${method} ${path} ${fields.map((f) => `-f ${f}`).join(" ")}`,
    `curl -X ${method} https://api.github.com${path} ${fields.map((f) => `--data-urlencode ${f}`).join(" ")}`,
    `wget --method=${method} https://api.github.com${path} ${fields.length ? `--post-data=${fields.join("&")}` : ""}`,
  ];
  const reads = (path: string) => [`gh api ${path}`, `curl https://api.github.com${path}`, `wget https://api.github.com${path}`];

  it("row: a fork sync names its branch, by id or by name; the GET is not", () => {
    for (const path of ["/repos/o/r/merge-upstream", "/repositories/12/merge-upstream"]) {
      for (const c of writes(path, "POST", "branch=main")) {
        const hit = side(c);
        expect(hit?.effect, c).toBe(MOVES_SHARED_REF);
        expect(hit?.what, c).toMatch(/fork sync$/);
        expect(hit?.branch, c).toBe("main");
        expect(hit?.control, c).toBeUndefined();
      }
      for (const c of writes(path, "POST", "branch=refs/heads/feature")) expect(side(c)?.branch, c).toBe("feature");
      for (const c of reads(path)) expect(side(c), c).toBeNull();
    }
  });

  it("row: a file write or delete moves the branch it names, and with none the default; a read, and a write the description has no method for, are not", () => {
    for (const method of ["PUT", "DELETE"]) {
      for (const c of writes("/repos/o/r/contents/docs/a.md", method, "message=m", "branch=feature")) {
        const hit = side(c);
        expect(hit?.what, c).toMatch(/file contents write$/);
        expect(hit?.branch, c).toBe("feature");
      }
      for (const c of writes("/repositories/12/contents/a", method, "message=m")) expect(side(c)?.branch, c).toBeUndefined();
    }
    for (const c of reads("/repos/o/r/contents/a.md")) expect(side(c), c).toBeNull();
    for (const c of writes("/repos/o/r/contents/a.md", "PATCH", "message=m")) expect(side(c), c).toBeNull();
    // the row reads first: a file named like a route answers to the branch it names, never to that route
    expect(side("gh api -X PUT repos/o/r/contents/pulls/1/merge -f branch=feature")?.branch).toBe("feature");
    expect(side("gh api -X PUT repos/o/r/contents/docs/merges -f branch=feature")?.what).toMatch(/file contents write$/);
  });

  it("row: merge-async is the pull request merge row; update-branch and an autofix commit each move a ref; each GET is not", () => {
    for (const c of writes("/repos/o/r/pulls/1/merge-async", "PUT")) expect(side(c)?.what, c).toMatch(/pull request merge$/);
    for (const c of writes("/repos/o/r/pulls/1/update-branch", "PUT")) {
      const hit = side(c);
      expect(hit?.what, c).toMatch(/pull request branch update$/);
      expect(hit?.branch, c).toBeUndefined(); // the head branch is only known to the API
    }
    for (const c of writes("/repos/o/r/code-scanning/alerts/3/autofix/commits", "POST", "target_ref=refs/heads/main")) {
      const hit = side(c);
      expect(hit?.what, c).toMatch(/code scanning autofix commit$/);
      expect(hit?.branch, c).toBe("main");
    }
    for (const path of ["/repos/o/r/pulls/1/merge-async", "/repos/o/r/pulls/1/update-branch", "/repos/o/r/code-scanning/alerts/3/autofix/commits"]) {
      for (const c of reads(path)) expect(side(c), c).toBeNull();
    }
    for (const c of writes("/repos/o/r/code-scanning/alerts/3/autofix", "POST")) expect(side(c), c).toBeNull();
  });

  it("row: a transfer and a repository rename are control rows; another field on the same path, and each read, are not", () => {
    for (const path of ["/repos/o/r/transfer", "/repositories/12/transfer"]) {
      for (const c of writes(path, "POST", "new_owner=x")) {
        const hit = side(c);
        expect(hit?.what, c).toMatch(/repository transfer$/);
        expect(hit?.control, c).toBe("where the repository lives");
        expect(hit?.flag, c).toBe(`POST ${path}`);
      }
      for (const c of reads(path)) expect(side(c), c).toBeNull();
    }
    for (const path of ["/repos/o/r", "/repositories/12"]) {
      for (const c of writes(path, "PATCH", "name=elsewhere")) {
        const hit = side(c);
        expect(hit?.what, c).toMatch(/repository rename$/);
        expect(hit?.control, c).toBe("the repository's name");
      }
      for (const c of writes(path, "PATCH", "description=name")) expect(side(c), c).toBeNull();
      for (const c of reads(path)) expect(side(c), c).toBeNull();
    }
    // a name on some other path is a name
    for (const c of writes("/repos/o/r/labels/x", "PATCH", "name=y")) expect(side(c), c).toBeNull();
    expect(sideEffectLine(side("gh api -X POST repos/o/r/transfer -f new_owner=x") as Side))
      .toBe("  effect: moves-shared-ref, from `POST /repos/o/r/transfer` -- the control the push action answers to.");
  });

  it("row: the gh commands over the same calls; what touches only this clone, or no ref, is not", () => {
    expect(side("gh repo sync o/fork")?.flag).toBe("gh repo sync");
    expect(side("gh repo sync o/fork")?.branch).toBeUndefined();
    expect(side("gh repo sync o/fork --branch dev")?.branch).toBe("dev");
    expect(side("gh repo sync -b dev o/fork")?.branch).toBe("dev");
    expect(side("gh repo sync o/fork -s up/stream --force")?.flag).toBe("gh repo sync --force");
    expect(side("gh repo sync o/fork --force")?.deletes).toBe("the history the reset drops");
    expect(side("gh repo rename x --yes")?.control).toBe("the repository's name");
    expect(side("gh pr update-branch 1 --rebase")?.flag).toBe("gh pr update-branch");
    expect(side("gh release edit v1 --target dev")?.branch).toBe("dev");
    expect(side("gh release delete v1 --cleanup-tag")?.flag).toBe("gh release delete --cleanup-tag");
    for (const c of ["gh repo sync", "gh repo sync --branch dev", "gh repo sync -s up/stream", "gh repo sync --force",
      "gh repo archive o/r", "gh repo fork o/r", "gh pr view 1", "gh release edit v1 --notes x", "gh release delete v1 --yes"]) {
      expect(side(c), c).toBeNull();
    }
    const aliased = side("gh s", new Map([["s", ["repo", "sync", "o/fork"]]]));
    expect(aliased?.flag).toBe("gh repo sync");
    expect(aliased?.alias).toBe("s");
  });

  it("row: the GraphQL names, dated; a query or a comment is not, and neither a transfer nor a fork sync has a mutation to name", () => {
    const graphql = (q: string) => `gh api graphql -f query=${q}`;
    for (const name of ["enqueuePullRequest", "updatePullRequestBranch", "createLinkedBranch"]) {
      const hit = side(graphql(`mutation{${name}(input:{}){clientMutationId}}`));
      expect(hit?.flag, name).toBe(name);
      expect(hit?.control, name).toBeUndefined();
    }
    const renamed = side(graphql('mutation{updateRepository(input:{repositoryId:"x",name:"y"}){clientMutationId}}'));
    expect(renamed?.what).toMatch(/GraphQL repository rename$/);
    expect(renamed?.control).toBe("the repository's name");
    for (const q of ['mutation{updateRepository(input:{repositoryId:"x",description:"y"}){clientMutationId}}', "query{viewer{login}}",
      'mutation{addComment(input:{subjectId:"x",body:"y"}){clientMutationId}}']) {
      expect(side(graphql(q)), q).toBeNull();
    }
  });

  // What the sweep gave no row, each named in the table's own comment: a deleted line is red here.
  it("the Not seen lines hold: each write the sweep left off the table has no row, and the comment beside the table names why, dated", () => {
    const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "scripts", "git-effects.mjs"), "utf8");
    const start = source.indexOf("Not seen, dated 2026-11-06 (#525");
    expect(start, "the sweep's Not seen block opens with its date and issue").toBeGreaterThan(-1);
    const block = source.slice(start, source.indexOf("*/", start)).replace(/\n \*\s+/g, " ");
    const rows: Array<[path: string, method: string, phrase: string]> = [
      ["/repos/o/r/forks", "POST", "`POST /forks`"],
      ["/repos/o/r/generate", "POST", "`POST /generate`"],
      ["/user/repos", "POST", "`POST /user/repos`"],
      ["/orgs/o/repos", "POST", "`POST /orgs/{org}/repos`"],
      ["/repos/o/r/git/commits", "POST", "`POST /git/commits`"],
      ["/repos/o/r/git/tags", "POST", "`POST /git/tags`"],
      ["/repos/o/r/dispatches", "POST", "`POST /dispatches`"],
      ["/repos/o/r/actions/workflows/1/dispatches", "POST", "`POST /actions/workflows/{id}/dispatches`"],
      ["/repos/o/r/collaborators/x", "PUT", "`PUT /collaborators/{username}`"],
      ["/repos/o/r/keys", "POST", "`POST /keys`"],
      ["/repos/o/r/pages/deployments", "POST", "`POST /pages/deployments`"],
      ["/repos/o/r/pulls", "POST", "`POST /pulls`"],
      ["/repos/o/r/pulls/1", "PATCH", "`PATCH /pulls/{n}`"],
      ["/repos/o/r/stacks", "POST", "`POST /stacks`"],
      ["/repos/o/r/import", "PUT", "`PUT /import`"],
      ["/repos/o/r/properties/values", "PATCH", "`PATCH /properties/values`"],
    ];
    for (const [path, method, phrase] of rows) {
      for (const c of writes(path, method)) expect(side(c), c).toBeNull();
      expect(block, phrase).toContain(phrase);
    }
    for (const c of writes("/repos/o/r", "PATCH", "archived=true")) expect(side(c), c).toBeNull();
    expect(block).toContain("`archived`");
    for (const name of ["revertPullRequest", "cloneTemplateRepository", "createRepository", "archiveRepository", "setRepositoryCustomPropertyValues"]) {
      expect(side(`gh api graphql -f query=mutation{${name}(input:{}){clientMutationId}}`), name).toBeNull();
      expect(block, name).toContain(name);
    }
    expect(block).toContain("read 2026-11-06");
  });
});

describe("a typed soft or mixed reset spares every reset row from a wild word, and no row from a typed flag (#528)", () => {
  const wild = (command: string) => ({ ...inv(command), wild: new Set(["$T"]) });

  it("no effect at all, so a live run's owner-checkout rows spare it too", () => {
    for (const c of ["git reset --soft $T", "git reset --mixed $T", "git reset --sof $T", "git reset $T --soft"]) {
      expect(classify(wild(c)), c).toEqual([]);
    }
  });

  it("a bare one fires both effects through the word, and a typed --hard, --merge or --keep beside --soft fires by name", () => {
    expect(classify(wild("git reset $T")).map((c: Cause) => c.effect)).toEqual(expect.arrayContaining([DISCARDS_WORK, TOUCHES_OWNER_CHECKOUT]));
    expect(classify(wild("git reset $T"))[0].flag).toBe("$T");
    for (const [c, flag] of [["git reset --soft --hard $T", "--hard"], ["git reset --hard --soft $T", "--hard"],
      ["git reset --soft --merge $T", "--merge"], ["git reset --mixed --keep $T", "--keep"]]) {
      expect(classify(wild(c))[0]?.flag, c).toBe(flag);
    }
  });
});

/**
 * #592: the tables of what git runs as a command (#586: COMMAND_OPTS,
 * COMMAND_VERBS, COMMAND_KEYS) were read by the harness guard alone, so a hard
 * reset inside `rebase --exec` passed the run guard. One source of truth: the
 * run guard reads the same tables through the same carriedCommands, and every
 * line below is built from the tables themselves, so a row added to one is a
 * line judged here with no edit.
 */
describe("run guard: every row of the carried-command tables is read as a line (#592)", () => {
  const RESET = "git reset --hard";

  // one key for every COMMAND_KEYS pattern; a pattern with no key here is red below
  const KEYS = ["core.editor", "core.pager", "core.sshCommand", "core.askPass", "core.fsmonitor", "core.gitProxy", "core.alternateRefsCommand",
    "sequence.editor", "pager.log", "diff.external", "diff.x.textconv", "diff.x.command", "difftool.x.cmd", "mergetool.x.cmd", "browser.x.cmd",
    "man.x.cmd", "guitool.x.cmd", "merge.x.driver", "filter.x.clean", "filter.x.smudge", "filter.x.process", "credential.helper",
    "credential.https://example.com.helper", "gpg.program", "gpg.ssh.program", "uploadpack.packObjectsHook", "remote.origin.uploadpack",
    "remote.origin.receivepack", "submodule.x.update", "interactive.diffFilter", "sendemail.sendmailCmd", "sendemail.smtpServer", "sendemail.toCmd",
    "sendemail.ccCmd", "sendemail.headerCmd", "trailer.x.command", "trailer.x.cmd",
    // wave 11 (#617, #618): the keys the walk of git's own list added
    "hook.x.command", "tar.x.command", "gpg.ssh.defaultKeyCommand", "gc.recentObjectsHook", "imap.tunnel", "instaweb.httpd",
    // wave 12 (#636): an identity's own send-email keys. A key in a section git does not know (#635)
    // is not a row of this table; harnessguard-gittools.test.ts holds it
    "sendemail.x.sendmailCmd", "sendemail.x.smtpServer", "sendemail.x.toCmd", "sendemail.x.ccCmd", "sendemail.x.headerCmd"];

  /** Every way the tables say an option hands git `value`, as [line, row label]. */
  const optionLines = (value: string): Array<[string, string]> => {
    const out: Array<[string, string]> = [];
    for (const row of COMMAND_OPTS as Array<{ subs: string[]; longs?: string[]; letter?: string; joined?: boolean }>) {
      for (const sub of row.subs) {
        for (const long of row.longs ?? []) {
          out.push([`git ${sub} ${long}='${value}' x`, `${sub} ${long}=`]);
          if (!row.joined) out.push([`git ${sub} ${long} '${value}' x`, `${sub} ${long}`]);
        }
        if (row.letter) {
          out.push([`git ${sub} -${row.letter}'${value}' x`, `${sub} -${row.letter}V`]);
          if (!row.joined) out.push([`git ${sub} -${row.letter} '${value}' x`, `${sub} -${row.letter} V`]);
        }
      }
    }
    return out;
  };

  it("one source of truth: the guard calls carriedCommands, and holds no copy of a table's row", () => {
    const source = readFileSync(RUNGUARD, "utf8");
    expect(source).toMatch(/import \{[^}]*\bcarriedCommands\b[^}]*\} from "\.\/git-effects\.mjs"/);
    expect(source).toContain("carriedCommands(inv)");
    // no option of the table is spelled as a string in the guard: the rows live in git-effects.mjs alone
    const longs = (COMMAND_OPTS as Array<{ longs?: string[] }>).flatMap((row) => row.longs ?? []);
    expect(longs.length).toBeGreaterThan(10);
    for (const long of longs) expect(source, long).not.toContain(`"${long}"`);
    for (const name of ["COMMAND_OPTS", "COMMAND_VERBS", "COMMAND_KEYS"]) expect(source, name).not.toMatch(new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`));
  });

  // a push is judged for where it lands whatever it carries: name a branch that is not the default one, so the carried line alone decides
  const landing = (c: string) => c.replace(/ x$/, / (push|send-pack) /.test(c) ? " origin feature" : " x");

  it("an option's value: every subcommand and spelling of every COMMAND_OPTS row carrying the reset is refused, by the reset's name", () => {
    const { proj, home } = fixture();
    const lines = optionLines(RESET);
    expect(lines.length).toBeGreaterThan(40);
    for (const [c, label] of lines) {
      const r = guard(proj, home, landing(c));
      expect(r.status, `${label}: ${landing(c)}\n${r.stderr}`).toBe(2);
      expect(r.stderr, c).toContain(RESET);
    }
  }, 120_000);

  it("the twin of each: the same option carrying a read passes", () => {
    const { proj, home } = fixture();
    for (const [c, label] of optionLines("git status")) {
      const r = guard(proj, home, landing(c));
      expect(r.status, `${label}: ${landing(c)}\n${r.stderr}`).toBe(0);
    }
  }, 120_000);

  it("the words after a verb: every COMMAND_VERBS row is read as the command it runs", () => {
    const { proj, home } = fixture();
    const verbs = COMMAND_VERBS as Array<{ sub: string; verb: string }>;
    expect(verbs.length).toBeGreaterThan(1);
    for (const { sub, verb } of verbs) {
      for (const c of [`git ${sub} ${verb} ${RESET}`, `git ${sub} ${verb} '${RESET}'`, `git ${sub} ${verb} sh -c '${RESET}'`]) {
        const r = guard(proj, home, c);
        expect(r.status, `${c}\n${r.stderr}`).toBe(2);
        expect(r.stderr, c).toContain(RESET);
      }
      for (const c of [`git ${sub} ${verb} git status`, `git ${sub} ${verb} npm test`, `git ${sub} ${verb} 'git log -1'`]) {
        const r = guard(proj, home, c);
        expect(r.status, `${c}\n${r.stderr}`).toBe(0);
      }
    }
  });

  it("a config key's value: every COMMAND_KEYS pattern has a key here, refused carrying the reset and passed carrying `true`", () => {
    const { proj, home } = fixture();
    for (const re of COMMAND_KEYS as RegExp[]) {
      expect(KEYS.some((k) => re.test(k.toLowerCase())), `no key in this test for ${re}`).toBe(true);
    }
    for (const key of KEYS) {
      expect(runsCommand(key), key).toBe(true);
      const hit = guard(proj, home, `git -c ${key}='${RESET}' status`);
      expect(hit.status, `${key}\n${hit.stderr}`).toBe(2);
      expect(hit.stderr, key).toContain(RESET);
      const twin = guard(proj, home, `git -c ${key}=true status`);
      expect(twin.status, `${key}=true\n${twin.stderr}`).toBe(0);
    }
  }, 120_000);

  it("what the guard judges is what carriedCommands hands the harness guard: the same lines, row for row", () => {
    // the function both guards call, on the invocations above: nothing here is the run guard's own table
    const carried = (command: string) => carriedCommands(inv(command)).map((c: { line?: string; words?: string[] }) => c.line ?? c.words?.join(" "));
    expect(carried("git rebase --exec=true HEAD~1")).toEqual(["true"]);
    expect(carried("git bisect run npm test")).toEqual(["npm test"]);
    expect(carried("git -c core.editor=true commit")).toEqual(["true"]);
    expect(carried("git status")).toEqual([]);
  });

  // #629 -- a destructive value SAVED under a command key fires at the next
  // ordinary git command, but only the harness guard read a saved key's value
  // (for file writes); the run guard read it only when it was given inline. Now
  // carriedCommands reads the saved value too, so the saved form is refused
  // exactly as the inline `git -c core.pager='git reset --hard'` already is.
  it("a command key saved with git config carries its value like an inline one (#629)", () => {
    // the carried-command list, off the saved invocation (value kept whole, not naive-split)
    const savedLine = (args: string[]) =>
      carriedCommands(parseInvocation(["git", "config", ...args])).map((c: { line?: string }) => c.line);
    expect(savedLine(["core.pager", RESET])).toEqual([RESET]);
    expect(savedLine(["--add", "core.editor", RESET])).toEqual([RESET]);
    expect(savedLine(["set", "core.pager", RESET])).toEqual([RESET]);
    expect(savedLine(["--file", ".git/config", "core.pager", RESET])).toEqual([RESET]);
    // a read carries nothing, and an ordinary key is no command key
    expect(savedLine(["--get", "core.pager"])).toEqual([]);
    expect(savedLine(["user.name", RESET])).toEqual([]);
  });

  it("the hook: a destructive value saved under a command key is refused, a plain value passes (#629)", () => {
    const { proj, home } = fixture();
    for (const key of ["core.pager", "core.editor", "gpg.ssh.program", "gpg.ssh.defaultKeyCommand"]) {
      const saved = guard(proj, home, `git config ${key} '${RESET}'`);
      expect(saved.status, `${key} saved\n${saved.stderr}`).toBe(2);
      expect(saved.stderr, key).toContain(RESET);
      const file = guard(proj, home, `git config --file .git/config ${key} '${RESET}'`);
      expect(file.status, `${key} --file\n${file.stderr}`).toBe(2);
      const ok = guard(proj, home, `git config ${key} less`);
      expect(ok.status, `${key}=less\n${ok.stderr}`).toBe(0);
    }
  }, 120_000);
});

// #683 -- a command key's value saved with `git config` fires at the next
// ordinary git command, but savedConfigCommand took the key/value right after
// `set` without skipping its options, and matched option names exactly so an
// abbreviation (`--com` for `--comment`, `--fil` for `--file`) was not consumed
// with its value. git skips `set`'s options before the key and reads a
// value-taking option by its unique-prefix abbreviation (measured, git 2.56.1);
// now the reader does too, so the hidden key's saved command is read.
describe("a command key saved behind an option after set, or an abbreviation, is read as a saved command (#683)", () => {
  const RESET = "git reset --hard";
  const savedLine = (args: string[]) =>
    carriedCommands(parseInvocation(["git", "config", ...args])).map((c: { line?: string }) => c.line);

  it("savedConfigCommand skips options after set and reads abbreviations", () => {
    expect(savedLine(["set", "--value", "x", "core.editor", RESET])).toEqual([RESET]);
    expect(savedLine(["set", "--val", "x", "core.editor", RESET])).toEqual([RESET]);
    expect(savedLine(["set", "--comment", "x", "core.editor", RESET])).toEqual([RESET]);
    expect(savedLine(["set", "--append", "core.editor", RESET])).toEqual([RESET]);
    expect(savedLine(["--com", "x", "core.editor", RESET])).toEqual([RESET]);
    expect(savedLine(["--fil", ".git/config", "core.editor", RESET])).toEqual([RESET]);
    // controls: an ordinary key carries nothing; the value is read whole, inert or not
    expect(savedLine(["set", "--value", "x", "user.name", "John"])).toEqual([]);
    expect(savedLine(["set", "--append", "core.editor", "vim"])).toEqual(["vim"]);
  });

  it("the hook: the saved destructive value is refused end to end, a plain value passes", () => {
    const { proj, home } = fixture();
    const refused = [
      `git config set --value x core.editor '${RESET}'`,
      `git config set --comment x core.editor '${RESET}'`,
      `git config set --append core.editor '${RESET}'`,
      `git config --com x core.editor '${RESET}'`,
    ];
    for (const c of refused) {
      const r = guard(proj, home, c);
      expect(r.status, `${c}\n${r.stderr}`).toBe(2);
      expect(r.stderr, c).toContain(RESET);
    }
    for (const c of ["git config set --value x core.editor vim", "git config --com x core.editor vim", "git config core.editor vim"]) {
      const r = guard(proj, home, c);
      expect(r.status, `${c}\n${r.stderr}`).toBe(0);
    }
  }, 60_000);
});
