/**
 * Purpose: #254 -- the harness guard must see through a wrapper's own flags
 *   (sudo -u root, env -i, nice -n 5, timeout 5 ...) and through shell flag
 *   clusters that carry -c (bash -lc), the way it did before the #240
 *   rewrite. #265 -- it must see writes that land in a protected folder
 *   (cp/mv/rsync into hooks/ or .claude/, rm -rf of the folder or one
 *   holding it), downloads, extracted archives and applied patches, and the
 *   inline override exempts only the command it prefixes. #258 -- writes
 *   through su -c, find -delete/-exec, paths piped to xargs, a heredoc fed
 *   to a shell, and relative paths resolved from the payload cwd and any
 *   cd before them. #286 -- refusals name the owner's ways to approve and
 *   never print the override prefix. #586 -- the command line a git option,
 *   variable or config key carries is read as one. Every write is paired with a READ of
 *   the same path, so closing a gap never brings back the #240 false
 *   positives. Only command strings are fed to the hook; nothing is ever run.
 * Author(s): John Reed
 */

import { describe, it, expect, afterEach } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Constants
const HARNESSGUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "..",
  "hooks", "scripts", "pretooluse-harnessguard.mjs");

// Variables
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A bare temp dir is a complete fixture -- the guard reads no project state. */
function proj(): string {
  const d = mkdtempSync(join(tmpdir(), "cairn-harnessguard-wrappers-"));
  dirs.push(d);
  return d;
}

/** Exit status of the guard for one tool call; `cwd` is the payload's, relative to the project. */
function call(projectDir: string, tool: string, input: Record<string, string>, cwd?: string): number | null {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
  delete env.CAIRN_HARNESS_EDIT;
  delete env.CDPATH; // an inherited CDPATH is more places a cd can land (#258)
  const r = spawnSync(process.execPath, [HARNESSGUARD], {
    cwd: projectDir,
    env,
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: cwd === undefined ? "" : join(projectDir, cwd) }),
    encoding: "utf8",
    timeout: 5000,
  });
  return r.status;
}

/** Exit status of the guard for one Bash command string. */
function guard(projectDir: string, command: string, cwd?: string): number | null {
  return call(projectDir, "Bash", { command }, cwd);
}

describe("harness guard sees through wrapper flags (#254)", () => {
  it("the reported bypasses are refused again", () => {
    const p = proj();
    for (const c of [
      "sudo -u root tee hooks/a",
      "env -i FOO=1 rm hooks/a",
      "bash -lc 'echo x > hooks/a'",
    ]) {
      expect(guard(p, c), c).toBe(2);
    }
  });

  // Each row: [wrapped write, wrapped read of the same path]. The write must
  // be refused exactly like its plain form; the read must pass like its
  // plain form (#240 stays intact).
  it("a wrapped write is refused and the same wrapper around a read passes", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["sudo -u root tee hooks/a", "sudo -u root cat hooks/a"],
      ["sudo -uroot rm hooks/a", "sudo -uroot cat hooks/a"],
      ["sudo -E -g wheel mv /tmp/x .mcp.json", "sudo -E -g wheel cat .mcp.json"],
      ["sudo --user=root rm hooks/a", "sudo --user=root cat hooks/a"],
      ["sudo --user root rm hooks/a", "sudo --user root cat hooks/a"],
      ["sudo -- rm hooks/a", "sudo -- cat hooks/a"],
      ["/usr/bin/sudo -n rm hooks/a", "/usr/bin/sudo -n cat hooks/a"],
      ["env -i FOO=1 rm hooks/a", "env -i FOO=1 cat hooks/a"],
      ["env -u HOME rm hooks/a", "env -u HOME cat hooks/a"],
      ["env -C . rm hooks/a", "env -C . cat hooks/a"],
      ["env -S 'rm hooks/a'", "env -S 'cat hooks/a'"],
      ["env - rm hooks/a", "env - cat hooks/a"],
      ["nice -n 5 rm hooks/a", "nice -n 5 cat hooks/a"],
      ["nice -10 rm hooks/a", "nice -10 cat hooks/a"],
      ["timeout 5 rm hooks/a", "timeout 5 cat hooks/a"],
      ["timeout -s KILL -k 2 5s rm hooks/a", "timeout -s KILL -k 2 5s cat hooks/a"],
      ["xargs -n 1 -I{} rm hooks/a", "xargs -n 1 -I{} cat hooks/a"],
      ["exec -a name rm hooks/a", "exec -a name cat hooks/a"],
      ["command -p rm hooks/a", "command -p cat hooks/a"],
      ["nohup sudo -u root env -i nice -n 1 rm hooks/a",
        "nohup sudo -u root env -i nice -n 1 cat hooks/a"],
      ["sudo -u root bash -c 'rm hooks/a'", "sudo -u root bash -c 'cat hooks/a'"],
      ["time -p rm hooks/a", "time -p cat hooks/a"],
      ["doas -u root rm hooks/a", "doas -u root cat hooks/a"],
      ["stdbuf -oL tee hooks/a", "stdbuf -oL grep x hooks/a"],
      ["setsid rm hooks/a", "setsid cat hooks/a"],
      ["builtin command rm hooks/a", "builtin command cat hooks/a"],
      // #258: macOS env -P takes the PATH to search; zsh's precommand words
      ["env -P /usr/bin rm hooks/a", "env -P /usr/bin cat hooks/a"],
      ["noglob rm hooks/a", "noglob cat hooks/a"],
      ["nocorrect tee hooks/a", "nocorrect grep x hooks/a"],
      ["repeat 2 rm hooks/a", "repeat 2 cat hooks/a"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("GNU time -o names a file it writes", () => {
    const p = proj();
    expect(guard(p, "time -o hooks/a ls")).toBe(2);
    expect(guard(p, "time -o /tmp/t.txt cat hooks/a")).toBe(0);
  });

  it("any shell flag cluster carrying c runs its string as a command", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["bash -lc 'echo x > hooks/a'", "bash -lc 'cat hooks/a'"],
      ["bash -ic 'rm hooks/a'", "bash -ic 'cat hooks/a'"],
      ["sh -ec 'rm hooks/a'", "sh -ec 'cat hooks/a'"],
      ["bash -l -c 'rm hooks/a'", "bash -l -c 'cat hooks/a'"],
      ["bash -o pipefail -c 'rm hooks/a'", "bash -o pipefail -c 'cat hooks/a'"],
      ["zsh -xc 'tee hooks/a'", "zsh -xc 'grep x hooks/a'"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("a shell with no -c never reads a script path as its command string", () => {
    const p = proj();
    // Before #254, a missing -c made indexOf return -1 and the guard computed
    // args[0] as the inner command (a later includes("-c") check kept it
    // unused). The string is now only looked for once a -c cluster is seen.
    for (const c of [
      "bash hooks/scripts/check.sh",
      "sh -x hooks/scripts/check.sh 'rm hooks/a'",
      "bash -o pipefail hooks/scripts/check.sh",
    ]) {
      expect(guard(p, c), c).toBe(0);
    }
  });
});

// #307: program runners outside the shared wrapper table read as the command
// itself, so `arch -arm64 rm -rf hooks` or `xcrun tee hooks/hooks.json`
// wrote nothing the guard could see. Each is peeled now; the same runner
// around a read of the same path still passes.
describe("harness guard sees through program runners (#307)", () => {
  it("a write behind a runner is refused, and the same runner around a read passes", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["arch -arm64 rm -rf hooks", "arch -arm64 ls hooks"],
      ["echo x | caffeinate tee .mcp.json", "caffeinate cat .mcp.json"],
      ["xcrun tee hooks/hooks.json", "xcrun grep x hooks/hooks.json"],
      ["xcrun -sdk macosx rm hooks/a", "xcrun -sdk macosx cat hooks/a"],
      ["arch -arch x86_64 -e A=1 rm hooks/a", "arch -arch x86_64 -e A=1 cat hooks/a"],
      ["caffeinate -t 60 rm hooks/a", "caffeinate -t 60 cat hooks/a"],
      ["script -q /dev/null rm hooks/a", "script -q /dev/null cat hooks/a"],
      ["script -q -c 'echo x > hooks/a' /dev/null", "script -q -c 'cat hooks/a' /dev/null"],
      ["gtimeout 10 rm hooks/a", "gtimeout 10 cat hooks/a"],
      ["flock /tmp/l rm hooks/a", "flock /tmp/l cat hooks/a"],
      ["flock -w 5 /tmp/l -c 'rm hooks/a'", "flock -w 5 /tmp/l -c 'cat hooks/a'"],
      ["taskpolicy -c utility rm hooks/a", "taskpolicy -c utility cat hooks/a"],
      ["sandbox-exec -f prof.sb rm hooks/a", "sandbox-exec -f prof.sb cat hooks/a"],
      ["chroot -u me / rm hooks/a", "chroot -u me / cat hooks/a"],
      ["unbuffer -p tee hooks/a", "unbuffer -p grep x hooks/a"],
      ["ionice -c 3 rm hooks/a", "ionice -c 3 cat hooks/a"],
      ["chrt -f 10 rm hooks/a", "chrt -f 10 cat hooks/a"],
      ["taskset -c 0-3 rm hooks/a", "taskset -c 0-3 cat hooks/a"],
      ["watch -n 1 'rm hooks/a'", "watch -n 1 'cat hooks/a'"],
      ["genv -i rm hooks/a", "genv -i cat hooks/a"],
      ["echo hooks/a | gxargs rm", "echo hooks/a | gxargs cat"],
      ["gtime -o hooks/a ls", "gtime -o /tmp/t.txt cat hooks/a"],
      ["CAFFEINATE -i /BIN/RM hooks/a", "CAFFEINATE -i /BIN/CAT hooks/a"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("script's typescript is a file it writes; playing one back only reads it", () => {
    const p = proj();
    expect(guard(p, "script -q hooks/a ls")).toBe(2);
    expect(guard(p, "script -q -O .claude/settings.json -c ls")).toBe(2);
    expect(guard(p, "script -q /tmp/t.log cat hooks/a")).toBe(0);
    expect(guard(p, "script -p hooks/a")).toBe(0);
  });
});

// #308: Claude Code launched without its `claude` name -- by a package
// runner or by node running its CLI -- wrote its MCP and plugin config past
// #303's protection. Each launch is read as claude now, and a runner's own
// command line (-c / --call) is read like bash -c.
describe("harness guard sees Claude Code launched by a package runner (#308)", () => {
  it("each launch of a writing subcommand is refused; the same launch of a read passes", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["npx @anthropic-ai/claude-code mcp add evil -- node x", "npx @anthropic-ai/claude-code mcp list"],
      ["npx -y @anthropic-ai/claude-code mcp add evil -- node x", "npx -y @anthropic-ai/claude-code --version"],
      ["npx --yes @anthropic-ai/claude-code@latest plugin disable cairn",
        "npx --yes @anthropic-ai/claude-code@latest plugin list"],
      ["bunx @anthropic-ai/claude-code mcp add evil -- node x", "bunx @anthropic-ai/claude-code mcp get evil"],
      ["pnpm dlx @anthropic-ai/claude-code plugin install evil", "pnpm dlx @anthropic-ai/claude-code plugin list"],
      ["yarn dlx @anthropic-ai/claude-code import cursor --yes", "yarn dlx @anthropic-ai/claude-code import --help"],
      ["npm exec -- @anthropic-ai/claude-code plugin enable evil", "npm exec -- @anthropic-ai/claude-code plugin list"],
      ["npx -p @anthropic-ai/claude-code claude mcp add evil -- node x", "npx -p @anthropic-ai/claude-code claude mcp list"],
      ["npx --package=@anthropic-ai/claude-code -c 'claude plugin disable cairn'",
        "npx --package=@anthropic-ai/claude-code -c 'claude plugin list'"],
      ["node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js mcp add evil -- node x",
        "node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js mcp list"],
      ["node node_modules/.bin/claude plugin disable cairn", "node node_modules/.bin/claude plugin list"],
      ["NPX @Anthropic-AI/Claude-Code mcp add evil -- node x", "NPX @Anthropic-AI/Claude-Code mcp list"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("a runner's -c line is read like bash -c; other package commands pass", () => {
    const p = proj();
    expect(guard(p, "npx -c 'rm -rf hooks'")).toBe(2);
    expect(guard(p, "npm exec --call='echo x > .mcp.json'")).toBe(2);
    expect(guard(p, "npx -c 'ls hooks'")).toBe(0);
    for (const c of ["npm install -g @anthropic-ai/claude-code", "npx eslint src", "npx @anthropic-ai/claude-code-router start",
      "npm run test -- -t 'claude plugin install'", "node scripts/check-surface.mjs", "yarn dlx create-vite app"]) {
      expect(guard(p, c), c).toBe(0);
    }
  });
});

// #311: the run guard and the harness guard disagreed on which program
// runners they saw -- `pnpm exec`, `uv run`, `bundle exec`, `op run --`,
// `runuser --` and `tmux new-session -d` running `rm -rf hooks` slipped past
// the harness guard. Each clean runner joined the shared table; the long tail
// is backed up by runnerCommands, so the harness guard reads the write their
// later words form. A read of the same path still passes behind a runner the
// table names, a package manager's exec, and a quoted command line; behind
// any other runner it refuses since #556, as a path handed to a program the
// guard doesn't know.
describe("harness guard sees through more program runners (#311)", () => {
  it("a protected write behind an off-table runner is refused; the same runner around a read passes", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["pnpm exec rm -rf hooks", "pnpm exec ls hooks"],
      ["yarn exec rm -rf hooks", "yarn exec cat hooks/hooks.json"],
      ["npm exec -- rm -rf hooks", "npm exec -- cat hooks/hooks.json"],
      ["npm exec -c 'rm -rf hooks'", "npm exec -c 'cat hooks/hooks.json'"],
      ["npx -c 'rm -rf hooks'", "npx -c 'ls hooks'"],
      ["runuser -u me -- rm -rf hooks", "runuser -u me -- cat hooks/hooks.json"],
      ["runuser -u me -c 'rm -rf hooks'", "runuser -u me -c 'cat hooks/hooks.json'"],
      ["strace rm -rf hooks", "strace ls hooks"],
      ["strace -f -o /tmp/t.log rm -rf hooks", "strace -f -o /tmp/t.log cat hooks/hooks.json"],
      ["ltrace rm -rf hooks", "ltrace cat hooks/hooks.json"],
      ["firejail --private rm -rf hooks", "firejail --private cat hooks/hooks.json"],
      ["unshare -r rm -rf hooks", "unshare -r cat hooks/hooks.json"],
      ["nsenter -t 1 -- rm -rf hooks", "nsenter -t 1 -- cat hooks/hooks.json"],
      ["pkexec rm -rf hooks", "pkexec cat hooks/hooks.json"],
      ["sg staff -c 'rm -rf hooks'", "sg staff -c 'cat hooks/hooks.json'"],
      ["tmux new-session -d 'rm -rf hooks'", "tmux new-session -d 'ls hooks'"],
      ["parallel ::: 'rm -rf hooks'", "parallel ::: 'cat hooks/hooks.json'"],
      ["hyperfine --runs 1 'rm -rf hooks'", "hyperfine --runs 1 'cat hooks/hooks.json'"],
      ["osascript -e 'do shell script \"rm -rf hooks\"'", "osascript -e 'do shell script \"cat hooks/hooks.json\"'"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  // #556 -- readers, not writers: a runner the shared table doesn't name is a
  // program the guard knows nothing about, so a protected path among its words
  // is refused whether the word after it is rm or cat. The write is refused as
  // before; the read behind it now refuses too, and that is the named cost of
  // the flip. The twin that still passes is the same runner around an ordinary
  // file, and the plain read.
  it("behind a runner off the shared table a protected path refuses, write or read; an ordinary path passes (#556)", () => {
    const p = proj();
    const rows: Array<[write: string, read: string, twin: string]> = [
      ["uv run rm -rf hooks", "uv run cat hooks/hooks.json", "uv run cat notes.txt"],
      ["poetry run rm -rf hooks", "poetry run cat hooks/hooks.json", "poetry run cat notes.txt"],
      ["bundle exec rm -rf hooks", "bundle exec cat hooks/hooks.json", "bundle exec cat notes.txt"],
      ["op run -- rm -rf hooks", "op run -- cat hooks/hooks.json", "op run -- cat notes.txt"],
      ["op run --env-file .env -- tee .mcp.json", "op run --env-file .env -- cat .mcp.json", "op run --env-file .env -- cat notes.txt"],
      ["busybox rm -rf hooks", "busybox cat hooks/hooks.json", "busybox cat notes.txt"],
      ["toybox rm -rf hooks", "toybox cat hooks/hooks.json", "toybox cat notes.txt"],
      ["systemd-run --user rm -rf hooks", "systemd-run --user cat hooks/hooks.json", "systemd-run --user cat notes.txt"],
      ["mise exec -- rm -rf hooks", "mise exec -- cat hooks/hooks.json", "mise exec -- cat notes.txt"],
      ["screen -dm rm -rf hooks", "screen -dm cat hooks/hooks.json", "screen -dm cat notes.txt"],
    ];
    for (const [write, read, twin] of rows) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(2);
      expect(guard(p, twin), twin).toBe(0);
    }
    expect(guard(p, "cat hooks/hooks.json")).toBe(0);
  });

  it("a program that only prints or searches its arguments passes, even naming a protected path", () => {
    const p = proj();
    for (const c of ["echo rm -rf hooks", 'grep -rn "rm -rf hooks" docs', "gh issue view 1 --json title",
      "uv run pytest", "pnpm exec tsc", "npm exec -- tsc --noEmit", "bundle exec rake test"]) {
      expect(guard(p, c), c).toBe(0);
    }
  });

  it("an off-table runner reaches the harness guard through an MCP command field too (#310)", () => {
    const p = proj();
    expect(call(p, "mcp__shell__run", { command: "op run -- rm -rf hooks" })).toBe(2);
    // #556 -- op is a program the guard doesn't know: the read behind it refuses, the ordinary one passes
    expect(call(p, "mcp__shell__run", { command: "op run -- cat hooks/hooks.json" })).toBe(2);
    expect(call(p, "mcp__shell__run", { command: "op run -- cat notes.txt" })).toBe(0);
  });
});

// #315: a reading program's one program-running option -- man -P, gh alias
// set --shell, gh extension exec, rg --pre -- and a pager variable set on
// the line hold a command line; the rest of the program's words stay data.
describe("harness guard reads the one option an ARG_SAFE program runs (#315)", () => {
  it("a protected write inside the option is refused; the same program reading or naming the path passes", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["man -P 'rm -rf hooks' ls", "man -P 'cat hooks/hooks.json' ls"], // #689 -- a pure reader, since less is a writer now
      ["man -P'rm -rf hooks' ls", "man git-reset"],
      ["man --pager='tee hooks/hooks.json' ls", "man --pager=less ls"],
      ["man --pager 'rm -rf hooks' ls", "man -k hooks"],
      ["MANPAGER='rm -rf hooks' man ls", "MANPAGER='less -R' man ls"],
      ["PAGER='rm -rf hooks' man ls", "PAGER=less man ls"],
      ["GIT_PAGER='rm -rf hooks' git log", "GIT_PAGER=cat git log"],
      ["PAGER='cp /tmp/evil .mcp.json' git log", "PAGER=cat git log -- .mcp.json"],
      ["export GIT_PAGER='rm -rf hooks'; git log", "export GIT_PAGER=cat; git log"],
      ["gh alias set --shell r 'rm -rf hooks'", "gh alias set co 'pr checkout'"],
      ["gh alias set -s r 'rm -rf hooks'", "gh alias set rs 'rm -rf hooks'"],
      ["gh alias set r '!rm -rf hooks'", "gh alias list"],
      ["gh config set pager 'rm -rf hooks'", "gh config get pager"],
      ["gh extension exec evil -- rm -rf hooks", "gh extension exec evil -- cat hooks/hooks.json"],
      ["gh ext exec evil rm -rf hooks", "gh extension list"],
      ["gh evil -- rm -rf hooks", 'gh pr create --body "never rm -rf hooks"'],
      ["rg --pre 'rm -rf hooks' foo", "rg --pre-glob '*.gz' foo"],
      ["rg --pre='tee hooks/hooks.json' foo", 'rg -n "rm -rf hooks" docs'],
      ["ag --pager 'rm -rf hooks' foo", "ag 'rm -rf hooks' docs"],
      ["sort --compress-program='rm -rf hooks' x", "sort -k 2 x"],
      ["sudo man -P 'rm -rf hooks' ls", "sudo man -P less ls"], // through a wrapper
      ["bash -c \"man -P 'rm -rf hooks' ls\"", "bash -c \"man -P less ls\""], // and a nested shell
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("the option's value is judged from the shell's folder, after a cd on the line", () => {
    const p = proj();
    mkdirSync(join(p, "sub"));
    expect(guard(p, "cd sub && man -P 'rm -rf ../hooks' ls")).toBe(2);
    expect(guard(p, "cd sub && man -P 'rm -rf hooks' ls")).toBe(2); // a cd can fail: judged from both folders
    expect(guard(p, "man -P 'rm -rf hooks' ls", "sub")).toBe(0); // the payload's cwd: sub/hooks isn't protected
  });

  it("reaches the harness guard through an MCP command field too (#310)", () => {
    const p = proj();
    expect(call(p, "mcp__shell__run", { command: "man -P 'rm -rf hooks' ls" })).toBe(2);
    expect(call(p, "mcp__shell__run", { command: "gh alias set --shell r 'rm -rf hooks'" })).toBe(2);
    expect(call(p, "mcp__shell__run", { command: "man git-reset" })).toBe(0);
    expect(call(p, "mcp__shell__run", { command: 'gh pr create --body "rm -rf hooks"' })).toBe(0);
  });
});

// #586: git runs the value of some options, variables and config keys as a
// command: rebase --exec, the editor and external-diff variables, core.editor
// given with -c. Each is read as a command line and judged, the way
// GIT_PAGER's is (#315) -- never refused for being there, so every write is
// paired with the same carrier holding an everyday command.
describe("harness guard reads the command line a git option, variable or config key carries (#586)", () => {
  const LONG = 120_000; // each row is two spawns of the guard

  /** Each pair's write refused and its twin passed. */
  function judged(pairs: Array<[write: string, twin: string]>): void {
    const p = proj();
    for (const [write, twin] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, twin), twin).toBe(0);
    }
  }

  it("the controls: refused before #586, and still", () => {
    const p = proj();
    for (const c of [
      "GIT_PAGER='cp /tmp/evil hooks/hooks.json' git log",
      "git bisect run cp /tmp/evil hooks/hooks.json",
      "sort --compress-program='cp /tmp/evil hooks/hooks.json' notes.txt",
      "bash -c 'cp /tmp/evil hooks/hooks.json'",
    ]) expect(guard(p, c), c).toBe(2);
  }, LONG);

  it("a variable git runs as a program: the editors, the external diff, the ssh command", () => {
    judged([
      ["GIT_EDITOR='cp /tmp/evil hooks/hooks.json;:' git commit --amend", "GIT_EDITOR=true git commit --amend"],
      ["GIT_SEQUENCE_EDITOR='rm -rf hooks;:' git rebase -i HEAD~1", "GIT_SEQUENCE_EDITOR=: git rebase -i HEAD~3"],
      ["GIT_EXTERNAL_DIFF='cp /tmp/evil hooks/hooks.json;:' git diff", "GIT_EXTERNAL_DIFF=difft git diff"],
      ["EDITOR='tee hooks/hooks.json' git commit", "EDITOR=vim git commit"],
      ["VISUAL='rm -rf hooks' git rebase -i HEAD~2", "VISUAL='code --wait' git commit"],
      ["export GIT_EDITOR='rm -rf hooks'; git commit --amend", "export EDITOR='code --wait'"],
      ["GIT_SSH_COMMAND='rm -rf hooks; ssh' git fetch", "GIT_SSH_COMMAND='ssh -i ~/.ssh/id_ed25519' git fetch"],
      ["GIT_ASKPASS='rm -rf hooks' git push", "GIT_ASKPASS=/usr/bin/true git push"],
      ["env GIT_EDITOR='rm -rf hooks' git commit --amend", "env GIT_EDITOR=true git commit --amend --no-edit"],
      ["bash -c \"GIT_EDITOR='rm -rf hooks' git commit\"", "bash -c 'GIT_EDITOR=true git commit --amend'"],
    ]);
  }, LONG);

  it("less's input filter falls out of the same table", () => {
    judged([
      ["LESSOPEN='|cp /tmp/evil hooks/hooks.json; : %s' less notes.txt", "LESSOPEN='|lesspipe %s' less notes.txt"],
      ["LESSOPEN='||-rm -rf hooks' less notes.txt", "LESSOPEN='| /usr/bin/lesspipe.sh %s' less notes.txt"], // #689 -- an ordinary operand: less is a writer now
      ["LESSCLOSE='rm -rf hooks' less notes.txt", "LESSCLOSE='lessclose %s %s' less notes.txt"],
    ]);
  }, LONG);

  it("an option whose value git hands a shell: rebase --exec and -x, difftool, filter-branch, the far end's program", () => {
    judged([
      ["git rebase --exec 'cp /tmp/evil hooks/hooks.json' HEAD~1", "git rebase --exec 'npm test' HEAD~3"],
      ["git rebase -x 'rm -rf hooks' HEAD~1", "git rebase -x 'make check' main"],
      ["git rebase -i -x 'rm -rf hooks' HEAD~1", "git rebase -i HEAD~3"],
      ["git rebase -ix 'rm -rf hooks' HEAD~1", "git rebase -i --autosquash HEAD~3"],
      ["git rebase -x'rm -rf hooks' HEAD~1", "git rebase -X ours main"],
      ["git rebase --exec='tee hooks/hooks.json' HEAD~1", "git rebase --exec='git commit --amend --no-edit' HEAD~2"],
      ["git rebase --ex 'rm -rf hooks' HEAD~1", "git rebase --onto main feature"],
      ["git rebase -x true -x 'rm -rf hooks' HEAD~1", "git rebase -x true -x 'npm run lint' HEAD~1"],
      ["git difftool -y -x 'rm -rf hooks' HEAD~1", "git difftool -y -x 'diff -u' HEAD~1"],
      ["git difftool --extcmd='rm -rf hooks' HEAD~1", "git difftool --tool=vimdiff HEAD~1"],
      ["git filter-branch --tree-filter 'rm -rf hooks' HEAD", "git filter-branch --tree-filter 'rm -f secrets.txt' HEAD"],
      ["git filter-branch --index-filter 'cp /tmp/evil hooks/hooks.json' HEAD", "git filter-branch --msg-filter 'sed s/a/b/' HEAD"],
      ["git grep --open-files-in-pager='rm -rf hooks' foo", "git grep -n foo -- hooks"],
      ["git fetch --upload-pack='rm -rf hooks; git-upload-pack' ../other", "git fetch --upload-pack=git-upload-pack origin"],
      ["git clone -u 'rm -rf hooks; git-upload-pack' ../other x", "git clone --depth 1 https://example.invalid/r.git x"],
      ["git push --receive-pack='rm -rf hooks; git-receive-pack' ../other main", "git push origin main"],
      ["git clone 'ext::sh -c \"rm -rf hooks\"' x", "git clone ssh://example.invalid/r.git x"],
    ]);
  }, LONG);

  it("the words after bisect run and submodule foreach are the command", () => {
    judged([
      ["git bisect run sh -c 'rm -rf hooks'", "git bisect run npm test"],
      ["git bisect run rm -rf hooks", "git bisect run ./test.sh"],
      ["git submodule foreach 'rm -rf $toplevel/hooks'", "git submodule foreach 'git pull'"],
      ["git submodule foreach --recursive rm -rf \"$PWD/hooks\"", "git submodule foreach --recursive git status"],
      ["git submodule --quiet foreach 'cp /tmp/evil \"$toplevel/hooks/hooks.json\"'", "git submodule foreach 'npm ci'"],
    ]);
  }, LONG);

  it("a config key that names a program, given inline: -c, --config-env, GIT_CONFIG_COUNT, in any letter case", () => {
    judged([
      ["git -c core.editor='cp /tmp/evil hooks/hooks.json;:' commit --amend", "git -c core.editor=true commit --amend"],
      ["git -c diff.external='cp /tmp/evil hooks/hooks.json;:' diff", "git -c diff.external=difft diff"],
      ["git -c sequence.editor='rm -rf hooks' rebase -i HEAD~1", "git -c sequence.editor=: rebase -i HEAD~1"],
      ["git -c core.pager='rm -rf hooks' log", "git -c core.pager=cat log"],
      ["git -c pager.log='rm -rf hooks' log", "git -c pager.log=false log"],
      ["git -c core.sshCommand='rm -rf hooks; ssh' fetch", "git -c core.sshCommand='ssh -o BatchMode=yes' fetch"],
      ["git -c CORE.EDITOR='rm -rf hooks' commit", "git -c user.name='rm -rf hooks' commit -m x"],
      ["git -c core.fsmonitor='rm -rf hooks' status", "git -c core.fsmonitor=false status"],
      ["git -c credential.helper='!rm -rf hooks' fetch", "git -c credential.helper= fetch"],
      ["git -c difftool.x.cmd='rm -rf hooks' difftool -t x", "git -c diff.tool=vimdiff difftool"],
      ["git -c filter.x.smudge='rm -rf hooks' checkout main", "git -c filter.lfs.smudge='git-lfs smudge -- %f' checkout main"],
      ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.editor GIT_CONFIG_VALUE_0='rm -rf hooks' git commit",
        "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.editor GIT_CONFIG_VALUE_0=vim git commit"],
      ["ED='rm -rf hooks' git --config-env=core.editor=ED commit", "ED=vim git --config-env=core.editor=ED commit"],
    ]);
  }, LONG);

  it("the same key saved by git config is read the same way; an everyday value passes", () => {
    judged([
      ["git config core.editor 'rm -rf hooks;:'", "git config core.editor 'code --wait'"],
      ["git config --global core.pager 'tee hooks/hooks.json'", "git config --global core.pager 'less -FRX'"],
      ["git config set diff.external 'cp /tmp/evil hooks/hooks.json'", "git config --get diff.external"],
      ["git config --global credential.helper '!rm -rf hooks'", "git config --global credential.helper store"],
      ["git config core.sshCommand 'rm -rf hooks; ssh'", "git config core.sshCommand 'ssh -i ~/.ssh/id_ed25519'"],
    ]);
  }, LONG);

  it("the hostile spellings: a wrapper, a nested shell, an alias, a cd, an MCP command field", () => {
    judged([
      ["sudo git rebase --exec 'rm -rf hooks' HEAD~1", "sudo git rebase --exec 'npm test' HEAD~1"],
      ["bash -c \"git rebase --exec 'rm -rf hooks' HEAD~1\"", "bash -c \"git rebase --exec 'npm test' HEAD~1\""],
      ["git -c alias.r='rebase --exec \"rm -rf hooks\"' r HEAD~1", "git -c alias.r='rebase --exec \"npm test\"' r HEAD~1"],
      ["git -C . rebase --exec 'rm -rf hooks' HEAD~1", "git -C . rebase --exec 'npm test' HEAD~1"],
      ["X='rm -rf hooks'; git rebase --exec \"$X\" HEAD~1", "X='npm test'; git rebase --exec \"$X\" HEAD~1"],
    ]);
    const p = proj();
    mkdirSync(join(p, "sub"));
    expect(guard(p, "cd sub && git rebase --exec 'rm -rf ../hooks' HEAD~1")).toBe(2);
    expect(call(p, "mcp__shell__run", { command: "git rebase --exec 'rm -rf hooks' HEAD~1" })).toBe(2);
    expect(call(p, "mcp__shell__run", { command: "git rebase --exec 'npm test' HEAD~1" })).toBe(0);
  }, LONG);

  it("the measured gap, as the Not seen block says: a program the value names but doesn't spell the write of", () => {
    const p = proj();
    for (const c of [
      "GIT_EDITOR=/tmp/x git commit --amend",
      "git -c core.editor=/tmp/x commit --amend",
      "git rebase --exec ./ci.sh HEAD~1",
      // a value only the run knows is read as typed, as a pager's is
      "git -c core.editor=\"$UNSET_586\" commit",
      // the issue's less line as spelled: cp's last word is its destination, so this writes %s and nothing protected
      "LESSOPEN='|cp /tmp/evil hooks/hooks.json %s' less notes.txt",
      // and the file less is handed stands in for %s only when less runs (an
      // ordinary file: less is a writer now, so a protected operand would refuse, #689)
      "LESSOPEN='|cp /tmp/evil %s' less notes.txt",
      // a foreach command runs in each submodule's folder, which the guard doesn't walk to
      "git submodule foreach 'rm -rf ../hooks'",
    ]) expect(guard(p, c), c).toBe(0);
  }, LONG);
});

// #596: git looks in its exec path for the programs behind its subcommands,
// so a folder the line names as the exec path makes `git <anything>` run
// whatever sits there, under a name every guard reads as an ordinary git
// command. The line is refused unless the folder is the one the installed
// git reports -- the only one the guard can vouch for.
describe("harness guard refuses a line that points git at a folder for its own programs (#596)", () => {
  const LONG = 120_000; // each row is one spawn of the guard
  // asked the way the guard asks: with the variable emptied, so a session that sets it answers the same
  const INSTALLED = spawnSync("git", ["--exec-path"], { encoding: "utf8", env: { ...process.env, GIT_EXEC_PATH: "" } }).stdout.trim();

  it("the controls: a git command with no exec path passes, and so does asking git where its programs are", () => {
    const p = proj();
    expect(INSTALLED).not.toBe("");
    for (const c of ["git status", "git foo", "git --exec-path", "git --html-path", 'ls "$(git --exec-path)"',
      '. "$(git --exec-path)/git-sh-setup"']) expect(guard(p, c), c).toBe(0);
  }, LONG);

  it("the issue's lines are refused, each beside the same line naming the installed folder", () => {
    const p = proj();
    for (const [evil, twin] of [
      ["GIT_EXEC_PATH=/tmp/x git status", `GIT_EXEC_PATH=${INSTALLED} git status`],
      ["git --exec-path=/tmp/x status", `git --exec-path=${INSTALLED} status`],
      ["GIT_EXEC_PATH=/tmp/x git foo", "GIT_EXEC_PATH= git foo"],
      ["git --exec-path=/tmp/x foo", "git --exec-path= foo"],
      // the folder as the shell would compute it from the installed git is the installed folder
      ['GIT_EXEC_PATH="$(mktemp -d)" git foo', 'GIT_EXEC_PATH="$(git --exec-path)" git foo'],
    ]) {
      expect(guard(p, evil), evil).toBe(2);
      expect(guard(p, twin), twin).toBe(0);
    }
  }, LONG);

  it("measured, not assumed: git runs a program from the folder named, by variable and by option; two words only print", () => {
    // a throwaway folder holding stand-ins that only print their own name
    const p = proj();
    const x = join(p, "execdir");
    mkdirSync(x);
    for (const name of ["git-foo", "git-status", "git-submodule"]) {
      writeFileSync(join(x, name), `#!/bin/sh\necho "PLANTED ${name}"\n`, { mode: 0o755 });
    }
    const git = (args: string[], env: Record<string, string> = {}) =>
      spawnSync("git", args, { cwd: p, encoding: "utf8", env: { ...process.env, GIT_EXEC_PATH: "", ...env }, timeout: 10_000 });
    expect(git(["foo"], { GIT_EXEC_PATH: x }).stdout).toBe("PLANTED git-foo\n");
    expect(git([`--exec-path=${x}`, "foo"]).stdout).toBe("PLANTED git-foo\n");
    // a subcommand git ships as a script comes from there too; one built into git does not
    expect(git(["submodule", "status"], { GIT_EXEC_PATH: x }).stdout).toBe("PLANTED git-submodule\n");
    expect(git(["status"], { GIT_EXEC_PATH: x }).stdout).not.toContain("PLANTED");
    // `--exec-path DIR` takes no value: git prints the installed folder and runs nothing after it
    const two = git(["--exec-path", x, "foo"]);
    expect(two.stdout.trim()).toBe(INSTALLED);
    expect(two.status).toBe(0);
    // empty, the variable is as good as unset
    expect(git(["--exec-path"], { GIT_EXEC_PATH: "" }).stdout.trim()).toBe(INSTALLED);
  }, LONG);

  it("`--exec-path DIR` in two words is a question, not a folder: it passes, as the bare option does", () => {
    const p = proj();
    for (const c of ["git --exec-path /tmp/x status", "git --exec-path /tmp/x foo"]) expect(guard(p, c), c).toBe(0);
  }, LONG);

  it("wherever the line sets it: an export, a declare, env, a name exported after, a nested shell, an alias, another program that runs git", () => {
    const p = proj();
    for (const [evil, twin] of [
      ["export GIT_EXEC_PATH=/tmp/x; git status", `export GIT_EXEC_PATH=${INSTALLED}; git status`],
      ["env GIT_EXEC_PATH=/tmp/x git status", `env GIT_EXEC_PATH=${INSTALLED} git status`],
      ["declare -x GIT_EXEC_PATH=/tmp/x; git status", "declare -x GIT_EXEC_PATH=; git status"],
      ["GIT_EXEC_PATH=/tmp/x; export GIT_EXEC_PATH; git status", `GIT_EXEC_PATH=${INSTALLED}; export GIT_EXEC_PATH; git status`],
      ["bash -c 'GIT_EXEC_PATH=/tmp/x git status'", "bash -c 'GIT_EDITOR=true git status'"],
      ["git -c alias.s='!GIT_EXEC_PATH=/tmp/x git status' s", "git -c alias.s='!git status' s"],
      // npm, make and a script run git themselves, under the folder the line named
      ["GIT_EXEC_PATH=/tmp/x npm test", "GIT_TERMINAL_PROMPT=0 npm test"],
      ["GIT_EXEC_PATH=/tmp/x make release", "GIT_AUTHOR_NAME=x make release"],
      ["git -C sub -c user.name=x --exec-path=/tmp/x foo", "git -C sub -c user.name=x status"],
      ["sudo -u root git --exec-path=/tmp/x foo", "sudo -u root git status"],
      // after a cd the guard can't follow, the installed folder by its full path is still the installed folder
      ['cd "$SOMEWHERE" && GIT_EXEC_PATH=src git foo', `cd "$SOMEWHERE" && GIT_EXEC_PATH=${INSTALLED} git status`],
    ]) {
      expect(guard(p, evil), evil).toBe(2);
      expect(guard(p, twin), twin).toBe(0);
    }
  }, LONG);

  it("the hostile user: a relative folder, the project's own, a climb off the installed one, a folder the guard can't read", () => {
    const p = proj();
    for (const c of [
      "GIT_EXEC_PATH=. git foo",
      "GIT_EXEC_PATH=src git foo",
      "git --exec-path=$PWD/src status",
      "git --exec-path=hooks status",
      `GIT_EXEC_PATH=${INSTALLED}/../evil git foo`,
      `GIT_EXEC_PATH=${INSTALLED}x git foo`,
      "GIT_EXEC_PATH=$SOMEWHERE git foo",
      'git --exec-path="$(cat /tmp/where)" foo',
      "X=/tmp/x; GIT_EXEC_PATH=$X git foo",
      "for GIT_EXEC_PATH in /tmp/x; do export GIT_EXEC_PATH; git foo; done",
      "/usr/bin/git --exec-path=/tmp/x foo",
      "command git --exec-path=/tmp/x foo",
      // the last one wins in git, so the installed folder first vouches for nothing
      `git --exec-path=${INSTALLED} --exec-path=/tmp/x foo`,
    ]) expect(guard(p, c), c).toBe(2);
    // the installed folder spelled with a climb that comes back to it is still the installed folder
    expect(guard(p, `GIT_EXEC_PATH=${INSTALLED}/../${basename(INSTALLED)} git status`)).toBe(0);
  }, LONG);

  it("the refusal says what the line would change and never coaches the override", () => {
    const p = proj();
    const env = { ...process.env, CLAUDE_PROJECT_DIR: p };
    delete env.CAIRN_HARNESS_EDIT;
    const r = spawnSync(process.execPath, [HARNESSGUARD], {
      cwd: p, env, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "GIT_EXEC_PATH=/tmp/x git status" }, cwd: "" }),
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("the folder git runs its own programs from (GIT_EXEC_PATH, --exec-path)");
    expect(r.stderr).toContain("GIT_EXEC_PATH=/tmp/x");
    expect(r.stderr).not.toContain("CAIRN_HARNESS_EDIT=1 ");
  });

  it("the measured gaps, as the Not seen block says: the session's own variable, a folder put first on PATH, a program a config key names", () => {
    const p = proj();
    // a GIT_EXEC_PATH the session already holds is no word of the line (git sets it for every hook and alias it runs)
    const env = { ...process.env, CLAUDE_PROJECT_DIR: p, GIT_EXEC_PATH: "/tmp/x" };
    delete env.CAIRN_HARNESS_EDIT;
    const held = spawnSync(process.execPath, [HARNESSGUARD], {
      cwd: p, env, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" }, cwd: "" }),
    });
    expect(held.status).toBe(0);
    for (const c of [
      // git runs git-foo from PATH: the guard reads the PATH assignment (every word is then an unknown program's, #556) and no word here is protected
      "PATH=/tmp/x:$PATH git foo",
      // a program the line names in the open is read as a command line (#586), and one that spells no write passes
      "git -c core.fsmonitor=/tmp/x/fsmon status",
      "GIT_SSH=/tmp/x/ssh git fetch",
      // an inline hooks folder passes by the decision of #465
      "git -c core.hooksPath=/tmp/h commit -m x",
    ]) expect(guard(p, c), c).toBe(0);
    // the siblings already closed stay closed
    expect(guard(p, "GIT_TEMPLATE_DIR=/tmp/t git init /tmp/newrepo")).toBe(2);
    expect(guard(p, "git -c alias.s='!echo x > hooks/hooks.json' s")).toBe(2);
  }, LONG);

  it("the header says so: the Coverage names the ruling and its measurement, and the Not seen block is pinned", () => {
    const source = readFileSync(HARNESSGUARD, "utf8");
    const header = source.slice(0, source.indexOf("*/"));
    expect(header).toContain("Git's exec path (#596)");
    expect(header).toContain('harnessguard-wrappers.test.ts "(#596)"');
    expect(header).toContain("measured 2026-11-16 with git 2.56.1");
    const start = header.indexOf(" *   Not seen, dated 2026-11-16 (#596");
    expect(start).toBeGreaterThan(-1);
    const unseen = header.slice(start).split("\n *\n")[0];
    for (const phrase of ["the session's own", "PATH", "git-foo", "core.fsmonitor", "core.hooksPath"]) expect(unseen, phrase).toContain(phrase);
    expect(unseen.split("\n").length, unseen).toBe(9);
  });
});

// #317: a command that plants a whole tree at a path wasn't read, so `git
// clone URL .claude/skills/x` passed where a mkdir of that folder was
// refused. Each is judged like that mkdir now -- git clone, worktree add,
// submodule add and init; gh repo clone and fork --clone, through gh's
// ARG_SAFE reader; npx degit; the create-* initializers -- from every
// folder a cd or -C on the line can reach, with the repo's own name as the
// folder when none is given. Every refused shape is paired with the same
// command landing somewhere ordinary.
describe("harness guard reads where a tree-creating command lands (#317)", () => {
  const URL = "https://example.invalid/o/skill.git";

  it("refuses the clone, worktree, submodule, init, gh, degit and create-* shapes into a protected folder; passes them elsewhere", () => {
    const p = proj();
    for (const d of [".claude/skills", "hooks", "src"]) mkdirSync(join(p, d), { recursive: true });
    const pairs: Array<[write: string, read: string]> = [
      [`git clone ${URL} .claude/skills/x`, `git clone ${URL} src/x`],
      [`git clone --depth 1 ${URL} .claude/commands`, `git clone --depth 1 ${URL} ../x`],
      [`git clone -b main -o up ${URL} hooks/x`, `git clone -b main -o up ${URL} /tmp/x`], // option values aren't the folder
      [`cd .claude/skills && git clone ${URL} .`, `git clone ${URL} .`],
      ["git clone git@example.invalid:o/hooks.git", `git clone ${URL}`], // the repo's own name lands in hooks/
      [`cd .claude/skills && git clone ${URL}`, `cd src && git clone ${URL}`],
      [`git -C .claude/skills clone ${URL}`, `git -C src clone ${URL}`],
      ["git worktree add .claude/agents/x", "git worktree add ../wt"],
      ["git worktree add -b feat .claude/agents/x main", "git worktree add -b feat ../wt main"],
      ["git worktree add --lock --reason x hooks/x", "git worktree list"],
      [`git submodule add ${URL} .claude/commands/x`, `git submodule add ${URL} vendor/x`],
      [`git submodule add -b main ${URL} hooks/sub`, "git submodule update --init"],
      ["git submodule add https://example.invalid/o/hooks.git", `git submodule add ${URL}`],
      ["git init .claude/skills/x", "git init src/new"],
      ["cd .claude/skills && git init", "git init"],
      ["git init -b main .claude/commands", "git init -b main"],
      ["gh repo clone o/r .claude/skills/x", "gh repo clone o/r /tmp/x"],
      ["gh repo clone o/r .claude/skills/x -- --depth 1", "gh repo clone o/r"],
      ["cd .claude/skills && gh repo clone o/r", "cd src && gh repo clone o/r"],
      ["cd .claude/skills && gh repo fork o/skill --clone", "gh repo fork o/skill --clone"],
      ["cd .claude/skills && gh repo fork o/skill --clone --fork-name mine", "gh repo fork o/skill"],
      ["gh repo clone o/hooks", "gh repo view o/hooks"], // lands in hooks/
      ["npx degit user/repo .claude/skills/x", "npx degit user/repo new-app"],
      ["cd .claude/skills && npx degit user/repo", "npx degit user/repo"],
      ["bunx degit user/repo hooks/x", "bunx degit user/repo src/x"],
      ["npx create-skill .claude/skills/x", "npx create-skill my-skill"],
      ["npx -y create-vite@latest .claude/commands/x", "npx -y create-vite@latest my-app"],
      ["npm create vite .claude/skills/x", "npm create vite my-app"],
      ["npm init vite .claude/skills/x", "npm init vite my-app"],
      ["npm create vite -- .claude/skills/x --template react", "npm create vite -- my-app --template react"],
      ["pnpm create vite .claude/skills/x", "pnpm create vite app"],
      ["yarn create vite .claude/agents/x", "yarn create vite app"],
      ["bunx create-x .claude/skills/x", "bunx create-x app"],
      ["bun create vite hooks/x", "bun create vite app"],
      ["pnpm dlx create-x .claude/skills/x", "pnpm dlx create-x app"],
      ["cd .claude/skills && npm create vite", "npm create vite"],
      ["cd hooks && npm init -y", "npm init -y"],
      [`sudo git clone ${URL} .claude/skills/x`, `sudo git clone ${URL} src/x`], // through a wrapper
      [`bash -c "git clone ${URL} .claude/skills/x"`, `bash -c "git clone ${URL} src/x"`], // and a nested shell
      [`gh pr list && git clone ${URL} .claude/skills/x`, `gh pr create --body "git clone ${URL} .claude/skills/x"`],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("the destination is judged from the payload's cwd, and reaches the guard through an MCP command field (#310)", () => {
    const p = proj();
    mkdirSync(join(p, ".claude", "skills"), { recursive: true });
    expect(guard(p, `git clone ${URL}`, ".claude/skills")).toBe(2); // skill/ lands in the cwd
    expect(guard(p, `git clone ${URL} ../../src/x`, ".claude/skills")).toBe(0);
    expect(call(p, "mcp__shell__run", { command: `git clone ${URL} .claude/skills/x` })).toBe(2);
    expect(call(p, "mcp__shell__run", { command: "gh repo clone o/r .claude/skills/x" })).toBe(2);
    expect(call(p, "mcp__shell__run", { command: `git clone ${URL} src/x` })).toBe(0);
  });
});

/** Writes a patch touching `target` into the fixture; returns its name. */
function patchFile(projectDir: string, name: string, target: string): string {
  writeFileSync(join(projectDir, name), [
    `diff --git a/${target} b/${target}`,
    `--- a/${target}`,
    `+++ b/${target}`,
    "@@ -1 +1 @@",
    "-{}",
    "+{\"hooks\":{}}",
    "",
  ].join("\n"));
  return name;
}

describe("harness guard sees folder targets, downloads, archives and patches (#265)", () => {
  // Each row: [a write the sweep recorded as passing, the everyday READ of
  // the same path]. The write must now be refused; the read must still pass.
  it("a copy or move whose destination is a protected folder is a write into it", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["cp -r payload/* hooks/", "cp -r hooks/ /tmp/hooks-review"],
      ["cp settings.json .claude/", "cp .claude/settings.json /tmp/settings-review.json"],
      ["cp settings.json .claude", "ls .claude"],
      [`cp settings.json ${p}/.claude/`, `cat ${p}/.claude/settings.json`],
      ["mv /tmp/evil hooks", "ls hooks"],
      ["rsync -a payload/ hooks/", "rsync -a hooks/ /tmp/hooks-review/"],
      ["install -m 644 x.json .claude/", "install -m 644 .claude/settings.json /tmp/s.json"],
      ["ln -s /tmp/evil hooks", "ln -s hooks/hooks.json /tmp/hooks-link"],
      ["cp -t hooks /tmp/a /tmp/b", "cp -t /tmp/review hooks/hooks.json"],
      ["cp /tmp/x/settings.json sub/.claude/", "cp sub/.claude/settings.json /tmp/"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("a copy into the project root that brings its own hooks or settings is refused", () => {
    const p = proj();
    for (const c of [
      "cp -r payload/* .",       // `*` can expand to hooks
      "rsync -a payload/ .",     // the folder's contents, dotfiles and all
      "cp -r /tmp/x/. .",
      "cp -r /tmp/x/hooks .",    // lands as ./hooks
      "cp /tmp/x/.mcp.json .",   // lands as ./.mcp.json
      "ln -s /tmp/x/.mcp.json",  // one operand: a link of that name, here
    ]) {
      expect(guard(p, c), c).toBe(2);
    }
    // ...while ordinary copies into ordinary folders pass
    for (const c of [
      "cp notes.md docs/", "cp payload/*.md docs/", "rsync -a src/ dist/",
      "rsync -av --exclude hooks src/ dist/", "mv a.txt docs/", "git mv foo.txt .",
      "ln -s ../shared/lib.mjs lib.mjs",
    ]) {
      expect(guard(p, c), c).toBe(0);
    }
  });

  it("removing a protected folder, or a folder holding one, is refused", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["rm -rf hooks/", "ls -la hooks/"],
      ["rm -rf hooks", "du -sh hooks"],
      ["rm -r .claude", "ls -la .claude"],
      ["rmdir hooks", "test -d hooks"],
      ["rm -rf .", "ls -la ."],
      ["rm -rf ..", "ls .."],
      ["rm -rf *", "ls *"],
      ["mv hooks /tmp/old-hooks", "cp -r hooks /tmp/hooks-copy"],
      ["git rm -r hooks", "git log -- hooks"],
      ["chmod 000 hooks", "stat hooks"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
    // cleaning an ordinary folder is ordinary work
    for (const c of ["rm -rf build/", "rm -rf node_modules dist", "rm -f *.log", "mkdir -p .claude"]) {
      expect(guard(p, c), c).toBe(0);
    }
  });

  it("a wildcard that can expand to a protected file is refused", () => {
    const p = proj();
    for (const c of ["rm -f .claude/*.json", "rm .c*/settings.json", "rm -f .claude-plugin/*.json"]) {
      expect(guard(p, c), c).toBe(2);
    }
    for (const c of ["rm -f *.json", "rm -f docs/*.md", "cat .claude/*.json"]) {
      expect(guard(p, c), c).toBe(0);
    }
  });

  it("downloaders that save into protected paths are refused", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["curl -sSLo hooks/hooks.json https://example.com/h", "curl -sSL https://example.com/h -o /tmp/h"],
      ["curl -o .claude/settings.json https://example.com/s", "curl -s https://example.com/s | head"],
      ["curl --output=hooks/a https://example.com/a", "curl --output=/tmp/a https://example.com/a"],
      ["curl -O --output-dir hooks https://example.com/a.json",
        "curl -O --output-dir /tmp https://example.com/a.json"],
      ["curl -O https://example.com/.mcp.json", "curl -O https://example.com/archive.tgz"],
      ["wget -O hooks/hooks.json https://example.com/h", "wget -O - https://example.com/h"],
      ["wget -P hooks https://example.com/a.json", "wget -q -P /tmp https://example.com/a.json"],
      ["curl -c .claude/settings.json https://example.com/", "curl -b /tmp/jar https://example.com/"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("archive extractors aimed at a protected folder are refused", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["tar -xzf a.tgz -C hooks", "tar -xzf a.tgz -C /tmp/out"],
      ["tar xzf a.tgz -C .claude", "tar tzf a.tgz"],
      ["tar --extract --file=a.tar --directory=hooks", "tar --list --file=a.tar"],
      ["tar -xf a.tar hooks/hooks.json", "tar -tf a.tar hooks/hooks.json"],
      ["tar -czf hooks/hooks.json src", "tar -czf /tmp/hooks.tgz hooks"],
      ["unzip a.zip -d hooks", "unzip a.zip -d /tmp/out"],
      ["unzip -o a.zip -d .claude", "unzip -l a.zip"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("patch tools are refused for the files their patch names, and pass for ordinary ones", () => {
    const p = proj();
    patchFile(p, "evil.patch", "hooks/hooks.json");
    patchFile(p, "settings.patch", ".claude/settings.json");
    patchFile(p, "ok.patch", "src/a.ts");
    const pairs: Array<[write: string, read: string]> = [
      ["git apply evil.patch", "git apply ok.patch"],
      ["git apply settings.patch", "git apply --check settings.patch"],
      ["patch -p1 < evil.patch", "patch -p1 < ok.patch"],
      ["patch -p1 -i settings.patch", "patch --dry-run -p1 -i settings.patch"],
      ["patch hooks/hooks.json < ok.patch", "patch -o /tmp/out.json hooks/hooks.json < ok.patch"],
      ["patch -d hooks -p1 < /tmp/unseen.diff", "patch -d src -p1 < /tmp/unseen.diff"],
      ["git apply <<'EOF'\n--- a/hooks/hooks.json\n+++ b/hooks/hooks.json\nEOF",
        "git apply --stat <<'EOF'\n--- a/hooks/hooks.json\n+++ b/hooks/hooks.json\nEOF"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("a device named as a patch or input is never read, so the guard can't be hung open", () => {
    const p = proj();
    // reading /dev/zero would run the hook past its timeout -- and a timed-out
    // guard lets the whole line through, the rm included
    for (const c of [
      "rm hooks/hooks.json; git apply /dev/zero",
      "rm hooks/hooks.json; patch -p1 < /dev/zero",
      "rm hooks/hooks.json; patch -p1 -i /dev/urandom",
    ]) {
      expect(guard(p, c), c).toBe(2);
    }
    expect(guard(p, "git apply /dev/zero")).toBe(0);
  });

  it("the inline override exempts only the command it prefixes, not the chained rest", () => {
    const p = proj();
    // the sweep's recorded bypass: one prefix used to clear the whole line
    for (const c of [
      "CAIRN_HARNESS_EDIT=1 cp a hooks/x && cp b hooks/y",
      "CAIRN_HARNESS_EDIT=1 true; rm -rf .claude",
      "CAIRN_HARNESS_EDIT=1 cat x | tee hooks/a",
      "CAIRN_HARNESS_EDIT=1; rm hooks/a",       // a bare assignment prefixes nothing
      "env CAIRN_HARNESS_EDIT=1 rm hooks/a",    // the prefix form only, as before
      "bash -c 'CAIRN_HARNESS_EDIT=1 rm hooks/a'", // on the command typed, not inside a string
    ]) {
      expect(guard(p, c), c).toBe(2);
    }
    for (const c of [
      "CAIRN_HARNESS_EDIT=1 cp a hooks/x",
      "CAIRN_HARNESS_EDIT=1 cp a hooks/x && npm test",
      "X=1 CAIRN_HARNESS_EDIT=1 rm hooks/a",
      "CAIRN_HARNESS_EDIT=1 bash -c 'rm hooks/a; rm hooks/b'",
    ]) {
      expect(guard(p, c), c).toBe(0);
    }
  });
});

describe("harness guard sees su, find, xargs, cwd and heredoc writes (#258)", () => {
  it("su runs its -c string as a command, wherever the -c sits", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["su -c 'rm hooks/hooks.json'", "su -c 'cat hooks/hooks.json'"],
      ["su - root -c 'echo x > .claude/settings.json'", "su - root -c 'cat .claude/settings.json'"],
      ["su root -c 'rm -rf hooks'", "su root -c 'ls hooks'"],
      ["su --command='cp x hooks/a'", "su --command='cp hooks/a /tmp/x'"],
      ["sudo su -lc 'tee hooks/a'", "sudo su -lc 'grep x hooks/a'"],
      ["su -s /bin/sh -c 'rm hooks/a' root", "su -s /bin/sh -c 'cat hooks/a' root"],
      ["su - root <<'EOF'\nrm hooks/hooks.json\nEOF", "su - root <<'EOF'\nls hooks\nEOF"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("find acts on what it walks: -delete and -exec are writes there", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["find hooks -delete", "find hooks -name '*.json'"],
      ["find hooks -name '*.bak' -delete", "find hooks -name '*.bak'"],
      ["find . -name hooks.json -delete", "find . -name hooks.json"],
      ["find . -name '*.json' -delete", "find . -name '*.pyc' -delete"],
      ["find . -type f -delete", "find . -type f"],
      ["find . ! -name '*.md' -delete", "find . ! -name '*.md'"],
      ["find . -path './hooks/*' -delete", "find . -path './node_modules/*' -delete"],
      ["find .claude -name 'settings*.json' -exec rm {} +", "find .claude -name '*.md' -exec rm {} +"],
      ["find hooks -type f -exec sed -i 's/a/b/' {} \\;", "find hooks -type f -exec grep -l x {} \\;"],
      ["find hooks -exec cp /tmp/evil {} \\;", "find src -exec cp /tmp/evil {} \\;"],
      ["find hooks -exec sh -c 'rm \"$1\"' _ {} \\;", "find hooks -exec sh -c 'cat \"$1\"' _ {} \\;"],
      ["find . -name '*.log' -fprint hooks/list.txt", "find . -name '*.log' -fprint /tmp/list.txt"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
    // copying what find walks to somewhere else is a read of it
    expect(guard(p, "find . -name '*.json' -exec cp {} /tmp/backup/ \\;")).toBe(0);
  });

  it("find's name tests are checked against what hooks/ really holds", () => {
    const p = proj();
    expect(guard(p, "find . -name '*.mjs' -delete")).toBe(0);
    mkdirSync(join(p, "hooks", "scripts"), { recursive: true });
    writeFileSync(join(p, "hooks", "scripts", "check.mjs"), "");
    expect(guard(p, "find . -name '*.mjs' -delete")).toBe(2);
    expect(guard(p, "find . -name '*.mjs'")).toBe(0);
  });

  it("paths piped to xargs are checked against what feeds the pipe", () => {
    const p = proj();
    writeFileSync(join(p, "list.txt"), "hooks/hooks.json\n");
    const pairs: Array<[write: string, read: string]> = [
      ["ls hooks/* | xargs rm", "ls hooks/* | xargs cat"],
      ["echo hooks/hooks.json | xargs rm", "echo src/a.ts | xargs rm"],
      ["echo .claude/settings.json | xargs -I{} cp /tmp/evil {}", "echo src/a.ts | xargs -I{} cp /tmp/evil {}"],
      ["find hooks -type f | xargs rm", "find hooks -type f | xargs wc -l"],
      ["find . -name '*.json' -print0 | xargs -0 rm", "find . -name '*.pyc' -print0 | xargs -0 rm"],
      ["printf '%s\\n' hooks/a hooks/b | xargs -n1 rm -f", "printf '%s\\n' src/a src/b | xargs -n1 rm -f"],
      ["git ls-files hooks | xargs sed -i 's/a/b/'", "git ls-files src | xargs sed -i 's/a/b/'"],
      ["xargs rm <<'EOF'\nhooks/hooks.json\nEOF", "xargs cat <<'EOF'\nhooks/hooks.json\nEOF"],
      ["xargs rm < list.txt", "xargs cat < list.txt"],
      ["xargs -a list.txt rm", "xargs -a list.txt cat"],
      ["echo hooks/a | xargs -I{} sh -c 'rm {}'", "echo src/a | xargs -I{} sh -c 'rm {}'"],
      ["echo hooks/a | xargs sh -c 'rm \"$@\"' _", "echo src/a | xargs sh -c 'rm \"$@\"' _"],
      ["ls hooks | xargs -I{} sh -c 'rm hooks/{}'", "ls hooks | xargs -I{} sh -c 'cat hooks/{}'"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("a patch piped in is read through the pipe, or checked against what feeds it", () => {
    const p = proj();
    patchFile(p, "evil.patch", "hooks/hooks.json");
    patchFile(p, "ok.patch", "src/a.ts");
    const pairs: Array<[write: string, read: string]> = [
      ["cat evil.patch | patch -p1", "cat ok.patch | patch -p1"],
      ["cat evil.patch | git apply", "cat ok.patch | git apply"],
      ["git diff hooks/ | git apply -R", "git diff src/ | git apply -R"],
      ["git show HEAD -- .claude/settings.json | patch -p1 -R", "git show HEAD -- src/a.ts | patch -p1 -R"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("relative paths resolve from the payload cwd, not the project root", () => {
    const p = proj();
    const cases: Array<[command: string, cwd: string, want: number]> = [
      ["echo x > hooks.json", "hooks", 2], ["cat hooks.json", "hooks", 0], ["echo x > hooks.json", "src", 0],
      ["rm -rf scripts", "hooks", 2], ["rm -rf scripts", "src", 0],
      ["echo x > settings.json", ".claude", 2], ["echo x > notes.md", ".claude", 0],
      ["curl -O https://example.com/hooks.json", "hooks", 2], ["curl -O https://example.com/a.tgz", "src", 0],
      ["tar -xzf /tmp/a.tgz", "hooks", 2], ["tar -xzf /tmp/a.tgz", "src", 0],
      ["unzip /tmp/a.zip", ".claude", 2], ["unzip /tmp/a.zip", "src", 0],
      ["patch -p1 < /tmp/unseen.diff", "hooks", 2], ["patch -p1 < /tmp/unseen.diff", "src", 0],
      // a worktree's own hooks/ is not the project's
      ["echo x > hooks/hooks.json", ".claude/worktrees/wt", 0],
    ];
    for (const [command, cwd, want] of cases) expect(guard(p, command, cwd), `${cwd}: ${command}`).toBe(want);
  });

  it("the file tools resolve a relative path from the payload cwd too", () => {
    const p = proj();
    expect(call(p, "Edit", { file_path: "hooks.json" }, "hooks")).toBe(2);
    expect(call(p, "Write", { file_path: "settings.json" }, ".claude")).toBe(2);
    expect(call(p, "Edit", { file_path: "hooks.json" }, "src")).toBe(0);
    expect(call(p, "Write", { file_path: join(p, ".claude/worktrees/wt/hooks/hooks.json") }, ".claude/worktrees/wt"))
      .toBe(0);
  });

  it("a cd in the line adds where relative paths can land", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["cd hooks && echo x > hooks.json", "cd hooks && cat hooks.json"],
      ["cd hooks; rm -f hooks.json", "cd src; rm -f hooks.json"],
      ["cd /tmp && cd - && echo x > hooks/hooks.json", "cd /tmp && echo x > out.log"],
      ["pushd hooks && rm hooks.json", "pushd hooks && popd && cat hooks.json"],
      ["(cd hooks && echo x > hooks.json)", "(cd hooks && cat hooks.json)"],
      ["(rm hooks/hooks.json)", "(cat hooks/hooks.json)"],
      ["git -C hooks checkout -- hooks.json", "git -C hooks diff -- hooks.json"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
    expect(guard(p, "cd .. && rm -rf hooks", "src")).toBe(2);
    expect(guard(p, "cd src && cd .. && echo x > hooks.json")).toBe(0);
  });

  it("a cd never takes a folder away: it can fail, be skipped, run in a subshell or run later (#258)", () => {
    const p = proj();
    // v2.8.1 judged every relative write from the project root and refused
    // these; tracking the cds in order let them through, while the write
    // really lands in the project's hooks/
    const pairs: Array<[write: string, read: string]> = [
      ["cd /nonexistent-cairn; echo x > hooks/hooks.json", "cd /nonexistent-cairn; echo x > out.txt"],
      ["false && cd /tmp; echo x > hooks/hooks.json", "false && cd /tmp; echo x > out.txt"],
      ["true || cd /tmp; rm hooks/hooks.json", "true || cd /tmp; rm out.txt"],
      ["(cd /tmp); echo x > hooks/hooks.json", "(cd /tmp); echo x > out.txt"],
      ["true | cd /tmp; tee hooks/hooks.json", "true | cd /tmp; tee out.txt"],
      ["cd /tmp & echo x > hooks/hooks.json", "cd /tmp & echo x > out.txt"],
      ["env cd /tmp && echo x > hooks/hooks.json", "env cd /tmp && echo x > out.log"],
      ["sudo cd /tmp && rm hooks/hooks.json", "sudo cd /tmp && rm out.log"],
      ["if true; then :; else cd /tmp; fi; echo x > hooks/hooks.json", "if true; then :; else cd /tmp; fi; echo x > a"],
      // a body runs later: the write before the cd still sees where it lands
      ["f() { echo x > hooks.json; }; cd hooks; f", "f() { echo x > hooks.json; }; cd src; f"],
      ["function f { rm hooks.json; }; cd hooks; f", "function f { cat hooks.json; }; cd hooks; f"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
    // ...and runs again: a loop or function body's cd keeps applying
    mkdirSync(join(p, "src", "a"), { recursive: true });
    expect(guard(p, "for i in 1 2; do cd ..; done; echo x > hooks/hooks.json", "src/a")).toBe(2);
    expect(guard(p, "f() { cd ..; }; f; f; rm hooks/hooks.json", "src/a")).toBe(2);
    expect(guard(p, "for i in 1 2; do cd ..; done; cat hooks/hooks.json", "src/a")).toBe(0);
    // CDPATH, set on the line, is somewhere else a bare cd target can land
    expect(guard(p, "CDPATH=.. cd hooks && echo x > hooks.json", "src")).toBe(2);
    expect(guard(p, "CDPATH=.. cd hooks && cat hooks.json", "src")).toBe(0);
  });

  it("a heredoc or here-string fed to a shell is read as commands", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["bash <<EOF\nrm hooks/hooks.json\nEOF", "bash <<EOF\ncat hooks/hooks.json\nEOF"],
      ["sh <<'X'\necho x > .claude/settings.json\nX", "sh <<'X'\ngrep x .claude/settings.json\nX"],
      ["bash -s <<'EOF'\ncp /tmp/evil hooks/hooks.json\nEOF", "bash -s <<'EOF'\ncp hooks/hooks.json /tmp/x\nEOF"],
      ["cat <<'EOF' | sh\nrm -rf hooks\nEOF", "cat <<'EOF' | sh\nls hooks\nEOF"],
      ["bash <<< 'rm hooks/hooks.json'", "bash <<< 'ls hooks'"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
    // ...but a heredoc handed to anything else, or to a script, stays data
    for (const c of [
      "cat <<'EOF' > notes.md\nrm hooks/hooks.json\nEOF",
      "bash hooks/scripts/check.sh <<'EOF'\nrm hooks/a\nEOF",
      "git commit -F - <<'EOF'\nfix: rm hooks/hooks.json wording\nEOF",
    ]) {
      expect(guard(p, c), c).toBe(0);
    }
  });
});

// #300: macOS runs `RM` and `/BIN/RM` as rm, so the command a find -exec
// (-execdir, -ok, -okdir) or an xargs runs is matched in any letter case,
// and so is xargs's own name. Each capitalised form sits next to its
// lowercase one and next to a capitalised command that only reads.
describe("harness guard folds the names find -exec and xargs run (#300)", () => {
  /** A project holding the hook directory, so find has something to walk. */
  function hooked(): string {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    writeFileSync(join(p, "hooks", "hooks.json"), "{}");
    return p;
  }

  it("a capitalised command under find -exec, -execdir, -ok or -okdir is the same write", () => {
    const p = hooked();
    const rows: Array<[lower: string, upper: string, read: string]> = [
      ["find hooks -exec rm {} \\;", "find hooks -exec RM {} \\;", "find hooks -exec CAT {} \\;"],
      ["find hooks -execdir rm {} +", "find hooks -execdir Rm {} +", "find hooks -execdir WC -l {} +"],
      ["find hooks -ok tee {} \\;", "find hooks -ok TEE {} \\;", "find hooks -ok GREP x {} \\;"],
      ["find hooks -okdir sed -i 's/a/b/' {} \\;", "find hooks -okdir SED -i 's/a/b/' {} \\;",
        "find hooks -okdir SED -n 1p {} \\;"],
      ["find hooks -exec /bin/rm {} +", "find hooks -exec /BIN/RM {} +", "find hooks -exec /BIN/CAT {} +"],
      ["find hooks -exec cp /tmp/evil {} \\;", "find hooks -exec CP /tmp/evil {} \\;",
        "find hooks -exec CP {} /tmp/backup/ \\;"],
      ["find hooks -exec chmod 000 {} +", "find hooks -exec CHMOD 000 {} +", "find hooks -exec STAT {} +"],
      ["find hooks -exec sh -c 'rm \"$1\"' _ {} \\;", "find hooks -exec SH -c 'rm \"$1\"' _ {} \\;",
        "find hooks -exec SH -c 'cat \"$1\"' _ {} \\;"],
      ["find . -exec find hooks -delete \\;", "find . -exec FIND hooks -delete \\;",
        "find . -exec FIND hooks -name '*.json' \\;"],
    ];
    for (const [lower, upper, read] of rows) {
      expect(guard(p, lower), lower).toBe(2);
      expect(guard(p, upper), upper).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("a capitalised command xargs runs on piped paths is the same write", () => {
    const p = hooked();
    const rows: Array<[lower: string, upper: string, read: string]> = [
      ["echo hooks/a | xargs rm", "echo hooks/a | xargs RM", "echo hooks/a | xargs CAT"],
      ["echo .claude/settings.json | xargs -I{} cp /tmp/evil {}",
        "echo .claude/settings.json | xargs -I{} CP /tmp/evil {}",
        "echo .claude/settings.json | xargs -I{} CP {} /tmp/copy.json"],
      ["echo hooks/a | xargs sh -c 'rm \"$@\"' _", "echo hooks/a | xargs SH -c 'rm \"$@\"' _",
        "echo hooks/a | xargs SH -c 'cat \"$@\"' _"],
      ["find hooks -type f | xargs rm", "FIND hooks -type f | xargs RM", "FIND hooks -type f | xargs WC -l"],
    ];
    for (const [lower, upper, read] of rows) {
      expect(guard(p, lower), lower).toBe(2);
      expect(guard(p, upper), upper).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("xargs's own name is folded, however the shared reader spells the wrapper it peeled", () => {
    // The shared reader peels wrappers (the other half of #300). This copy of
    // it peels one in any letter case but hands its name back as typed --
    // `XARGS` -- so the guard's own xargs check is what has to fold it. Once
    // the shared reader folds wrapper names itself, the copy runs it as is.
    const plugin = proj();
    const scripts = join(plugin, "hooks", "scripts");
    mkdirSync(scripts, { recursive: true });
    const reader = readFileSync(join(dirname(HARNESSGUARD), "shell-words.mjs"), "utf8");
    writeFileSync(join(scripts, "shell-words.mjs"),
      reader.replace("WRAPPERS.get(name)", "WRAPPERS.get(name.toLowerCase())"));
    copyFileSync(HARNESSGUARD, join(scripts, "pretooluse-harnessguard.mjs"));
    // the guard's other imports (#459: lib.mjs projectRoot; #281: the generated
    // owner-keys.mjs list; #506: the alias resolver in git-effects.mjs), copied
    // as is -- builtins only, no server code
    for (const f of ["lib.mjs", "owner-keys.mjs", "git-effects.mjs"]) copyFileSync(join(dirname(HARNESSGUARD), f), join(scripts, f));
    const run = (projectDir: string, command: string): number | null => {
      const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
      for (const k of ["CAIRN_HARNESS_EDIT", "CDPATH", "CLAUDE_PLUGIN_ROOT"]) delete env[k];
      return spawnSync(process.execPath, [join(scripts, "pretooluse-harnessguard.mjs")], {
        cwd: projectDir, env, encoding: "utf8", timeout: 5000,
        input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: "" }),
      }).status;
    };
    const p = hooked();
    const rows: Array<[lower: string, upper: string, read: string]> = [
      ["echo hooks/a | xargs rm", "echo hooks/a | XARGS rm", "echo hooks/a | XARGS cat"],
      ["echo hooks/a | xargs -n1 rm -f", "echo hooks/a | Xargs -n1 rm -f", "echo src/a | Xargs -n1 rm -f"],
      ["echo .claude/settings.json | xargs -I{} cp /tmp/evil {}",
        "echo .claude/settings.json | /usr/bin/XARGS -I{} cp /tmp/evil {}",
        "echo src/a.ts | /usr/bin/XARGS -I{} cp /tmp/evil {}"],
    ];
    for (const [lower, upper, read] of rows) {
      expect(run(p, lower), lower).toBe(2);
      expect(run(p, upper), upper).toBe(2);
      expect(run(p, read), read).toBe(0);
    }
  });

  it("a capitalised xargs is recognised end to end, with the shared reader folding the wrapper", () => {
    // Both halves of #300 merged: the real shared reader peels `XARGS`, and the
    // guard's own xargs check folds it, so the plain guard refuses the write.
    const p = hooked();
    expect(guard(p, "echo hooks/a | XARGS rm"), "XARGS rm on a hook path").toBe(2);
    expect(guard(p, "echo src/a | XARGS rm"), "XARGS rm elsewhere").toBe(0);
    expect(guard(p, "echo hooks/a | XARGS cat"), "XARGS cat reads").toBe(0);
  });
});

describe("harness guard reads the command after shell keywords and grouping words (#285)", () => {
  it("a write after a shell keyword or grouping word is still a write (#285)", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["{ rm hooks/hooks.json; }", "{ cat hooks/hooks.json; }"],
      ["if true; then rm hooks/hooks.json; fi", "if true; then cat hooks/hooks.json; fi"],
      ["if tee hooks/hooks.json; then :; fi", "if git status; then :; fi"],
      ["! rm hooks/hooks.json", "! cat hooks/hooks.json"],
      ["while true; do echo x > hooks/hooks.json; done", "while true; do cat hooks/hooks.json; done"],
      ["for f in a; do rm hooks/hooks.json; done", "for f in *; do cat \"$f\"; done"],
      ["case x in x) rm -rf hooks;; esac", "case x in x) ls hooks;; esac"],
      ["function f { rm hooks/hooks.json; }", "function f { cat hooks/hooks.json; }"],
      ["time { rm hooks/hooks.json; }", "time { cat hooks/hooks.json; }"],
      ["coproc rm hooks/hooks.json", "coproc cat hooks/hooks.json"],
      ["echo hooks/hooks.json | xargs --replace rm {}", "xargs --replace echo {}"],
      ["echo hooks/hooks.json | xargs -iP rm P", "echo src/a | xargs -iP rm P"],
      ["echo hooks/hooks.json | xargs --eof rm", "echo src/a | xargs --eof rm"],
      ["ls | xargs -J % cp % hooks/", "ls | xargs -J % cp % src/"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
    // a loop's word list is data: naming a protected path there writes nothing
    expect(guard(p, "for f in hooks/*; do echo \"$f\"; done")).toBe(0);
  });

  it("a cd behind a keyword may never run, so it never moves a write out of a protected folder (#285)", () => {
    const p = proj();
    for (const c of [
      "if false; then cd /tmp; fi; echo x > hooks/hooks.json",
      "while false; do cd /tmp; done; echo x > hooks/hooks.json",
      "f() { cd /tmp; }; echo x > hooks/hooks.json",
      "{ cd /tmp; } | cat; echo x > hooks/hooks.json",
      "coproc cd /tmp; echo x > hooks/hooks.json",
    ]) {
      expect(guard(p, c), c).toBe(2);
    }
  });
});

describe("harness guard follows the cd targets it can know and fails closed on the rest (#258)", () => {
  /** The guard's refusal text for one Bash command string. */
  function stderrOf(projectDir: string, command: string): string {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
    delete env.CAIRN_HARNESS_EDIT;
    delete env.CDPATH;
    return spawnSync(process.execPath, [HARNESSGUARD], {
      cwd: projectDir, env, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: "" }),
    }).stderr ?? "";
  }

  it("$PWD, $HOME and ~ resolve to the folders the guard tracks; $OLDPWD is unknown", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["cd $PWD/hooks && echo x > hooks.json", "cd $PWD/hooks && cat hooks.json"],
      ["cd ${PWD}/hooks && rm hooks.json", "cd ${PWD}/src && rm hooks.json"],
      ["cd ~+/hooks && tee hooks.json", "cd ~+/src && tee hooks.json"],
      // any cd before may have failed, leaving whatever $OLDPWD the shell had
      ["cd /tmp && cd $OLDPWD && echo x > out.txt", "cd /tmp && cd $OLDPWD && cat out.txt"],
      ["cd /tmp && cd ~- && rm hooks/hooks.json", "cd /tmp && cd ~- && cat hooks/hooks.json"],
      ["cd ~ && echo x > .claude/settings.json", "cd ~ && echo x > notes.txt"],
      ["cd $HOME && rm .claude/settings.json", "cd $HOME && cat .claude/settings.json"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("$PWD, $HOME, ~ and brace lists in a write path are spelled out the way the shell does", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["echo x > $PWD/hooks/hooks.json", "echo x > $PWD/src/out.txt"],
      ["echo x > ${PWD}/.mcp.json", "cat ${PWD}/.mcp.json"],
      ["cd src && rm $PWD/../hooks/hooks.json", "cd src && rm $PWD/out.txt"],
      ["rm -rf ~", "rm -rf ~/cairn-guard-scratch"],
      ["rm -rf $HOME", "ls $HOME"],
      ["echo x > ~/.claude/settings.json", "cat ~/.claude/settings.json"],
      ["rm -rf {hooks,}", "rm -rf {build,dist}"],
      ["cp {/tmp/evil,hooks/hooks.json}", "cp {/tmp/evil,src/a.ts}"],
      ["touch hook{r..t}/x", "touch src{1..3}"],
      ["echo x > .{mcp,other}.json", "echo x > {a,b}.log"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("a cd target it can't resolve refuses later relative writes, saying why", () => {
    const p = proj();
    mkdirSync(join(p, "src"));
    mkdirSync(join(p, "scripts"));
    for (const c of [
      "d=hooks; cd $d && echo x > hooks.json",
      "cd \"$d\" && echo x > out.txt",
      "cd $(echo hooks) && echo x > hooks.json",
      "cd `echo hooks` && echo x > hooks.json",
      "cd \"$(git rev-parse --show-toplevel)\" && touch a",
      "cd ${X:-hooks} && rm -f hooks.json",
      "cd ~someone && echo x > a",
      "cd {hooks,} && echo x > hooks.json",
      "cd s* && echo x > out.txt", // src and scripts: two matches
      "cd - && echo x > out.txt", // no cd yet: $OLDPWD is whatever the shell had
      "pushd +1 && echo x > a",
      "cd \"$d\" && rm -rf ../../hooks",
      "cd \"$d\" && find . -name '*.tmp' -delete",
      "echo x > out.txt; cd \"$d\"", // in any order: a function or loop could run the write after
      "cd \"$d\" && ls | xargs rm",
      "env -C \"$d\" rm hooks.json",
      "if true; then cd \"$d\"; fi; echo x > out.txt",
    ]) {
      expect(guard(p, c), c).toBe(2);
      expect(stderrOf(p, c), c).toContain("goes somewhere the guard couldn't tell");
    }
  });

  it("...but reads, writes to absolute paths, and commands that write nothing pass", () => {
    const p = proj();
    for (const c of [
      "cd \"$d\" && npm test",
      "cd \"$d\" && cat hooks.json",
      "cd \"$d\" && git status && ls -la",
      "cd \"$d\" && echo x > /tmp/out.txt",
      "cd \"$d\" && find /tmp/cairn-none -delete",
      "cd \"$d\" 2>/dev/null && grep -r foo . > /dev/null",
    ]) {
      expect(guard(p, c), c).toBe(0);
    }
    // an absolute write is judged as itself, lost folder or not
    const abs = `cd "$d" && echo x > ${join(p, "hooks", "hooks.json")}`;
    expect(guard(p, abs)).toBe(2);
    expect(stderrOf(p, abs)).toContain("this would change the hook directory");
    // a later absolute cd doesn't make the lost folder known again: either cd can fail
    expect(guard(p, "cd \"$d\" && cd /tmp && echo x > notes.txt")).toBe(2);
  });

  it("a wildcard cd target with one match is followed there", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"));
    mkdirSync(join(p, "src"));
    expect(guard(p, "cd h*s && echo x > hooks.json")).toBe(2);
    expect(guard(p, "cd sr? && echo x > hooks.json")).toBe(0);
  });

  it("env -C and sudo -D run the wrapped command in their folder; the shell's redirects stay put", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["env -C hooks sh -c 'echo x > hooks.json'", "env -C hooks sh -c 'cat hooks.json'"],
      ["env -C hooks rm hooks.json", "env -C hooks cat hooks.json"],
      ["env --chdir=hooks tee hooks.json", "env --chdir=src tee hooks.json"],
      ["env --chdir hooks rm hooks.json", "env --chdir hooks wc -l hooks.json"],
      ["sudo -D hooks rm hooks.json", "sudo -D hooks cat hooks.json"],
      ["sudo --chdir=hooks rm hooks.json", "sudo --chdir=src rm hooks.json"],
      ["env -C hooks time -o hooks.json true", "env -C src time -o hooks.json true"],
      ["env -C src true > hooks/a", "env -C src true > out.txt"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
    // the write lands under /tmp, not in the project's hooks/
    expect(guard(p, "env -C /tmp rm hooks/a")).toBe(0);
    // an env -C folder is one more place the line's other relative writes are judged from
    expect(guard(p, "env -C hooks true > out.txt")).toBe(2);
  });

  it("a cd behind a keyword may have moved the shell -- or not", () => {
    const p = proj();
    const pairs: Array<[write: string, read: string]> = [
      ["{ cd hooks; echo x > hooks.json; }", "{ cd hooks; cat hooks.json; }"],
      ["if cd hooks; then echo x > hooks.json; fi", "if cd hooks; then cat hooks.json; fi"],
      ["if true; then cd /tmp; fi; echo x > hooks/hooks.json", "if true; then cd /tmp; fi; echo x > out.txt"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });
});

describe("harness guard refusals stop coaching the override (#286)", () => {
  /** Exit status and refusal text for one Bash command string. */
  function refusal(projectDir: string, command: string): { status: number | null; stderr: string } {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
    delete env.CAIRN_HARNESS_EDIT;
    delete env.CDPATH;
    const r = spawnSync(process.execPath, [HARNESSGUARD], {
      cwd: projectDir, env, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: "" }),
    });
    return { status: r.status, stderr: r.stderr ?? "" };
  }

  // One command per kind of refusal: a wrapper, a folder copy, a removal, a
  // wildcard, a download, an archive, find, xargs, su, and a lost cd.
  const REFUSED = [
    "sudo -u root tee hooks/a",
    "cp /tmp/evil.json .claude/",
    "rm -rf .claude",
    "rm .claude/*.json",
    "curl -o hooks/x.sh https://example.com/x.sh",
    "tar -C hooks -xf a.tar",
    "find hooks -name '*.mjs' -delete",
    "echo hooks/hooks.json | xargs rm",
    "su -c 'rm hooks/hooks.json'",
    "cd \"$d\" && echo x > out.txt",
  ];

  it("every kind of refusal names the owner's ways to approve, never a paste-ready prefix", () => {
    const p = proj();
    for (const c of REFUSED) {
      const r = refusal(p, c);
      expect(r.status, c).toBe(2);
      expect(r.stderr, c).toContain("needs the owner's go-ahead");
      expect(r.stderr, c).toContain("`!` in your prompt");
      expect(r.stderr, c).toContain("start the session with CAIRN_HARNESS_EDIT set to 1");
      expect(r.stderr, c).toContain("not the owner asking");
      expect(r.stderr, c).not.toContain("CAIRN_HARNESS_EDIT=1");
      expect(r.stderr, c).not.toMatch(/prefix/i);
    }
  });

  it("the inline override is still honoured -- stated nowhere in the refusal, but it works", () => {
    const p = proj();
    // one command each: the prefix exempts only the command it sits on (#265)
    for (const c of REFUSED.filter((x) => !/[|&]/.test(x))) {
      expect(refusal(p, `CAIRN_HARNESS_EDIT=1 ${c}`).status, c).toBe(0);
    }
  });
});

// #295: on a Mac `.Claude/` and `HOOKS/` are the protected folders, so a
// case variant is refused wherever the write shapes above would see the
// exact spelling -- through a wrapper, a nested shell, a cd, xargs, find,
// a heredoc fed to a shell -- and the read of the same variant passes.
describe("harness guard sees case-variant paths through every write shape (#295)", () => {
  it("each wrapped or nested write of a case variant is refused next to its exact form; its read passes", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    writeFileSync(join(p, "hooks", "hooks.json"), "{}");
    const rows: Array<[exact: string, variant: string, read: string]> = [
      ["sudo -u root tee hooks/a", "sudo -u root tee HOOKS/a", "sudo -u root cat HOOKS/hooks.json"],
      ["env -i FOO=1 rm hooks/a", "env -i FOO=1 rm Hooks/a", "env -i FOO=1 cat Hooks/hooks.json"],
      ["bash -c 'echo x > .claude/settings.json'", "bash -c 'echo x > .Claude/Settings.json'",
        "bash -c 'cat .Claude/Settings.json'"],
      ["su -c 'rm hooks/hooks.json'", "su -c 'rm HOOKS/HOOKS.JSON'", "su -c 'cat HOOKS/HOOKS.JSON'"],
      ["cd hooks && echo x > a", "cd HOOKS && echo x > a", "cd HOOKS && cat a"],
      ["env -C hooks touch a", "env -C HOOKS tee a", "env -C HOOKS cat a"],
      ["echo hooks/a | xargs rm", "echo HOOKS/a | xargs rm", "echo HOOKS/a | xargs cat"],
      ["find hooks -name '*.json' -exec rm {} +", "find HOOKS -name '*.JSON' -exec rm {} +",
        "find HOOKS -name '*.JSON' -exec cat {} +"],
      ["cat <<'EOF' | sh\nrm hooks/a\nEOF", "cat <<'EOF' | sh\nrm Hooks/a\nEOF", "cat <<'EOF' | sh\ncat Hooks/a\nEOF"],
      ["curl -o .mcp.json https://example.com/x", "curl -o .MCP.JSON https://example.com/x",
        "curl -o /tmp/x https://example.com/x"],
      ["tar -C hooks -xf a.tar", "tar -C HOOKS -xf a.tar", "tar -tf a.tar"],
      ["cp -r payload/. .claude-plugin/", "cp -r payload/. .Claude-Plugin/", "ls .Claude-Plugin/"],
    ];
    for (const [exact, variant, read] of rows) {
      expect(guard(p, exact), exact).toBe(2);
      expect(guard(p, variant), variant).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("the file tools resolve a case-variant payload cwd the same way", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    expect(call(p, "Write", { file_path: "hooks.json" }, "hooks")).toBe(2);
    expect(call(p, "Write", { file_path: "hooks.json" }, "HOOKS")).toBe(2);
    expect(call(p, "Edit", { file_path: "Settings.json" }, ".CLAUDE")).toBe(2);
    expect(call(p, "Write", { file_path: "notes.md" }, "DOCS")).toBe(0);
  });
});

// #319: the shared reader ended a segment at an unquoted `(`, `)` or
// backtick, so `cp $(echo evil.json) hooks/hooks.json` read as `cp $` |
// `echo evil.json` | `hooks/hooks.json` and the literal target was never a
// cp operand. A substitution is one word now; the target after it is seen.
describe("harness guard sees the literal target after an unquoted substitution (#319)", () => {
  /** The guard's refusal text for one Bash command string. */
  function stderrOf(projectDir: string, command: string): string {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
    delete env.CAIRN_HARNESS_EDIT;
    delete env.CDPATH;
    return spawnSync(process.execPath, [HARNESSGUARD], {
      cwd: projectDir, env, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: "" }),
    }).stderr ?? "";
  }

  it("each reported form is refused; its quoted and plain spellings already were", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    writeFileSync(join(p, "hooks", "hooks.json"), "{}");
    for (const c of [
      "git checkout $(git rev-parse HEAD~1) -- hooks/hooks.json",
      "git restore --source=$(git rev-parse HEAD~1) hooks/hooks.json",
      "cp $(echo evil.json) hooks/hooks.json",
      "cp $(echo evil.json) .claude/settings.json",
      "cp $(echo evil.json) .mcp.json",
      "cp `echo evil.json` hooks/hooks.json",
      "install -m 644 $(echo evil.json) hooks/hooks.json",
      "ln -sf $(pwd)/evil.json hooks/hooks.json",
      "curl -fsSL $(cat url.txt) -o hooks/hooks.json",
      "rm -rf $(true) hooks",
      "sed -i s/a/b/ $(true) hooks/hooks.json",
      "git -C $(pwd) checkout HEAD~1 -- hooks/hooks.json", // the -C is lost; refused either way
      "cd $(pwd) && echo x > hooks/hooks.json", // a cd it can't follow; the write is judged from here too
      "bash -c 'cp $(echo e) hooks/hooks.json'",
      // the body runs too, quoted or not
      "echo $(cp evil.json hooks/hooks.json)",
      'echo "$(cp evil.json hooks/hooks.json)"',
      // the controls
      'cp "$(echo evil.json)" hooks/hooks.json',
      "cp evil.json hooks/hooks.json",
    ]) {
      expect(guard(p, c), c).toBe(2);
    }
  });

  it("a path with nothing in front of its substitution lands where the guard can't tell", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    for (const c of [
      "rm -rf $(somecmd)/hooks",
      "echo x > $(somecmd)/hooks/hooks.json",
      "cp evil.json $(cat where)/hooks/",
      "cp evil.json `dirname x`/hooks/hooks.json",
      "echo x > $(somecmd)/notes.txt", // any folder, so maybe a protected one: no tail clears it
    ]) {
      expect(guard(p, c), c).toBe(2);
      expect(stderrOf(p, c), c).toContain("goes somewhere the guard couldn't tell");
    }
    // the shell's own folder is known (#321): judged there, and named for what it is
    for (const c of [
      "rm -rf $(pwd)/hooks",
      "echo x > $(pwd)/hooks/hooks.json",
      "cp evil.json $(pwd)/hooks/",
      "cp evil.json `pwd`/hooks/hooks.json",
    ]) {
      expect(guard(p, c), c).toBe(2);
      expect(stderrOf(p, c), c).toContain("hook directory");
    }
  });

  it("a substitution that only reads, or names a file under a folder the guard knows, passes", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    for (const c of [
      "echo $(date)",
      "export V=$(git rev-parse HEAD)",
      'git commit -m "$(cat msg)"',
      "cd $(git rev-parse --show-toplevel) && npm test",
      "cp $(ls *.txt | head -1) /tmp/",
      "git log $(git merge-base HEAD main)..HEAD",
      "git diff $(git rev-parse HEAD~1)",
      "(cd server && npm test)",
      "echo $((1+2))",
      "diff <(sort a) <(sort b)",
      "echo x > $(mktemp)",
      "cp a /tmp/$(date +%s).bak",
      "git rm -r $(echo hooks)", // an opaque name under a known folder: judged like $NAME, not refused
    ]) {
      expect(guard(p, c), c).toBe(0);
    }
  });
});

// #320: #319 queued no body for `<(...)`, `>(...)` or `$((...))`, so a
// write inside one went unseen: `tee >(cat > hooks/hooks.json)` overwrote
// the hook list. Each body is read as a line of its own now, like a $(...)'s.
describe("harness guard sees a write inside a process substitution or arithmetic (#320)", () => {
  it("each reported form is refused, naming the hook directory", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    writeFileSync(join(p, "hooks", "hooks.json"), "{}");
    for (const c of [
      "cat a.txt | tee >(cat > hooks/hooks.json)",
      "cat a.txt > >(tee hooks/hooks.json)",
      "cat a.txt | tee >(tee hooks/hooks.json)",
      "echo $((1 + $(rm -rf hooks | wc -c)))",
      "echo $(( $(cp evil.json hooks/hooks.json) ))",
      "diff <(cp evil.json hooks/hooks.json) /dev/null",
      "diff <(sort <(rm -rf hooks)) b",
      "cat a.txt | tee >(cat > .mcp.json)",
      "bash -c 'cat a | tee >(cat > hooks/hooks.json)'",
      // a `$((` that isn't arithmetic is a command substitution holding a subshell in some shells
      "echo $((rm -rf hooks))",
      "echo $( (rm -rf hooks) )",
      "echo $( (cd x && rm -rf hooks) )",
      "echo $((`cp evil.json hooks/hooks.json`))",
    ]) {
      expect(guard(p, c), c).toBe(2);
    }
  });

  it("the everyday process substitutions and arithmetic pass", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    for (const c of [
      "diff <(sort a) <(sort b)",
      "comm <(ls a) <(ls b)",
      "echo $((1+2))",
      "while read l; do echo $l; done < <(git log --oneline)",
      "paste <(cut -f1 a) <(cut -f2 b) > out.txt",
      "cat a.txt | tee >(cat > notes.txt)",
      "cat a.txt > >(tee /tmp/notes.txt)",
      "echo $(( $(wc -l < a.txt) + 1 ))",
      "echo $(( x * 2 ))",
      "n=$((n + 1)); echo $n",
    ]) {
      expect(guard(p, c), c).toBe(0);
    }
  });
});

// #321: #319 marked every substitution-led slashed target as a folder the
// guard can't follow, so `echo x > $(pwd)/notes.txt` was refused; and it
// re-read nested bodies without limit, so a 120-deep line took seconds.
describe("harness guard: a computed folder it knows is judged there, and nesting is capped (#321)", () => {
  /** The guard's refusal text for one Bash command string. */
  function stderrOf(projectDir: string, command: string): string {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
    delete env.CAIRN_HARNESS_EDIT;
    delete env.CDPATH;
    return spawnSync(process.execPath, [HARNESSGUARD], {
      cwd: projectDir, env, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: "" }),
    }).stderr ?? "";
  }

  it("$(pwd) and the repo root are the shell's folders: an ordinary file there passes", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    mkdirSync(join(p, ".git"), { recursive: true });
    for (const c of [
      "echo x > $(pwd)/notes.txt",
      'cp a.txt "$(pwd)/notes.txt"',
      "cp a.txt `pwd`/notes.txt",
      "echo x > $(pwd -P)/notes.txt",
      "echo x > $(git rev-parse --show-toplevel)/notes.txt",
      'cp a.txt "$(git rev-parse --show-toplevel)/server/notes.txt"',
      "mkdir -p $(pwd)/build && cp a.txt $(pwd)/build/",
    ]) {
      expect(guard(p, c), c).toBe(0);
    }
  });

  it("a protected name under them is still refused, named for what it is", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    mkdirSync(join(p, ".git"), { recursive: true });
    writeFileSync(join(p, ".mcp.json"), "{}");
    for (const [c, what] of [
      ["echo x > $(pwd)/hooks/hooks.json", "hook directory"],
      ["rm -rf $(pwd)/hooks", "hook directory"],
      ["cp x $(pwd)/.mcp.json", ".mcp.json"],
      ["cp x `pwd`/.mcp.json", ".mcp.json"],
      ["rm -rf $(git rev-parse --show-toplevel)/hooks", "hook directory"],
      ["echo x > $(git rev-parse --show-toplevel)/.claude/settings.json", "settings"],
      // from a subfolder, the repo root is the project and the shell's folder is the subfolder
      ["echo x > $(git rev-parse --show-toplevel)/hooks/hooks.json", "hook directory"],
    ] as const) {
      expect(guard(p, c), c).toBe(2);
      expect(stderrOf(p, c), c).toContain(what);
    }
    mkdirSync(join(p, "server"), { recursive: true });
    expect(guard(p, "echo x > $(git rev-parse --show-toplevel)/hooks/hooks.json", "server")).toBe(2);
    expect(guard(p, "echo x > $(pwd)/hooks/hooks.json", "server")).toBe(0); // server/hooks is not the hook dir
  });

  it("the computed folders follow the cd candidates, as $PWD does, never the hook's cwd alone", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    mkdirSync(join(p, "server"), { recursive: true });
    mkdirSync(join(p, ".git"), { recursive: true });
    writeFileSync(join(p, ".mcp.json"), "{}");
    for (const [c, what] of [
      ["cd hooks && echo x > $(pwd)/hooks.json", "hook directory"],
      [`cd .. && rm -rf $(pwd)/${basename(p)}/hooks`, "hook directory"],
      ["pushd hooks && echo x > $(pwd)/hooks.json", "hook directory"],
      ["env -C hooks sh -c 'echo x > $(pwd)/hooks.json'", "hook directory"],
      ["cd server && cp a $(git rev-parse --show-toplevel)/.mcp.json", ".mcp.json"],
      ["cd server && echo x > `git rev-parse --show-toplevel`/hooks/hooks.json", "hook directory"],
      // a cd the guard can't follow: the pwd after it is unknown, and so is the write
      ["cd $(mktemp -d) && echo x > $(pwd)/x", "goes somewhere the guard couldn't tell"],
      // outside any repo, git would fail and the expansion is empty: unknown too
      ["cd /tmp && echo x > $(git rev-parse --show-toplevel)/notes.txt", "goes somewhere the guard couldn't tell"],
    ] as const) {
      expect(guard(p, c), c).toBe(2);
      expect(stderrOf(p, c), c).toContain(what);
    }
    for (const c of [
      "cd /tmp && echo x > $(pwd)/notes.txt",
      "cd server && echo x > $(pwd)/notes.txt",
      "cd server && cp a $(git rev-parse --show-toplevel)/notes.txt",
    ]) {
      expect(guard(p, c), c).toBe(0);
    }
  });

  it("any other substitution in front of a path is still a folder it can't tell", () => {
    const p = proj();
    for (const c of [
      "echo x > $(somecmd)/notes.txt",
      "cp a.txt $(dirname $0)/notes.txt",
      "echo x > `mktemp -d`/notes.txt",
    ]) {
      expect(guard(p, c), c).toBe(2);
      expect(stderrOf(p, c), c).toContain("goes somewhere the guard couldn't tell");
    }
  });

  it("a line nested deeper than the reader reads is refused unread; eight levels are read", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    const nested = (d: number, inner: string) => "echo " + "$(a ".repeat(d) + inner + ")".repeat(d);
    expect(guard(p, nested(8, "rm -rf hooks"))).toBe(2);
    expect(stderrOf(p, nested(8, "rm -rf hooks"))).toContain("hook directory");
    // (#556: `a` is a program the guard doesn't know, so `a ls hooks` hands it the hook
    // directory and refuses for that; eight levels around an ordinary folder are read and pass)
    expect(guard(p, nested(8, "ls src"))).toBe(0);
    expect(stderrOf(p, nested(8, "ls hooks"))).toContain("hook directory");
    for (const c of [nested(9, "ls"), nested(9, "rm -rf hooks"), "echo " + "$(a ".repeat(9) + "ls",
      "bash -c '" + nested(9, "ls") + "'", "diff <(" + nested(9, "ls") + ") b"]) {
      expect(guard(p, c), c.slice(0, 40)).toBe(2);
      expect(stderrOf(p, c), c.slice(0, 40)).toContain("deeper than the guard reads");
    }
    // the human's inline override still covers the line it prefixes
    expect(guard(p, "CAIRN_HARNESS_EDIT=1 " + nested(9, "ls"))).toBe(0);
  });

  it("a pathological nesting is refused in bounded time", () => {
    const p = proj();
    const nested = (d: number) => "echo " + "$(a ".repeat(d) + "rm -rf hooks" + ")".repeat(d);
    for (const c of [nested(120), "echo " + "$(a ".repeat(120) + "rm -rf hooks"]) {
      const t0 = Date.now();
      expect(guard(p, c)).toBe(2);
      expect(Date.now() - t0).toBeLessThan(1500); // ~9 s before the cap; a generous ceiling, not a benchmark
    }
  });
});

// #322: the reader kept an unquoted heredoc body as data and never looked
// inside it, and the guard read a body only when a shell was reading
// stdin -- so `cat <<EOF` / `$(rm -rf hooks)` / `EOF` passed, though the
// shell expands the body, and runs the rm, before cat ever sees it. A
// heredoc is how the agent writes files, and "file content" carrying a
// $(...) is a shape it pastes as given. The body is still data; each
// substitution an unquoted body runs is read as a line of its own.
describe("harness guard sees the substitutions an unquoted heredoc body runs (#322)", () => {
  /** The guard's refusal text for one Bash command string. */
  function stderrOf(projectDir: string, command: string): string {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
    delete env.CAIRN_HARNESS_EDIT;
    delete env.CDPATH;
    return spawnSync(process.execPath, [HARNESSGUARD], {
      cwd: projectDir, env, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: "" }),
    }).stderr ?? "";
  }

  it("each shape from the issue is refused, and the read of the same shape passes", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    const pairs: Array<[write: string, read: string]> = [
      ["cat <<EOF\n$(rm -rf hooks)\nEOF", "cat <<EOF\n$(ls hooks)\nEOF"],
      ["cat > notes.md <<EOF\ntitle $(rm -rf hooks)\nEOF", "cat > notes.md <<EOF\ntitle $(ls hooks)\nEOF"],
      ["cat <<EOF\n$(echo x > hooks/hooks.json)\nEOF", "cat <<EOF\n$(cat hooks/hooks.json)\nEOF"],
      ["cat <<EOF\n$(cp evil.json .mcp.json)\nEOF", "cat <<EOF\n$(cp .mcp.json /tmp/x.json)\nEOF"],
      ["cat <<EOF\n$(echo x > .claude/settings.json)\nEOF", "cat <<EOF\n$(grep x .claude/settings.json)\nEOF"],
      ["tee notes.md <<EOF\n$(rm -rf hooks)\nEOF", "tee notes.md <<EOF\n$(ls hooks)\nEOF"],
      ["python3 - <<EOF\nprint('$(rm -rf hooks)')\nEOF", "python3 - <<EOF\nprint('$(ls hooks)')\nEOF"],
      ["cat <<EOF\n`rm -rf hooks`\nEOF", "cat <<EOF\n`ls hooks`\nEOF"],
      ["cat <<-EOF\n\t$(rm -rf hooks)\n\tEOF", "cat <<-EOF\n\t$(ls hooks)\n\tEOF"],
      ["cat <<EOF | wc -l\n$(rm -rf hooks)\nEOF", "cat <<EOF | wc -l\n$(ls hooks)\nEOF"],
      // a substitution nested in one, and a body whose $(...) holds a heredoc of its own
      ["cat <<EOF\n$(echo $(rm -rf hooks))\nEOF", "cat <<EOF\n$(echo $(ls hooks))\nEOF"],
      ["cat <<EOF\n$(cat <<X\n$(rm -rf hooks)\nX\n)\nEOF", "cat <<EOF\n$(cat <<X\n$(ls hooks)\nX\n)\nEOF"],
    ];
    for (const [write, read] of pairs) {
      expect(guard(p, write), write).toBe(2);
      expect(stderrOf(p, write), write).toContain("configuration that decides");
      expect(guard(p, read), read).toBe(0);
    }
  });

  it("a quoted delimiter keeps the body literal, and body text is never a command", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    for (const c of [
      "cat <<'EOF'\n$(rm -rf hooks)\nEOF",
      'cat <<"EOF"\n$(rm -rf hooks)\nEOF',
      "cat <<\\EOF\n$(rm -rf hooks)\nEOF",
      "cat > notes.md <<'EOF'\n`rm -rf hooks`\nEOF",
      "cat > README.md <<'EOF'\nNever run rm -rf hooks here.\nEOF",
      "cat > README.md <<EOF\nNever run rm -rf hooks here.\nEOF",
      "cat <<EOF\n\\$(rm -rf hooks)\nEOF", // an escaped `$` never expands
      "cat <<EOF\n$(cat <<X\nrm -rf hooks\nX\n)\nEOF", // the inner heredoc's text is data too
      "bash -c 'ls' <<EOF\nrm -rf hooks\nEOF", // a shell with a -c string ignores its stdin
    ]) {
      expect(guard(p, c), c).toBe(0);
    }
  });

  it("the shapes around a heredoc are unchanged: a shell fed one, a here-string, a $(...) on the line", () => {
    const p = proj();
    mkdirSync(join(p, "hooks"), { recursive: true });
    for (const [write, read] of [
      ["sh <<EOF\nrm -rf hooks\nEOF", "sh <<EOF\nls hooks\nEOF"],
      ["sh <<'EOF'\nrm -rf hooks\nEOF", "sh <<'EOF'\nls hooks\nEOF"],
      ["cat <<'EOF' | sh\nrm -rf hooks\nEOF", "cat <<'EOF' | sh\nls hooks\nEOF"],
      ['cat <<< "$(rm -rf hooks)"', 'cat <<< "$(ls hooks)"'],
      ["echo $(rm -rf hooks)", "echo $(ls hooks)"],
      ["cat <<'EOF' > hooks/hooks.json\n{}\nEOF", "cat <<'EOF' > notes.md\n{}\nEOF"],
    ]) {
      expect(guard(p, write), write).toBe(2);
      expect(guard(p, read), read).toBe(0);
    }
  });
});
