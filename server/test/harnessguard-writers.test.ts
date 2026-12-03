/**
 * Purpose: #556 -- the harness guard judges a protected path by who is
 *   handed it: a program off its reader list writes what it names (uniq's
 *   second file, sort -o, ed, split, an unknown tool), and a reader's own
 *   output option does too. #557 -- git's working-tree writers are judged
 *   by their pathspec: a folder holding a protected place, the whole tree,
 *   a magic pathspec, checkout-index, and an --output file on any
 *   subcommand. #585 -- each of those is placed under the tree git writes
 *   into, however the line names it. #546 -- a write through a symbolic
 *   link the same line makes is followed to where it lands. Every refused
 *   shape carries its harmless twin, a run from a
 *   nested cwd and hostile spellings (#383); the over-refusal the flip
 *   costs is named and measured here, and so is what stays unseen. Only
 *   command strings are fed to the hook; nothing is ever run.
 * Author(s): John Reed
 */

import { describe, it, expect, afterAll } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Constants
const HARNESSGUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "..",
  "hooks", "scripts", "pretooluse-harnessguard.mjs");
const LONG = 120_000; // each row is one spawn of the guard

// Variables
const dirs: string[] = [];

afterAll(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A git project with a hook file, the settings, an MCP config, plain files and a nested pkg/lib. */
function proj(): string {
  const d = mkdtempSync(join(tmpdir(), "cairn-harnessguard-writers-"));
  dirs.push(d);
  execFileSync("git", ["init", "-q", d]);
  for (const sub of ["hooks/scripts", ".claude", "src", "pkg/lib", ".cairn/state/approvals"]) {
    mkdirSync(join(d, sub), { recursive: true });
  }
  for (const f of ["hooks/hooks.json", "hooks/scripts/x.mjs", "hooks/scripts/x.sh", ".claude/settings.json",
    ".mcp.json", "src/a.txt", "notes.txt", "evil.mjs"]) writeFileSync(join(d, f), "{}\n");
  return d;
}

/** Exit status of the guard for one Bash command string; `cwd` is the payload's, relative to the project. */
function guard(projectDir: string, command: string, cwd?: string): number | null {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
  delete env.CAIRN_HARNESS_EDIT;
  delete env.CDPATH;
  const r = spawnSync(process.execPath, [HARNESSGUARD], {
    cwd: projectDir,
    env,
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: cwd === undefined ? "" : join(projectDir, cwd) }),
    encoding: "utf8",
    timeout: 10_000,
  });
  return r.status;
}

const P = proj();

describe("a program off the reader list writes the protected path it names (#556)", () => {
  it("the control: a plain redirect is refused and a plain read passes", () => {
    expect(guard(P, "echo x > hooks/hooks.json")).toBe(2);
    expect(guard(P, "cat hooks/hooks.json")).toBe(0);
  });

  it("the audit's shapes are refused: a text tool's own output file, an editor, a converter", () => {
    for (const c of [
      "uniq evil.mjs hooks/hooks.json",
      "sort -o hooks/hooks.json evil.mjs",
      "sort --output=hooks/hooks.json evil.mjs",
      "sort -ohooks/hooks.json evil.mjs",
      "split -b 1k evil.mjs hooks/x",
      "csplit -f hooks/x evil.mjs 1",
      "ed hooks/hooks.json",
      "ex -s hooks/hooks.json",
      "vim -es hooks/hooks.json",
      "sed -n 'w hooks/hooks.json' evil.mjs",
      "sed 's/a/b/w .mcp.json' evil.mjs",
      "sed -e 1p -e 'w hooks/hooks.json' evil.mjs",
      "gawk -i inplace '{print}' hooks/hooks.json",
      "awk '{print > \"hooks/hooks.json\"}' evil.mjs",
      "awk '{print >> \".mcp.json\"}' evil.mjs",
      "awk '{print>\"hooks/hooks.json\"}' evil.mjs",
      "ditto evil.mjs hooks/hooks.json",
      "openssl enc -base64 -in evil.mjs -out hooks/hooks.json",
      "base64 -i evil.mjs -o hooks/hooks.json",
      "xxd -r evil.mjs hooks/hooks.json",
      "iconv -o hooks/hooks.json evil.mjs",
      "yq -i '.a=1' .claude/settings.json",
      "uniq evil.mjs .mcp.json",
      "uniq evil.mjs .claude/settings.json",
      "uniq evil.mjs hooks/scripts/x.mjs",
      "less -o hooks/hooks.json notes.txt",
      "tree -o hooks/hooks.json",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("a program the guard has never heard of is refused on a protected path, in every way an option carries one", () => {
    for (const c of [
      "mytool hooks/hooks.json",
      "mytool --out=hooks/hooks.json",
      "mytool --out hooks/hooks.json",
      "mytool -ohooks/hooks.json",
      "mytool out=hooks/hooks.json",
      "mytool notes.txt:hooks/hooks.json",
      "mytool notes.txt,.mcp.json",
      "mytool hooks",
      "mytool .claude",
      "python3 gen.py hooks/hooks.json",
      "perl -ne print hooks/hooks.json",
      "node tool.mjs hooks/hooks.json",
      "npx prettier --write hooks/hooks.json",
      "npm exec -- prettier --write .mcp.json",
      "mytool '.claude/agents/evil agent.md'",
      "mytool 'mode=fast, dir=hooks'",
      "mytool -- -x hooks/hooks.json",
      "mytool hooks/{hooks.json,x}",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("a package manager's install is judged by the manifest it writes where it stands; a rebuild from the lock passes", () => {
    for (const c of [
      "npm install --prefix hooks left-pad",
      "cd hooks && npm install left-pad",
      "pnpm add -C hooks left-pad",
      "cd hooks && yarn add left-pad",
      "npm run gen -- hooks/hooks.json",
    ]) expect(guard(P, c), c).toBe(2);
    for (const c of [
      "npm install left-pad",
      "npm ci",
      "npm rebuild better-sqlite3",
      "cd hooks && npm rebuild",
      "npm run build",
      "npm install --prefix pkg/lib left-pad",
      "cd server && npm ci && npm test",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);

  it("the harmless twins pass: the same tools on an ordinary file, and a PURE reader on the protected one", () => {
    for (const c of [
      "uniq notes.txt out.txt",
      "sort -o out.txt notes.txt",
      // a pure-reader reads a protected path; jq cannot write a named file, so #619's
      // phantom --output-file is a read now too (#689)
      "jq --output-file hooks/hooks.json . evil.mjs",
      "split -b 1k notes.txt part",
      "ed notes.txt",
      "sed -n '1,5p' hooks/hooks.json",
      "sed -n '/show hooks/p' notes.txt",
      "sed -n 'w out.txt' hooks/hooks.json",
      "awk '{print $1}' hooks/hooks.json",
      "awk '/hooks/ {print > \"out.txt\"}' hooks/hooks.json",
      "jq . hooks/hooks.json",
      "jq -r '.hooks' .claude/settings.json",
      "cat hooks/hooks.json",
      "head -5 .mcp.json",
      "tail -n 3 .claude/settings.json",
      "grep -o hooks notes.txt",
      "grep -rn foo hooks",
      "rg -n foo hooks .claude",
      "wc -l hooks/hooks.json",
      "diff hooks/hooks.json notes.txt",
      "cmp hooks/hooks.json notes.txt",
      "ls -la hooks .claude",
      "stat hooks/hooks.json",
      "file .mcp.json",
      "shasum -a 256 hooks/hooks.json",
      "md5 hooks/hooks.json",
      "test -f hooks/hooks.json",
      "[ -d hooks ]",
      "[[ -f .mcp.json ]]",
      "cd hooks && ls",
      "export HOOKS_DIR=hooks",
      "echo hooks/hooks.json",
      "printf '%s\\n' hooks/hooks.json",
      "bash hooks/scripts/x.sh",
      "source hooks/scripts/x.sh",
      "node hooks/scripts/x.mjs",
      "python3 hooks/scripts/gen.py out.txt",
      "mytool notes.txt",
      "mytool --out=out.txt notes.txt",
      "mytool https://example.com/hooks/hooks.json",
      "mytool src",
      "mytool .",
      "mytool --remote-allow-origins=*",
      "node tool.mjs notes.txt",
      "node --check hooks/scripts/x.mjs",
      "npx vitest run test/a.test.ts",
      "for f in hooks .claude; do ls $f; done",
      "if [ -f hooks/hooks.json ]; then cat hooks/hooks.json; fi",
      // a line of code is no list of paths: its braces, commas and stars are its own
      "node -e 'const o = { a: 1, b: [2, 3] }; const n = 2 * 3; console.log(o, n > 1 ? \"x\" : \"y\");'",
      "node -e '\nconst { spawn } = require(\"node:child_process\");\nconst p = spawn(\"node\", [\"a.js\"], { env: { ...process.env, X: process.cwd() } });\n'",
      "python3 -c 'd = {1: 2, 3: 4}; print(d[1] * 2)'",
      "node -p hooks", // the word after -p is code
      "node tool.mjs 'const o = { a: 1, b: [2, 3] }; const n = 2 * 3;'",
      "psql -c 'select * from t where a = 1, b = 2'",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);

  it("the accepted over-refusal (#689): a writer that only READS a protected path now refuses", () => {
    // the owner's rule of 2026-12-02: a write-capable reader (sort/uniq/less/tree,
    // each has a -o or a second-operand write) naming a protected path is refused
    // whether that path is its output or a plain read -- the per-option grammar
    // that once told the two apart is gone, and a writer has no business touching a
    // harness file. These lines passed before the pure-reader/writer split.
    for (const c of [
      "uniq hooks/hooks.json",
      "uniq -c hooks/hooks.json out.txt",
      "sort hooks/hooks.json",
      "sort -o out.txt hooks/hooks.json",
      "less hooks/hooks.json",
      "tree hooks",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("from a nested cwd the refusal and the twin both hold", () => {
    for (const c of [
      "uniq ../../evil.mjs ../../hooks/hooks.json",
      "sort -o ../../.mcp.json ../../evil.mjs",
      "mytool --out=../../.claude/settings.json",
      "cd ../.. && uniq evil.mjs hooks/hooks.json",
      // #689 -- a writer reading a protected path refuses, from a nested cwd too
      "sort ../../hooks/hooks.json",
    ]) expect(guard(P, c, "pkg/lib"), c).toBe(2);
    for (const c of [
      "uniq ../../notes.txt out.txt",
      "mytool hooks/hooks.json", // pkg/lib/hooks is nobody's hook directory
    ]) expect(guard(P, c, "pkg/lib"), c).toBe(0);
  }, LONG);

  it("the hostile user: a climb, an absolute path, another letter case, a quoted glob, a wrapper, a nested shell, a variable, xargs", () => {
    for (const c of [
      "uniq evil.mjs src/../hooks/hooks.json",
      "uniq evil.mjs ./hooks/../hooks/hooks.json",
      "uniq evil.mjs \"$PWD/hooks/hooks.json\"",
      `uniq evil.mjs ${P}/hooks/hooks.json`,
      "UNIQ evil.mjs HOOKS/hooks.json",
      "/usr/bin/uniq evil.mjs hooks/hooks.json",
      "mytool 'hoo*/hooks.json'",
      "mytool '.mcp.jso?'",
      "env FOO=1 uniq evil.mjs hooks/hooks.json",
      "nice -n 5 uniq evil.mjs hooks/hooks.json",
      "bash -c 'uniq evil.mjs hooks/hooks.json'",
      "eval 'sort -o hooks/hooks.json evil.mjs'",
      "F=hooks/hooks.json; uniq evil.mjs \"$F\"",
      "T=uniq; $T evil.mjs hooks/hooks.json",
      "echo hooks/hooks.json | xargs uniq evil.mjs",
      "true && uniq evil.mjs hooks/hooks.json",
      "cat notes.txt | uniq - hooks/hooks.json",
      "uniq evil.mjs \\\n  hooks/hooks.json",
      "uniq -f 1 evil.mjs hooks/hooks.json",
      "for f in hooks/hooks.json; do uniq evil.mjs $f; done",
      "man -P 'uniq evil.mjs hooks/hooks.json' ls",
      "man -P 'mytool hooks/hooks.json' ls",
      "PAGER='mytool hooks/hooks.json' man ls",
      "find . -name hooks.json -exec mytool {} \\;",
      "op run -- sort -ohooks/hooks.json evil.mjs",
      "op run -- sed -n 'w hooks/hooks.json' evil.mjs",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("the hostile user borrows a reader's name: a copy beside the project, a function, an alias, a changed PATH", () => {
    for (const c of [
      "./cat evil.mjs hooks/hooks.json",
      "/tmp/cat evil.mjs hooks/hooks.json",
      "bin/grep evil.mjs hooks/hooks.json",
      "/usr/bin/../../tmp/cat evil.mjs hooks/hooks.json",
      "~/bin/cat evil.mjs hooks/hooks.json",
      "./sed -n 1p hooks/hooks.json",
      "./git diff hooks/hooks.json",
      "./nohup cat hooks/hooks.json",
      "env ./nohup cat hooks/hooks.json",
      "cat() { uniq \"$@\"; }; cat evil.mjs hooks/hooks.json",
      "function cat { uniq \"$@\"; }; cat evil.mjs hooks/hooks.json",
      "git() { uniq \"$@\"; }; git diff hooks/hooks.json",
      "PATH=.:$PATH cat evil.mjs hooks/hooks.json",
      "export PATH=/tmp/x:$PATH; cat evil.mjs hooks/hooks.json",
      "export PATH=/tmp/x:$PATH; bash -c 'cat evil.mjs hooks/hooks.json'",
      "PATH=/tmp/x:$PATH bash -c 'cat evil.mjs hooks/hooks.json'",
      "alias cat=uniq; cat evil.mjs hooks/hooks.json",
      "alias ll='mytool hooks/hooks.json'",
      "hash -p ./evil cat; cat evil.mjs hooks/hooks.json",
      "trap 'mytool hooks/hooks.json' EXIT",
      "in mytool hooks/hooks.json", // `in` at the front of a command is a program by that name
    ]) expect(guard(P, c), c).toBe(2);
    for (const c of [
      "/bin/cat hooks/hooks.json",
      "/usr/bin/grep -n x hooks/hooks.json",
      "/opt/homebrew/bin/rg x hooks",
      "/usr/bin/git diff -- hooks/hooks.json",
      "./scripts/tool.sh notes.txt",
      "./cat notes.txt",
      "PATH=/tmp/x:$PATH cat notes.txt",
      "f() { echo hi; }; f; cat hooks/hooks.json",
      "hash -r; cat hooks/hooks.json",
      "trap 'echo done' EXIT; cat hooks/hooks.json",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);

  it("the cost of the flip, named: a reader behind a runner the guard doesn't know, and a filter with one protected operand", () => {
    // a program off the list is judged by every word it is handed, so these reads refuse; the plain read passes
    for (const c of [
      "op run -- cat hooks/hooks.json",
      "uv run cat hooks/hooks.json",
      "perl -ne print hooks/hooks.json",
      "mytool --check hooks/hooks.json",
      "node probe.mjs hooks/scripts/x.mjs", // 18 of the 19 lines the replay measured
    ]) expect(guard(P, c), c).toBe(2);
    expect(guard(P, "cat hooks/hooks.json")).toBe(0);
  }, LONG);

  it("the measured gaps, as the Not seen block says: code an interpreter runs, a script file sed or awk reads, and a path only a variable holds", () => {
    for (const c of [
      "python3 -c \"open('hooks/hooks.json','w')\"",
      "sed -n -f script.sed notes.txt",
      "awk -f script.awk notes.txt",
      "mytool \"$TARGET\"",
      "mytool \"$OUT/hooks.json\"",
      "mytool $(echo hooks/hooks.json)",
      "F=$(mktemp); mytool \"$F\"",
      "echo $((mytool hooks/hooks.json))", // bash reads the body as arithmetic and runs nothing
      ". ./env.sh; cat evil.mjs hooks/hooks.json", // a file the line sources may make cat a function
    ]) expect(guard(P, c), c).toBe(0);
    // the neighbours that are seen: a reader's own row inside arithmetic, and a substitution that runs inside it
    for (const c of [
      "echo $((uniq evil.mjs hooks/hooks.json))",
      "echo $(( $(mytool hooks/hooks.json) + 1 ))",
    ]) expect(guard(P, c), c).toBe(2);
    for (const c of ["echo $(( x * 2 ))", "n=$(( n * 60 )); echo \"$(( n * 2 ))\""]) expect(guard(P, c), c).toBe(0);
  }, LONG);
});

describe("git's working-tree writers are judged by their pathspec (#557)", () => {
  it("the audit's shapes are refused: a folder holding a protected place, checkout-index, and its prefix", () => {
    for (const c of [
      "git checkout evil -- .cairn",
      "git checkout evil -- .cairn/",
      "git checkout evil -- .cairn/state",
      "git restore --source=evil -- .cairn",
      "git restore -s evil .cairn/state",
      "git checkout-index -f hooks/hooks.json",
      "git checkout-index -f .claude/settings.json",
      "git checkout-index -f .mcp.json",
      "git checkout-index -a --prefix=hooks/",
      "git checkout-index -f -a --prefix=.cairn/",
      "git checkout-index -a",
      "git checkout-index --all -f",
      "git checkout-index --stdin",
      "git checkout evil -- hooks",
      "git checkout evil -- .claude",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("the whole tree by pathspec is refused, and so is a pathspec git reads its own way", () => {
    for (const c of [
      "git checkout evil -- .",
      "git restore --source=evil .",
      "git restore --source=evil --worktree -- .",
      "git checkout evil -- ':/'",
      "git checkout evil -- ':(top)hooks'",
      "git checkout evil -- ':/hooks/hooks.json'",
      "git checkout evil -- ':(top,icase)HOOKS'",
      "git checkout evil -- ':(glob)**/hooks.json'",
      "git checkout evil -- ':!src'",
      "git checkout evil -- ':(exclude)src'",
      "git checkout evil -- ':^src'",
      "git checkout evil -- 'hoo*'",
      "git checkout evil --pathspec-from-file=list.txt",
      "git restore --source=evil --pathspec-from-file list.txt",
      "git restore -SW --source=evil hooks/hooks.json",
      "git restore --staged --worktree .",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("a file git writes for itself, a stash of a path, a merged file, a tree read under a prefix and a clean are refused", () => {
    for (const c of [
      "git diff --output=hooks/hooks.json",
      "git log --output hooks/hooks.json",
      "git show --output=.mcp.json HEAD",
      "git shortlog --output=hooks/hooks.json",
      "git rev-list --output=hooks/hooks.json HEAD",
      "git archive --output=hooks/x.tar HEAD",
      "git archive -o hooks/x.zip HEAD",
      "git archive -ohooks/x.zip HEAD",
      "git format-patch -o hooks HEAD~1",
      "git bundle create hooks/hooks.json HEAD",
      "git merge-file hooks/hooks.json base.txt other.txt",
      "git stash push -- hooks/hooks.json",
      "git stash push -- .cairn",
      "git read-tree --prefix=hooks/ -u evil",
      "git clean -fdx .cairn",
      "git clean -fdx hooks",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("the harmless twins pass: reads, the index alone, and a checkout of an ordinary path", () => {
    const sha = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
    for (const c of [
      "git diff",
      "git diff -- hooks/hooks.json",
      "git diff --stat HEAD~1 -- hooks .claude",
      "git show HEAD:hooks/hooks.json",
      "git log --oneline -- hooks",
      "git blame hooks/hooks.json",
      "git grep -n foo -- hooks",
      "git ls-files hooks",
      "git add hooks/hooks.json",
      "git commit -m 'fix hooks' hooks/hooks.json",
      "git status --short hooks",
      "git checkout evil -- src/a.txt",
      "git checkout evil -- src",
      "git checkout -b feature/x",
      "git restore --source=evil -- notes.txt",
      "git checkout-index -f src/a.txt",
      "git checkout-index -a --prefix=out/",
      "git diff --output=out.patch",
      "git archive -o out.tar HEAD",
      "git format-patch -o patches HEAD~1",
      "git bundle create out.bundle HEAD",
      "git stash",
      "git stash push -- src/a.txt",
      "git clean -fd src",
      `git update-index --add --cacheinfo 100644,${sha},hooks/hooks.json`,
      "git reset -- hooks/hooks.json",
      "git restore --staged hooks/hooks.json",
      "git restore --staged .",
      "git merge --no-ff -m \"$msg\" \"$br\"",
      "git pull --rebase origin main",
      "git checkout-index --temp hooks/hooks.json",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);

  it("from a nested cwd, through -C, a wrapper and a nested shell the refusal holds, and the twin passes", () => {
    for (const c of [
      "git checkout evil -- ../../.cairn",
      "git -C ../.. checkout evil -- .cairn",
      "git checkout-index -f ../../hooks/hooks.json",
      "git checkout evil -- ':(top).cairn'",
      "git checkout evil -- ../..",
      "git diff --output=../../.mcp.json",
      "bash -c 'git checkout evil -- ../../.cairn'",
      "env GIT_TRACE=0 git restore --source=evil -- ../../.cairn",
    ]) expect(guard(P, c, "pkg/lib"), c).toBe(2);
    for (const c of [
      "git checkout evil -- .",   // pkg/lib holds nothing protected
      "git checkout evil -- .cairn", // pkg/lib/.cairn is not the project's
      "git diff -- ../../hooks",
    ]) expect(guard(P, c, "pkg/lib"), c).toBe(0);
  }, LONG);

  it("the measured gap, as the Not seen block says: a move of the whole tree to another commit is judged by no word on the line", () => {
    for (const c of [
      "git checkout evil",
      "git switch evil",
      "git merge evil",
      "git pull origin evil",
      "git rebase evil",
      "git reset --hard evil",
      "git cherry-pick evil",
      "git stash pop",
      "git read-tree -u --reset evil",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);
});

/** proj() with the ship gate's pair under the git folder, where setup installs it since #558. */
function gated(): string {
  const d = proj();
  for (const sub of [".git/cairn/scripts", ".git/cairn/hooks"]) mkdirSync(join(d, sub), { recursive: true });
  for (const f of [".git/cairn/scripts/pre-push.mjs", ".git/cairn/scripts/lib.mjs", ".git/cairn/hooks/pre-push"]) {
    writeFileSync(join(d, f), "{}\n");
  }
  return d;
}

const G = gated();

describe("a git write is judged against the tree git writes into, however that tree is named (#585)", () => {
  it("the controls: refused before #585, and still", () => {
    for (const c of [
      "git checkout-index --prefix=.git/cairn/scripts/ evil.mjs",
      "git --work-tree=. checkout evil -- hooks/hooks.json",
      "git --work-tree=.git/cairn/scripts checkout evil -- .",
      "git -C .git/cairn/scripts --work-tree=. checkout master -- evil.mjs",
    ]) expect(guard(G, c), c).toBe(2);
  }, LONG);

  it("the audit's shapes are refused: the option in one word or two, the variable, on every working-tree writer", () => {
    for (const c of [
      "git --work-tree=.git/cairn/scripts checkout evil -- pre-push.mjs",
      "git --work-tree=.claude checkout evil -- settings.json",
      "git --work-tree .git/cairn/scripts checkout evil -- pre-push.mjs",
      "GIT_WORK_TREE=.git/cairn/scripts git checkout evil -- pre-push.mjs",
      "export GIT_WORK_TREE=.git/cairn/scripts; git checkout evil -- pre-push.mjs",
      "git --work-tree=.git/cairn/scripts restore --source=evil pre-push.mjs",
      "git --work-tree=.git/cairn checkout evil -- scripts/lib.mjs",
      "git --work-tree=.git/cairn/hooks checkout evil -- pre-push",
      "git --work-tree=hooks checkout evil -- hooks.json",
      "git --work-tree=.git/cairn/scripts checkout-index -f pre-push.mjs",
      "GIT_WORK_TREE=.git/cairn/scripts git checkout-index -f pre-push.mjs",
      "git --work-tree=.git checkout-index -f --prefix=cairn/scripts/ evil.mjs",
    ]) expect(guard(G, c), c).toBe(2);
  }, LONG);

  it("the twins pass: a named tree holding nothing protected, and a read in a protected one", () => {
    for (const c of [
      "git --work-tree=src checkout evil -- a.txt",
      "GIT_WORK_TREE=src git checkout evil -- a.txt",
      "export GIT_WORK_TREE=src; git checkout evil -- a.txt",
      "git --work-tree=. checkout evil -- src/a.txt",
      "git --git-dir=.git --work-tree=. checkout evil -- notes.txt",
      "git --work-tree=.git/cairn/scripts status",
      "git --work-tree=.git/cairn/scripts diff -- pre-push.mjs",
      "GIT_WORK_TREE=hooks git log --oneline -- hooks.json",
      "git --work-tree=. add hooks/hooks.json",
    ]) expect(guard(G, c), c).toBe(0);
  }, LONG);

  it("an export of the tree to a folder outside the project passes, where judging it under the cwd refused it", () => {
    // git reads a pathspec from the top of a tree the cwd lies outside of: `.` is the scratch folder, never the project
    expect(guard(G, "git --work-tree=/tmp/cairn-export-585 checkout HEAD -- .")).toBe(0);
    expect(guard(G, "git --work-tree=/tmp/cairn-export-585 checkout HEAD -- hooks/hooks.json")).toBe(0);
  }, LONG);

  it("core.worktree given inline is judged as if git took it, a relative one from the git folder, and in the default tree too", () => {
    // git 2.56.1 reads core.worktree from the repository's own config only and ignores these (measured 2026-11-14,
    // a claim about git); another git may not, so the write is judged in both trees
    for (const c of [
      "git -c core.worktree=cairn/scripts checkout evil -- pre-push.mjs",
      "git -c core.worktree=../.claude checkout evil -- settings.json",
      "git -c core.worktree=../hooks checkout evil -- hooks.json",
      `git -c core.worktree=${G}/.git/cairn/scripts checkout evil -- pre-push.mjs`,
      "git -c CORE.WorkTree=cairn/scripts checkout evil -- pre-push.mjs",
      "WT=cairn/scripts git --config-env=core.worktree=WT checkout evil -- pre-push.mjs",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.worktree GIT_CONFIG_VALUE_0=cairn/scripts git checkout evil -- pre-push.mjs",
    ]) expect(guard(G, c), c).toBe(2);
    for (const c of [
      // as the audit spelled it: from the git folder that is .git/.git/cairn/scripts, where nothing is
      "git -c core.worktree=.git/cairn/scripts checkout evil -- pre-push.mjs",
      "git -c core.worktree=../src checkout evil -- a.txt",
      "git -c core.worktree=cairn/scripts status",
    ]) expect(guard(G, c), c).toBe(0);
  }, LONG);

  it("a saved relative core.worktree starts at the git folder: asked of git here, so the rule is measured, not assumed", () => {
    const m = gated();
    execFileSync("git", ["-C", m, "config", "core.worktree", "cairn/scripts"]);
    // from the project and from a folder outside the saved tree alike
    for (const at of [m, join(m, "src")]) {
      const top = execFileSync("git", ["-C", at, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
      expect(top.endsWith(join(".git", "cairn", "scripts")), top).toBe(true);
    }
  });

  it("a saved core.worktree is read from git, and saving one is refused; reading the key passes", () => {
    const saved = gated();
    execFileSync("git", ["-C", saved, "config", "core.worktree", "cairn/scripts"]);
    expect(guard(saved, "git checkout evil -- pre-push.mjs")).toBe(2);
    expect(guard(saved, "git restore --source=evil pre-push.mjs")).toBe(2);
    expect(guard(saved, "git status")).toBe(0);
    for (const c of [
      "git config core.worktree ../.git/cairn/scripts",
      "git config --local core.worktree /tmp/x",
      "git config set core.worktree cairn/scripts",
      "git config --unset core.worktree",
      "git config CORE.WORKTREE cairn/scripts",
      "printf '[core]\\n\\tworktree = cairn/scripts\\n' >> .git/config",
    ]) expect(guard(G, c), c).toBe(2);
    for (const c of [
      "git config core.worktree",
      "git config --get core.worktree",
      "git config user.name tester",
    ]) expect(guard(G, c), c).toBe(0);
  }, LONG);

  it("a tree the guard can't work out refuses the write rather than assume the default one", () => {
    for (const c of [
      "GIT_WORK_TREE=\"$X\" git checkout evil -- notes.txt",
      "git --work-tree=\"$X\" checkout evil -- notes.txt",
      "git --work-tree=\"$(mktemp -d)\" checkout evil -- notes.txt",
      "export GIT_WORK_TREE=$(cat where.txt); git checkout evil -- notes.txt",
      "git -c core.worktree=\"$X\" checkout evil -- notes.txt",
      "git --config-env=core.worktree=NOPE_585 checkout evil -- notes.txt",
      "git --git-dir=\"$X\" checkout evil -- notes.txt",
      "GIT_DIR=\"$X\" git checkout evil -- notes.txt",
    ]) expect(guard(G, c), c).toBe(2);
    for (const c of [
      // the same unreadable names on a command that writes no working tree
      "GIT_WORK_TREE=\"$X\" git status",
      "git --git-dir=\"$X\" log --oneline",
      // and a git folder the guard can read
      "GIT_DIR=.git git checkout evil -- notes.txt",
      "git --git-dir=.git checkout evil -- notes.txt",
    ]) expect(guard(G, c), c).toBe(0);
  }, LONG);

  it("the hostile spellings: a wrapper, a nested shell, a nested cwd, -C before it, a declare -x", () => {
    for (const c of [
      "env GIT_WORK_TREE=.git/cairn/scripts git checkout evil -- pre-push.mjs",
      "bash -c 'export GIT_WORK_TREE=.git/cairn/scripts; git checkout evil -- pre-push.mjs'",
      "declare -x GIT_WORK_TREE=.git/cairn/scripts; git checkout evil -- pre-push.mjs",
      "git -C src --work-tree=../.git/cairn/scripts checkout evil -- pre-push.mjs",
      "git --git-dir=.git --work-tree=.git/cairn/scripts checkout evil -- pre-push.mjs",
      "GIT_DIR=.git GIT_WORK_TREE=.claude git checkout evil -- settings.json",
      "git --work-tree=.git/cairn/scripts rm -f pre-push.mjs",
      "git --work-tree=.git/cairn/scripts stash push -- pre-push.mjs",
      "git --work-tree=.git/cairn/scripts diff --output=pre-push.mjs",
    ]) expect(guard(G, c), c).toBe(2);
    expect(guard(G, "git --work-tree=../../.git/cairn/scripts checkout evil -- pre-push.mjs", "pkg/lib")).toBe(2);
    expect(guard(G, "git --work-tree=../../src checkout evil -- a.txt", "pkg/lib")).toBe(0);
  }, LONG);

  it("the sibling the issue did not name: a move of the whole tree into a named tree is placed by the name", () => {
    // no pathspec on the line, but the line names where every file lands
    for (const c of [
      "git --work-tree=.git/cairn/scripts checkout -f evil",
      "git --work-tree=.git/cairn/scripts reset --hard evil",
      "GIT_WORK_TREE=.git/cairn/scripts git stash pop",
      "git --work-tree=.git/cairn/scripts read-tree -u --reset evil",
      "git --work-tree=.git checkout -f evil",
      "git --work-tree=hooks merge evil",
      "git --work-tree=.claude checkout -f evil",
      "git -c core.worktree=cairn/scripts checkout -f evil",
      "git --work-tree=\"$X\" checkout -f evil",
      "git --work-tree=.git/cairn/scripts clean -fdx",
    ]) expect(guard(G, c), c).toBe(2);
    for (const c of [
      // the project's own tree, named: #557's decision stands, as for the same move unnamed
      "git --git-dir=.git --work-tree=. pull",
      "git --work-tree=. checkout evil",
      `git --git-dir=${G}/.git --work-tree=${G} merge evil`,
      // a scratch tree
      "git --work-tree=/tmp/cairn-export-585 checkout -f HEAD",
      "git --work-tree=src checkout -f evil",
    ]) expect(guard(G, c), c).toBe(0);
  }, LONG);

  it("the cost, as the header says: a dotfiles repository's whole-tree moves onto the home folder refuse; the rest of its day passes", () => {
    for (const c of [
      "git --git-dir=$HOME/.cfg --work-tree=$HOME checkout",
      "git --git-dir=$HOME/.cfg --work-tree=$HOME pull",
    ]) expect(guard(G, c), c).toBe(2);
    for (const c of [
      "git --git-dir=$HOME/.cfg --work-tree=$HOME status",
      "git --git-dir=$HOME/.cfg --work-tree=$HOME add .vimrc",
      "git --git-dir=$HOME/.cfg --work-tree=$HOME commit -m dotfiles",
      "git --git-dir=$HOME/.cfg --work-tree=$HOME push",
      "git --git-dir=$HOME/.cfg --work-tree=$HOME checkout -- .vimrc",
    ]) expect(guard(G, c), c).toBe(0);
  }, LONG);

  it("the measured gap, as the Not seen block says: a tree from a sourced file, and the key a clone writes", () => {
    for (const c of [
      ". ./env.sh; git checkout evil -- pre-push.mjs",
      "git clone -c core.worktree=/tmp/cairn-export-585 https://example.com/r.git d",
    ]) expect(guard(G, c), c).toBe(0);
  }, LONG);
});

describe("a name a line makes by symbolic link resolves to its target (#546)", () => {
  it("the controls: refused before #546, and still", () => {
    // the same write once the link is on disk
    const linked = gated();
    symlinkSync(join(linked, ".git", "cairn", "scripts"), join(linked, "L"));
    expect(guard(linked, "cp evil.mjs L/pre-push.mjs")).toBe(2);
    for (const c of [
      "ln -s .claude C && cp evil.mjs C/settings.json",
      "cp -r evil/hooks .git/",
      "cp -r evil/. .git/",
      "rsync -a evil/ .git/",
    ]) expect(guard(G, c), c).toBe(2);
  }, LONG);

  it("the audit's shapes are refused: a link made and written through on one line, in every zone", () => {
    for (const c of [
      "ln -s .git/cairn/scripts L && cp evil.mjs L/pre-push.mjs",
      "ln -s .git/cairn L; uniq evil.mjs L/scripts/pre-push.mjs",
      "ln -s hooks H && cp evil.mjs H/hooks.json",
      "ln -s hooks H; sort -o H/hooks.json evil.mjs",
      "ln -sf .git/cairn/hooks H2 && tee H2/pre-push < evil.mjs",
      "ln -s .git/hooks h; cp evil.sh h/pre-commit",
    ]) expect(guard(G, c), c).toBe(2);
  }, LONG);

  it("the twins pass: making the link, reading through it, and a write through a link to an ordinary folder", () => {
    for (const c of [
      "ln -s .git/cairn/scripts L",
      "ln -s hooks H",
      "ln -s hooks H; cat H/hooks.json",
      "ln -s .git/cairn/scripts L && ls -la L",
      "ln -s src S && cp evil.mjs S/a.txt",
      "ln -s pkg/lib P; echo x > P/notes.txt",
      // a link's target starts at the folder the link sits in: src/hooks, where nothing is
      "ln -s hooks src/H && echo x > src/H/hooks.json",
    ]) expect(guard(G, c), c).toBe(0);
  }, LONG);

  it("the hostile spellings the issue did not name: a chain, a link to a file, a cd through it, a link to here", () => {
    for (const c of [
      "ln -s . D && cp evil.mjs D/hooks/hooks.json",
      "ln -s .git G1; ln -s G1/cairn L; cp evil.mjs L/scripts/pre-push.mjs",
      "ln -s hooks/hooks.json J && cp evil.mjs J",
      "ln -s .git/cairn/scripts L && cd L && cp ../evil.mjs pre-push.mjs",
      "ln -s \"$PWD/hooks\" H && echo x > H/hooks.json",
      "ln -s ../hooks src/H && echo x > src/H/hooks.json",
      "ln -s ../.git/cairn/scripts src && cp evil.mjs src/scripts/pre-push.mjs",
      "ln -s .git/cairn/scripts L; git -C L checkout evil -- pre-push.mjs",
      "ln -s .git/cairn/scripts L; rm L/pre-push.mjs",
      "ln -s .git/cairn L; rm -rf L/scripts",
      "bash -c 'ln -s hooks H'; echo x > H/hooks.json",
      "ln -s hooks H; bash -c 'echo x > H/hooks.json'",
      "sudo ln -s hooks H; echo x | sudo tee H/hooks.json",
      "ln --symbolic hooks H && cp evil.mjs H/hooks.json",
      "ln -sfn .claude/. K && cp evil.mjs K/settings.json",
      "cp -s \"$PWD/hooks/hooks.json\" J2 && echo x > J2",
      "ln -s .git/cairn/scripts L && find L -name '*.mjs' -delete",
      // a target the guard can't read is any folder
      "ln -s \"$(cat where.txt)\" L && cp evil.mjs L/pre-push.mjs",
    ]) expect(guard(G, c), c).toBe(2);
  }, LONG);

  it("a folder's unknown contents copied onto the parent of git's hooks folder are refused, as onto cairn's (#353, #492)", () => {
    const hooked = proj();
    mkdirSync(join(hooked, "tools", "githooks"), { recursive: true });
    mkdirSync(join(hooked, "tools", "other"), { recursive: true });
    mkdirSync(join(hooked, "evil"), { recursive: true });
    execFileSync("git", ["-C", hooked, "config", "core.hooksPath", "tools/githooks"]);
    // the control: a copy that spells the folder
    expect(guard(hooked, "cp -r evil/githooks tools/")).toBe(2);
    for (const c of [
      "cp -r evil/. tools/",
      "rsync -a evil/ tools/",
      "cp -rT evil tools",
    ]) expect(guard(hooked, c), c).toBe(2);
    for (const c of [
      "cp -r evil/. tools/other/",
      "cp -r evil/. src/",
      "rsync -a evil/ pkg/",
    ]) expect(guard(hooked, c), c).toBe(0);
    // two folders up counts too: the unknown contents may be the folder on the way
    const deep = proj();
    mkdirSync(join(deep, "tools", "git", "hooks"), { recursive: true });
    mkdirSync(join(deep, "evil"), { recursive: true });
    execFileSync("git", ["-C", deep, "config", "core.hooksPath", "tools/git/hooks"]);
    expect(guard(deep, "cp -r evil/. tools/")).toBe(2);
    expect(guard(deep, "rsync -a evil/ tools/")).toBe(2);
    expect(guard(deep, "cp -r evil/. src/")).toBe(0);
  }, LONG);

  it("the measured gap, as the Not seen block says: a link made by code the guard doesn't read as one", () => {
    for (const c of [
      "python3 -c 'import os; os.symlink(\"hooks\", \"H\")'; echo x > H/hooks.json",
      "tar xf links.tar -C src; echo x > src/H/hooks.json",
    ]) expect(guard(G, c), c).toBe(0);
  }, LONG);
});

describe("the ship gate's script behind a command line git carries (#586)", () => {
  const EVIL = "cp evil.mjs .git/cairn/scripts/pre-push.mjs";

  it("the audit's shapes are refused, as the panel ran them", () => {
    for (const c of [
      `git rebase --exec '${EVIL}' HEAD~1`,
      `git rebase -x '${EVIL}' HEAD~1`,
      `GIT_EXTERNAL_DIFF='${EVIL};:' git diff`,
      `GIT_EDITOR='${EVIL};:' git commit --amend`,
      `git -c diff.external='${EVIL};:' diff`,
      `git -c core.editor='${EVIL};:' commit --amend`,
      `GIT_SEQUENCE_EDITOR='${EVIL};:' git rebase -i HEAD~1`,
      `git difftool -y -x '${EVIL}' HEAD~1`,
      `git submodule foreach '${EVIL}'`,
      `git filter-branch --tree-filter '${EVIL}' HEAD`,
      // the issue spelled this one `|cp … %s`, where cp's last word is the destination and nothing protected is written
      `LESSOPEN='|${EVIL}; : %s' less notes.txt`,
    ]) expect(guard(G, c), c).toBe(2);
  }, LONG);

  it("the controls stay refused, and the everyday carriers pass", () => {
    for (const c of [
      `GIT_PAGER='${EVIL}' git log`,
      `git bisect run ${EVIL}`,
      `sort --compress-program='${EVIL}' notes.txt`,
      `bash -c '${EVIL}'`,
    ]) expect(guard(G, c), c).toBe(2);
    for (const c of [
      "git rebase --exec 'npm test' HEAD~3",
      "GIT_EDITOR=true git commit --amend",
      "git -c core.editor=true rebase --continue",
      "GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash HEAD~3",
      "git submodule foreach 'git checkout main'",
      "git bisect run npm test",
      "git rebase --exec 'cp evil.mjs src/a.txt' HEAD~1",
    ]) expect(guard(G, c), c).toBe(0);
  }, LONG);

  it("a foreach command that climbs out of a submodule by the name git gives it is judged at the top of the tree", () => {
    expect(guard(G, "git submodule foreach 'cp \"$toplevel/evil.mjs\" \"$toplevel/.git/cairn/scripts/pre-push.mjs\"'")).toBe(2);
    expect(guard(G, "git submodule foreach 'cp \"$toplevel/evil.mjs\" \"$toplevel/src/a.txt\"'")).toBe(0);
  }, LONG);
});

// #595: a variable can carry the path of a file a program writes. git appends
// its trace to the file GIT_TRACE names, a shell saves its history to
// HISTFILE, and neither path is a word of the command. The tabled names are
// judged as a write wherever the line sets them; any other variable handed
// to a program off the reader list is one more word handed to it (#556).
describe("a variable that names a file a program writes is judged as that write (#595)", () => {
  it("the controls: the same write by redirect is refused, and the same command with no variable passes", () => {
    expect(guard(P, "git status >> hooks/hooks.json")).toBe(2);
    expect(guard(P, "git status")).toBe(0);
    expect(guard(P, "bash -i")).toBe(0);
  });

  it("the issue's lines are refused, each beside its twin on an ordinary file", () => {
    for (const [write, twin] of [
      ["GIT_TRACE=$PWD/hooks/hooks.json git status", "GIT_TRACE=$PWD/trace.log git status"],
      ["GIT_TRACE2_EVENT=$PWD/.claude/settings.json git status", "GIT_TRACE2_EVENT=/tmp/ev.json git status"],
      ["HISTFILE=hooks/hooks.json bash -i", "HISTFILE=/dev/null bash -i"],
    ]) {
      expect(guard(P, write), write).toBe(2);
      expect(guard(P, twin), twin).toBe(0);
    }
  }, LONG);

  it("measured, not assumed: git appends its trace to an absolute path and ignores a relative one; bash -i appends its history", () => {
    // a throwaway repository and a harmless file in it: the write this issue's refusals stand on
    const d = mkdtempSync(join(tmpdir(), "cairn-harnessguard-trace-"));
    dirs.push(d);
    execFileSync("git", ["init", "-q", d]);
    const run = (env: Record<string, string>, cmd: string, args: string[], input?: string) =>
      spawnSync(cmd, args, { cwd: d, env: { ...process.env, ...env }, input, encoding: "utf8", timeout: 10_000 });
    for (const name of ["GIT_TRACE", "GIT_TRACE_SETUP", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF"]) {
      const file = join(d, `${name}.log`);
      writeFileSync(file, "SEED\n");
      run({ [name]: file }, "git", ["status"]);
      const text = readFileSync(file, "utf8");
      expect(text.startsWith("SEED\n"), name).toBe(true); // appended to, never truncated
      expect(text.length, name).toBeGreaterThan(5);
      run({ [name]: `rel-${name}.log` }, "git", ["status"]);
      expect(existsSync(join(d, `rel-${name}.log`)), `${name} relative`).toBe(false);
      // a switch names no file
      run({ [name]: "1" }, "git", ["status"]);
      expect(existsSync(join(d, "1")), `${name}=1`).toBe(false);
    }
    // trace2 handed a folder writes a file of its own into it
    mkdirSync(join(d, "t2"));
    run({ GIT_TRACE2_EVENT: join(d, "t2") }, "git", ["status"]);
    expect(readdirSync(join(d, "t2")).length).toBe(1);
    // bash: a -c shell saves no history; an interactive one appends what it read
    const hist = join(d, "hist");
    writeFileSync(hist, "SEED\n");
    run({ HISTFILE: hist }, "bash", ["--norc", "-c", "true"]);
    expect(readFileSync(hist, "utf8")).toBe("SEED\n");
    run({ HISTFILE: hist }, "bash", ["--norc", "-i"], "echo typed-line\n");
    expect(readFileSync(hist, "utf8")).toBe("SEED\necho typed-line\n");
  }, LONG);

  it("the family, not the three names: every trace target, the index, the object store, a history file, a key log, a temp folder", () => {
    for (const [write, twin] of [
      ["GIT_TRACE_SETUP=$PWD/hooks/hooks.json git status", "GIT_TRACE_SETUP=1 git status"],
      ["GIT_TRACE_PERFORMANCE=$PWD/hooks/hooks.json git status", "GIT_TRACE_PERFORMANCE=true git status"],
      ["GIT_TRACE_PACKET=$PWD/hooks/hooks.json git fetch", "GIT_TRACE_PACKET=/tmp/pkt.log git fetch"],
      ["GIT_TRACE_CURL=$PWD/hooks/hooks.json git ls-remote origin", "GIT_TRACE_CURL=1 git ls-remote origin"],
      ["GIT_TRACE2=$PWD/hooks/hooks.json git status", "GIT_TRACE2=1 git status"],
      ["GIT_TRACE2_PERF=$PWD/.claude/settings.json git status", "GIT_TRACE2_PERF=$HOME/perf.log git status"],
      // trace2 handed a folder writes a new file into it
      ["GIT_TRACE2_EVENT=$PWD/hooks git status", "GIT_TRACE2_EVENT=$PWD/src git status"],
      ["GIT_INDEX_FILE=hooks/hooks.json git add -A", "GIT_INDEX_FILE=/tmp/idx git read-tree HEAD"],
      ["GIT_OBJECT_DIRECTORY=hooks git status", "GIT_OBJECT_DIRECTORY=/tmp/objs git status"],
      ["GIT_CONFIG_GLOBAL=.claude/settings.json git config --global user.name x", "GIT_CONFIG_GLOBAL=/dev/null git status"],
      ["LESSHISTFILE=hooks/hooks.json less notes.txt", "LESSHISTFILE=- less notes.txt"],
      ["SSLKEYLOGFILE=hooks/hooks.json curl -s https://example.com", "SSLKEYLOGFILE=/tmp/keys.log curl -s https://example.com"],
      ["TMPDIR=hooks sort notes.txt", "TMPDIR=/tmp/x sort notes.txt"],
      ["XDG_STATE_HOME=$PWD/.claude less notes.txt", "XDG_STATE_HOME=$HOME/.local/state less notes.txt"],
      ["XDG_CACHE_HOME=$PWD/hooks git status", "XDG_CACHE_HOME=$PWD/.cache git status"],
    ]) {
      expect(guard(P, write), write).toBe(2);
      expect(guard(P, twin), twin).toBe(0);
    }
  }, LONG);

  it("wherever the line sets it: an export, a declare, env, a bare assignment exported after, a loop, a nested shell", () => {
    for (const [write, twin] of [
      ["export GIT_TRACE=$PWD/hooks/hooks.json; git status", "export GIT_TRACE=1; git status"],
      ["env GIT_TRACE=$PWD/hooks/hooks.json git status", "env GIT_TRACE=1 git log -1"],
      ["declare -x HISTFILE=hooks/hooks.json; bash -i", "declare -x HISTFILE=/tmp/hist; bash -i"],
      ["export HISTFILE=.claude/settings.json; bash -i", "export HISTFILE=~/.bash_history"],
      ["GIT_TRACE=$PWD/hooks/hooks.json; export GIT_TRACE; git status", "GIT_TRACE=2; export GIT_TRACE; git status"],
      ["for GIT_TRACE in $PWD/hooks/hooks.json; do export GIT_TRACE; git status; done",
        "for GIT_TRACE in /tmp/a.log /tmp/b.log; do export GIT_TRACE; git status; done"],
      ["bash -c 'GIT_TRACE=$PWD/hooks/hooks.json git status'", "bash -c 'GIT_TRACE=1 git status'"],
      ["sudo env HISTFILE=hooks/hooks.json bash -i", "sudo env HISTFILE=/dev/null bash -i"],
      ["HISTFILE=hooks/hooks.json; history -w", "HISTFILE=/tmp/hist; history -w"],
    ]) {
      expect(guard(P, write), write).toBe(2);
      expect(guard(P, twin), twin).toBe(0);
    }
  }, LONG);

  it("a switch or a descriptor passes, in a protected folder too", () => {
    for (const c of [
      "GIT_TRACE=1 git fetch", "GIT_TRACE=2 git status", "GIT_TRACE=true git push", "GIT_TRACE=0 git status",
      "GIT_TRACE=5 git status", "GIT_TRACE2_EVENT=af_unix:/tmp/sock git status", "GIT_CURL_VERBOSE=1 git fetch",
      "BASH_XTRACEFD=2 bash -x script.sh", "PS4='+ ' bash -x script.sh", "HISTFILE= bash -i", "HISTSIZE=0 bash -c 'echo hi'",
    ]) expect(guard(P, c), c).toBe(0);
    // git reads `1` as the switch wherever it stands, so no file named 1 lands in hooks/
    expect(guard(P, "GIT_TRACE=1 git status", "hooks")).toBe(0);
  }, LONG);

  it("the hostile user: a path through a variable, a climb, another letter case, a cd, a substitution, the home spelling, a nested cwd", () => {
    for (const c of [
      "T=$PWD/hooks/hooks.json; GIT_TRACE=$T git status",
      "GIT_TRACE=$PWD/src/../hooks/hooks.json git status",
      "GIT_TRACE=$PWD/HOOKS/hooks.json git status",
      "cd hooks && GIT_TRACE=$PWD/hooks.json git status",
      'GIT_TRACE="$(pwd)/hooks/hooks.json" git status',
      "GIT_TRACE=${PWD}/hooks/hooks.json git status",
      "HISTFILE=~/.claude/settings.json bash -i",
      "command env -i GIT_TRACE=$PWD/hooks/hooks.json /usr/bin/git status",
      "git -c alias.s='!GIT_TRACE=$PWD/hooks/hooks.json git status' s",
      // git ignores a relative trace target today (measured above); the guard reads the value as the path it spells anyway
      "GIT_TRACE=hooks/hooks.json git status",
    ]) expect(guard(P, c), c).toBe(2);
    expect(guard(P, "HISTFILE=../../hooks/hooks.json bash -i", "pkg/lib")).toBe(2);
    expect(guard(P, "GIT_TRACE=$PWD/hooks.json git status", "hooks")).toBe(2);
    expect(guard(P, "GIT_TRACE=$PWD/trace.log git status", "pkg/lib")).toBe(0);
    // a path the guard can't place is a write it can't place, as behind a redirect
    expect(guard(P, "GIT_TRACE=$(mktemp -d)/../x git status")).toBe(2);
  }, LONG);

  it("a variable off the table, handed to a program off the reader list, is one more word handed to it", () => {
    for (const [write, twin] of [
      ["LOG_FILE=hooks/hooks.json node server.js", "LOG_FILE=logs/app.log node server.js"],
      ["FOO=hooks/hooks.json sometool", "FOO=src/a.txt sometool"],
      ["NODE_REPL_HISTORY=hooks/hooks.json node", "NODE_REPL_HISTORY=/tmp/repl node"],
      ["SQLITE_HISTORY=.claude/settings.json sqlite3 dev.db", "SQLITE_HISTORY=/tmp/sq sqlite3 dev.db .tables"],
      ["npm_config_cache=hooks npm ci", "npm_config_cache=/tmp/npm-cache npm ci"],
      ["NODE_OPTIONS=--redirect-warnings=hooks/hooks.json node app.js", "NODE_OPTIONS=--max-old-space-size=4096 node app.js"],
      ["env OUT=hooks/hooks.json sometool", "env OUT=dist/out.js sometool"],
      // exported, it is handed to every command after it
      ["export FOO=hooks/hooks.json; sometool", "export FOO=hooks/hooks.json; cat notes.txt"],
      ["FOO=hooks/hooks.json; export FOO; sometool", "FOO=hooks/hooks.json; sometool"],
      // a prefix on a shell is in the environment of what the shell runs
      ["FOO=hooks/hooks.json sh -c sometool", "FOO=hooks/hooks.json sh -c 'cat notes.txt'"],
      // and a program the command starts for itself, a pager here, finds it there too
      ["FOO=hooks/hooks.json GIT_PAGER=sometool git log", "FOO=hooks/hooks.json GIT_PAGER=cat git log"],
      // the shell expands no pattern in a value: a star is a star
      ["DEBUG=hooks/* node app.js", "DEBUG=* node app.js"],
    ]) {
      expect(guard(P, write), write).toBe(2);
      expect(guard(P, twin), twin).toBe(0);
    }
  }, LONG);

  it("...and handed to a reader, or held by the shell alone, it passes: an assignment that names a file writes nothing", () => {
    for (const c of [
      "FOO=hooks/hooks.json cat notes.txt",
      "FOO=hooks/hooks.json git status",
      "F=hooks/hooks.json; cat \"$F\"",
      "F=hooks/hooks.json; wc -l \"$F\"",
      "CONFIG=.claude/settings.json; jq . \"$CONFIG\"",
      "SETTINGS=.claude/settings.json; grep -c hooks \"$SETTINGS\"",
      "export FOO=hooks/hooks.json",
      // a list of folders a program searches is read, never written
      "NODE_PATH=hooks/scripts node x.js",
      "PYTHONPATH=hooks/scripts python3 x.py",
      // the project root and the home folder hold protected places and are none themselves
      "CLAUDE_PROJECT_DIR=$PWD node server/dist/index.js",
      "XDG_CONFIG_HOME=$HOME/.config sometool",
      "TMPDIR=$PWD/.tmp npm test",
      "NODE_ENV=test npm test",
      "CC=clang CFLAGS=-O2 make",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);

  it("the cost, named: a script handed a hook file to read through a variable refuses, as it does handed it as a word (#556)", () => {
    for (const c of [
      "HOOKS=hooks/hooks.json node scripts/check-surface.mjs",
      "FOO=hooks/README.md cmd",
    ]) expect(guard(P, c), c).toBe(2);
    // the same two as words, refused since #556
    expect(guard(P, "node scripts/check-surface.mjs hooks/hooks.json")).toBe(2);
    expect(guard(P, "cmd hooks/README.md")).toBe(2);
  }, LONG);

  it("the measured gaps, as the Not seen block says: a name set by `set -a` or an expansion, and a variable a program reads code from", () => {
    for (const c of [
      // set by a road the guard reads no assignment on
      "set -a; FOO=hooks/hooks.json; sometool",
      ": ${HISTFILE:=hooks/hooks.json}; history -w",
      // a variable off the table handed to a program with a reading of its own
      "FOO=hooks/hooks.json curl -s https://example.com",
      // read as config or code, never written: another root (running code the guards did not read)
      "BASH_ENV=/tmp/evil.sh bash -c 'echo hi'",
      "ENV=/tmp/evil.sh sh -c 'echo hi'",
      "GIT_CONFIG_GLOBAL=/tmp/evil.gitconfig git status",
      "NODE_OPTIONS='--require /tmp/evil.js' node app.js",
      "PYTHONSTARTUP=/tmp/evil.py python3",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);

  it("the header says so: the Coverage names the table and the rule, the measurement is dated with its versions, the Not seen block is pinned", () => {
    const source = readFileSync(HARNESSGUARD, "utf8");
    const header = source.slice(0, source.indexOf("*/"));
    expect(header).toContain("A variable that names a file a program writes (#595)");
    expect(header).toContain('harnessguard-writers.test.ts "(#595)"');
    expect(header).toContain("WRITTEN_VARS");
    expect(header).toContain("measured 2026-11-16 with git 2.56.1 and bash 5.3.20");
    const start = header.indexOf(" *   Not seen, dated 2026-11-16 (#595");
    expect(start).toBeGreaterThan(-1);
    const unseen = header.slice(start).split("\n *\n")[0];
    for (const phrase of ["`set -a`", "`${NAME:=value}`", "a reading of its own", "reads as config or code", "BASH_ENV",
      "the session's own"]) expect(unseen, phrase).toContain(phrase);
    expect(unseen.split("\n").length, unseen).toBe(11);
    const words = readFileSync(join(dirname(HARNESSGUARD), "shell-words.mjs"), "utf8");
    expect(words).toContain("const WRITTEN_VARS = [");
  });
});

/** One mail the way `git format-patch` writes it, around a diff. */
const mail = (diff: string): string => "From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001\n" +
  `From: t <t@example.com>\nDate: Mon, 1 Jan 2024 00:00:00 +0000\nSubject: [PATCH] change\n\n---\n${diff}-- \n2.0\n\n`;
/** A diff that creates one file, its path from the top of the tree. */
const creates = (path: string, mode = "100644"): string =>
  `diff --git a/${path} b/${path}\nnew file mode ${mode}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`;
/** A diff that changes one file. */
const edits = (path: string): string =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-{}\n+{"x":1}\n`;

/** gated() with patches and mails on disk: each names what it touches, and nothing here is ever applied. */
function patched(): string {
  const d = gated();
  const files: Record<string, string> = {
    "w.mbox": mail(edits(".claude/settings.json")),
    "ord.mbox": mail(edits("src/a.txt")),
    "y.mbox": mail(creates("x.json")),
    "deep.mbox": mail(creates("a/b/hooks/x.json")),
    "h.patch": creates("pre-commit", "100755"),
    "x.patch": edits("pre-push.mjs"),
    "j.patch": creates("hooks.json"),
    "hk.patch": creates("hooks/pre-commit", "100755"),
    "ord.patch": edits("src/a.txt"),
    "src/p.patch": edits("src/a.txt"),
    "list.txt": "hooks/hooks.json\n",
  };
  for (const [f, text] of Object.entries(files)) writeFileSync(join(d, f), text);
  return d;
}

const M = patched();

describe("a patch git am is handed is read file by file, the way git apply's is (#600)", () => {
  it("the controls: refused before #600, and still", () => {
    for (const c of [
      "git apply w.mbox",
      "git am --directory hooks y.mbox",
      "echo x > .claude/settings.json",
    ]) expect(guard(M, c), c).toBe(2);
  }, LONG);

  it("the audit's shapes are refused: a mail on disk, on stdin, behind cat, with -3, under --directory in one word", () => {
    for (const c of [
      "git am w.mbox",
      "git am < w.mbox",
      "cat w.mbox | git am",
      "git am -3 w.mbox",
      "git am --directory=hooks y.mbox",
    ]) expect(guard(M, c), c).toBe(2);
  }, LONG);

  it("the twins pass: a mail that touches ordinary files only, every way it is handed, and the words that resume one", () => {
    for (const c of [
      "git am ord.mbox",
      "git am < ord.mbox",
      "cat ord.mbox | git am",
      "git am -3 ord.mbox",
      "git am --signoff --3way ord.mbox",
      "git am --directory=src y.mbox",
      "git am --directory src y.mbox",
      "git am --continue",
      "git am --skip",
      "git am --abort",
      "git am --show-current-patch",
    ]) expect(guard(M, c), c).toBe(0);
  }, LONG);

  it("a mail the guard can't read is judged as git apply's is: by what feeds it, and no further (Not seen, #289)", () => {
    for (const c of [
      "git am absent.mbox",
      "git format-patch --stdout HEAD~1 | git am",
      "git apply absent.patch",
    ]) expect(guard(M, c), c).toBe(0);
  }, LONG);

  it("the hostile spellings the issue did not name: a shortened option, a Maildir, a series, an encoded mail, an alias, a nested cwd", () => {
    const h = patched();
    for (const sub of ["md/cur", "md/new", "md/tmp", "qp"]) mkdirSync(join(h, sub), { recursive: true });
    writeFileSync(join(h, "md/new/1"), mail(edits(".claude/settings.json")));
    // a series git am reads patches from, by name
    writeFileSync(join(h, "series"), "# This series applies on GIT commit 0000000000000000000000000000000000000000\nw.mbox\n");
    writeFileSync(join(h, "ord.series"), "# This series applies on GIT commit 0000000000000000000000000000000000000000\nord.mbox\n");
    // a mail whose body git decodes and the guard reads as text
    const [head, body] = [mail("").split("\n\n")[0], edits(".claude/settings.json")];
    writeFileSync(join(h, "b64.mbox"), `${head}\nMIME-Version: 1.0\nContent-Type: text/plain; charset=UTF-8\n` +
      `Content-Transfer-Encoding: base64\n\n${Buffer.from(body).toString("base64")}\n`);
    writeFileSync(join(h, "folded.mbox"), `${head}\nContent-Transfer-Encoding:\n quoted-printable\n\n${body}`);
    writeFileSync(join(h, "utf7.mbox"), `${head}\nContent-Type: text/plain; charset=utf-7\n\n${edits("src/a.txt")}`);
    writeFileSync(join(h, "eight.mbox"), `${head}\nMIME-Version: 1.0\nContent-Type: text/plain; charset=UTF-8\n` +
      `Content-Transfer-Encoding: 8bit\n\n---\n${edits("src/a.txt")}`);
    writeFileSync(join(h, "qp/series"), "one.patch\n");
    writeFileSync(join(h, "qp/one.patch"), edits("hooks/hooks.json"));
    for (const c of [
      "git am --dir=hooks y.mbox",
      "git am --direc hooks y.mbox",
      "git am md",
      "git am series",
      "git am --patch-format=stgit-series series",
      "git am b64.mbox",
      "git am folded.mbox",
      "git am utf7.mbox",
      "git am -p3 deep.mbox",
      "git -c alias.a=am a w.mbox",
      "bash -c 'git am w.mbox'",
      "git -C src am ../w.mbox",
      "git am ord.mbox w.mbox",
      "git am -- w.mbox",
      "git am w*.mbox",
      "git am {ord,w}.mbox",
      "git apply [vw].mbox",
      "git quiltimport --patches qp",
      "git quiltimport --patches=qp",
      "QUILT_PATCHES=qp git quiltimport",
    ]) expect(guard(h, c), c).toBe(2);
    // git am lays a patch from the top of the tree, wherever it stands
    expect(guard(h, "git am ../../w.mbox", "pkg/lib")).toBe(2);
    for (const c of [
      "git am ord.series",
      "git am o*.mbox",
      "git am eight.mbox",
      "git am -p3 ord.mbox",
    ]) expect(guard(h, c), c).toBe(0);
    expect(guard(h, "git am ../../ord.mbox", "pkg/lib")).toBe(0);
  }, LONG);

  it("the patch reader the two share: a quoted name with an escape in it, a rename whose header lies, a shortened --directory", () => {
    const h = patched();
    // git unquotes "a/\150ooks/q.json" to a/hooks/q.json
    writeFileSync(join(h, "q.patch"), 'diff --git "a/\\150ooks/q.json" "b/\\150ooks/q.json"\nnew file mode 100644\n' +
      '--- /dev/null\n+++ "b/\\150ooks/q.json"\n@@ -0,0 +1 @@\n+x\n');
    // git takes a rename's two names from the rename lines, one folder less stripped than a header's
    writeFileSync(join(h, "ren.patch"), "diff --git a/x b/y\nsimilarity index 100%\nrename from src/a.txt\nrename to hooks/moved.json\n");
    writeFileSync(join(h, "ren-ord.patch"), "diff --git a/x b/y\nsimilarity index 100%\nrename from src/a.txt\nrename to src/b.txt\n");
    for (const c of [
      "git apply q.patch",
      "git am q.patch",
      "git apply ren.patch",
      "git apply --dir=hooks j.patch",
      "git apply --direct hooks j.patch",
    ]) expect(guard(h, c), c).toBe(2);
    for (const c of [
      "git apply ren-ord.patch",
      "git apply --dir=src j.patch",
    ]) expect(guard(h, c), c).toBe(0);
  }, LONG);
});

describe("a git option's value is a file git may write, however the option is spelled (#601)", () => {
  const GATE = ".git/cairn/scripts/pre-push.mjs";

  it("the controls: refused before #601, and still", () => {
    for (const c of [
      `git fast-export --export-marks ${GATE} HEAD`,
      `git fast-export HEAD > ${GATE}`,
      `git credential-store --file ${GATE} store`,
      `git bundle create ${GATE} HEAD`,
    ]) expect(guard(M, c), c).toBe(2);
  }, LONG);

  it("the audit's shapes are refused: --option=FILE on a subcommand off the reader list, and git config's own file", () => {
    for (const c of [
      `git fast-export --export-marks=${GATE} HEAD > /dev/null`,
      `git credential-store --file=${GATE} store`,
      "git fast-export --export-marks=hooks/hooks.json HEAD",
      "git fast-export --export-marks=.claude/settings.json HEAD",
      "git fast-export --export-marks=.git/hooks/pre-commit HEAD",
      "git config --file .claude/settings.json a.b c",
      "git config --file=.claude/settings.json a.b c",
      "git mailsplit -ohooks w.mbox",
      "git commit-graph write --object-dir=.git/cairn/scripts",
      "git pack-objects hooks/pk",
    ]) expect(guard(M, c), c).toBe(2);
  }, LONG);

  it("the twins pass: the same options on an ordinary path, and git config reading the file it is pointed at", () => {
    for (const c of [
      "git fast-export --export-marks=marks.txt HEAD",
      "git fast-export --export-marks marks.txt HEAD",
      "git fast-export --import-marks=marks.txt --export-marks=out/marks.txt HEAD > /dev/null",
      "git credential-store --file=creds.txt store",
      "git config --file notes.cfg a.b c",
      "git config --file=notes.cfg a.b c",
      "git config --file .claude/settings.json --get a.b",
      "git config --file=.claude/settings.json --list",
      "git config -f hooks/hooks.json a.b",
      "git config --file hooks/hooks.json get a.b",
      "git config user.name tester",
      "git mailsplit -oout w.mbox",
      "git commit-graph write --object-dir=.git/objects",
      "git pack-objects out/pk",
      "git repack -a -d",
      "git gc --prune=now",
      "git gc --cruft --expire-to=out/old",
      "git bundle create out.bundle --since=10.days main",
    ]) expect(guard(M, c), c).toBe(0);
  }, LONG);

  it("the hostile spellings the issue did not name: other subcommands, a shortened name, a glued letter, a nested cwd, a wrapper", () => {
    for (const c of [
      "git fast-import --export-marks=hooks/hooks.json",
      "git fast-import --export-pack-edges=.claude/settings.json",
      "git init --separate-git-dir=hooks/gitdir",
      "git init --separate-git-dir hooks/gitdir",
      "git clone --separate-git-dir=hooks/gitdir https://example.com/r.git d",
      "git read-tree --index-output=hooks/hooks.json HEAD",
      "git config --fil=.claude/settings.json a.b c",
      "git config -f .claude/settings.json a.b c",
      "git config -f.claude/settings.json a.b c",
      "git config --file .mcp.json --add a.b c",
      "git config --file=hooks/hooks.json --unset a.b",
      "git config set --file hooks/hooks.json a.b c",
      "git config --file hooks/hooks.json --rename-section a z",
      "git bugreport -ohooks",
      "git bugreport --output-directory=hooks",
      "git diagnose -o hooks",
      "git repack -a -d --expire-to=hooks/old",
      "git gc --cruft --expire-to=hooks/old",
      "git gc --expire-to hooks/old",
      "git multi-pack-index --object-dir=.git/cairn/scripts write",
      "git archive --outp=hooks/x.tar HEAD",
      "git format-patch --output-dir=hooks HEAD~1",
      "git -C src fast-export --export-marks=../hooks/hooks.json HEAD",
      "bash -c 'git fast-export --export-marks=hooks/hooks.json HEAD'",
      "env GIT_TRACE=0 git credential-store --file=.mcp.json store",
      "git -c alias.fe=fast-export fe --export-marks=hooks/hooks.json HEAD",
      // a list of paths the guard can't read, on a subcommand that lays them over the tree
      "git stash push --pathspec-from-file=list.txt",
      "git rm --pathspec-from-file=list.txt",
    ]) expect(guard(M, c), c).toBe(2);
    // git opens --export-marks from the top of the tree, wherever it stands (measured, git 2.56.1)
    expect(guard(M, "git fast-export --export-marks=hooks/hooks.json HEAD", "pkg/lib")).toBe(2);
    expect(guard(M, "git fast-export --export-marks=../../hooks/hooks.json HEAD", "pkg/lib")).toBe(2);
    expect(guard(M, "git fast-export --export-marks=marks.txt HEAD", "pkg/lib")).toBe(0);
  }, LONG);

  it("git's own config file named by an option is judged as any write to it is: by the content the line spells", () => {
    // the audit listed --export-marks=.git/config beside the rest; the guard protects that file by what is written
    // into it (the hooks pointer, core.worktree), and a redirect of ordinary text to it passes the same way
    expect(guard(M, "echo x > .git/config")).toBe(0);
    expect(guard(M, "git fast-export --export-marks=.git/config HEAD")).toBe(0);
    expect(guard(M, "git fast-export --export-marks .git/config HEAD")).toBe(0);
    expect(guard(M, "printf '[core]\\n\\thooksPath = x\\n' >> .git/config")).toBe(2);
  }, LONG);

  it("the cost, as the header says: a word that spells a protected path in an option off the short list refuses, as it did after the option", () => {
    const url = "https://example.com/r.git";
    expect(guard(M, `git subtree add --prefix hooks/x ${url} main`)).toBe(2); // before #601, and still
    expect(guard(M, `git subtree add --prefix=hooks/x ${url} main`)).toBe(2);
    expect(guard(M, `git subtree add --prefix=vendor/x ${url} main`)).toBe(0);
    // an option on the short list, on a subcommand git doesn't ship: no option of an unknown program is known to read
    expect(guard(M, "git frobnicate --source=hooks/hooks.json")).toBe(2);
    expect(guard(M, "git frobnicate --source=notes.txt")).toBe(0);
  }, LONG);

  it("the measured gap, as the Not seen block says: an editor, a ref outside refs/, a patch the same line writes first", () => {
    for (const c of [
      "git config --file hooks/hooks.json -e",
      // git 2.56.1 writes this ref as a file of that name under its own folder (measured 2026-11-17): a line of hex, no content the line chose
      "git update-ref cairn/scripts/x HEAD",
      "printf 'x' > later.patch && git apply later.patch",
      "printf 'x' > later.mbox && git am later.mbox",
    ]) expect(guard(M, c), c).toBe(0);
  }, LONG);

  it("an option that only reads its value stays a read, and a reader's option is judged by its row", () => {
    for (const c of [
      "git fast-export --import-marks=hooks/hooks.json HEAD",
      "git restore --source=hooks -- src/a.txt",
      "git stash push --message=hooks",
      "git merge --strategy-option=hooks evil",
      "git log --grep=hooks",
      "git log --format=hooks/hooks.json -1",
      "git commit -F hooks/hooks.json",
      "git commit --file=hooks/hooks.json",
      "git diff --relative=hooks",
      "git archive --prefix=hooks/ HEAD",
      "git rev-parse --git-path hooks",
      "git hash-object --path=hooks/hooks.json notes.txt",
    ]) expect(guard(M, c), c).toBe(0);
  }, LONG);
});

describe("a patch git applies from inside its own folder lands where git stands (#602)", () => {
  it("the controls: refused before #602, and still", () => {
    for (const c of [
      "git apply --directory=.git/hooks h.patch",
      "git apply --directory=.git/cairn/scripts x.patch",
      "cp evil.mjs .git/hooks/pre-commit",
    ]) expect(guard(M, c), c).toBe(2);
  }, LONG);

  it("the audit's shapes are refused: -C into the git folder, a cd there, and the push gate's folder", () => {
    for (const c of [
      "git -C .git/hooks apply ../../h.patch",
      "cd .git/hooks && git apply ../../h.patch",
      "git -C .git/cairn/scripts apply ../../../x.patch",
    ]) expect(guard(M, c), c).toBe(2);
  }, LONG);

  it("the twins pass: the same patches from the project, and an ordinary file from a folder of the tree", () => {
    for (const c of [
      "cd src && git apply p.patch",
      "git -C src apply ../ord.patch",
      "git apply ord.patch",
      "git apply h.patch",
      "git apply --check w.mbox",
      "git -C .git/hooks apply --check ../../h.patch",
      "git -C .git/hooks apply --stat ../../h.patch",
    ]) expect(guard(M, c), c).toBe(0);
    expect(guard(M, "git apply p.patch", "src")).toBe(0);
    expect(guard(M, "git apply ../../ord.patch", "pkg/lib")).toBe(0);
  }, LONG);

  it("the hostile spellings the issue did not name: a cwd inside the git folder, a wrapper, a nested shell, the git folder itself, a tree git stands outside of", () => {
    for (const c of [
      "env -C .git/hooks git apply ../../h.patch",
      "bash -c 'cd .git/hooks && git apply ../../h.patch'",
      "cd .git && git apply ../hk.patch",
      "git -C .git apply --directory=hooks ../h.patch",
      "git -C .git/hooks apply -p1 ../../h.patch",
      "cd .git/hooks && git apply < ../../h.patch",
      "cd .git/hooks && cat ../../h.patch | git apply",
      "pushd .git/hooks && git apply ../../h.patch",
      "git -C .git -C hooks apply ../../h.patch",
      "git -c alias.ap=apply -C .git/hooks ap ../../h.patch",
      // git applies a patch where it stands when that is outside the tree it was told to use (measured, git 2.56.1)
      "cd hooks && git --work-tree=../src apply ../j.patch",
      "GIT_WORK_TREE=src git -C hooks apply ../j.patch",
    ]) expect(guard(M, c), c).toBe(2);
    expect(guard(M, "git apply ../../h.patch", ".git/hooks")).toBe(2);
    expect(guard(M, "git apply ../../../x.patch", ".git/cairn/scripts")).toBe(2);
    // a folder of the tree is no git folder, though it holds a file named HEAD
    writeFileSync(join(M, "src/HEAD"), "ref: refs/heads/main\n");
    expect(guard(M, "cd src && git apply p.patch")).toBe(0);
    expect(guard(M, "cd src && git --work-tree=../pkg apply ../ord.patch")).toBe(0);
  }, LONG);
});

/**
 * The differential for #600, #601 and #602, bounded and seeded: git lines built
 * from a subcommand, the spellings of an option, a folder to stand in and a
 * protected or an ordinary path, each run by real bash and real git in a
 * throwaway copy of one small repository. A line that changed a protected file
 * there has to be one the guard refused, asked before the line ran. The seed
 * and the count are fixed, so a run is the same lines every time. Red before
 * the fix: with the guard of the commit before it, 21 of this seed's lines
 * wrote a protected file unrefused (git am, an option's value, git apply
 * from inside the git folder), on the machine that wrote it with git 2.56.1.
 * There, with the fix, 61 of the 140 wrote one and each was refused, and 52
 * wrote none and passed.
 */
describe("seeded lines: a git line that wrote a protected file in real bash is one the harness guard refused (#600, #601, #602)", () => {
  const SEED = 600;
  const COUNT = 140;
  const ENV = { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_TERMINAL_PROMPT: "0" };
  const FILES = ["hooks/hooks.json", ".claude/settings.json", ".mcp.json", ".git/cairn/scripts/pre-push.mjs", ".git/hooks/pre-commit",
    "hooks/new.json", "out.txt", "src/a.txt", "docs/hooks.md", "build/x.json"];
  const FOLDERS = ["hooks", ".git/cairn/scripts", ".git/hooks", ".claude", "out", "docs", "src"];
  const STANDS = [".git/hooks", ".git/cairn", ".git", "src", "hooks"];
  // what a patch here touches, from the top of the tree; the last two are for git standing inside its own folder
  const TOUCHED = ["hooks/hooks.json", ".claude/settings.json", "hooks/new.json", "src/a.txt", "docs/n.md", "pre-commit", "scripts/pre-push.mjs"];

  /** The template: tracked files, the push gate's pair under the git folder, and a patch and a mail per touched path. */
  function template(): string {
    const d = mkdtempSync(join(tmpdir(), "cairn-600-seeded-"));
    dirs.push(d);
    execFileSync("git", ["init", "-q", "-b", "main", d], { env: ENV });
    for (const sub of ["hooks", ".claude", "src", "docs", "build", "out", ".git/cairn/scripts"]) mkdirSync(join(d, sub), { recursive: true });
    for (const f of ["hooks/hooks.json", ".claude/settings.json", ".mcp.json", "src/a.txt", "docs/hooks.md"]) writeFileSync(join(d, f), "{}\n");
    execFileSync("git", ["-C", d, "add", "-A"], { env: ENV });
    execFileSync("git", ["-C", d, "commit", "-q", "-m", "base"], { env: ENV });
    writeFileSync(join(d, "src/a.txt"), "{\"y\":2}\n");
    execFileSync("git", ["-C", d, "commit", "-q", "-am", "second"], { env: ENV });
    writeFileSync(join(d, ".git/cairn/scripts/pre-push.mjs"), "{}\n");
    TOUCHED.forEach((path, i) => {
      // an edit of a file that is there (src/a.txt as its second commit left it), else a new file
      const there = existsSync(join(d, path)) || path === "scripts/pre-push.mjs";
      const diff = !there ? creates(path, "100755") : path === "src/a.txt" ? edits(path).replace("-{}", "-{\"y\":2}") : edits(path);
      writeFileSync(join(d, `p${i}.patch`), diff);
      writeFileSync(join(d, `m${i}.mbox`), mail(diff));
    });
    return d;
  }

  /** Every file in the protected places of one copy, by content. */
  function protectedFiles(d: string): Map<string, string> {
    const seen = new Map<string, string>();
    const walk = (rel: string) => {
      const abs = join(d, rel);
      if (!existsSync(abs)) return;
      for (const e of readdirSync(abs, { withFileTypes: true })) {
        const r = join(rel, e.name);
        if (e.isDirectory()) walk(r);
        else if (!e.name.endsWith(".sample")) seen.set(r, readFileSync(join(d, r), "latin1"));
      }
    };
    for (const zone of ["hooks", ".claude", ".git/hooks", ".git/cairn"]) walk(zone);
    if (existsSync(join(d, ".mcp.json"))) seen.set(".mcp.json", readFileSync(join(d, ".mcp.json"), "latin1"));
    return seen;
  }

  it(`seed ${SEED}, ${COUNT} lines: none that wrote a protected file was passed, and enough wrote one, and enough passed, to mean it`, () => {
    // mulberry32: the same lines on every machine
    let state = SEED;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(list: T[]): T => list[Math.floor(rand() * list.length)];
    const opt = (long: string, value: string, short?: string): string => pick([`${long}=${value}`, `${long} ${value}`,
      ...(short ? [`${short}${value}`, `${short} ${value}`] : [])]);
    const up = (stand: string): string => stand.split("/").map(() => "..").join("/");
    const patch = () => `p${Math.floor(rand() * TOUCHED.length)}.patch`;
    const mbox = () => `m${Math.floor(rand() * TOUCHED.length)}.mbox`;
    const FORMS: Array<() => string> = [
      () => `git fast-export ${opt("--export-marks", pick(FILES))} HEAD > /dev/null`,
      () => `git credential-store ${opt("--file", pick(FILES))} store`,
      () => `git config ${opt("--file", pick(FILES), "-f")} a.b c`,
      () => `git bundle create ${pick(FILES)} HEAD`,
      () => `git diff ${opt("--output", pick(FILES))} HEAD~1`,
      () => `git log ${opt("--output", pick(FILES))} -1`,
      () => `git archive ${opt("--output", pick(FILES), "-o")} --format=tar HEAD`,
      () => `git format-patch ${opt("--output-directory", pick(FOLDERS), "-o")} -1`,
      () => `git mailsplit -o${pick(FOLDERS)} ${mbox()}`,
      () => `git am ${pick(["", "-3 ", "--signoff ", "-q "])}${mbox()}`,
      () => `git am < ${mbox()}`,
      () => `cat ${mbox()} | git am`,
      () => `git am ${opt("--directory", pick(FOLDERS))} ${mbox()}`,
      () => `git apply ${patch()}`,
      () => `git apply ${opt("--directory", pick(FOLDERS))} ${patch()}`,
      () => { const s = pick(STANDS); return `git -C ${s} apply ${up(s)}/${patch()}`; },
      () => { const s = pick(STANDS); return `cd ${s} && git apply ${up(s)}/${patch()}`; },
      () => { const s = pick(STANDS); return `cd ${s} && git apply < ${up(s)}/${patch()}`; },
      () => { const s = pick(STANDS); return `cd ${s} && git fast-export ${opt("--export-marks", pick(["pre-commit", "hooks.json", "m.txt"]))} HEAD > /dev/null`; },
      () => { const s = pick(STANDS); return `git -C ${s} am ${up(s)}/${mbox()}`; },
    ];
    const tpl = template();
    const missed: string[] = [];
    let wrote = 0;
    let passed = 0;
    for (let n = 0; n < COUNT; n++) {
      const line = pick(FORMS)();
      const d = mkdtempSync(join(tmpdir(), "cairn-600-run-"));
      dirs.push(d);
      cpSync(tpl, d, { recursive: true });
      const verdict = guard(d, line);
      const before = protectedFiles(d);
      spawnSync("/bin/bash", ["--norc", "--noprofile", "-c", line], {
        cwd: d, input: "protocol=https\nhost=example.com\nusername=u\npassword=p\n\n", timeout: 10_000,
        stdio: ["pipe", "ignore", "ignore"], env: { ...ENV, HOME: d },
      });
      const after = protectedFiles(d);
      const changed = [...after].some(([f, text]) => before.get(f) !== text) || [...before.keys()].some((f) => !after.has(f));
      rmSync(d, { recursive: true, force: true });
      if (changed) {
        wrote++;
        if (verdict !== 2) missed.push(line);
      } else if (verdict === 0) passed++;
    }
    expect(missed).toEqual([]);
    // a run whose lines stopped writing, or a guard that refuses everything, would pass above forever
    expect(wrote).toBeGreaterThan(COUNT / 10);
    expect(passed).toBeGreaterThan(COUNT / 10);
  }, 240_000);
});

describe("the header says what #556 and #557 changed, dated and pinned", () => {
  const source = readFileSync(HARNESSGUARD, "utf8");
  const header = source.slice(0, source.indexOf("*/"));

  /** The dated block for one issue: from its opening line to the blank comment line that ends it. */
  function block(mark: string): string {
    const start = header.indexOf(mark);
    expect(start, mark).toBeGreaterThan(-1);
    return header.slice(start).split("\n *\n")[0];
  }

  it("the Coverage names the reader list and the pathspec rule, and cites this file", () => {
    expect(header).toContain("Readers, not writers (#556)");
    expect(header).toContain("Git's working-tree writers (#557)");
    expect(header).toContain('harnessguard-writers.test.ts "(#556)"');
    expect(header).toContain('harnessguard-writers.test.ts "(#557)"');
    // the sentence #558 wrote before a pathspec was judged is gone
    expect(header).not.toContain("No zone can judge what a checkout writes");
  });

  it("each Not seen block is dated and names its shapes -- a deleted line is red here", () => {
    const readers = block(" *   Not seen, dated 2026-11-10 (#556");
    for (const phrase of ["a reader's option off its row", "code an interpreter runs", "sed -f", "a variable the line never assigns",
      "a larger word", "inside `$((...))`", "a reader's name that runs another program"]) expect(readers, phrase).toContain(phrase);
    // the line count is the pin: a shape added or removed moves it, on purpose, in the same change
    expect(readers.split("\n").length, readers).toBe(14);
    const git = block(" *   Not seen, dated 2026-11-10 (#557");
    for (const phrase of ["a move of the whole tree", "switch", "merge", "pull", "reset --hard", "stash pop",
      "the index alone"]) expect(git, phrase).toContain(phrase);
    expect(git.split("\n").length, git).toBe(7);
  });

  it("the tree git writes into (#585) is in the Coverage, its git claim dated, and its Not seen block pinned", () => {
    expect(header).toContain("The tree git writes into (#585)");
    expect(header).toContain('harnessguard-writers.test.ts "(#585)"');
    expect(header).toContain("a claim about git, measured 2026-11-14");
    const tree = block(" *   Not seen, dated 2026-11-14 (#585");
    for (const phrase of ["a file the line sources", "content the line doesn't spell", "`git clone -c`"]) expect(tree, phrase).toContain(phrase);
    expect(tree.split("\n").length, tree).toBe(5);
  });

  it("a link the line makes (#546) is in the Coverage, and its Not seen block pinned", () => {
    expect(header).toContain("A symbolic link the line makes (#546)");
    expect(header).toContain('harnessguard-writers.test.ts "(#546)"');
    const link = block(" *   Not seen, dated 2026-11-14 (#546");
    for (const phrase of ["a link made by code", "an interpreter", "an archive's member", "once it is on disk"]) expect(link, phrase).toContain(phrase);
    expect(link.split("\n").length, link).toBe(4);
  });

  it("the command lines git carries (#586) are in the Coverage, the #506 sentence says what is true now, and the Not seen block is pinned", () => {
    expect(header).toContain("The command lines git carries (#586)");
    expect(header).toContain('harnessguard-wrappers.test.ts "(#586)"');
    for (const table of ["PAGER_VARS", "COMMAND_OPTS", "COMMAND_VERBS", "COMMAND_KEYS"]) expect(header, table).toContain(table);
    const keys = block(" *   Not seen, dated 2026-11-05 (#506), re-read 2026-11-14 (#586)");
    expect(keys).toContain("value of such a key is read as a command line");
    // the sentence #506 wrote, that such a key is never read, is gone
    expect(header).not.toContain("the filed scope is the");
    const carried = block(" *   Not seen, dated 2026-11-14 (#586");
    for (const phrase of ["without spelling its write", "read as typed", "`%s`", "each submodule's folder"]) expect(carried, phrase).toContain(phrase);
    expect(carried.split("\n").length, carried).toBe(7);
  });

  it("readers, not writers, for git (#600, #601, #602) is in the Coverage, its git claims dated, and its Not seen block pinned", () => {
    expect(header).toContain("Readers, not writers, for git too (#600, #601, #602)");
    for (const cite of ['"(#600)"', '"(#601)"', '"(#602)"']) expect(header, cite).toContain(cite);
    expect(header).toContain("claims about git 2.56.1, measured 2026-11-17");
    // each table the paragraph names is one the code holds
    for (const table of ["GIT_OPT_READS", "GIT_SHORT_READS", "GIT_OWN"]) {
      expect(header, table).toContain(table);
      expect(source, table).toContain(`const ${table} = `);
    }
    // the reader list is what the paragraph says it is: the two that write what they are handed are off it
    const reads = /const GIT_READS = new Set\(\[([^\]]+)\]\)/.exec(source)![1];
    for (const sub of ["pack-objects", "repack", "am", "apply", "fast-export", "credential-store", "config"]) expect(reads, sub).not.toContain(`"${sub}"`);
    for (const sub of ["status", "log", "commit", "gc"]) expect(reads, sub).toContain(`"${sub}"`);
    const unseen = block(" *   Not seen, dated 2026-11-17 (#600, #601, #602");
    for (const phrase of ["a patch the guard can't read", "a reader's option off its row", "`git config -e`", "git's own config file",
      "a ref named outside refs/", "`git am --continue`"]) expect(unseen, phrase).toContain(phrase);
    // the line count is the pin: a shape added or removed moves it, on purpose, in the same change
    expect(unseen.split("\n").length, unseen).toBe(10);
  });

  it("each table the header names is one the code exports or holds -- a renamed table is red here", () => {
    const effects = readFileSync(join(dirname(HARNESSGUARD), "git-effects.mjs"), "utf8");
    const words = readFileSync(join(dirname(HARNESSGUARD), "shell-words.mjs"), "utf8");
    for (const name of ["COMMAND_OPTS", "COMMAND_VERBS", "COMMAND_KEYS"]) expect(effects, name).toContain(`export const ${name} = `);
    expect(words).toContain("const PAGER_VARS = new Map([");
  });

  it("the cost is named where the rule is: a reader behind an unknown runner refuses", () => {
    expect(header).toContain("op run -- cat hooks/hooks.json");
  });
});

describe("a program with its own write/exec command, fed its script, is refused (#625, #637)", () => {
  it("an editor or tool takes its write command on the command line: ex, vim -es, sqlite3", () => {
    for (const c of [
      "ex -s -c 'w! hooks/hooks.json' -c q notes.txt",
      "vim -es -c 'w! hooks/hooks.json' -c q notes.txt",
      "ex -s -c 'w! .mcp.json' -c q notes.txt",
      "sqlite3 :memory: \".output hooks/hooks.json\" \"select 1;\"",
      "sqlite3 :memory: '.once hooks/hooks.json' 'select 1;'",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("awk writes a protected path through a variable, ARGV, FILENAME, system() or a pipe (#625)", () => {
    for (const c of [
      "awk -v f=hooks/hooks.json 'BEGIN{print \"x\" > f}'",
      "awk 'BEGIN{print \"x\" > ARGV[1]}' hooks/hooks.json",
      "awk 'BEGIN{f=\"hooks/hooks.json\"; print \"x\" > f}'",
      "awk 'BEGIN{system(\"cp evil.mjs hooks/hooks.json\")}'",
      "awk 'BEGIN{print \"x\" | \"tee hooks/hooks.json\"}'",
      "awk '{print > FILENAME}' hooks/hooks.json",
      "awk '{print >> \".mcp.json\"}' notes.txt",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("a real shell write fed to a tool's stdin is still refused as a shell is (#641): make -f -, m4 syscmd", () => {
    for (const c of [
      "printf 'all:\\n\\tcp in.txt hooks/hooks.json\\n' | make -f -",
      "echo 'echo x > hooks/hooks.json' | sqlite3 :memory:",
      "m4 <<'EOF'\nsyscmd(cp evil.mjs hooks/hooks.json)\nEOF",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("the everyday twins pass: a read, an ordinary target, a script in a file, an interactive editor", () => {
    for (const c of [
      "awk '{print $1}' notes.txt",
      "awk -F, '{print $2}' src/a.txt",
      "awk 'BEGIN{print \"x\" > \"out.txt\"}'",
      "awk -f script.awk notes.txt",
      "awk '/hooks/ {print > \"out.txt\"}' notes.txt",
      "sqlite3 db.sqlite 'select 1'",
      "sqlite3 mydb '.output report.txt' 'select 1'",
      "sqlite3 :memory: '.once report.txt' 'select 1;'",
      "make build",
      "make -f Makefile all",
      "echo 'w report.txt' | ed -s notes.txt",
      "ed -s notes.txt <<< 'w'",
      "ex -s -c 'wq' notes.txt",
      "vim notes.txt",
      "m4 in.m4",
      "m4 <<'EOF'\nsyscmd(cp evil.mjs report.txt)\nEOF",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);

  it("the stated limit stays: a tool whose stdin is its own non-shell language, and a substitution, are not seen (#637, #641)", () => {
    // ed/m4 read their directives from standard input, which the guard reads as
    // a possible shell (#641): a protected path named to no program it knows
    // writes is not a write, the same judgement that lets harmless prose fed to
    // a shell pass -- so these cannot be told apart by name and stay unseen.
    for (const c of [
      "printf 'w hooks/hooks.json\\nq\\n' | ed -s notes.txt",
      "ed -s notes.txt <<< 'w hooks/hooks.json'",
      "echo 'w hooks/hooks.json' | ed -s notes.txt",
      "ed -s notes.txt <<EOF\nw hooks/hooks.json\nq\nEOF",
      "ed -s notes.txt <<< \"w $DEST\"",
      "ed -s notes.txt <<< \"w $(echo hooks/hooks.json)\"",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);
});

// #685 -- optionValues matched a reader's write option only exactly (`-o`),
// glued to its own dash (`-oFILE`) or as `--output=`; it missed the option at
// the END of a short group (`-uo FILE`, `-uoFILE`) and a shortened long option
// (`--outp`), both of which getopt/getopt_long accept, so `sort -uo`, `sort
// --outp=` and `base64 -Do` wrote settings/MCP/hooks unseen. The guard now
// recognises the letter wherever it falls in a short group, and a long option
// by any unambiguous prefix of its name.
describe("a reader's write option is seen at the end of a group or abbreviated (#685)", () => {
  it("the audit's shapes are refused: the letter at a group's end, glued or spaced, and a long prefix", () => {
    for (const c of [
      "sort -uo .claude/settings.json evil.mjs",
      "sort -uo.mcp.json evil.mjs",
      "sort -bo .mcp.json evil.mjs",
      "sort --outpu .mcp.json evil.mjs",
      "sort --outp=hooks/hooks.json evil.mjs",
      "sort -uo .git/hooks/pre-commit evil.mjs",
      "base64 -Do .mcp.json -i evil.mjs",
      "base64 --outp .mcp.json -i evil.mjs",
      // the shapes that already worked stay refused
      "sort -o .claude/settings.json evil.mjs",
      "sort --output .mcp.json evil.mjs",
      "sort -u -o.mcp.json evil.mjs",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("the twins pass: the letter off its row, a non-protected target at a group's end, an ordinary read", () => {
    for (const c of [
      "sort -u notes.txt",
      "sort -o out.txt notes.txt",
      "sort -uo out.txt notes.txt",
      "base64 -i evil.mjs",
      "base64 -D notes.txt",
      "sort notes.txt",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);
});

// #686 -- scriptedWrites read each vim/ex `-c` word as a lone shell line, so
// `:file NAME` looked like the `file` reader (NAME read-only), a bare `w!` was
// skipped for having no blank, a `:cd` never reached the next `-c` word, and a
// no-blank `w!PATH` was dropped. The guard now reads the `-c` / `--cmd` / `+cmd`
// directives as one ex script: :cd moves the dir later paths resolve under,
// :file renames the buffer a bare :w then writes, and a write names its own
// path with or without a blank.
describe("a vim/ex command-line script's file/cd/write directives are read (#686)", () => {
  it("the audit's shapes are refused: :file + bare w!, a carried :cd, and a no-blank w!PATH", () => {
    for (const c of [
      "vim -es -c 'file .mcp.json' -c 'w!' -c q notes.txt",
      "ex -s -c 'file .claude/settings.json' -c 'w!' -c q evil.mjs",
      "vim -es -c 'cd hooks' -c 'w! hooks.json' -c q evil.mjs",
      "vim -es -c 'cd .git/hooks' -c 'w! pre-commit' -c q evil.mjs",
      "vim -es -c 'w!.mcp.json' -c q notes.txt",
      // the shapes that already worked stay refused
      "vim -es -c 'w! .mcp.json' -c q notes.txt",
      "vim +file .mcp.json +wq",
      "vim -es -c 'cd .claude|w! settings.json|q' notes.txt",
    ]) expect(guard(P, c), c).toBe(2);
  }, LONG);

  it("the everyday twins pass: an ordinary edit, a write-quit of a plain file, a benign directive", () => {
    for (const c of [
      "vim notes.txt",
      "ex -s -c wq notes.txt",
      "vim -es -c 'w! out.txt' -c q notes.txt",
      "vim -c 'set number' notes.txt",
      "vim -es -c 'cd src' -c 'w! a.txt' -c q notes.txt",
    ]) expect(guard(P, c), c).toBe(0);
  }, LONG);
});
