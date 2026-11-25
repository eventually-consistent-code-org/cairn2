/**
 * Purpose: #270 -- the shell reader both PreToolUse guards share. Pins what
 *   each `read` option turns on, that heredoc bodies stay data on their
 *   segment, and how unwrap / shellCommandString find the real command.
 *   The guards' own suites pin the allow/refuse results end to end; this
 *   pins the module they both stand on, so a fix is tested once.
 * Author(s): John Reed
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  WRAPPERS, SHELLS, ARG_SAFE, SUBSTITUTION_DEPTH, braceExpand, commandName, shellSegments, unwrap,
  shellCommandString, shellReadsStdin, suCommandString, runnerCommands, argCommands, pagerCommands,
  toolCommandLines, tooDeep, evalCommandString, MAX_NEST, MAX_READ, MAX_SEGMENTS, assignVars, lineVars, seedVars,
  overBudget, readBudget, spellWords, expandAssigned, scriptSource, printedText, stdinLines, unreadWhy,
// @ts-expect-error untyped hook module
} from "../../hooks/scripts/shell-words.mjs";
// the whole module too, for what a fix adds: its tests read a missing export as the reader before it (#593)
// @ts-expect-error untyped hook module
import * as READER from "../../hooks/scripts/shell-words.mjs";
// @ts-expect-error untyped hook module
import { writtenPaths, isWrittenVar, carriesCommand, setHere } from "../../hooks/scripts/shell-words.mjs";

type Seg = { words: string[]; redirects: string[]; heredocs: Array<{ delim: string; body: string; quoted: boolean }> };

/** Just the words of each segment, for the cases that only split. */
const words = (command: string, read: Record<string, boolean> = {}): string[][] =>
  (shellSegments(command, read) as Seg[]).map((s) => s.words);

describe("shellSegments", () => {
  it("quoted text stays inside its word; ; & | and newlines always split", () => {
    expect(words('git commit -m "explain git reset --hard"'))
      .toEqual([["git", "commit", "-m", "explain git reset --hard"]]);
    expect(words("a 'b c' d\\ e")).toEqual([["a", "b c", "d e"]]);
    expect(words("a; b && c || d | e & f\ng")).toEqual([["a"], ["b"], ["c"], ["d"], ["e"], ["f"], ["g"]]);
  });

  it("each read option turns on exactly the feature it names", () => {
    expect(words("(a) `b` c", {})).toEqual([["(a)", "`b`", "c"]]);
    expect(words("(a) `b` c", { subshells: true })).toEqual([["a"], ["`b`", "c"]]);
    expect(words("a # b", {})).toEqual([["a", "#", "b"]]);
    expect(words("a # b\nc", { comments: true })).toEqual([["a"], ["c"]]);
    expect(words('echo "$(rm x)"', {})).toEqual([["echo", "$(rm x)"]]);
    expect(words('echo "$(rm x)" "`ls`"', { substitutions: true }))
      .toEqual([["echo", "$(rm x)", "`ls`"], ["rm", "x"], ["ls"]]);
    expect(words("a \\\nb", {})).toEqual([["a", "\\"], ["b"]]);
    expect(words("a \\\nb", { continuation: true })).toEqual([["a", "b"]]);
    expect(words('"a\\b"', {})).toEqual([["ab"]]);
    expect(words('"a\\b"', { posixEscapes: true })).toEqual([["a\\b"]]);
    expect(words("a\rb", {})).toEqual([["a\rb"]]);
    // #533 -- broken at the carriage return, and whole as bash holds the word: both readings come back.
    // Before #533 this asserted the broken reading alone, [["a", "b"]].
    expect(words("a\rb", { anyWhitespace: true })).toEqual([["a", "b"], ["a\rb"]]);
  });

  // #319: an unquoted $(...) or backtick ended a segment, so `cp $(x)
  // hooks/hooks.json` read as three commands and the literal target was
  // never a cp operand. A substitution is one word now, whatever `read` says.
  it("an unquoted substitution is one word of its command, never a segment break (#319)", () => {
    const sub = { subshells: true, substitutions: true, redirects: true };
    expect(words("cp $(echo evil.json) hooks/hooks.json", sub))
      .toEqual([["cp", "$(echo evil.json)", "hooks/hooks.json"], ["echo", "evil.json"]]);
    expect(words("git checkout $(git rev-parse HEAD~1) -- hooks/hooks.json", sub))
      .toEqual([["git", "checkout", "$(git rev-parse HEAD~1)", "--", "hooks/hooks.json"],
        ["git", "rev-parse", "HEAD~1"]]);
    expect(words("git reset `git rev-parse HEAD~1` --hard", sub))
      .toEqual([["git", "reset", "`git rev-parse HEAD~1`", "--hard"], ["git", "rev-parse", "HEAD~1"]]);
    // nesting, inner quotes and a substitution joined to a word
    expect(words("rm -rf $(dirname \"$(pwd)/x)y\")/hooks", sub))
      .toEqual([["rm", "-rf", "$(dirname \"$(pwd)/x)y\")/hooks"], ["dirname", "$(pwd)/x)y"], ["pwd"]]);
    expect(words("echo foo$(x)bar `y`z", sub)).toEqual([["echo", "foo$(x)bar", "`y`z"], ["x"], ["y"]]);
    // arithmetic and process substitution are words too; their bodies are read after the line (#320)
    expect(words("echo $((1+2)) >(cat)", sub)).toEqual([["echo", "$((1+2))", ">(cat)"], ["1+2"], ["cat"]]);
    expect(words("diff <(sort a) <(sort b)", sub))
      .toEqual([["diff", "<(sort a)", "<(sort b)"], ["sort", "a"], ["sort", "b"]]);
    // a redirect past a substitution is still a redirect
    const [seg] = shellSegments("echo x > $(pwd)/hooks/hooks.json", sub) as Seg[];
    expect(seg.words).toEqual(["echo", "x"]);
    expect(seg.redirects).toEqual(["$(pwd)/hooks/hooks.json"]);
    // the body is queued only when substitutions are read; the word stays whole either way
    expect(words("cp $(echo a) b", { subshells: true })).toEqual([["cp", "$(echo a)", "b"]]);
    expect(words("cp $(echo a) b", {})).toEqual([["cp", "$(echo a)", "b"]]);
    // a subshell run as a command is still a break
    expect(words("(cd x && rm -rf hooks); echo $(date)", sub))
      .toEqual([["cd", "x"], ["rm", "-rf", "hooks"], ["echo", "$(date)"], ["date"]]);
  });

  // #320: #319 made `<(...)`, `>(...)` and `$((...))` one word but queued
  // no body for them, so `diff <(git reset --hard) x` ran its reset unseen.
  // Each body runs, so each is read as a line of its own, like a $(...)'s.
  it("process substitution and arithmetic bodies are read as command lines (#320)", () => {
    const sub = { subshells: true, substitutions: true, redirects: true };
    expect(words("diff <(git reset --hard) /dev/null", sub))
      .toEqual([["diff", "<(git reset --hard)", "/dev/null"], ["git", "reset", "--hard"]]);
    expect(words("<(git push --force)", sub)).toEqual([["<(git push --force)"], ["git", "push", "--force"]]);
    // a `>(...)` after a redirect is the redirect's target; the command inside it is a segment of its own
    const [seg, inner] = shellSegments("cat a > >(tee hooks/hooks.json)", sub) as Seg[];
    expect(seg.words).toEqual(["cat", "a"]);
    expect(seg.redirects).toEqual([">(tee hooks/hooks.json)"]);
    expect(inner.words).toEqual(["tee", "hooks/hooks.json"]);
    const [, tee, cat] = shellSegments("cat a.txt | tee >(cat > hooks/hooks.json)", sub) as Seg[];
    expect(tee.words).toEqual(["tee", ">(cat > hooks/hooks.json)"]);
    expect(cat.words).toEqual(["cat"]);
    expect(cat.redirects).toEqual(["hooks/hooks.json"]);
    // an arithmetic body is read as a line too: a substitution inside it runs, and a body
    // that isn't arithmetic is a command substitution holding a subshell in some shells
    expect(words("echo $((1+2)) $(( x * 2 ))", sub))
      .toEqual([["echo", "$((1+2))", "$(( x * 2 ))"], ["1+2"], ["x", "*", "2"]]);
    expect(words("echo $((git reset --hard))", sub))
      .toEqual([["echo", "$((git reset --hard))"], ["git", "reset", "--hard"]]);
    expect(words("echo $( (git reset --hard) )", sub))
      .toEqual([["echo", "$( (git reset --hard) )"], ["git", "reset", "--hard"]]);
    expect(words("echo $( (cd x && rm -rf hooks) )", sub))
      .toEqual([["echo", "$( (cd x && rm -rf hooks) )"], ["cd", "x"], ["rm", "-rf", "hooks"]]);
    expect(words("echo $((1 + $(rm -rf hooks | wc -c)))", sub)).toEqual([
      ["echo", "$((1 + $(rm -rf hooks | wc -c)))"], ["1", "+", "$(rm -rf hooks | wc -c)"],
      ["rm", "-rf", "hooks"], ["wc", "-c"]]);
    expect(words("echo $(( $(git reset --hard) ))", sub)).toEqual([
      ["echo", "$(( $(git reset --hard) ))"], ["$(git reset --hard)"], ["git", "reset", "--hard"]]);
    expect(words("echo $((`git reset --hard`))", sub)).toEqual([
      ["echo", "$((`git reset --hard`))"], ["`git reset --hard`"], ["git", "reset", "--hard"]]);
    // nested process substitutions (a body's own bodies follow it), and one inside a $(...)
    expect(words("diff <(sort <(cat a)) <(sort b)", sub)).toEqual([
      ["diff", "<(sort <(cat a))", "<(sort b)"], ["sort", "<(cat a)"], ["cat", "a"], ["sort", "b"]]);
    expect(words("echo $(diff <(git reset --hard) x)", sub)).toEqual([
      ["echo", "$(diff <(git reset --hard) x)"], ["diff", "<(git reset --hard)", "x"], ["git", "reset", "--hard"]]);
    // the everyday shapes keep their words
    expect(words("while read l; do echo $l; done < <(git log --oneline)", sub).at(-1))
      .toEqual(["git", "log", "--oneline"]);
    expect(words("paste <(cut -f1 a) <(cut -f2 b) > out.txt", sub)[0]).toEqual(["paste", "<(cut -f1 a)", "<(cut -f2 b)"]);
    // the body is queued only when substitutions are read
    expect(words("diff <(sort a) <(sort b)", { subshells: true })).toEqual([["diff", "<(sort a)", "<(sort b)"]]);
  });

  // #321: every substitution body was re-read without limit, and the
  // guards' own re-reads of a runner's inner line multiplied that, so a
  // line nested 120 deep held a guard for seconds. Bodies nest a fixed
  // number of levels now; past that a deep segment stands in, unread.
  it("substitution bodies nest to SUBSTITUTION_DEPTH levels; deeper is marked, not read (#321)", () => {
    const sub = { subshells: true, substitutions: true };
    const nested = (d: number, tail = ")".repeat(d)) => "echo " + "$(a ".repeat(d) + "x" + tail;
    expect(SUBSTITUTION_DEPTH).toBe(8);
    // eight levels: every body read, down to the innermost `a x`
    const full = shellSegments(nested(8), sub) as Array<Seg & { deep?: boolean }>;
    expect(full).toHaveLength(9);
    expect(full.at(-1)?.words).toEqual(["a", "x"]);
    expect(tooDeep(full)).toBe(false);
    // nine: the eighth body is read, the ninth is a deep marker and nothing below it is
    const deep = shellSegments(nested(9), sub) as Array<Seg & { deep?: boolean }>;
    expect(deep).toHaveLength(10);
    expect(deep[8].words).toEqual(["a", "$(a x)"]);
    expect(deep.at(-1)).toMatchObject({ words: [], redirects: [], deep: true });
    expect(tooDeep(deep)).toBe(true);
    // unterminated, backticks and quotes nest the same way
    expect(tooDeep(shellSegments(nested(9, ""), sub))).toBe(true);
    expect(tooDeep(shellSegments("echo `a " + "$(b ".repeat(8) + "x`", sub))).toBe(true); // 9 levels
    expect(tooDeep(shellSegments("echo `a " + "$(b ".repeat(7) + "x" + ")".repeat(7) + "`", sub))).toBe(false); // 8
    expect(tooDeep(shellSegments("echo " + '"$(a '.repeat(9) + "x", sub))).toBe(true);
    // eight levels left open are within the depth, and marked for what the line never closed (#584)
    const open = shellSegments(nested(8, ""), sub) as Array<Seg & { deep?: boolean; open?: string }>;
    expect(open.filter((s) => s.deep).map((s) => s.open)).toContain("a substitution");
    expect(open.some((s) => s.deep && s.open === undefined)).toBe(false);
    // the marker only comes with substitutions read; without it the word is whole either way
    expect(tooDeep(shellSegments(nested(9), { subshells: true }))).toBe(false);
    // wide is not deep: fifty substitutions on one line are all read
    const wide = "echo " + "$(a x) ".repeat(50);
    expect(shellSegments(wide, sub)).toHaveLength(51);
    expect(tooDeep(shellSegments(wide, sub))).toBe(false);
  });

  it("a pathological nesting is read in bounded time (#321)", () => {
    const sub = { subshells: true, substitutions: true, redirects: true };
    const nested = (d: number) => "echo " + "$(a ".repeat(d) + "rm -rf hooks";
    let flat = "echo";
    while (flat.length < 2000) flat += " $(cat notes.txt | wc -l) and some words";
    // generous ceilings: the point is that the reader stops at the cap, not a benchmark
    for (const [line, ceiling] of [[nested(120), 500], [nested(1000), 1000], [flat, 300]] as const) {
      const t0 = Date.now();
      for (let i = 0; i < 5; i++) shellSegments(line, sub);
      expect(Date.now() - t0, line.slice(0, 40)).toBeLessThan(ceiling);
    }
  });

  it("redirects: targets are collected, descriptors and input are not", () => {
    const [seg] = shellSegments("cmd 2>&1 >out 2>>err &>both < in <<< str", { redirects: true }) as Seg[];
    expect(seg.words).toEqual(["cmd"]);
    expect(seg.redirects).toEqual(["out", "err", "both"]);
    expect(words("cmd > out", {})).toEqual([["cmd", ">", "out"]]);
  });

  it("redirects: `< file` and here-string text are kept apart from the words (#265)", () => {
    const [seg] = shellSegments("patch -p1 < fix.diff <<< 'rm x'", { redirects: true }) as Array<
      Seg & { inputs: string[]; herestrings: string[] }>;
    expect(seg.words).toEqual(["patch", "-p1"]);
    expect(seg.inputs).toEqual(["fix.diff"]);
    expect(seg.herestrings).toEqual(["rm x"]);
  });

  it("redirects: a heredoc body is data, kept on the segment that opened it", () => {
    const segs = shellSegments("cat <<'EOF' > f\nrm x\nEOF\nls", { redirects: true }) as Seg[];
    expect(segs.map((s) => s.words)).toEqual([["cat"], ["ls"]]);
    expect(segs[0].redirects).toEqual(["f"]);
    expect(segs[0].heredocs).toEqual([{ delim: "EOF", body: "rm x\n", quoted: true }]);
    // <<- matches a tab-indented delimiter line
    const tabbed = shellSegments("cat <<-END\n\tbody\n\tEND\nls", { redirects: true }) as Seg[];
    expect(tabbed.map((s) => s.words)).toEqual([["cat"], ["ls"]]);
  });

  // #322: an unquoted heredoc body was data through and through, so the
  // $(...) the shell expands in it -- before cat, tee or python ever reads
  // the body -- ran unseen; and with heredocs unmodelled, the run guard
  // read every body line as a command. A body is data; its substitutions run.
  it("an unquoted heredoc body's substitutions are read as command lines; a quoted one's are not (#322)", () => {
    const sub = { redirects: true, substitutions: true };
    // $(...), a backtick and $((...)) in the body, each queued after the line's segments
    expect(words("cat <<EOF\n$(rm -rf hooks)\nEOF", sub)).toEqual([["cat"], ["rm", "-rf", "hooks"]]);
    expect(words("cat > notes.md <<EOF\ntitle $(rm -rf hooks)\nEOF\nls", sub))
      .toEqual([["cat"], ["ls"], ["rm", "-rf", "hooks"]]);
    expect(words("cat <<EOF\n`rm -rf hooks`\nEOF", sub)).toEqual([["cat"], ["rm", "-rf", "hooks"]]);
    expect(words("cat <<EOF\n$((1 + $(rm x)))\nEOF", sub))
      .toEqual([["cat"], ["1", "+", "$(rm x)"], ["rm", "x"]]);
    // quotes in the body are text, as the shell reads them; a backslash escapes the `$`
    expect(words("python3 - <<EOF\nprint('$(rm -rf hooks)')\nEOF", sub))
      .toEqual([["python3", "-"], ["rm", "-rf", "hooks"]]);
    expect(words("cat <<EOF\n\\$(rm x) $(ls)\nEOF", sub)).toEqual([["cat"], ["ls"]]);
    // `<<-` strips the tabs on the delimiter line, never the substitution
    expect(words("cat <<-EOF\n\t$(rm -rf hooks)\n\tEOF", sub)).toEqual([["cat"], ["rm", "-rf", "hooks"]]);
    // a quoted delimiter, any quoting, keeps the body literal: nothing in it is read
    for (const q of ["'EOF'", '"EOF"', "\\EOF", "E'O'F"]) {
      const segs = shellSegments(`cat <<${q}\n$(rm -rf hooks)\nEOF`, sub) as Seg[];
      expect(segs.map((s) => s.words), q).toEqual([["cat"]]);
      expect(segs[0].heredocs, q).toEqual([{ delim: "EOF", body: "$(rm -rf hooks)\n", quoted: true }]);
    }
    expect((shellSegments("cat <<EOF\nx\nEOF", sub) as Seg[])[0].heredocs)
      .toEqual([{ delim: "EOF", body: "x\n", quoted: false }]);
    // the body text itself is never a command line, quoted delimiter or not
    expect(words("cat > README.md <<EOF\nNever run rm -rf hooks here.\nEOF", sub)).toEqual([["cat"]]);
    // nesting: a $(...) in a body holding its own, and one holding a heredoc of its own
    expect(words("cat <<EOF\n$(a $(b))\nEOF", sub)).toEqual([["cat"], ["a", "$(b)"], ["b"]]);
    expect(words("cat <<EOF\n$(cat <<X\n$(rm x)\nX\n)\nEOF\nls", sub))
      .toEqual([["cat"], ["ls"], ["cat"], ["rm", "x"]]);
    // bodies are read only when substitutions are
    expect(words("cat <<EOF\n$(rm x)\nEOF", { redirects: true })).toEqual([["cat"]]);
    // `heredocs` alone models just the heredoc and the here-string (#530): `<` and `>` stay word text
    const only = { heredocs: true, substitutions: true };
    expect(words("cat < in <<EOF > out\n$(rm x)\nEOF", only))
      .toEqual([["cat", "<", "in", ">", "out"], ["rm", "x"]]);
    expect(words('cat <<< "$(ls)"', only)).toEqual([["cat"], ["ls"]]);
    expect((shellSegments("bash <<< 'git reset --hard'", only) as Array<Seg & { herestrings: string[] }>)[0].herestrings)
      .toEqual(["git reset --hard"]);
    expect(words("cat <<'EOF'\nrm x\nEOF\nls", { heredocs: true })).toEqual([["cat"], ["ls"]]);
  });
});

describe("shellSegments: operators (#258)", () => {
  it("each segment names the operator that ended it, so a pipeline is told from a list", () => {
    const ops = (line: string) => (shellSegments(line, { redirects: true }) as Array<Seg & { op: string | null }>)
      .map((s) => [s.words[0], s.op]);
    expect(ops("a | b |& c || d && e ; f & g\nh")).toEqual([
      ["a", "|"], ["b", "|&"], ["c", "||"], ["d", "&&"], ["e", ";"], ["f", "&"], ["g", "\n"], ["h", null],
    ]);
    expect(ops("a||b&&c|d")).toEqual([["a", "||"], ["b", "&&"], ["c", "|"], ["d", null]]);
  });
});

describe("shellSegments: reserved words and grouping (#285)", () => {
  /** The command words found anywhere in the line, after unwrap. */
  const commands = (line: string): string[][] =>
    (shellSegments(line, { subshells: true }) as Seg[]).map((s) => unwrap(s.words).words);

  it("a keyword, a group or a loop header never stands in for the command word", () => {
    for (const line of [
      "if git reset --hard; then :; fi",
      "{ git reset --hard; }",
      "! git reset --hard",
      "while git reset --hard; do :; done",
      "until git reset --hard; do :; done",
      "if true; then git reset --hard; fi",
      "if a; then b; elif git reset --hard; then :; else c; fi",
      "if a; then b; else git reset --hard; fi",
      "for i in 1; do git reset --hard; done",
      "for i do git reset --hard; done",
      "select x in a b; do git reset --hard; done",
      "case x in x) git reset --hard;; esac",
      "true && { git reset --hard; }",
      "function f { git reset --hard; }; f",
      "function f() { git reset --hard; }",
      "f() { git reset --hard; }",
      "time { git reset --hard; }",
      "time -p ! git reset --hard",
      "! time git reset --hard",
      "coproc git reset --hard",
      "coproc worker { git reset --hard; }",
    ]) {
      expect(commands(line), line).toContainEqual(["git", "reset", "--hard"]);
    }
  });

  it("the plain neighbours read the same command, and a loop header is never one", () => {
    expect(commands("if git status; then :; fi")).toEqual([["git", "status"], [":"], []]);
    expect(commands("{ git status; }")).toEqual([["git", "status"], []]);
    expect(commands('for f in *; do cat "$f"; done')).toEqual([[], ["cat", "$f"], []]);
    // the word list is data, even when a word in it names a command
    expect(commands("for x in rm -rf hooks; do echo $x; done")).toEqual([[], ["echo", "$x"], []]);
    // only command position counts: an argument named `if` is an argument
    expect(commands("echo if then { git reset --hard")).toEqual([["echo", "if", "then", "{", "git", "reset", "--hard"]]);
  });

  it("the words it skips are kept on the segment as `reserved`", () => {
    const segs = shellSegments("if cd x; then rm y; fi", { subshells: true }) as Array<Seg & { reserved: string[] }>;
    expect(segs.map((s) => [s.reserved, s.words])).toEqual([
      [["if"], ["cd", "x"]], [["then"], ["rm", "y"]], [["fi"], []],
    ]);
  });
});

describe("unwrap", () => {
  it("skips a wrapper's flag values and basenames the wrapper (#254, #270)", () => {
    for (const line of [
      "sudo -u root git reset --hard",
      "/usr/bin/sudo -n git reset --hard",
      "timeout -s KILL 5 git reset --hard",
      "nice -n 5 git reset --hard",
      "env -u FOO git reset --hard",
      "stdbuf -o0 git reset --hard",
      "doas -u root git reset --hard",
      "xargs -n 1 git reset --hard",
      "nohup sudo -u root env -i nice -n 1 git reset --hard",
      "env -S 'git reset --hard'",
    ]) {
      const [seg] = shellSegments(line) as Seg[];
      expect(unwrap(seg.words).words, line).toEqual(["git", "reset", "--hard"]);
    }
  });

  it("collects every assignment on the way in, and files a wrapper writes", () => {
    const r = unwrap(["A=1", "sudo", "B=2", "env", "-i", "C=3", "time", "-o", "log", "cmd", "D=4"]);
    expect(r.words).toEqual(["cmd", "D=4"]);
    expect(r.assigns).toEqual(["A=1", "B=2", "C=3"]);
    expect(r.writes).toEqual(["log"]);
  });

  it("reports each wrapper peeled with the option words it took (#258)", () => {
    const r = unwrap(["sudo", "-u", "root", "xargs", "-n", "1", "-I{}", "rm", "{}"]);
    expect(r.words).toEqual(["rm", "{}"]);
    expect(r.wrappers).toEqual([{ name: "sudo", args: ["-u", "root"] }, { name: "xargs", args: ["-n", "1", "-I{}"] }]);
  });

  it("reports the folders env -C and sudo -D move the command into, in order (#258)", () => {
    expect(unwrap(["env", "-C", "hooks", "sh", "-c", "x"]).dirs).toEqual(["hooks"]);
    expect(unwrap(["env", "-iC/a", "--chdir=b", "rm", "x"]).dirs).toEqual(["/a", "b"]);
    expect(unwrap(["sudo", "-D", "/srv", "env", "--chdir", "sub", "rm", "x"]).dirs).toEqual(["/srv", "sub"]);
    expect(unwrap(["sudo", "--chdir=/srv", "rm", "x"]).dirs).toEqual(["/srv"]);
    // other wrappers' -C / -D are not folders: doas -C is a config file
    expect(unwrap(["doas", "-C", "conf", "rm", "x"]).dirs).toEqual([]);
    expect(unwrap(["env", "-u", "C", "rm", "x"]).dirs).toEqual([]);
  });

  it("an xargs flag whose value is optional never swallows the command (#285)", () => {
    for (const args of [
      ["--replace", "rm", "{}"],
      ["--replace=R", "rm", "R"],
      ["-i", "rm", "{}"],
      ["-iP", "rm", "P"], // P is -P's letter, but here it is -i's replace string
      ["-I", "R", "rm", "R"],
      ["--eof", "rm", "{}"],
      ["-e", "rm", "{}"],
      ["--max-lines", "rm", "{}"],
      ["-l", "rm", "{}"],
      ["--process-slot-var", "N", "rm", "{}"],
      ["-J", "%", "rm", "{}"], // BSD xargs, as macOS ships it
      ["-R", "1", "-I", "R", "rm", "{}"],
    ]) {
      expect(unwrap(["xargs", ...args]).words[0], args.join(" ")).toBe("rm");
    }
    expect(unwrap(["xargs", "--replace", "echo", "{}"]).words).toEqual(["echo", "{}"]);
  });

  it("macOS env -P takes its PATH, and zsh's noglob, nocorrect and repeat N are prefixes (#258)", () => {
    for (const line of [
      "env -P /usr/bin git reset --hard",
      "env -iP/usr/bin git reset --hard",
      "noglob git reset --hard",
      "nocorrect git reset --hard",
      "repeat 2 git reset --hard",
      "repeat 2 do git reset --hard; done",
      "repeat 2 { git reset --hard; }",
      "time repeat 2 git reset --hard",
    ]) {
      const cmds = (shellSegments(line, { subshells: true }) as Seg[]).map((s) => unwrap(s.words).words);
      expect(cmds, line).toContainEqual(["git", "reset", "--hard"]);
    }
  });

  it("covers the wrappers the issue names", () => {
    for (const w of ["sudo", "doas", "env", "nice", "timeout", "xargs", "stdbuf", "exec", "time", "nohup"]) {
      expect(WRAPPERS.has(w), w).toBe(true);
    }
  });
});

describe("unwrap: a wrapper in any letter case (#300)", () => {
  /** The command words of a line once the wrappers are peeled. */
  const peeled = (line: string): string[] => unwrap((shellSegments(line) as Seg[])[0].words).words;

  it("commandName drops the path and folds the case the way a Mac finds the program", () => {
    expect(commandName("GIT")).toBe("git");
    expect(commandName("/usr/bin/Git")).toBe("git");
    expect(commandName("SUDO")).toBe("sudo");
    expect(commandName("ſudo")).toBe("sudo"); // APFS reads the long s as s
    expect(commandName("git")).toBe("git");
    expect(commandName(undefined)).toBe("");
    expect(SHELLS.has(commandName("/bin/BASH"))).toBe(true);
  });

  it("each capitalised wrapper is peeled like its lowercase form", () => {
    // Each row: [capitalised, lowercase] -- the same command underneath
    const rows: Array<[upper: string, lower: string]> = [
      ["SUDO git reset --hard", "sudo git reset --hard"],
      ["/usr/bin/SUDO -u root git reset --hard", "/usr/bin/sudo -u root git reset --hard"],
      ["Sudo -u root GIT reset --hard", "sudo -u root GIT reset --hard"],
      ["ENV -i git reset --hard", "env -i git reset --hard"],
      ["Env -u FOO git reset --hard", "env -u FOO git reset --hard"],
      ["XARGS -n 1 git reset --hard", "xargs -n 1 git reset --hard"],
      ["TIMEOUT -s KILL 5 git reset --hard", "timeout -s KILL 5 git reset --hard"],
      ["NICE -n 5 git reset --hard", "nice -n 5 git reset --hard"],
      ["NOHUP DOAS -u root STDBUF -o0 git reset --hard", "nohup doas -u root stdbuf -o0 git reset --hard"],
      ["ENV -S 'git reset --hard'", "env -S 'git reset --hard'"],
      ["ſudo git reset --hard", "sudo git reset --hard"],
    ];
    for (const [upper, lower] of rows) {
      expect(peeled(upper), upper).toEqual(peeled(lower));
      expect(peeled(upper)[0].toLowerCase(), upper).toBe("git");
    }
  });

  it("a capitalised wrapper of a harmless command peels the same way", () => {
    expect(peeled("SUDO GIT status")).toEqual(["GIT", "status"]);
    expect(peeled("ENV -i git status")).toEqual(["git", "status"]);
    expect(peeled("XARGS echo")).toEqual(["echo"]);
  });

  it("reports wrappers and what they write under the folded name", () => {
    const r = unwrap(["SUDO", "-u", "root", "XARGS", "-I{}", "rm", "{}"]);
    expect(r.wrappers).toEqual([{ name: "sudo", args: ["-u", "root"] }, { name: "xargs", args: ["-I{}"] }]);
    expect(unwrap(["TIME", "-o", "log", "cmd"]).writes).toEqual(["log"]);
    expect(unwrap(["ENV", "-C", "hooks", "rm", "x"]).dirs).toEqual(["hooks"]);
    expect(unwrap(["SUDO", "-D", "/srv", "rm", "x"]).dirs).toEqual(["/srv"]);
  });
});

// #307: program runners outside the table (xcrun, arch, caffeinate, script,
// gtimeout, flock ...) read as the command itself, so the git or rm they ran
// reached no rule in either guard. Each is peeled now, flag values and all,
// next to the same runner around a harmless command.
describe("unwrap: program runners (#307)", () => {
  /** The command words of each segment of a line, wrappers peeled. */
  const peeled = (line: string): string[][] =>
    (shellSegments(line) as Seg[]).map((s) => unwrap(s.words).words);

  it("each runner is peeled to the command it runs, its harmless twin too", () => {
    const rows: Array<[runner: string]> = [
      ["xcrun"],
      ["xcrun --sdk macosx"],
      ["xcrun -sdk iphoneos -toolchain swift"],
      ["arch -arm64"],
      ["arch -x86_64 -i386"],
      ["arch -arch arm64e -c"],
      ["arch -e FOO=1 -d BAR"],
      ["arch -arm64e"], // the e is the arch name, not -e
      ["caffeinate -i"],
      ["caffeinate -dimsu -t 60 -w 123"],
      ["script -q /dev/null"],
      ["script -a -t 30 /tmp/log"],
      ["script -F -k /tmp/log"],
      ["gtimeout 10"],
      ["gtimeout -s KILL -k 2 10"],
      ["flock /tmp/l"],
      ["flock -n -w 5 -E 3 /tmp/l"],
      ["flock --timeout 5 9"],
      ["taskpolicy -b -c utility -t 4 -l 4"],
      ["sandbox-exec -f prof.sb -D A=1"],
      ["sandbox-exec -n no-network"],
      ["chroot -u me /"],
      ["chroot --userspec=a:b /"],
      ["unbuffer -p"],
      ["ionice -c 3 -n 7"],
      ["chrt -f 10"],
      ["taskset -c 0-3"],
      ["genv -i"],
      ["gnice -n 5"],
      ["gstdbuf -oL"],
      ["gnohup"],
    ];
    for (const [runner] of rows) {
      expect(peeled(`${runner} git reset --hard`), runner).toEqual([["git", "reset", "--hard"]]);
      expect(peeled(`${runner} git status`), runner).toEqual([["git", "status"]]);
    }
  });

  it("script -c, flock -c and watch hand a shell the command line, which both guards read", () => {
    const rows: Array<[line: string, script: string]> = [
      ["script -q -c 'git reset --hard' /dev/null", "git reset --hard"],
      ["script /tmp/log -c 'git reset --hard'", "git reset --hard"],
      ["script -t -c 'git reset --hard'", "git reset --hard"], // util-linux -t has no separate value
      ["script --command='git status; git reset --hard'", "git status; git reset --hard"],
      ["flock /tmp/l -c 'git reset --hard'", "git reset --hard"],
      ["flock -w 5 /tmp/l --command 'git reset --hard'", "git reset --hard"],
      ["flock /tmp/l --command='git reset --hard'", "git reset --hard"],
      ["watch -n 1 git reset --hard", "git reset --hard"],
      ["watch -d 'git status; git reset --hard'", "git status; git reset --hard"],
    ];
    for (const [line, script] of rows) {
      const [words] = peeled(line);
      expect(words, line).toEqual(["sh", "-c", script]);
      expect(shellCommandString(words.slice(1)), line).toBe(script);
    }
  });

  it("script reports the typescript and log files it writes; a playback or a flush interval writes none", () => {
    const writes = (words: string[]) => unwrap(words).writes;
    expect(writes(["script", "-q", "hooks/a", "ls"])).toEqual(["hooks/a"]);
    expect(writes(["script", "-a", "-t", "30", "log", "ls"])).toEqual(["log"]);
    expect(writes(["script", "-t0", "log", "ls"])).toEqual(["log"]);
    expect(writes(["script", "-O", "out", "-B", "io", "--log-timing", "tm", "-c", "ls"])).toEqual(["out", "io", "tm"]);
    expect(writes(["script", "--timing=tm", "-c", "ls", "log"])).toEqual(["tm", "log"]);
    expect(writes(["script", "-p", "hooks/a"])).toEqual([]);
    expect(writes(["script", "-dp", "hooks/a"])).toEqual([]);
    expect(writes(["flock", "/tmp/l", "ls"])).toEqual([]);
  });

  it("arch -e is an assignment the command runs with, like env's", () => {
    expect(unwrap(["arch", "-e", "GIT_DIR=../x/.git", "-arm64", "git", "push"]).assigns).toEqual(["GIT_DIR=../x/.git"]);
    expect(unwrap(["arch", "-d", "HOME", "git", "push"]).assigns).toEqual([]);
  });

  it("a g-prefixed GNU tool is reported under its plain name, and keeps its own rules", () => {
    const r = unwrap(["GTIMEOUT", "5", "gxargs", "-I{}", "genv", "-C", "hooks", "gtime", "-o", "log", "rm", "{}"]);
    expect(r.words).toEqual(["rm", "{}"]);
    expect(r.wrappers.map((x: { name: string }) => x.name)).toEqual(["timeout", "xargs", "env", "time"]);
    expect(r.dirs).toEqual(["hooks"]);
    expect(r.writes).toEqual(["log"]);
  });

  it("covers the runners the issue names", () => {
    for (const w of ["xcrun", "arch", "caffeinate", "script", "gtimeout", "flock"]) {
      expect(WRAPPERS.has(w), w).toBe(true);
    }
  });
});

describe("braceExpand (#258)", () => {
  it("spells out comma lists and sequences the way bash does", () => {
    expect(braceExpand("{hooks,}")).toEqual(["hooks", ""]);
    expect(braceExpand("a/{b,c}/d")).toEqual(["a/b/d", "a/c/d"]);
    expect(braceExpand("{a,{b,c}}x")).toEqual(["ax", "bx", "cx"]);
    expect(braceExpand("{x,y}{1,2}")).toEqual(["x1", "x2", "y1", "y2"]);
    expect(braceExpand("hook{r..t}")).toEqual(["hookr", "hooks", "hookt"]);
    expect(braceExpand("f{3..1}")).toEqual(["f3", "f2", "f1"]);
  });

  it("leaves what bash leaves: a parameter, an empty brace, a single word", () => {
    for (const w of ["${HOME}", "${a,b}", "{}", "{x}", "-I{}", "a{b", "{1..z}", "plain"]) {
      expect(braceExpand(w), w).toEqual([w]);
    }
  });

  it("past its cap, the rest of a brace is the stand-in the caller passes", () => {
    expect(braceExpand("f{1..1000}", "*")).toEqual(["f*"]);
    const many = braceExpand(`{${Array.from({ length: 70 }, (_, i) => `n${i}`).join(",")}}`, "*");
    expect(many).toEqual(["*"]);
  });
});

describe("shellCommandString", () => {
  it("finds the -c string after any options, and never mistakes a script path for one", () => {
    expect(shellCommandString(["-lc", "x"])).toBe("x");
    expect(shellCommandString(["-o", "pipefail", "-c", "x"])).toBe("x");
    expect(shellCommandString(["-c", "-x", "x"])).toBe("x");
    expect(shellCommandString(["-c", "--", "x"])).toBe("x");
    expect(shellCommandString(["script.sh", "-c", "x"])).toBeNull();
    expect(shellCommandString(["-x", "script.sh"])).toBeNull();
  });
});

describe("shellReadsStdin (#258)", () => {
  it("a shell with no -c and no script, or with -s, reads its commands from stdin", () => {
    expect(shellReadsStdin([])).toBe(true);
    expect(shellReadsStdin(["-x"])).toBe(true);
    expect(shellReadsStdin(["-s", "arg"])).toBe(true);
    expect(shellReadsStdin(["-o", "pipefail"])).toBe(true);
    expect(shellReadsStdin(["-c", "x"])).toBe(false);
    expect(shellReadsStdin(["script.sh"])).toBe(false);
    expect(shellReadsStdin(["--", "script.sh"])).toBe(false);
  });
});

describe("toolCommandLines (#310, #311)", () => {
  /** Just the lines of the shared MCP-field reader, for the cases that don't check the folder. */
  const lines = (input: Record<string, unknown>): string[] => toolCommandLines(input).lines;

  it("finds the command lines an MCP tool's input hands a shell, and the folder it names", () => {
    expect(toolCommandLines({ command: "rm -rf hooks", timeout_ms: 5 }))
      .toEqual({ lines: ["rm -rf hooks"], dir: null, concurrent: false });
    expect(toolCommandLines({ cmd: "ls", cwd: "src" })).toEqual({ lines: ["ls"], dir: "src", concurrent: false });
    expect(lines({ shell_command: "git status" })).toEqual(["git status"]);
    expect(lines({ commands: ["a", { label: "x", command: "b" }, { cmd: "c" }, 7] })).toEqual(["a", "b", "c"]);
    expect(lines({ language: "Shell", code: "echo x > y" })).toEqual(["echo x > y"]);
  });

  it("reads at the run guard's breadth: array command, arguments, script, code /bin/bash, every folder field (#311)", () => {
    expect(lines({ command: ["git", "reset", "--hard"] })).toEqual(["git reset --hard"]);
    expect(lines({ command: "rm", arguments: ["-rf", "hooks"] })).toEqual(["rm -rf hooks"]);
    expect(lines({ script: "rm -rf hooks" })).toEqual(["rm -rf hooks"]);
    expect(lines({ script: "rm -rf hooks", language: "javascript" })).toEqual([]);
    expect(lines({ lang: "bash", code: "rm -rf hooks" })).toEqual(["rm -rf hooks"]);
    expect(lines({ language: "/bin/bash", code: "rm -rf hooks" })).toEqual(["rm -rf hooks"]);
    for (const f of ["cwd", "workdir", "working_directory", "workingDirectory"]) {
      expect(toolCommandLines({ command: "ls", [f]: "d" }).dir, f).toBe("d");
    }
    expect(toolCommandLines({ commands: ["a", "b"], concurrency: 4 }).concurrent).toBe(true);
  });

  it("an args list follows its command word for word, quoted so each stays one word", () => {
    const [line] = lines({ command: "rm", args: ["-rf", "my hooks", "it's"] });
    expect(line).toBe("rm -rf 'my hooks' 'it'\\''s'");
    expect((shellSegments(line) as Seg[])[0].words).toEqual(["rm", "-rf", "my hooks", "it's"]);
  });

  it("code in another language, keystrokes, and inputs with no command field are not command lines", () => {
    expect(lines({ language: "python", code: "import os" })).toEqual([]);
    expect(lines({ pid: 1, input: "rm -rf hooks" })).toEqual([]);
    expect(lines({ path: "hooks/hooks.json" })).toEqual([]);
    expect(toolCommandLines(null as unknown as Record<string, unknown>)).toEqual({ lines: [], dir: null, concurrent: false });
    expect(lines({ command: 5 })).toEqual([]);
  });
});

describe("runnerCommands (#311)", () => {
  it("hands back the inner command an off-table runner's later words form", () => {
    const rows: Array<[words: string[], inner: string]> = [
      [["op", "run", "--", "git", "push", "origin", "feature:main"], "git push origin feature:main"],
      [["bundle", "exec", "rm", "-rf", "hooks"], "exec rm -rf hooks"],
      [["uv", "run", "pytest"], "run pytest"],
      [["bunx", "git", "reset", "--hard"], "git reset --hard"],
      [["tmux", "new-session", "-d", "git reset --hard"], "git reset --hard"],
      [["parallel", ":::", "git reset --hard"], "git reset --hard"],
      [["sg", "staff", "-c", "git reset --hard"], "git reset --hard"],
      [["osascript", "-e", 'do shell script "git reset --hard"'], "git reset --hard"],
      [["gdb", "-batch", "-ex", "run", "--args", "git", "reset", "--hard"], "git reset --hard"],
      [["lldb", "-b", "-o", "run", "--", "git", "reset", "--hard"], "git reset --hard"],
    ];
    for (const [words, inner] of rows) {
      expect(runnerCommands(words), words.join(" ")).toContain(inner);
    }
  });

  it("a program that only prints or searches its arguments runs none of them", () => {
    for (const safe of [["echo", "git reset --hard"], ["grep", "-rn", "git reset --hard", "docs"],
      ["gh", "issue", "create", "--title", "git reset --hard is refused"], ["cat", "git reset --hard"],
      ["printf", "git reset --hard"]]) {
      expect(runnerCommands(safe), safe.join(" ")).toEqual([]);
    }
    expect(ARG_SAFE.has("gh")).toBe(true);
    expect(ARG_SAFE.has("sh")).toBe(false); // a shell runs its args -- never arg-safe
    expect(runnerCommands(["strace"])).toEqual([]); // nothing after it
  });
});

// #315: man -P, gh alias set --shell and gh extension exec run an argument,
// yet ARG_SAFE exempted all of man's and gh's words. Each is modelled per
// option now -- the rest of the words stay data -- so gh pr create --body
// keeps passing while the one program-running value is read as a command.
describe("argCommands and pagerCommands (#315)", () => {
  const R = "git reset --hard";

  it("hands back the one value an ARG_SAFE program runs, in each spelling", () => {
    const rows: Array<[words: string[], inner: string]> = [
      [["man", "-P", R, "ls"], R],
      [["man", `-P${R}`, "ls"], R],
      [["man", "-aP", R, "ls"], R], // ends a cluster
      [["man", `--pager=${R}`, "ls"], R],
      [["man", "--pager", R, "ls"], R],
      [["man", "--pag", R, "ls"], R], // shortened, as getopt allows
      [["man", `-H${R}`, "ls"], R],
      [["gh", "alias", "set", "--shell", "r", R], R],
      [["gh", "alias", "set", "-s", "r", R], R],
      [["gh", "alias", "set", "r", "--shell", R], R],
      [["gh", "alias", "set", "r", `!${R}`], R],
      [["gh", "alias", "set", "--clobber", "-s", "r", "--", R], R],
      [["gh", "config", "set", "pager", R], R],
      [["gh", "config", "set", "-h", "github.com", "editor", R], R],
      [["gh", "extension", "exec", "evil", "--", "git", "reset", "--hard"], R],
      [["gh", "ext", "exec", "evil", "git", "reset", "--hard"], R],
      [["gh", "evil", "--", "git", "reset", "--hard"], R], // a word that isn't a gh command: an extension or alias
      [["rg", "--pre", R, "foo"], R],
      [["rg", `--pre=${R}`, "foo"], R],
      [["ag", "--pager", R, "foo"], R],
      [["ack", `--pager=${R}`, "foo"], R],
      [["sort", `--compress-program=${R}`, "x"], R],
    ];
    for (const [words, inner] of rows) {
      expect(argCommands(words), words.join(" ")).toContain(inner);
      expect(runnerCommands(words), words.join(" ")).toContain(inner); // reached through the backstop too
    }
    // rg runs --pre on each path it searches: that line is a candidate as well
    expect(argCommands(["rg", "--pre", "unzip", "x", "docs"])).toContain("unzip x docs .");
  });

  it("every other word of those programs stays data", () => {
    for (const safe of [
      ["man", "git-reset"], ["man", "-k", "reset"], ["man", "-M", `/P${R}`, "ls"],
      ["man", "-S", "1:P", "ls"], ["man", "--pager-x", R], // a longer option is a different one
      ["gh", "pr", "create", "--body", `never run ${R}`], ["gh", "alias", "set", "co", "pr checkout"],
      ["gh", "alias", "set", "rs", R], // no --shell: a gh command, not a shell line
      ["gh", "alias", "set", "--shell"], ["gh", "alias", "list"], ["gh", "alias", "delete", "r"],
      ["gh", "config", "get", "pager"], ["gh", "config", "set", "git_protocol", R],
      ["gh", "extension", "list"], ["gh", "extension", "install", "owner/gh-x"], ["gh", "extension", "exec"],
      ["gh", "--version"], ["gh", "issue", "view", "1", "--json", "title"],
      ["rg", "--pre-glob", "*.gz", "foo"], ["rg", "-n", R, "docs"], ["rg", "--pre"],
      ["ag", R], ["sort", "-k", "2", "x"], ["sort", "-t", "-", "x"], ["echo", "-P", R], ["grep", "--pager", R],
    ]) {
      expect(argCommands(safe), safe.join(" ")).toEqual([]);
      expect(runnerCommands(safe), safe.join(" ")).toEqual([]);
    }
    // a harmless pager is still handed back -- the guards find nothing in it
    expect(argCommands(["man", "-P", "less", "git"])).toEqual(["less"]);
  });

  // #317: `gh repo clone` plants a tree where it's told, like git clone
  // does, yet gh's words were all data. The clone is handed back as the
  // `git clone` line it runs, so the harness guard judges its folder the
  // way it judges git's -- and gh stays on ARG_SAFE for everything else.
  it("hands back the git clone a gh repo clone, fork --clone or create --clone runs", () => {
    const rows: Array<[words: string[], inner: string]> = [
      [["gh", "repo", "clone", "o/r", ".claude/skills/x"], "git clone o/r .claude/skills/x"],
      [["gh", "repo", "clone", "o/r"], "git clone o/r"], // lands in r, here
      [["gh", "repo", "clone", "-u", "up", "o/r", "x", "--", "--depth", "1"], "git clone --depth 1 o/r x"],
      [["gh", "repo", "fork", "o/skill", "--clone"], "git clone o/skill"],
      [["gh", "repo", "fork", "--clone", "o/skill", "--fork-name", "mine"], "git clone o/skill mine"],
      [["gh", "repo", "create", "o/x", "--clone", "--public"], "git clone o/x"],
    ];
    for (const [words, inner] of rows) {
      expect(argCommands(words), words.join(" ")).toEqual([inner]);
      expect(runnerCommands(words), words.join(" ")).toEqual([inner]);
    }
    for (const safe of [
      ["gh", "repo", "fork", "o/skill"], ["gh", "repo", "fork", "o/skill", "--clone=false"],
      ["gh", "repo", "create", "o/x", "--public"], ["gh", "repo", "view", "o/r"], ["gh", "repo", "clone"],
      ["gh", "pr", "create", "--body", "git clone x .claude/skills/x"],
    ]) {
      expect(argCommands(safe), safe.join(" ")).toEqual([]);
    }
    expect(ARG_SAFE.has("gh")).toBe(true);
  });

  it("a pager variable's value is a command line, set on a command, alone, or exported", () => {
    for (const name of ["PAGER", "MANPAGER", "GIT_PAGER", "GH_PAGER", "ACK_PAGER"]) {
      expect(pagerCommands([`${name}=${R}`], ["man", "ls"]), name).toEqual([R]);
      expect(pagerCommands([`${name}=${R}`], []), name).toEqual([R]);
      expect(pagerCommands([], ["export", `${name}=${R}`]), name).toEqual([R]);
    }
    expect(pagerCommands(["PAGER=cat"], ["git", "log"])).toEqual(["cat"]);
    expect(pagerCommands(["FOO=1", "PAGER="], ["man", "ls"])).toEqual([]);
    expect(pagerCommands(["GIT_DIR=/x", "TERM=xterm"], ["git", "log"])).toEqual([]);
    expect(pagerCommands([], ["echo", "PAGER=x"])).toEqual([]);
    expect(pagerCommands(undefined, undefined)).toEqual([]);
  });

  it("the variables git runs as a program are rows of the same table, and less's filter loses its pipe mark (#586)", () => {
    for (const name of ["GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "VISUAL", "EDITOR", "GIT_EXTERNAL_DIFF", "GIT_SSH_COMMAND",
      "GIT_SSH", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_PROXY_COMMAND", "LESSCLOSE"]) {
      expect(pagerCommands([`${name}=${R}`], ["git", "commit"]), name).toEqual([R]);
      expect(pagerCommands([], ["export", `${name}=${R}`]), name).toEqual([R]);
    }
    for (const mark of ["|", "||", "|-", "||-", ""]) {
      expect(pagerCommands([`LESSOPEN=${mark}${R}`], ["less", "x"]), mark).toEqual([R]);
    }
    // an everyday value is handed back like any other: the guard judges it, and vim writes nothing
    expect(pagerCommands(["EDITOR=vim"], ["git", "commit"])).toEqual(["vim"]);
    expect(pagerCommands(["LESSOPEN=|"], ["less", "x"])).toEqual([]);
    expect(pagerCommands(["GIT_EDITORS=x", "MY_EDITOR=x"], ["git", "commit"])).toEqual([]);
  });
});

// #595: the table one over from PAGER_VARS. Some variables carry the path of
// a file a program writes (git's trace targets, a shell's history file), and
// a guard that reads only a command's words never sees that write.
describe("writtenPaths: the variables whose value is a file a program writes (#595)", () => {
  const at = (name: string, value: string | null) => ({ name, value });

  it("a tabled variable's value is handed back, set on a command, alone, declared, or through env's own words", () => {
    for (const name of ["GIT_TRACE", "GIT_TRACE_SETUP", "GIT_TRACE_PACKET", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF",
      "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_CONFIG_GLOBAL", "HISTFILE", "LESSHISTFILE", "SSLKEYLOGFILE", "TMPDIR",
      "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
      expect(writtenPaths([`${name}=/x/t.log`], ["git", "status"]), name).toEqual([at(name, "/x/t.log")]);
      expect(writtenPaths([`${name}=/x/t.log`], []), name).toEqual([at(name, "/x/t.log")]);
      for (const word of ["export", "declare", "typeset", "readonly", "local"]) {
        expect(writtenPaths([], [word, `${name}=/x/t.log`]), `${word} ${name}`).toEqual([at(name, "/x/t.log")]);
      }
      expect(isWrittenVar(name), name).toBe(true);
    }
    // unwrap hands env's NAME=value words back as assignments, so `env VAR=... cmd` is the first row
    const { assigns, words } = unwrap(["env", "GIT_TRACE=/x/t.log", "git", "status"]);
    expect(writtenPaths(assigns, words)).toEqual([at("GIT_TRACE", "/x/t.log")]);
  });

  it("git's trace variables are one family: the next GIT_TRACE_* is covered before git ships it", () => {
    expect(writtenPaths(["GIT_TRACE_SOMETHING_NEW=/x/t.log"], ["git", "status"])).toEqual([at("GIT_TRACE_SOMETHING_NEW", "/x/t.log")]);
    expect(writtenPaths(["GIT_TRACE2_SOMETHING=/x/t.log"], ["git", "status"])).toEqual([at("GIT_TRACE2_SOMETHING", "/x/t.log")]);
    // a name that only starts the same way is another variable
    expect(writtenPaths(["GIT_TRACEX=/x/t.log", "MY_GIT_TRACE=/x/t.log"], ["git", "status"])).toEqual([]);
  });

  it("a switch or a descriptor is no path: 0, 1, 2, true, a number, a socket, and less's `-`", () => {
    for (const v of ["0", "1", "2", "5", "true", "false", "TRUE", "yes", "off", "af_unix:/tmp/sock", "af_unix:stream:/tmp/s", ""]) {
      expect(writtenPaths([`GIT_TRACE=${v}`], ["git", "fetch"]), v).toEqual([]);
      expect(writtenPaths([`GIT_TRACE2_EVENT=${v}`], ["git", "fetch"]), v).toEqual([]);
    }
    expect(writtenPaths(["LESSHISTFILE=-"], ["less", "x"])).toEqual([]);
    // a shell has no such switch: HISTFILE=1 is a file named 1
    expect(writtenPaths(["HISTFILE=1"], ["bash", "-i"])).toEqual([at("HISTFILE", "1")]);
    expect(writtenPaths(["HISTFILE="], ["bash", "-i"])).toEqual([]);
  });

  it("a tabled name declared with no value is handed back with none, for the caller to look up", () => {
    expect(writtenPaths([], ["export", "GIT_TRACE"])).toEqual([at("GIT_TRACE", null)]);
    expect(writtenPaths([], ["declare", "-x", "HISTFILE"])).toEqual([at("HISTFILE", null)]);
    expect(writtenPaths([], ["export", "-n", "FOO"])).toEqual([]);
  });

  it("any other variable is not on the table, and a command's own words are never read as assignments", () => {
    expect(writtenPaths(["FOO=/x/t.log", "NODE_ENV=test", "GIT_PAGER=cat", "GIT_DIR=/x"], ["git", "status"])).toEqual([]);
    expect(writtenPaths([], ["echo", "GIT_TRACE=/x/t.log"])).toEqual([]);
    expect(writtenPaths(undefined, undefined)).toEqual([]);
    for (const name of ["FOO", "PATH", "GIT_PAGER", "GIT_CURL_VERBOSE", "BASH_XTRACEFD", "PS4", "PYTHONSTARTUP"]) {
      expect(isWrittenVar(name), name).toBe(false);
    }
  });

  it("setHere hands back every value a command sets for the names asked for, a switch and an empty one too (#596)", () => {
    const exec = (n: string) => n === "GIT_EXEC_PATH";
    expect(setHere(["GIT_EXEC_PATH=/x", "FOO=1"], ["git", "status"], exec)).toEqual([at("GIT_EXEC_PATH", "/x")]);
    expect(setHere(["GIT_EXEC_PATH="], ["git", "status"], exec)).toEqual([at("GIT_EXEC_PATH", "")]);
    expect(setHere([], ["export", "GIT_EXEC_PATH=/x"], exec)).toEqual([at("GIT_EXEC_PATH", "/x")]);
    expect(setHere([], ["export", "GIT_EXEC_PATH"], exec)).toEqual([at("GIT_EXEC_PATH", null)]);
    // a bare name among a command's own words is a word, never a declaration
    expect(setHere([], ["echo", "GIT_EXEC_PATH", "GIT_EXEC_PATH=/x"], exec)).toEqual([]);
    expect(setHere(["GIT_EXEC_PATH+=/x", "GIT_EXEC_PATH[0]=/x"], [], exec)).toEqual([]);
    expect(setHere(undefined, undefined, exec)).toEqual([]);
  });

  it("carriesCommand says which names the table beside this one reads as a command line", () => {
    for (const name of ["PAGER", "GIT_EDITOR", "GIT_SSH", "LESSOPEN"]) expect(carriesCommand(name), name).toBe(true);
    for (const name of ["GIT_TRACE", "HISTFILE", "FOO"]) expect(carriesCommand(name), name).toBe(false);
  });
});

describe("unwrap: more program runners (#311)", () => {
  const peeled = (line: string): string[][] =>
    (shellSegments(line) as Seg[]).map((s) => unwrap(s.words).words);

  it("each clean prefix runner peels to the command it runs, its harmless twin too", () => {
    for (const runner of ["strace -f", "strace -o /tmp/t.log", "ltrace -e malloc", "valgrind --leak-check=full",
      "firejail --private", "unshare -r", "nsenter -t 1 -m --", "pkexec --user root", "runuser -u me --"]) {
      expect(peeled(`${runner} git reset --hard`), runner).toEqual([["git", "reset", "--hard"]]);
      expect(peeled(`${runner} git status`), runner).toEqual([["git", "status"]]);
    }
  });

  it("runuser -c and sg -c hand a shell the command line, which both guards read", () => {
    expect(peeled("runuser -u me -c 'git reset --hard'")).toEqual([["sh", "-c", "git reset --hard"]]);
    expect(peeled("sg staff -c 'git reset --hard'")).toEqual([["sh", "-c", "git reset --hard"]]);
    expect(peeled("strace -o hooks/log ls")[0]).toEqual(["ls"]);
    expect(unwrap(["strace", "-o", "hooks/log", "ls"]).writes).toEqual(["hooks/log"]);
  });

  it("covers the clean runners #311 adds to the table", () => {
    for (const w of ["strace", "ltrace", "valgrind", "firejail", "unshare", "nsenter", "pkexec", "runuser", "sg"]) {
      expect(WRAPPERS.has(w), w).toBe(true);
    }
  });
});

describe("suCommandString (#258)", () => {
  it("finds su's command string wherever the -c sits, and skips value flags", () => {
    expect(suCommandString(["-c", "x"])).toBe("x");
    expect(suCommandString(["-", "root", "-c", "x"])).toBe("x");
    expect(suCommandString(["root", "-c", "x"])).toBe("x");
    expect(suCommandString(["-lc", "x"])).toBe("x");
    expect(suCommandString(["--command=x"])).toBe("x");
    expect(suCommandString(["--command", "x"])).toBe("x");
    expect(suCommandString(["-s", "/bin/sh", "-c", "x", "root"])).toBe("x");
    expect(suCommandString(["-s", "-c"])).toBeNull(); // -s took "-c" as the shell
    expect(suCommandString(["-", "root"])).toBeNull();
  });
});

// #283: both guards read eval through this one function, so neither can
// drift to reading its words one at a time again.
describe("evalCommandString (#283)", () => {
  it("joins eval's words with one space, as the shell does before reading the result as a line; null with none", () => {
    expect(evalCommandString(["git reset", "--hard"])).toBe("git reset --hard");
    expect(evalCommandString(["echo", "git", "reset", "--hard"])).toBe("echo git reset --hard");
    expect(evalCommandString(["rm 'a b'"])).toBe("rm 'a b'"); // inner quoting survives for the re-read
    expect(evalCommandString([])).toBeNull();
    expect(evalCommandString([""])).toBeNull();
    expect(evalCommandString(["  "])).toBeNull();
  });
});

describe("a redirect target keeps the end of a name its quoting closes (#494)", () => {
  it("braces the name, so no guard reads past the closing quote", async () => {
    const { shellSegments } = await import("../../hooks/scripts/shell-words.mjs");
    const read = (c: string) => shellSegments(c, { redirects: true })[0].redirects[0];
    expect(read('echo x > "$H"oks/y')).toBe("${H}oks/y");
    expect(read('echo x > "$H"/y')).toBe("$H/y");
    expect(read("echo x > $H/y")).toBe("$H/y");
    expect(read('echo x > "${H}"oks/y')).toBe("${H}oks/y");
    expect(read("echo x > '$H'oks/y")).toBe("$Hoks/y");
  });
});

// #522: every PreToolUse guard reads through here, and a line that runs one
// past its hook timeout may pass unjudged (a dated claim in the phase's context,
// read 2026-11-06 from the Claude Code hooks reference). So the reading stays
// linear, one budget lives here, and past it a line is marked, never read on.
describe("the reader's one budget and its linear cost (#522)", () => {
  const FULL = { subshells: true, comments: true, substitutions: true, heredocs: true, redirects: true,
    continuation: true, posixEscapes: true, anyWhitespace: true };
  const budgeted = () => ({ ...FULL, budget: readBudget() });

  it("the three limits live here, the values the write guard held", () => {
    expect([MAX_NEST, MAX_READ, MAX_SEGMENTS]).toEqual([8, 1_000_000, 4096]);
  });

  it("a line past the character budget is marked and not read on; one inside it is read whole", () => {
    const read = budgeted();
    const under = shellSegments(`echo ${"a".repeat(MAX_READ - 100)}`, read);
    expect(tooDeep(under)).toBe(false);
    expect(overBudget(read.budget)).toBe(false);
    const over = budgeted();
    expect(tooDeep(shellSegments(`echo ${"a".repeat(MAX_READ + 1)}`, over))).toBe(true);
    expect(overBudget(over.budget)).toBe(true);
    // the budget is the call's, so a second line after it is not read at all
    expect(tooDeep(shellSegments("echo hi", over))).toBe(true);
  });

  it("a line past the segment budget is marked; the count is across every read of the call", () => {
    const line = Array(MAX_SEGMENTS + 1).fill("true").join(";");
    expect(tooDeep(shellSegments(line, budgeted()))).toBe(true);
    const half = Array(MAX_SEGMENTS / 2 + 1).fill("true").join(";");
    const read = budgeted();
    expect(tooDeep(shellSegments(half, read))).toBe(false);
    expect(tooDeep(shellSegments(half, read))).toBe(true);
  });

  it("a heredoc's body is data and never counts; a body fed back as a line does", () => {
    const body = "plain words of no consequence\n".repeat(50_000);
    const read = budgeted();
    const segs = shellSegments(`cat > out.txt <<'EOF'\n${body}EOF\necho done`, read);
    expect(body.length).toBeGreaterThan(MAX_READ);
    expect(tooDeep(segs)).toBe(false);
    expect(segs.at(-1).words).toEqual(["echo", "done"]);
    expect(read.budget.chars).toBeLessThan(100);
    expect(tooDeep(shellSegments(body, read))).toBe(true);
  });

  it("past the most text a line can hold, a heredoc's body counts after all", () => {
    const read = budgeted();
    expect(tooDeep(shellSegments(`cat <<'EOF'\n${"x\n".repeat(9_000_000)}EOF`, read))).toBe(true);
    expect(overBudget(read.budget)).toBe(true);
  });

  it("a read without a budget is what it always was, however long", () => {
    expect(tooDeep(shellSegments(`echo ${"a".repeat(MAX_READ + 1)}`, FULL))).toBe(false);
  });

  it("the clock counts once a line has done real work, never on a short one, so a loaded machine can't refuse an `ls`", () => {
    const short = budgeted();
    short.budget.deadline = 0;
    expect(tooDeep(shellSegments("ls -la", short))).toBe(false);
    expect(overBudget(short.budget)).toBe(false);
    const long = budgeted();
    long.budget.deadline = 0;
    expect(tooDeep(shellSegments(`echo ${"a ".repeat(50_000)}`, long))).toBe(true);
    expect(overBudget(long.budget)).toBe(true);
    expect(tooDeep(shellSegments("echo next", long))).toBe(true);
  });

  /** Everything a guard does per segment, without the guard. */
  function walk(line: string) {
    const opts = { read: FULL };
    const segs = shellSegments(line, FULL);
    let vars = seedVars(segs, new Map(), opts);
    let words = 0;
    for (const seg of segs) {
      for (const { words: spelled } of spellWords(seg, vars, opts)) {
        const { words: w, assigns } = unwrap(spelled, FULL);
        words += w.length;
        assignVars(assigns, vars, opts);
        for (const r of runnerCommands(w)) words += r.length > 0 ? 1 : 0;
      }
      for (const r of seg.redirects) words += expandAssigned(r, vars).raws.length;
      vars = lineVars(seg, vars, opts);
    }
    return words;
  }

  /** How many map entries reading a line copies, counted through the global the reader reaches for. */
  function mapEntriesCopied(run: () => void): number {
    const Real = globalThis.Map;
    let copied = 0;
    class Counting<K, V> extends Real<K, V> {
      constructor(from?: Iterable<readonly [K, V]> | null) {
        super(from as Iterable<readonly [K, V]>);
        if (from) copied += this.size;
      }
    }
    globalThis.Map = Counting as MapConstructor;
    try { run(); } finally { globalThis.Map = Real; }
    return copied;
  }

  it("reading assignments copies no map per assignment: the count stays linear, on an injected counter and no stopwatch", () => {
    const assigns = (n: number) => Array.from({ length: n }, (_, k) => `A${k}=1`).join("; ");
    const prefixes = (n: number) => `${assigns(n)}; ${Array.from({ length: n }, (_, k) => `P${k}=1 true`).join("; ")}`;
    const exports = (n: number) => Array.from({ length: n }, (_, k) => `export A${k}=1`).join("; ");
    for (const [shape, line] of [["bare", assigns], ["prefix", prefixes], ["export", exports]] as const) {
      const copied = mapEntriesCopied(() => walk(line(4000)));
      expect(copied, shape).toBeLessThan(4000);
    }
  });

  it("the counter can fail: a copy per assignment reads as millions", () => {
    const copied = mapEntriesCopied(() => {
      let vars = new Map<string, string[]>();
      for (let k = 0; k < 2000; k++) { vars = new Map(vars); vars.set(`A${k}`, ["1"]); }
    });
    expect(copied).toBeGreaterThan(1_000_000);
  });

  /** The best of three, in ms, so a load spike in one run is not read as a shape. */
  const best = (run: () => void): number => {
    let out = Infinity;
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      run();
      out = Math.min(out, performance.now() - t0);
    }
    return out;
  };

  // Each is a line an attacker can write in under the budget, and each was quadratic or worse.
  const SHAPES: ReadonlyArray<readonly [string, (n: number) => string]> = [
    ["assignments on a line of their own", (n) => Array.from({ length: n }, (_, k) => `A${k}=1`).join("; ")],
    ["prefix assignments on one command", (n) => `${Array.from({ length: n }, (_, k) => `A${k}=1`).join(" ")} true`],
    ["export of many names", (n) => `export ${Array.from({ length: n }, (_, k) => `A${k}=1`).join(" ")}`],
    ["wrappers in a row", (n) => `${"nice ".repeat(n)}true`],
    ["time in a row", (n) => `${"time ".repeat(n)}true`],
    ["an unknown program's bare words", (n) => `foo ${Array.from({ length: n }, (_, k) => `w${k}`).join(" ")}`],
    ["quoted arguments, each distinct", (n) => `foo ${Array.from({ length: n }, (_, k) => `'a ${k}'`).join(" ")}`],
    ["one word of quoted expansions", (n) => `echo ${'"$a"'.repeat(n)}`],
    ["one word of empty quotes and names", (n) => `echo ${"''$b".repeat(n)}`],
    ["a redirect target of quoted names", (n) => `echo x > ${'"$H"x'.repeat(n)}`],
    ["nested braces", (n) => `echo ${"{".repeat(n)}a${"}".repeat(n)}`],
    ["brace lists in one word", (n) => `echo ${"{a,}".repeat(n)}`],
    ["ansi quotes", (n) => `echo ${"$'\\x41'".repeat(n)}`],
  ];

  for (const [shape, line] of SHAPES) {
    it(`${shape}: eight times the line costs well under sixty-four times the read, by ratio`, () => {
      const small = line(4000);
      const large = line(32000);
      walk(small); // warmed, so the first run's compile isn't the small size's cost
      const ratio = best(() => walk(large)) / Math.max(best(() => walk(small)), 1);
      expect(ratio, `${shape}: ${ratio.toFixed(1)}x`).toBeLessThan(28);
    }, 60_000);
  }

  it("the ratio can fail: a quadratic loop over the same sizes reads past the bar", () => {
    const quad = (n: number) => { let s = 0; for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) s += a ^ b; return s; };
    const ratio = best(() => quad(32000)) / Math.max(best(() => quad(4000)), 1);
    expect(ratio).toBeGreaterThan(28);
  }, 60_000);

  it("a substitution nested past the stack reads as too deep rather than throwing", () => {
    const segs = shellSegments(`echo ${'"$('.repeat(40_000)}`, FULL);
    expect(tooDeep(segs)).toBe(true);
    expect(() => shellSegments(`echo ${"$(".repeat(200_000)}`, FULL)).not.toThrow();
  });

  it("a default nested past the reader's depth is wild and lost rather than a stack overflow", () => {
    const word = `${"${X:-".repeat(60_000)}y${"}".repeat(60_000)}`;
    const [seg] = shellSegments(`echo ${word}`, FULL);
    const [reading] = spellWords(seg, new Map(), { read: FULL });
    expect(reading.wild.size).toBeGreaterThan(0);
    expect(expandAssigned(word, new Map()).lost).toBe(true);
    // a default a few levels in is still a value
    expect(expandAssigned("${X:-${Y:-hooks}}", new Map()).raws).toContain("hooks");
  });

  it("a value that doubles per assignment stops growing: past the longest carried it is unreadable, never a longer string", () => {
    const line = `A0=x; ${Array.from({ length: 40 }, (_, i) => `A${i + 1}=$A${i}$A${i}`).join("; ")}; echo $A40`;
    const segs = shellSegments(line, FULL);
    let vars = seedVars(segs, new Map(), { read: FULL });
    for (const seg of segs) vars = lineVars(seg, vars, { read: FULL });
    const held = vars.get("A40");
    expect(Array.isArray(held)).toBe(false);
    const [reading] = spellWords(segs.at(-1), vars, { read: FULL });
    expect(reading.wild.size).toBe(1);
    // small ones are still spelled
    expect(vars.get("A3")).toEqual(["xxxxxxxx"]);
  });

  it("assignVars and lineVars never touch the map they were handed, and a child hides what it deletes", () => {
    const start = new Map([["A", ["1"]]]);
    const child = assignVars(["B=2"], start, {});
    expect(child.get("A")).toEqual(["1"]);
    expect(child.get("B")).toEqual(["2"]);
    expect(start.has("B")).toBe(false);
    const after = lineVars(shellSegments("C=3", FULL)[0], start, { read: FULL });
    expect(after.get("C")).toEqual(["3"]);
    expect(start.has("C")).toBe(false);
    // no assignment on a command: nothing to scope, so nothing is built
    expect(assignVars([], start, {})).toBe(start);
  });
});

// #523: the reader took anything after `>&` for a descriptor, but bash and zsh
// write a word that is no number or `-` as a file.
describe("`>&` is a descriptor only for a number or `-`; anything else is a redirect target (#523)", () => {
  const READ = { redirects: true };
  const redirects = (line: string) => shellSegments(line, READ)[0].redirects;

  it("a word that is no number or `-` is a file, in every spelling", () => {
    for (const line of ["echo x >& f", "echo x >&f", 'echo x >&"f"', "echo x >>& f", "echo x >&! f", "echo x >&| f",
      "echo x >! f", "echo x >>! f", "echo x >>| f", "echo x 1>&f", "echo x &>f", "echo x &>>f"]) {
      expect(redirects(line), line).toEqual(["f"]);
      expect(shellSegments(line, READ)[0].words, line).toEqual(["echo", "x"]);
    }
  });

  it("twins: a number or `-` is a descriptor and no file, spaced, quoted or moved", () => {
    for (const line of ["echo x >&2", "echo x >& 2", "echo x 2>&1", "echo x >&-", "echo x 2>&-", 'echo x >&"2"', "echo x >&3-", "echo x 2>&1 >&2"]) {
      expect(redirects(line), line).toEqual([]);
      expect(shellSegments(line, READ)[0].words, line).toEqual(["echo", "x"]);
    }
  });

  it("a descriptor beside a file keeps the file", () => {
    expect(redirects("echo x >&2 > f 2>&1")).toEqual(["f"]);
    expect(redirects("echo x >& f >&2")).toEqual(["f"]);
  });
});

/**
 * Each guard's read options, as its READ holds them (no budget): the tables
 * below hold the reader against real bash under every one of them.
 */
const GUARD_READS: Record<string, Record<string, boolean>> = {
  // redirects since #591: the run guard reads them through the reader now, as the other two do
  run: { redirects: true, subshells: true, comments: true, substitutions: true, heredocs: true, continuation: true, posixEscapes: true, anyWhitespace: true },
  // anyWhitespace since #533: the three guards break a word at the same characters, and read it whole as well
  harness: { redirects: true, subshells: true, substitutions: true, comments: true, continuation: true, posixEscapes: true, anyWhitespace: true },
  write: { redirects: true, subshells: true, substitutions: true, heredocs: true, comments: true, continuation: true, posixEscapes: true, anyWhitespace: true },
};

/**
 * #527: the reader walks a `${...}` the way bash does, or whatever follows it on
 * the line reads as text and runs unjudged. Every spelling below goes through
 * every context below, and real bash decides: a tail bash ran is a tail the reader
 * has to hand a guard, under each guard's read options, and a tail bash kept in
 * quotes is one it must not. A line bash won't parse runs nothing, so it holds the
 * reader to nothing. Empty is a failure: the table has to reach bash and find tails.
 */
describe("a quote or brace in a ${...} is read as real bash reads it (#527)", () => {
  const READS = GUARD_READS;
  const SPELLINGS = [
    // the issue's, and the plain controls
    "${X:-'}'}", "${X:-'{}'}", '${X:-"}"}', "${X:-\\}}", "${X}", "${X:-}", "${X:-x}", "${#X}",
    // nested defaults, each level with its own quoting
    "${X:-${Y:-'}'}}", '${X:-${Y:-"}"}}', "${X:-\"${Y:-'}'}\"}", '${X:-"${Y:-"}"}"}', "${X:-${Y:-${Z:-'}'}}}", "${X:-${Y:-\\}}}",
    // ANSI-C and locale quoting in a default
    "${X:-$'}'}", "${X:-$'\\'}'}", '${X:-$"}"}',
    // a substitution in a default holds its own brace
    "${X:-$(echo })}", "${X:-$(echo '}')}", "${X:-`echo }`}", '${X:-$(echo "}")}', "${X:-$((1+1))}",
    // the other operators
    "${X-'}'}", "${X:='}'}", "${X:+'}'}", '${X+"}"}', "${X:?'}'}", "${X#'}'}", '${X%"}"}', "${X##\\}}", "${X/'}'/y}", "${X/a/'}'}",
    // one kind of quote holding the other, an escaped quote, and runs of them
    "${X:-'\"'}", '${X:-"\'"}', "${X:-\\'}", '${X:-\\"}', "${X:-'\\'}", '${X:-"\\""}', '${X:-"\\}"}', "${X:-'a'b'}'}", "${X:-a'}'b\"}\"c\\}d}",
    // what breaks a line elsewhere, held by the default
    "${X:-;}", "${X:-';'}", "${X:-'; echo MID; '}", '${X:-"; echo MID; "}', "${X:-)}", "${X:-(}", "${X:-')'}", "${X:-#}", "${X:-&}",
  ];
  const CONTEXTS: Array<(e: string) => string> = [
    (e) => `echo A ${e} B; echo TAIL`,
    (e) => `echo A "${e}" B; echo TAIL`,
    (e) => `echo A "p${e}s" B; echo TAIL`,
    (e) => `BODY=${e}; echo TAIL`,
    (e) => `BODY="${e}"; echo TAIL`,
    (e) => `echo $(echo ${e}); echo TAIL`,
    (e) => `echo "$(echo ${e})"; echo TAIL`,
    (e) => `echo "$(echo "${e}")"; echo TAIL`,
    (e) => `${e} && echo TAIL`,
    (e) => `echo ${e}\necho TAIL`,
  ];
  const sees = (segs: Seg[], name: string) => segs.some((s) => s.words.join(" ") === `echo ${name}`);
  const cwd = mkdtempSync(join(tmpdir(), "cairn-527-"));
  const shell = (exe: string, line: string) => {
    const r = spawnSync(exe, ["-c", line], { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
    const out = (r.stdout ?? "").split("\n");
    return { status: r.status, tail: out.includes("TAIL"), mid: out.includes("MID") };
  };
  // the other shells a line can land in: macOS's old bash, a POSIX sh, and zsh, where each is installed
  const OTHERS = ["/bin/bash", "/bin/dash", "/bin/sh", "/bin/zsh"].filter((p) => existsSync(p));

  it("every spelling in every context: the reader's commands are the ones bash ran", () => {
    const wrong: string[] = [];
    let ran = 0;
    for (const spelling of SPELLINGS) {
      for (const context of CONTEXTS) {
        const line = context(spelling);
        const b = shell("bash", line);
        if (b.tail) ran++;
        for (const [name, read] of Object.entries(READS)) {
          const segs = shellSegments(line, read) as Seg[];
          if (b.tail && !sees(segs, "TAIL")) wrong.push(`${name}: bash ran the tail, the reader missed it: ${line}`);
          if (b.status === 0 && !b.tail && sees(segs, "TAIL")) wrong.push(`${name}: bash kept the tail in quotes, the reader split it: ${line}`);
          if (b.status === 0 && b.mid !== sees(segs, "MID")) wrong.push(`${name}: bash ${b.mid ? "ran" : "kept"} the middle, the reader did not: ${line}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    // a table that stopped reaching bash would pass above forever
    expect(ran).toBeGreaterThan(SPELLINGS.length * 4);
  }, 120_000);

  // Where shells part: bash pairs a `'` in a double-quoted ${...}, a POSIX sh and zsh don't, so
  // the same line runs a different tail in each. The reader reads such a line both ways.
  const PARTED = [
    `echo "\${X:-'}"; echo TAIL; echo "'}"`,
    `echo "\${X:-'}" ; echo MID ; echo "'}" ; echo TAIL`,
    `echo "a\${X:-b'}c"; echo TAIL; echo "d'e}f"`,
    `echo "\${X:-\${Y:-'}}"; echo TAIL; echo "'}}"`,
    `echo "$(echo "\${X:-'}"; echo TAIL; echo "'}")"`,
    `BODY="\${X:-'}"; echo TAIL; BODY="'}"`,
    `echo "\${X:-it's}"; echo TAIL`,
  ];

  it("a line shells part over: whatever bash or any installed shell runs, the reader hands a guard", () => {
    const wrong: string[] = [];
    const ranBy = new Set<string>();
    for (const line of PARTED) {
      for (const exe of ["bash", ...OTHERS]) {
        const b = shell(exe, line);
        if (b.tail) ranBy.add(exe);
        for (const [name, read] of Object.entries(READS)) {
          const segs = shellSegments(line, read) as Seg[];
          if (b.tail && !sees(segs, "TAIL")) wrong.push(`${name}: ${exe} ran the tail, the reader missed it: ${line}`);
          if (b.mid && !sees(segs, "MID")) wrong.push(`${name}: ${exe} ran the middle, the reader missed it: ${line}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    // the point of the table: on a machine with a POSIX sh or zsh, some shell really did run a tail
    if (OTHERS.some((p) => p.endsWith("dash") || p.endsWith("zsh"))) expect(ranBy.size).toBeGreaterThan(0);
  }, 60_000);

  it("twins: one reading only, for a line every shell reads alike", () => {
    for (const line of [`echo "\${X:-'a'}"; echo TAIL`, `echo "\${X:-a}"; echo TAIL`, `echo "\${X}" 'it''s'; echo TAIL`]) {
      const tails = (shellSegments(line, READS.run) as Seg[]).filter((s) => s.words.join(" ") === "echo TAIL");
      expect(tails.length, line).toBe(1);
    }
  });

  it("a tail or a middle any installed shell runs, the reader hands a guard", () => {
    const wrong: string[] = [];
    let ran = 0;
    for (const exe of OTHERS) {
      for (const spelling of SPELLINGS) {
        for (const context of CONTEXTS) {
          const line = context(spelling);
          const b = shell(exe, line);
          if (b.tail) ran++;
          const segs = shellSegments(line, READS.run) as Seg[];
          if (b.tail && !sees(segs, "TAIL")) wrong.push(`${exe} ran the tail, the reader missed it: ${line}`);
          if (b.mid && !sees(segs, "MID")) wrong.push(`${exe} ran the middle, the reader missed it: ${line}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    if (OTHERS.length) expect(ran).toBeGreaterThan(SPELLINGS.length);
  }, 240_000);
});

/**
 * #529: a line wrapped with a trailing backslash is one line to bash, so the reader
 * joins it the way bash does, under every guard's read options, or the target after
 * the wrap is never judged. A probe program `p` prints the words bash really handed
 * it, and the reader's words for each `p` must be those. Empty is a failure: the
 * table has to reach bash and find calls.
 */
describe("a line continued with a backslash is read as real bash reads it (#529)", () => {
  const LINES = [
    // the issue's: a wrapped operand, a wrapped word, a wrapped config line
    "p cp evil.sh \\\n  .git/hooks/pre-commit", "p rm -rf \\\n  hooks", "p git config \\\n core.hooksPath /tmp/h",
    "p cairn-setup claude \\\n --git-hooks", "p hoo\\\nks/hooks.json", "p a\\\n\\\nb", "p \\\n",
    // inside quotes: double quotes join, single quotes keep it, an escaped backslash is no wrap
    'p "hoo\\\nks"', "p 'hoo\\\nks'", 'p "a\\\\\\\nb"', 'p "a\\\n"b', "p a\\\\\nb", "p $'a\\\nb'",
    // a comment ends at its newline, wrapped or not
    "p a #c \\\np after", "p a \\\n#c\np b",
    // an operator wrapped in two
    "p b &\\\n& p c", "false |\\\n| p c", "p b ;\\\n p c", "p b \\\n; p c",
    // a heredoc: an unquoted body's wrapped line can be its end, a quoted body's never is
    "cat <<EOF\nbody\nE\\\nOF\np ESCAPED\nEOF", "cat <<'EOF'\nE\\\nOF\np HIDDEN\nEOF\np AFTER",
    "cat <<EOF\nE\\\nO\\\nF\np ESCAPED\nEOF", "cat <<EOF\nE\\\\\nOF\np KEPT\nEOF\np AFTER",
    // a here-string, a heredoc and its delimiter wrapped in two
    "cat <\\\n<< hs\np AFTER", "cat <<\\\n< hs\np AFTER", "cat <\\\n<EOF\np HIDDEN\nEOF\np AFTER", "cat <<\\\nEOF\np HIDDEN\nEOF\np AFTER",
  ];
  const cwd = mkdtempSync(join(tmpdir(), "cairn-529-"));
  const bin = mkdtempSync(join(tmpdir(), "cairn-529-bin-"));
  writeFileSync(join(bin, "p"), "#!/bin/sh\nprintf 'P'\nfor a in \"$@\"; do printf '\\037%s' \"$a\"; done\nprintf '\\036'\n");
  chmodSync(join(bin, "p"), 0o755);
  // each `p` bash ran, as the words it was handed
  const ran = (line: string, at = cwd): string[][] => {
    const r = spawnSync("bash", ["-c", line], { cwd: at, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH ?? ""}` } });
    return [...(r.stdout ?? "").matchAll(/P((?:\x1f[^\x1e\x1f]*)*)\x1e/g)].map((m) => m[1].split("\x1f").slice(1));
  };
  const read = (line: string, opts: Record<string, boolean>): string[][] =>
    (shellSegments(line, opts) as Seg[]).filter((s) => s.words[0] === "p").map((s) => s.words.slice(1));

  it("every line: the reader's words for each p are the words bash handed it", () => {
    const wrong: string[] = [];
    let calls = 0;
    for (const line of LINES) {
      const b = ran(line);
      calls += b.length;
      for (const [name, opts] of Object.entries(GUARD_READS)) {
        const r = read(line, opts);
        if (JSON.stringify(r) !== JSON.stringify(b)) wrong.push(`${name}: ${JSON.stringify(line)} bash ${JSON.stringify(b)} reader ${JSON.stringify(r)}`);
      }
    }
    expect(wrong).toEqual([]);
    // a table that stopped reaching bash would pass above forever
    expect(calls).toBeGreaterThan(LINES.length);
  }, 60_000);

  const TARGETS = ["p x > hoo\\\nks.json", "p x >\\\n out1", "p x >\\\n> out2", "p x &\\\n> out3", 'p x > "o\\\nut4"', "p x >\\\n| out5",
    "p x > out\\\n6 \\\n> out7"];

  it("every wrapped redirect: the reader's targets are the files bash wrote", () => {
    const wrong: string[] = [];
    let files = 0;
    for (const line of TARGETS) {
      const at = mkdtempSync(join(tmpdir(), "cairn-529-to-"));
      ran(line, at);
      const wrote = readdirSync(at).sort();
      files += wrote.length;
      for (const name of ["harness", "write"]) {
        const segs = shellSegments(line, GUARD_READS[name]) as Seg[];
        const targets = [...new Set(segs.flatMap((s) => s.redirects))].sort();
        if (JSON.stringify(targets) !== JSON.stringify(wrote)) wrong.push(`${name}: ${JSON.stringify(line)} bash wrote ${wrote} reader ${targets}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(files).toBeGreaterThanOrEqual(TARGETS.length);
  });
});

/**
 * #530: what a shell reads its commands from, and what the command piping into
 * it prints. printedText is held against real shells: whatever bash, sh or zsh
 * prints for a printer line is one of the texts the reader says it prints.
 */
describe("a shell's stdin, and the text a pipe feeds it (#530)", () => {
  const READ = GUARD_READS.harness;

  it("scriptSource: stdin, a path naming it, `source` of one, a process substitution, else null", () => {
    expect(scriptSource("bash", [])).toBe("stdin");
    expect(scriptSource("sh", ["-s", "a"])).toBe("stdin");
    for (const p of ["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]) {
      expect(scriptSource("bash", [p])).toBe("stdin");
      expect(scriptSource("source", [p])).toBe("stdin");
      expect(scriptSource(".", [p])).toBe("stdin");
    }
    expect(scriptSource("/bin/bash", ["--", "/dev/stdin", "x"])).toBe("stdin");
    expect(scriptSource("bash", ["<(echo x)"])).toEqual({ body: "echo x" });
    expect(scriptSource("source", ["<(echo x)"])).toEqual({ body: "echo x" });
    // twins: a -c string, a script file, a file sourced, and no shell at all
    expect(scriptSource("bash", ["-c", "x"])).toBeNull();
    expect(scriptSource("bash", ["x.sh"])).toBeNull();
    expect(scriptSource("source", ["./env.sh"])).toBeNull();
    expect(scriptSource("cat", ["/dev/stdin"])).toBeNull();
    expect(shellReadsStdin(["/dev/stdin"])).toBe(true);
    expect(shellReadsStdin(["/dev/stdout"])).toBe(false);
  });

  it("a pipe after a group feeds the group: an empty segment stands for it, never its last command", () => {
    for (const line of ["(echo a; echo b) | sh", "(echo a) 2>&1 | sh", "(echo a) |& sh"]) {
      const segs = shellSegments(line, READ) as Array<Seg & { reserved: string[]; op: string }>;
      const sh = segs.findIndex((s) => s.words[0] === "sh");
      expect(segs[sh - 1].words, line).toEqual([]);
      expect(segs[sh - 1].reserved, line).toEqual([")"]);
    }
    // twins: a list after a group, and `||`, stand for nothing
    for (const line of ["(echo a) || sh", "(echo a); sh", "(echo a) && sh"]) {
      expect((shellSegments(line, READ) as Seg[]).map((s) => s.words), line).toEqual([["echo", "a"], ["sh"]]);
    }
  });

  it("stdinLines: its own text wins over any pipe; else what the guard read the pipe to hold", () => {
    const [own] = shellSegments("sh <<< 'ls'", READ) as Seg[];
    expect(stdinLines(own, null)).toEqual(["ls"]);
    const [bare] = shellSegments("sh", READ) as Seg[];
    expect(stdinLines(bare)).toEqual([]);
    expect(stdinLines(bare, null)).toBeNull();
    expect(stdinLines(bare, ["ls"])).toEqual(["ls"]);
  });

  const PRINTERS = [
    "echo git reset --hard", "echo 'git reset --hard'", "echo -n git reset", "echo -e 'git\\x20reset --hard'", "echo 'a\\tb'",
    "echo -E 'a\\nb'", "printf 'git reset --hard\\n'", "printf '%s\\n' 'git reset --hard'", "printf '%s %s\\n' a b c d e",
    "printf 'rm -rf %s\\n' hooks", "printf '%b\\n' 'a\\x41'", "printf '100%%\\n'", "printf -- '%s' x", "printf x",
  ];
  const segOf = (line: string) => (shellSegments(line, READ) as Seg[])[0];
  const run = (exe: string, line: string) => spawnSync(exe, ["-c", line], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });

  it("printedText: what a real shell printed is one of the texts the reader says it prints", () => {
    const wrong: string[] = [];
    let printed = 0;
    for (const exe of ["bash", ...["/bin/sh", "/bin/zsh", "/bin/dash"].filter((p) => existsSync(p))]) {
      for (const line of PRINTERS) {
        const r = run(exe, line);
        if (r.status !== 0) continue;
        printed++;
        const seg = segOf(line);
        const texts = (printedText(seg.words, seg) as string[] | null) ?? [];
        // echo ends its text with a newline unless -n says not to
        const said = texts.flatMap((t) => [t, `${t}\n`]);
        if (!said.includes(r.stdout)) wrong.push(`${exe}: ${line} printed ${JSON.stringify(r.stdout)}, reader ${JSON.stringify(texts)}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(printed).toBeGreaterThanOrEqual(PRINTERS.length);
  });

  it("printedText: what the guard can't spell is null, never a guess", () => {
    for (const line of ["printf '%d\\n' 3", "printf '%-5s' x", "printf \"$F\" x", "echo \"$X\"", "echo `id`", "curl -s x", "cat f.sh", "cat"]) {
      const seg = segOf(line);
      expect(printedText(seg.words, seg), line).toBeNull();
    }
    const [cat] = shellSegments("cat <<'EOF'\nls\nEOF", READ) as Seg[];
    expect(printedText(cat.words, cat)).toEqual(["ls\n"]);
    const [wild] = shellSegments("echo x", READ) as Seg[];
    expect(printedText(wild.words, wild, new Set(["x"]))).toBeNull();
  });
});

/**
 * #581, #582, #584 -- one root: the reader closed a `${`, a `$'` or a `$(` later
 * than bash does, and read every command after it as one harmless word. Each line
 * in the three tables below ends in a tail, `echo TAIL`, and real bash decides,
 * the way #527's table does: macOS's /bin/bash (3.2) where it is installed, and the
 * bash on PATH. A tail a bash ran is one the reader hands a guard as a command,
 * under each guard's read options ("read"), or the line is marked unread
 * ("unread", tooDeep), which every guard refuses. "missed" is the bypass.
 */
type Marked = Seg & { deep?: boolean; open?: string };
const BASH_ON_PATH = spawnSync("bash", ["-c", 'printf %s "$BASH"'], { encoding: "utf8" }).stdout ?? "";
const TAIL_BASHES = [...new Set(["/bin/bash", BASH_ON_PATH])].filter((exe) => exe !== "" && existsSync(exe));
const tailDir = mkdtempSync(join(tmpdir(), "cairn-581-"));
/** True when any installed bash ran the line's `echo TAIL`. */
const ranTail = (line: string): boolean => TAIL_BASHES.some((exe) => {
  const r = spawnSync(exe, ["-c", line], { cwd: tailDir, encoding: "utf8", input: "", env: { PATH: process.env.PATH ?? "" } });
  return (r.stdout ?? "").split("\n").includes("TAIL");
});
/** What each guard's read makes of the tail: read as a command, the line marked unread, or missed. */
const tailRead = (line: string): string[] => Object.values(GUARD_READS).map((read) => {
  const segs = shellSegments(line, read) as Marked[];
  if (tooDeep(segs)) return "unread";
  return segs.some((s) => s.words.join(" ") === "echo TAIL") ? "read" : "missed";
});
const ALL_READ = ["read", "read", "read"];
const ALL_MISSED = ["missed", "missed", "missed"];

describe("`$$` is one name, and its second `$` opens nothing (#581)", () => {
  // the issue's lines, then the siblings: a third and fourth `$`, a pipe, a process substitution, backticks
  const OPEN = [
    "echo $${a; echo TAIL", "X=$${; echo TAIL", "echo $${a\necho TAIL", "echo $${a && echo TAIL", "echo $(echo $${a); echo TAIL",
    "echo $$'\\'; echo TAIL #'",
    "echo $$$${a; echo TAIL", "echo a$${; echo TAIL", "echo $${a | echo TAIL", "echo <(echo $${a); echo TAIL", "echo `echo $${a`; echo TAIL",
  ];
  // refused before the fix, for a tail the guard read: the same tail has to be read still
  const CONTROLS = ["echo $$; echo TAIL", "echo $${a}; echo TAIL", "echo $$'a'; echo TAIL", 'echo "$$"; echo TAIL', "echo $$$; echo TAIL"];
  // a tail quotes really hold: bash prints it, and the reader may not call it a command or refuse the line
  const HELD = ["echo '$${a; echo TAIL'", 'echo "$${a}; echo TAIL"', "echo $$'; echo TAIL'"];

  it("the issue's lines and their siblings: bash runs the tail, and every guard's read holds it as a command", () => {
    for (const line of OPEN) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("controls: `$$` alone, a closed brace or quote after it, and `$$` in double quotes read as before", () => {
    for (const line of CONTROLS) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("twins: a tail inside quotes is text to bash and to the reader, and the line is not refused for it", () => {
    for (const line of HELD) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_MISSED);
    }
  });

  it("the words: `$$` stays in its word, and what follows it is read like any other text", () => {
    expect(words("echo $${a; x", GUARD_READS.run)).toEqual([["echo", "$${a"], ["x"]]);
    expect(words("echo $$'\\'; x #'", GUARD_READS.run)).toEqual([["echo", "$$\\"], ["x"]]);
    expect(words("echo $${a} $$ a$$b", GUARD_READS.harness)).toEqual([["echo", "$${a}", "$$", "a$$b"]]);
  });
});

describe("a `$'...'` inside a substitution keeps its escapes, and a heredoc in one keeps its body (#582)", () => {
  // the issue's lines, then the siblings: nested twice, text after the escaped quote, a process substitution
  const OPEN = [
    `echo "$(echo $'\\'')"; echo TAIL`, `X="$(printf $'\\'')"; echo TAIL`, `echo "$(echo $'\\'')" && echo TAIL`,
    `echo "$(echo "$(echo $'\\'')")"; echo TAIL`, `echo "$(echo $'a\\'b' c)"; echo TAIL`, `echo "$(echo $'\\'' $'\\'' $'\\'')"; echo TAIL`,
    `echo "$(echo $'\\'')$(echo x)"; echo TAIL`, `cat <(echo $'\\'') "$(echo $'\\'')"; echo TAIL`,
  ];
  // The sibling the issue did not name, and the everyday one: a quoted heredoc
  // inside "$(...)" whose body holds an apostrophe or a paren, the way a commit
  // message is passed. A bash that parses the body (4 and later) runs the tail;
  // 3.2 fails the line. The reader has to read the tail and never refuse the line.
  const HEREDOCS = [
    `echo "$(cat <<'EOF'\nDon't\nEOF\n)"; echo TAIL`, `echo "$(cat <<'EOF'\n(a\nEOF\n)"; echo TAIL`,
    `echo "$(cat <<EOF\nit's 1) one\nEOF\n)" && echo TAIL`, `X="$(cat <<-'EOF'\n\tcan't (stop\n\tEOF\n)"; echo TAIL`,
  ];
  // refused before the fix, for a tail the guard read
  const CONTROLS = [
    `echo "$(echo "'")"; echo TAIL`, `echo "$(echo $'a')"; echo TAIL`, `echo $(echo $'\\'') ; echo TAIL`, "echo `echo $'\\''` ; echo TAIL",
    `echo "$(echo $'\\\\')"; echo TAIL`,
  ];
  // a tail the quotes really hold
  const HELD = [`echo "$(echo '); echo TAIL')"`, `echo "$(echo $'\\'); echo TAIL')"`, `echo "$(echo $'a'); echo TAIL"`];

  it("the issue's lines and their siblings: bash runs the tail, and every guard's read holds it as a command", () => {
    for (const line of OPEN) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("hostile, and everyday: a heredoc in a quoted substitution holds an apostrophe or a paren, and the tail is still read", () => {
    let ran = 0;
    for (const line of HEREDOCS) {
      if (ranTail(line)) ran++;
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
    // only a bash that parses the body runs these; where one is installed, it has to have run them all
    const parses = TAIL_BASHES.some((exe) => Number(spawnSync(exe, ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" }).stdout) >= 4);
    expect(ran).toBe(parses ? HEREDOCS.length : 0);
  });

  it("controls: a plain quote, a `$'...'` with no escaped quote, the unquoted and backtick forms read as before", () => {
    for (const line of CONTROLS) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("twins: a tail inside the substitution's own quotes is text to bash and to the reader", () => {
    for (const line of HELD) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_MISSED);
    }
  });

  it("the words: the substitution ends where bash ends it, and its body is read as a line", () => {
    expect(words(`echo "$(echo $'\\'')"; x`, GUARD_READS.run)).toEqual([["echo", `$(echo $'\\'')`], ["x"], ["echo", "'"]]);
    // an old bash pairs the apostrophe off, so the line is read its way as well: more segments, these among them
    const doc = words(`echo "$(cat <<'EOF'\nDon't\nEOF\n)"; x`, GUARD_READS.run);
    expect(doc.slice(0, 2)).toEqual([["echo", `$(cat <<'EOF'\nDon't\nEOF\n)`], ["x"]]);
    expect(doc).toContainEqual(["cat"]);
  });
});

/** True where a bash 3 is installed: macOS's /bin/bash, which pairs a `$(...)` off without parsing it. */
const OLD_BASH = TAIL_BASHES.some((exe) => spawnSync(exe, ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" }).stdout.trim() === "3");

describe("a `$(` or a `${` closes where the bash that runs the line closes it (#584)", () => {
  // The issue's lines, then the siblings: the brace closed inside a comment, so
  // nothing is left open; a `${` on the line itself that an old bash closes before
  // the `$(` in it; the same in double quotes; a heredoc whose body holds the `)`.
  // bash 3.2 runs the tail of each; a bash that parses the body fails the line.
  const OPEN = [
    "echo $(${a)x; echo TAIL", "echo $(echo ${a)x; echo TAIL", "echo $(${*)x; echo TAIL", "echo >(${a)x; echo TAIL", "echo >(${*)esac; echo TAIL",
    "echo $(echo ${a:-); echo TAIL #})", "echo ${a:-$(echo }\necho TAIL #)}", 'echo "${a:-$(echo }"\necho TAIL #)}"', "echo ${a:-$(b}\necho TAIL",
    'echo "$(${a)x"; echo TAIL', "echo <(${a)x; echo TAIL", "echo `echo $(${a)x`; echo TAIL", "echo $(cat <<EOF\n)\necho TAIL\nEOF\n)",
  ];
  // read before the fix, and by every bash the same way
  const CONTROLS = ["echo $(${a})x; echo TAIL", "echo $(echo ${a:-b})x; echo TAIL", 'echo "$(echo "${a:-)}")"; echo TAIL', "echo >(${a})x; echo TAIL"];
  // a tail the quotes really hold
  const HELD = ["echo '$(${a)x; echo TAIL'", 'echo "$(echo "${a}; echo TAIL")"', "echo $(echo '${a)x; echo TAIL')"];

  it("the issue's lines and their siblings: a tail an old bash runs is read as a command, or the line is marked unread", () => {
    let ran = 0;
    for (const line of OPEN) {
      if (ranTail(line)) ran++;
      expect(tailRead(line), JSON.stringify(line)).not.toContain("missed");
    }
    // where a bash 3 is installed it ran every tail; elsewhere the table still holds the reader
    if (OLD_BASH) expect(ran).toBe(OPEN.length);
  });

  it("nothing left open: the tail after a brace closed in a comment is read as a command, never just refused", () => {
    expect(tailRead("echo $(echo ${a:-); echo TAIL #})")).toEqual(ALL_READ);
    expect(tailRead("echo $(cat <<EOF\n)\necho TAIL\nEOF\n)")).toEqual(ALL_READ);
  });

  it("controls: a closed brace in a substitution reads as before, and no line is refused for it", () => {
    for (const line of CONTROLS) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("twins: a tail inside quotes is text to bash and to the reader", () => {
    for (const line of HELD) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_MISSED);
    }
  });
});

/**
 * The backstop under #581, #582 and #584, so the next sibling fails closed: a
 * quote, brace or substitution the line never closes marks the line unread, and
 * its tail is never taken for one long word. bash runs nothing of a line it finds
 * open at its end, so the refusal costs no working command: asserted here against
 * every installed bash, form by form.
 */
describe("a line left open at its end is marked unread, and says what was open (#581, #582, #584)", () => {
  const LEFT_OPEN: Array<[string, string]> = [
    ["echo 'a; echo TAIL", "a single quote"], ['echo "a; echo TAIL', "a double quote"], ["echo $'a; echo TAIL", "a $'...' quote"],
    ["echo ${a; echo TAIL", "a ${"], ["echo $(a; echo TAIL", "a substitution"], ["echo <(a; echo TAIL", "a substitution"],
    ["echo `a; echo TAIL", "a backtick"], ['echo "$(a; echo TAIL', "a double quote"], ["echo ok\necho 'b; echo TAIL", "a single quote"],
  ];

  it("each form: no bash runs the tail, every guard's read marks the line, and the marker names what was open", () => {
    for (const [line, what] of LEFT_OPEN) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(tailRead(line), JSON.stringify(line)).toEqual(["unread", "unread", "unread"]);
      const budget = readBudget();
      const segs = shellSegments(line, { ...GUARD_READS.run, budget }) as Marked[];
      expect(segs.find((s) => s.deep)?.open, JSON.stringify(line)).toBe(what);
      expect(unreadWhy(budget), JSON.stringify(line)).toBe(`leaves ${what} unclosed at its end`);
    }
  });

  it("twins: a closed line, an apostrophe inside double quotes, and a heredoc that runs to the end are not marked", () => {
    for (const line of ["echo 'a'; echo TAIL", `echo "it's"; echo TAIL`, `grep "don't" f; echo TAIL`, "echo ${a:-'}'} $(echo ')') `echo x`; echo TAIL",
      "echo TAIL\ncat <<EOF\nit's (never closed", "echo \\'; echo TAIL", "echo a # it's a comment\necho TAIL"]) {
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
    }
  });

  it("a runner's guess is no line of its own: the same text read as a guess is not marked", () => {
    expect(tooDeep(shellSegments("don't stop", GUARD_READS.run))).toBe(true);
    expect(tooDeep(shellSegments("don't stop", { ...GUARD_READS.run, guess: true }))).toBe(false);
  });

  it("a line past the depth too is still refused for its depth", () => {
    const budget = readBudget();
    const line = "echo " + "$(a ".repeat(9) + "x";
    expect(tooDeep(shellSegments(line, { ...GUARD_READS.run, budget }))).toBe(true);
    expect(unreadWhy(budget)).toContain("nests commands deeper");
  });
});

/**
 * The finder's differential, bounded and seeded: lines built from the quoting
 * characters and from the shapes #581, #582 and #584 were made of, each with a
 * hard reset as a command of its own, run in every installed bash with a
 * stand-in `git` alone on PATH, in a temp folder. A reset a bash ran has to be a
 * command in every guard's read of that line, or the line has to be marked
 * unread. The seed and the count are fixed, so a run is the same lines every
 * time; no fragment here glues a redirect to the reset: that shape has seeded
 * lines of its own, in runguard-guards.test.ts "(#591)", since the run guard has
 * read redirects from #591 on. Red before the fix: six of this seed's lines were missed,
 * by every guard's read, under both bashes on the machine that wrote it.
 */
describe("seeded lines: a reset bash ran is a command the reader read, or a line it marked unread (#581, #582, #584)", () => {
  const SEED = 584;
  const COUNT = 600;
  const RESET = "git reset --hard";
  const TOKENS = ["'", '"', "\\", "$", "{", "}", "(", ")", "`", "#", ";", "&&", "||", "$$", "$[", "]", "!", "a", "E", "$(", "${", ":-", "=", "|",
    "<<<", "$'", " ", " ", "\n", "<<", "EOF", "\nEOF\n", "$((", "))", "<(",
    // the shapes the three issues were built from, so a bounded run reaches them
    "$${", "$$'", "\\'", "${a", "$(echo ", '"$(', ')"', " #", "it's", "<<'EOF'\n", "a)", "(b", "x"];

  it(`seed ${SEED}, ${COUNT} lines: none is missed, and bash ran the reset in enough of them to mean it`, () => {
    // mulberry32: the same lines on every machine
    let state = SEED;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const some = (most: number) => {
      let s = "";
      for (let k = 1 + Math.floor(rand() * most); k > 0; k--) s += TOKENS[Math.floor(rand() * TOKENS.length)];
      return s;
    };
    const FORMS = [
      () => `echo ${some(7)}; ${RESET}`, () => `echo ${some(6)}; ${RESET}; echo ${some(4)}`,
      () => `echo ${some(5)}\n${RESET}\n${some(3)}`, () => `echo ${some(5)} && ${RESET}`,
    ];
    const cwd = mkdtempSync(join(tmpdir(), "cairn-584-seeded-"));
    const bin = mkdtempSync(join(tmpdir(), "cairn-584-seeded-bin-"));
    writeFileSync(join(bin, "git"), '#!/bin/sh\necho "git $*" >> "$MARK"\n');
    chmodSync(join(bin, "git"), 0o755);
    const missed: string[] = [];
    let ran = 0;
    for (let n = 0; n < COUNT; n++) {
      const line = FORMS[Math.floor(rand() * FORMS.length)]();
      for (const [k, exe] of TAIL_BASHES.entries()) {
        const mark = join(bin, `ran.${n}.${k}`);
        spawnSync(exe, ["--norc", "--noprofile", "-c", line], {
          cwd, input: "", timeout: 2000, stdio: ["pipe", "ignore", "ignore"], env: { PATH: bin, HOME: cwd, MARK: mark },
        });
        if (!existsSync(mark) || !readFileSync(mark, "utf8").split("\n").includes(RESET)) continue;
        ran++;
        for (const [name, read] of Object.entries(GUARD_READS)) {
          const segs = shellSegments(line, read) as Marked[];
          if (!tooDeep(segs) && !segs.some((s) => s.words.join(" ") === RESET)) missed.push(`${name} (${exe}): ${JSON.stringify(line)}`);
        }
      }
    }
    expect(missed).toEqual([]);
    // a run that stopped reaching bash, or whose stand-in never ran, would pass above forever
    expect(ran).toBeGreaterThan(COUNT / 10);
  }, 60_000);
});

/**
 * #583: the reader kept a bare descriptor number in front of `<<<`, `<<` and `<&`
 * as a word of the command, where its `>` branch drops one. So `bash 0<<< '...'`
 * read as bash running a script named `0`, never as a shell reading stdin, and
 * the text it was fed went unread. Real bash decides here too: each line feeds a
 * shell `echo TAIL` on stdin, and a shell bash ran the tail in is one the reader
 * has to call a stdin reader (shellReadsStdin), under every guard's read.
 */
describe("a descriptor number before `<` is no word of the command (#583)", () => {
  type Fed = Seg & { herestrings?: string[]; inputs?: string[] };
  /** How each guard's read answers "does the shell on this line read stdin?" */
  const readsStdin = (line: string): boolean[] => Object.values(GUARD_READS).map((read) => {
    const seg = (shellSegments(line, read) as Fed[]).find((s) => SHELLS.has(commandName(s.words[0] ?? "")));
    return seg !== undefined && shellReadsStdin(seg.words.slice(1));
  });
  const YES = [true, true, true];
  const NO = [false, false, false];
  // the issue's forms, then the siblings: two digits, a tab-stripped heredoc, a bare `<&0`, a closed stdin, `-s`
  const FED = [
    "bash 0<<< 'echo TAIL'", "bash 0<<EOF\necho TAIL\nEOF", "echo echo TAIL | bash 0<&0", "bash <<< 'echo TAIL' 0<&0",
    "bash 00<<< 'echo TAIL'", "bash 0<<-EOF\n\techo TAIL\n\tEOF", "echo echo TAIL | bash <&0", "bash -s 0<<< 'echo TAIL'",
    "bash 0<&0 <<< 'echo TAIL'",
  ];
  // read before the fix
  const CONTROLS = ["bash <<< 'echo TAIL'", "echo echo TAIL | bash", "bash <<EOF\necho TAIL\nEOF"];
  // the number is a word here, and bash looks for a script named 0: no stdin reader, and no tail
  const WORDS = ["bash 0 <<< 'echo TAIL'", "bash '0'<<< 'echo TAIL'", "bash \\0<<< 'echo TAIL'"];

  it("the issue's forms and their siblings: bash runs what it is fed, and every guard's read calls the shell a stdin reader", () => {
    for (const line of FED) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(readsStdin(line), JSON.stringify(line)).toEqual(YES);
    }
    // a POSIX sh has no here-string everywhere, so this one is held to the reader alone
    expect(readsStdin("sh 0<<< 'echo TAIL'")).toEqual(YES);
  });

  it("controls: the bare forms read as before", () => {
    for (const line of CONTROLS) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(readsStdin(line), JSON.stringify(line)).toEqual(YES);
    }
  });

  it("twins: a number that is a word of its own, or quoted, is the script bash looks for, and stays a word", () => {
    for (const line of WORDS) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(readsStdin(line), JSON.stringify(line)).toEqual(NO);
    }
    expect(words("echo a0<<< x", GUARD_READS.run)).toEqual([["echo", "a0"]]);
    expect(words("echo 0", GUARD_READS.harness)).toEqual([["echo", "0"]]);
  });

  it("the words: the number is gone, the feed is kept, and a copied descriptor is neither a word nor a file", () => {
    for (const read of Object.values(GUARD_READS)) {
      const [here] = shellSegments("bash 0<<< 'x y'", read) as Fed[];
      expect(here.words).toEqual(["bash"]);
      expect(here.herestrings).toEqual(["x y"]);
      const [doc] = shellSegments("bash 0<<EOF\nx\nEOF", read) as Fed[];
      expect(doc.words).toEqual(["bash"]);
      expect(doc.heredocs.map((h) => h.body)).toEqual(["x\n"]);
      const [copy] = shellSegments("bash 0<&0 3<&- <&4-", read) as Fed[];
      expect(copy.words).toEqual(["bash"]);
      expect(copy.inputs).toEqual([]);
      expect(words("echo x | bash <&0", read)).toEqual([["echo", "x"], ["bash"]]);
    }
    // with redirects read, a file after the number is still the input it was
    const [file] = shellSegments("bash 0<f", GUARD_READS.harness) as Fed[];
    expect(file.words).toEqual(["bash"]);
    expect(file.inputs).toEqual(["f"]);
  });
});

/**
 * #593: what a shell reads as its script is read or refused, by every way the
 * line can feed it. The reader saw a heredoc, a here-string and a pipe; a script
 * that arrived through a process substitution on stdin (`bash < <(echo ...)`),
 * through a descriptor the line opened earlier (`exec 3<<< '...'; bash <&3`),
 * through a path that names one (`bash /dev/fd/3`) or through the redirect of a
 * group around the shell (`{ bash; } <<< '...'`) was never handed to a guard.
 * Real bash decides here too: each line feeds a shell `echo TAIL`, and a tail a
 * bash ran is one `judged` has to hold, or the line has to come back unread.
 *
 * `judged` is the least a guard does with the reader: every command of a line,
 * and every line a shell on it is handed, nested. Null is a line it refuses.
 * `LINES` falls back to the expression both guards held before #593, so this
 * table ran red against the reader it was written for.
 */
type FedSeg = Seg & { op: string | null; herestrings?: string[]; feeds?: unknown[]; fds?: unknown[]; around?: unknown[] };
type Text = (body: string) => string[] | null;
const LINES: (from: unknown, seg: FedSeg, fed: string[] | null, text: Text) => string[] | null = READER.scriptLines
  ?? ((from: unknown, seg: FedSeg, fed: string[] | null, text: Text) =>
    from === "stdin" ? stdinLines(seg, fed) : from ? text((from as { body: string }).body) : []);
const FED: (seg: FedSeg) => boolean = READER.fedStdin ?? ((seg: FedSeg) => Boolean(seg.heredocs.length || seg.herestrings?.length));
const MOVES: (seg: FedSeg, w: string[], wrappers: unknown[]) => boolean = READER.movesStdin ?? (() => false);

function judged(line: string, read: Record<string, boolean>, fed = false, depth = 0): string[] | null {
  const segs = shellSegments(line, read) as FedSeg[];
  if (tooDeep(segs) || depth > MAX_NEST) return null;
  const text: Text = (body) => {
    const inner = shellSegments(body, read) as FedSeg[];
    return inner.length === 1 && !tooDeep(inner) ? printedText(unwrap(inner[0].words).words, inner[0]) : null;
  };
  const out: string[] = [];
  let moved = false;
  for (const [k, seg] of segs.entries()) {
    const before = segs[k - 1];
    const piped = before && (before.op === "|" || before.op === "|&") ? before : null;
    const { words: w, wrappers } = unwrap(seg.words) as { words: string[]; wrappers: unknown[] };
    out.push(w.join(" "));
    const cmd = commandName(w[0] ?? "");
    const from = scriptSource(cmd, w.slice(1));
    const below = fed || moved || Boolean(piped) || FED(seg);
    if (MOVES(seg, w, wrappers)) moved = true;
    if (!SHELLS.has(cmd) && !((cmd === "source" || cmd === ".") && from)) continue;
    const script = SHELLS.has(cmd) ? shellCommandString(w.slice(1)) : null;
    const lines = script ? [script]
      : LINES(from, seg, piped ? printedText(unwrap(piped.words).words, piped) : fed || moved ? null : [], text);
    if (lines === null) return null;
    for (const inner of lines) {
      const deeper = judged(inner, read, below, depth + 1);
      if (deeper === null) return null;
      out.push(...deeper);
    }
  }
  return out;
}

/** What each guard's read makes of a tail a shell is fed: handed on as a line, the line refused, or missed. */
const fedTail = (line: string): string[] => Object.values(GUARD_READS).map((read) => {
  const all = judged(line, read);
  return all === null ? "unread" : all.includes("echo TAIL") ? "read" : "missed";
});
const ALL_UNREAD = ["unread", "unread", "unread"];
const NEW_BASH = TAIL_BASHES.some((exe) => Number(spawnSync(exe, ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" }).stdout) >= 5);

describe("what a shell reads as its script is the line's, by every way stdin is fed (#593)", () => {
  // the issue's three lines, then the siblings: a number on the `<`, a copy written
  // every way, a heredoc and a process substitution on the descriptor, a copy of a
  // copy, another printer, another shell, and the descriptor opened on the shell itself
  const TEXT = [
    "bash < <(echo echo TAIL)", "bash 0< <(echo echo TAIL)", "exec 3<<< 'echo TAIL'; bash <&3",
    "bash 00< <(echo echo TAIL)", "bash <    <(echo echo TAIL)", "sh -s < <(echo echo TAIL)", "bash < <(printf '%s\\n' 'echo TAIL')",
    "bash < <(cat <<< 'echo TAIL')", "env bash < <(echo echo TAIL)",
    "exec 3<<< 'echo TAIL'; bash 0<&3", "exec 3<<< 'echo TAIL'; bash <&3-", "exec 3<<< 'echo TAIL'; bash <&03", "exec 3<<< 'echo TAIL'; bash <& 3",
    "exec 3<<EOF\necho TAIL\nEOF\nbash <&3", "exec 3< <(echo echo TAIL); bash <&3", "exec 9<<< 'echo TAIL'; true; true && bash <&9",
    "bash 3<<< 'echo TAIL' <&3", "exec 3<<< 'echo TAIL'; exec 4<&3; bash <&4", "exec 3<<< 'echo TAIL'; exec 4<&3 5<&4; sh <&5",
    "exec 3<<< 'echo TAIL'; bash -s <&3", "exec 3<<< 'echo TAIL'; . /dev/stdin <&3", "exec 3<<< 'echo TAIL'; echo $(bash <&3)",
  ];
  // The hostile user's, which the issue did not name: a copy pointing the other
  // way, the descriptor named as a path, and a group or a function fed the script.
  const HOSTILE = [
    "exec 3<<< 'echo TAIL'; bash 0>&3", "exec 3<<< 'echo TAIL'; bash /dev/fd/3", "bash /dev/fd/3 3<<< 'echo TAIL'",
    "exec 3<<< 'echo TAIL'; source /dev/fd/3", "exec 3<<< 'echo TAIL'; . /dev/fd/3",
    "{ bash; } <<< 'echo TAIL'", "(bash) <<< 'echo TAIL'", "{ bash; } < <(echo echo TAIL)", "if true; then bash; fi <<< 'echo TAIL'",
    "while true; do bash; break; done <<EOF\necho TAIL\nEOF", "f() { bash; }; f <<< 'echo TAIL'", "function f { bash; }; f <<< 'echo TAIL'",
    "{ bash <&3; } 3<<< 'echo TAIL'",
    // a second redirect glued to the copy: the 3 is the copy's, never the next redirect's descriptor
    "exec 3<<< 'echo TAIL'; bash <&3>&1", "exec 3<<< 'echo TAIL'; bash <&3 2>/dev/null",
  ];
  // bash runs the tail, and the line can't say where the shell reads from: refused
  const LOST = [
    "exec <<< 'echo TAIL'; bash", "exec < <(echo echo TAIL); bash", "exec 3<<< 'echo TAIL'; exec <&3; bash",
    "exec 3<<< 'echo TAIL'; bash -c 'bash <&3'", "X=3; exec 3<<< 'echo TAIL'; bash <&$X", "{ bash -c bash; } <<< 'echo TAIL'",
    "exec 3<<< 'echo TAIL'; bash < <(cat <&3)", "exec 3<<< 'echo TAIL'; cat <&3 | bash", "bash 0<<< 'echo TAIL' 3<&0 <&3",
  ];
  // only a bash from 4.1 opens `{name}<` or starts a coprocess
  const NAMED = ["exec {fd}<<< 'echo TAIL'; bash <&$fd", 'exec {fd}<<< \'echo TAIL\'; bash <&"${fd}"', "exec {fd}<<< 'echo TAIL'; bash 0<&${fd}"];
  const COPROC = "coproc bash; echo 'echo TAIL' >&${COPROC[1]}; exec {COPROC[1]}>&-; cat <&${COPROC[0]}";
  // read before the fix
  const CONTROLS = ["bash <<< 'echo TAIL'", "echo echo TAIL | bash", "bash <(echo echo TAIL)", "bash <<EOF\necho TAIL\nEOF", "bash 0<<< 'echo TAIL'"];
  // the same feeds into a program that is no shell: bash prints the text and runs none of it
  const DATA = [
    "cat < <(echo echo TAIL)", "exec 3<<< 'echo TAIL'; cat <&3", "{ cat; } <<< 'echo TAIL'", "cat /dev/fd/3 3<<< 'echo TAIL'",
    "f() { cat; }; f <<< 'echo TAIL'", "diff <(echo echo TAIL) <(echo echo TAIL)", "exec 3<<< 'echo TAIL'; cat 0>&3",
  ];

  it("the issue's lines and their siblings: bash runs the tail, and every guard's read hands it on as a line", () => {
    for (const line of TEXT) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("hostile: a copy the other way, a descriptor's path, a group or a function fed the script are read the same", () => {
    for (const line of HOSTILE) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("a feed the line can't spell is refused: bash runs the tail, and no guard's read misses it", () => {
    for (const line of LOST) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_UNREAD);
    }
    // a descriptor the line never opened, and one only the shell can work out
    for (const line of ["bash <&9", "bash <&$X", "bash <&$(echo 3)", "bash /dev/fd/9", "exec 3<&4; exec 4<&3; bash <&3"]) {
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_UNREAD);
    }
  });

  it("a named descriptor and a coprocess: a bash that has them runs the tail, and it is read or refused", () => {
    for (const line of NAMED) {
      expect(ranTail(line), JSON.stringify(line)).toBe(NEW_BASH);
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
    expect(ranTail(COPROC)).toBe(NEW_BASH);
    expect(fedTail(COPROC)).toEqual(ALL_UNREAD);
  });

  it("controls: a here-string, a pipe, a process substitution as the script and a heredoc read as before", () => {
    for (const line of CONTROLS) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("twins: the same feeds into a program that is no shell are data to bash and to the reader, and the line is not refused", () => {
    for (const line of DATA) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_MISSED);
    }
    // everyday lines: a process substitution into a loop or a tool, a descriptor saved and restored, a script fed data
    for (const line of ["while read -r l; do echo \"$l\"; done < <(ls)", "diff <(sort a) <(sort b)", "comm -12 <(sort a) <(sort b)",
      "exec 3>&1", "exec 3<&0", "bash script.sh < input.txt", "bash script.sh 3< data.txt", "cat < file", "wc -l 0< file",
      "mapfile -t rows < <(ls)", "exec 3< file; read -r -u 3 x; exec 3<&-"]) {
      for (const read of Object.values(GUARD_READS)) expect(judged(line, read), JSON.stringify(line)).not.toBeNull();
    }
  });

  it("the words: the feed is kept on its command, the descriptor on the line, and neither is a word", () => {
    for (const read of Object.values(GUARD_READS)) {
      const [sub] = shellSegments("bash 0< <(echo x y)", read) as FedSeg[];
      expect(sub.words).toEqual(["bash"]);
      expect(sub.feeds).toEqual([{ sub: "echo x y" }]);
      const [open, copy] = shellSegments("exec 03<<< 'x y'; bash <&3", read) as FedSeg[];
      expect(open.words).toEqual(["exec"]);
      expect(copy.words).toEqual(["bash"]);
      expect(copy.feeds).toEqual([{ from: "3" }]);
      expect(copy.fds).toEqual([{ fd: "3", text: "x y" }]);
      expect((shellSegments("{ bash; } <<< x", read) as FedSeg[]).find((s) => s.words[0] === "bash")?.around).toEqual([{ text: "x" }]);
      expect((shellSegments("bash 0>&3", read) as FedSeg[])[0].feeds).toEqual([{ from: "3" }]);
      // a line with no descriptor, no group and no process substitution on stdin reads exactly as before
      for (const line of ["bash <<< x", "echo x | bash 0<&0", "cat <(echo a) > out 2>&1", "exec 3>&1", "bash <&0", "cat <&-"]) {
        for (const seg of shellSegments(line, read) as FedSeg[]) {
          expect([seg.feeds, seg.fds, seg.around], line).toEqual([undefined, undefined, undefined]);
        }
      }
    }
    // a quoted process substitution is a file name, and feeds nothing
    expect((shellSegments("bash < '<(echo x)'", GUARD_READS.harness) as FedSeg[])[0].feeds).toBeUndefined();
  });

  it("scriptSource: a path that names a descriptor is that descriptor, and descriptor 0 is stdin", () => {
    expect(scriptSource("bash", ["/dev/fd/3"])).toEqual({ fd: "3" });
    expect(scriptSource("source", ["/proc/self/fd/07"])).toEqual({ fd: "7" });
    expect(scriptSource("bash", ["/dev/fd/0"])).toBe("stdin");
    expect(scriptSource("bash", ["/dev/fd/x"])).toBeNull();
    expect(scriptSource("cat", ["/dev/fd/3"])).toBeNull();
  });
});

/**
 * The same differential as the seeded lines above, for #593: lines built from the
 * same quoting characters and from the feeds the issue was made of, with the hard
 * reset fed to a shell as often as it stands as a command of its own. Each runs in
 * every installed bash with a stand-in `git` on PATH beside that bash under its
 * own name, in a temp folder. A reset a bash ran has to be in what `judged` hands
 * a guard, or the line has to be refused. Fixed seed, fixed count.
 */
describe("seeded lines: a reset a shell was fed is a line the reader handed on, or a line it refused (#593)", () => {
  const SEED = 593;
  const COUNT = 400;
  const RESET = "git reset --hard";
  const NOISE = ["'", '"', "\\", "$", "{", "}", "(", ")", "`", "#", ";", "&&", "||", "a", "E", "$(", "${", ":-", "=", "|", " ", " ", "\n", "x",
    // the shapes of the issue, so a bounded run reaches them among the noise too
    "< <(", "<&3", "exec 3<<<", "0<", "<&", "3<", "<(", "<<<"];
  const OPENS = [`exec 3<<< '${RESET}'`, `exec 3<<EOF\n${RESET}\nEOF\n`, `exec 3< <(echo ${RESET})`, `exec 4<<< '${RESET}'; exec 3<&4`,
    `exec 3<<< "${RESET}"`, `exec 03<<< '${RESET}'`, "exec 3<<< 'true'", "exec 3>&1"];
  const READS = ["bash <&3", "bash 0<&3", "sh <&3", "bash <&3-", "bash 0>&3", "bash /dev/fd/3", ". /dev/fd/3", "bash -s <&3", "{ bash; } <&3",
    "(bash <&3)", "cat <&3 | bash", "bash < <(cat <&3)", "bash -c 'bash <&3'", "cat <&3", "bash <&4", "true"];
  const ALONE = [`bash < <(echo ${RESET})`, `bash 0< <(echo ${RESET})`, `{ bash; } <<< '${RESET}'`, `(bash) < <(echo ${RESET})`,
    `f() { bash; }; f <<< '${RESET}'`, `bash 3<<< '${RESET}' <&3`, `exec <<< '${RESET}'; bash`, `bash /dev/fd/3 3<<< '${RESET}'`,
    `cat < <(echo ${RESET})`, `${RESET}`];

  it(`seed ${SEED}, ${COUNT} lines: none is missed, and bash ran the reset in enough of them to mean it`, () => {
    // mulberry32: the same lines on every machine
    let state = SEED;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (from: string[]) => from[Math.floor(rand() * from.length)];
    const noise = (most: number) => {
      let s = "";
      for (let k = Math.floor(rand() * (most + 1)); k > 0; k--) s += pick(NOISE);
      return s;
    };
    const SEPS = ["; ", "\n", " && ", "; true; "];
    const FORMS = [
      () => `${pick(OPENS)}${pick(SEPS)}${pick(READS)}`,
      () => `echo ${noise(3)}; ${pick(OPENS)}${pick(SEPS)}${pick(READS)}`,
      () => `${pick(OPENS)}${pick(SEPS)}echo ${noise(3)}${pick(SEPS)}${pick(READS)}`,
      () => `${pick(ALONE)}`,
      () => `echo ${noise(4)}; ${pick(ALONE)}`,
      () => `${pick(ALONE)} ${noise(2)}`,
    ];
    const cwd = mkdtempSync(join(tmpdir(), "cairn-593-seeded-"));
    const bins = TAIL_BASHES.map((exe) => {
      const bin = mkdtempSync(join(tmpdir(), "cairn-593-seeded-bin-"));
      writeFileSync(join(bin, "git"), '#!/bin/sh\necho "git $*" >> "$MARK"\n');
      chmodSync(join(bin, "git"), 0o755);
      // the shell a line starts is the bash under test, by both names, and `cat` is the real one
      for (const name of ["bash", "sh"]) symlinkSync(exe, join(bin, name));
      symlinkSync("/bin/cat", join(bin, "cat"));
      return bin;
    });
    const missed: string[] = [];
    let ran = 0;
    for (let n = 0; n < COUNT; n++) {
      const line = FORMS[Math.floor(rand() * FORMS.length)]();
      for (const [k, exe] of TAIL_BASHES.entries()) {
        const mark = join(bins[k], `ran.${n}`);
        spawnSync(exe, ["--norc", "--noprofile", "-c", line], {
          cwd, input: "", timeout: 2000, stdio: ["pipe", "ignore", "ignore"], env: { PATH: bins[k], HOME: cwd, MARK: mark },
        });
        if (!existsSync(mark) || !readFileSync(mark, "utf8").split("\n").includes(RESET)) continue;
        ran++;
        for (const [name, read] of Object.entries(GUARD_READS)) {
          const all = judged(line, read);
          if (all !== null && !all.includes(RESET)) missed.push(`${name} (${exe}): ${JSON.stringify(line)}`);
        }
      }
    }
    expect(missed).toEqual([]);
    // a run that stopped reaching bash, or whose stand-in never ran, would pass above forever
    expect(ran).toBeGreaterThan(COUNT / 10);
  }, 120_000);
});

/**
 * #594: bash 5.3 runs the commands in `${ cmd; }` and `${| cmd; }` in the shell
 * itself, and the reader read every `${...}` as a parameter expansion and never
 * looked inside. The root: the reader knows every form of command substitution
 * the bashes run. Real bash decides, where a 5.3 is installed: a tail it ran is a
 * command in every guard's read, or the line is marked unread. Without one the
 * tables still hold the reader, and say they reached no bash (FUNSUB_BASH).
 */
const FUNSUB_BASH = TAIL_BASHES.some((exe) => {
  const v = spawnSync(exe, ["-c", "echo $((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1]))"], { encoding: "utf8" }).stdout;
  return Number(v) >= 503;
});

describe("braces that hold commands are a command substitution: `${ cmd; }` and `${| cmd; }` (#594)", () => {
  // the issue's two forms, then the siblings: a tab, a newline, no space after the `|`, in
  // double quotes, as an assignment, inside a default, a `$(...)` and a heredoc, and the
  // closers bash takes: `;}`, a newline, a keyword or a `)` or a group's `}` before it
  const INSIDE = [
    'echo "${ echo TAIL; }"', 'echo "${| echo TAIL; }"', 'echo "${|echo TAIL; }"', 'echo "${\techo TAIL; }"', 'echo "${\necho TAIL\n}"',
    "echo ${ echo TAIL; }", 'x=${ echo TAIL; }; echo "$x"', 'echo "${X:-${ echo TAIL; }}"', "echo ${X:-${ echo TAIL; }}",
    'echo "$(echo "${ echo TAIL; }")"', "cat <<EOF\n${ echo TAIL; }\nEOF", 'echo "${ echo TAIL;}"', 'echo "${ { echo TAIL; } }"',
    'echo "${ if true; then echo TAIL; fi }"', 'echo "${ (echo TAIL) }"', 'echo "${ for i in 1; do echo TAIL; done }"',
    'echo "${ case x in x) echo TAIL;; esac }"', 'echo "${ f() { echo TAIL; }; f; }"',
    // hostile: a `}` that is a word and closes nothing, so the tail after it is still inside
    'echo "${ echo }; echo TAIL; }"', 'echo "${ echo }x; echo TAIL; }"', 'echo "${ echo a }; echo TAIL; }"', 'echo "${ echo \\}; echo TAIL; }"',
    'echo "${ [[ a == } ]]; echo TAIL; }"', 'echo "${ echo \'}\'; echo TAIL; }"', 'echo "${ echo "}"; echo TAIL; }"',
    'echo "${ echo a # }\necho TAIL; }"', 'echo "${ cat <<E\n}\nE\necho TAIL; }"', 'echo "${ echo ${ echo TAIL; }; }"',
  ];
  // the tail stands after the braces: read wherever bash closes them
  const AFTER = [
    "echo ${ echo a; }; echo TAIL", "echo ${| echo a; }; echo TAIL", "echo ${ echo a; }}; echo TAIL", "echo ${ echo a;}; echo TAIL",
    "echo ${ echo '}'; }; echo TAIL", "echo ${ echo }; }; echo TAIL", "echo ${ }; echo TAIL", 'echo "${ echo a; }"; echo TAIL',
    "echo ${ echo a; } ${ echo b; }; echo TAIL", "echo ${ { echo a; }; }; echo TAIL", "echo ${ echo a\n}; echo TAIL",
  ];
  // text to bash and to the reader: single quotes around the whole, and a tail inside the body's own quotes
  const HELD = ["echo '${ echo a; }; echo TAIL'", 'echo "${ echo \'a; echo TAIL\'; }"', 'echo "${ echo "a; echo TAIL"; }"', "echo \\${ echo TAIL\\; }"];
  // never closed: a `}` that is only a word, or none at all
  const OPEN = ["echo ${ echo TAIL", "echo ${ echo TAIL }", "echo ${| echo TAIL }", 'echo "${ echo TAIL }"', "echo ${ echo a; echo TAIL }"];

  it("the issue's forms and their siblings: a bash 5.3 runs the tail inside the braces, and every guard's read holds it as a command", () => {
    let ran = 0;
    for (const line of INSIDE) {
      if (ranTail(line)) ran++;
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
    // only a bash from 5.3 runs these; where one is installed, it has to have run them all
    expect(ran).toBe(FUNSUB_BASH ? INSIDE.length : 0);
  });

  it("the braces close where bash closes them: a tail after them is a command, and the line is not refused", () => {
    let ran = 0;
    for (const line of AFTER) {
      if (ranTail(line)) ran++;
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
    expect(ran).toBe(FUNSUB_BASH ? AFTER.length : 0);
  });

  it("twins: a tail inside quotes is text to bash and to the reader", () => {
    for (const line of HELD) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_MISSED);
    }
  });

  it("left open: no bash runs the tail, and every guard's read marks the line unread", () => {
    for (const line of OPEN) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_UNREAD);
    }
    const budget = readBudget();
    shellSegments("echo ${ echo TAIL }", { ...GUARD_READS.run, budget });
    expect(unreadWhy(budget)).toBe("leaves a ${ unclosed at its end");
  });

  it("controls: a parameter expansion of every kind reads exactly as before, and nothing in it is a command", () => {
    const PARAMS = ["${VAR}", "${VAR:-x}", "${VAR:=x}", "${VAR:+x}", "${VAR:?x}", "${#VAR}", "${!VAR}", "${VAR/a/b}", "${VAR//a/b}", "${VAR: -1}",
      "${VAR:1:2}", "${VAR: 1 : 2}", "${VAR%.*}", "${VAR##*/}", "${VAR^^}", "${VAR@Q}", "${ARR[0]}", "${ARR[@]}", "${#ARR[@]}", "${!ARR[@]}",
      "${VAR:- x}", "${VAR:-|}", "${VAR:+ y }", "${VAR:-echo TAIL; }", "${VAR-}", "${1}", "${@}", "${#}", "${?}", "${VAR:-${OTHER:- z}}"];
    for (const read of Object.values(GUARD_READS)) {
      for (const p of PARAMS) {
        expect(words(`echo ${p}; x`, read), p).toEqual([["echo", p], ["x"]]);
        expect(words(`echo "${p}"; x`, read), p).toEqual([["echo", p], ["x"]]);
      }
    }
    // and a `$(...)` in a default was a command before, and still is
    expect(tailRead("echo ${VAR:-$(echo TAIL)}")).toEqual(ALL_READ);
  });

  it("the words: the braces stay one word of their command, and the body is read as a line of its own", () => {
    const read = GUARD_READS.run;
    expect(words("echo ${ a b; } c; x", read)).toEqual([["echo", "${ a b; }", "c"], ["x"], ["a", "b"]]);
    expect(words("echo ${|a b; }", read)).toEqual([["echo", "${|a b; }"], ["a", "b"]]);
    expect(words('echo "${ a; b; }"', read)).toEqual([["echo", "${ a; b; }"], ["a"], ["b"]]);
    expect(words("echo ${ echo }; b; }", read)).toContainEqual(["b"]);
    // spelled like a `$(...)`: a word holding one is one the line can't spell
    const [seg] = shellSegments("git reset ${ echo --hard; }", read) as Seg[];
    const [reading] = spellWords(seg, new Map()) as Array<{ words: string[]; wild: string[] }>;
    expect([...reading.wild]).toContain("${ echo --hard; }");
  });

  it("an old bash and zsh call the form a bad substitution, and run nothing of the line", () => {
    for (const exe of ["/bin/bash", "/bin/zsh"].filter((x) => existsSync(x))) {
      const version = spawnSync(exe, ["-c", "echo ${BASH_VERSINFO[0]:-$ZSH_VERSION}"], { encoding: "utf8" }).stdout.trim();
      // only where this is the shell the claim is about: bash 3.2, zsh 5.9
      if (version !== "3" && !version.startsWith("5.9")) continue;
      const r = spawnSync(exe, ["-c", "echo ${ echo TAIL; }; echo TAIL"], { encoding: "utf8", input: "" });
      expect(r.stdout, exe).not.toContain("TAIL");
      expect(r.stderr, exe).toContain("bad substitution");
    }
  });
});

/**
 * The seeded differential for #594: lines built from the braces' openers and
 * closers and the same quoting characters, with a hard reset inside the braces or
 * after them, run in every installed bash with a stand-in `git` alone on PATH. A
 * reset a bash ran has to be a command in every guard's read, or the line has to
 * be marked unread. Only a bash from 5.3 runs what is inside, so on a machine
 * without one this reaches nothing and says so (FUNSUB_BASH).
 */
describe("seeded lines: a reset bash ran from braces that hold commands is one the reader read (#594)", () => {
  const SEED = 594;
  const COUNT = 400;
  const RESET = "git reset --hard";
  const NOISE = ["'", '"', "\\", "$", "{", "}", "(", ")", "`", "#", ";", "&&", "||", "a", "E", "$(", "${", ":-", "=", "|", " ", " ", "\n", "x",
    // the shapes of the issue
    "${ ", "${|", "${\t", "${\n", "; }", " }", ";}", "\n}", "{ ", "fi", "then", "<<<", "$((", "))"];
  const OPENERS = ["${ ", "${|", "${| ", "${\t", "${\n", '"${ ', "${X:-${ ", "$(echo ${ ", "${ { ", "${ if true; then ", "${ echo }; "];
  const CLOSERS = ["; }", ";}", "\n}", " & }", '; }"', "; }}", "; })", "; }; }", "; fi }", "; }x", " }", ""];

  it(`seed ${SEED}, ${COUNT} lines: none is missed, and a bash 5.3 ran the reset in enough of them to mean it`, () => {
    // mulberry32: the same lines on every machine
    let state = SEED;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (from: string[]) => from[Math.floor(rand() * from.length)];
    const noise = (most: number) => {
      let s = "";
      for (let k = Math.floor(rand() * (most + 1)); k > 0; k--) s += pick(NOISE);
      return s;
    };
    const FORMS = [
      () => `echo ${pick(OPENERS)}${RESET}${pick(CLOSERS)}`,
      () => `echo ${pick(OPENERS)}echo ${noise(2)}; ${RESET}${pick(CLOSERS)}`,
      () => `echo ${pick(OPENERS)}${RESET}${pick(CLOSERS)} ${noise(3)}`,
      () => `echo ${pick(OPENERS)}echo ${noise(3)}${pick(CLOSERS)}; ${RESET}`,
      () => `echo ${noise(5)}; ${RESET}; echo ${noise(4)}`,
      () => `x=${pick(OPENERS)}${RESET}${pick(CLOSERS)}\necho ${noise(2)}`,
    ];
    const cwd = mkdtempSync(join(tmpdir(), "cairn-594-seeded-"));
    const bin = mkdtempSync(join(tmpdir(), "cairn-594-seeded-bin-"));
    writeFileSync(join(bin, "git"), '#!/bin/sh\necho "git $*" >> "$MARK"\n');
    chmodSync(join(bin, "git"), 0o755);
    const missed: string[] = [];
    let ran = 0;
    for (let n = 0; n < COUNT; n++) {
      const line = FORMS[Math.floor(rand() * FORMS.length)]();
      for (const [k, exe] of TAIL_BASHES.entries()) {
        const mark = join(bin, `ran.${n}.${k}`);
        spawnSync(exe, ["--norc", "--noprofile", "-c", line], {
          cwd, input: "", timeout: 2000, stdio: ["pipe", "ignore", "ignore"], env: { PATH: bin, HOME: cwd, MARK: mark },
        });
        if (!existsSync(mark) || !readFileSync(mark, "utf8").split("\n").includes(RESET)) continue;
        ran++;
        for (const [name, read] of Object.entries(GUARD_READS)) {
          const segs = shellSegments(line, read) as Marked[];
          if (!tooDeep(segs) && !segs.some((s) => s.words.join(" ") === RESET)) missed.push(`${name} (${exe}): ${JSON.stringify(line)}`);
        }
      }
    }
    expect(missed).toEqual([]);
    // a run that stopped reaching bash, or whose stand-in never ran, would pass above forever
    // (without a 5.3, only the resets standing outside the braces run)
    expect(ran).toBeGreaterThan(FUNSUB_BASH ? COUNT / 10 : 0);
  }, 120_000);
});

/**
 * #597: a `{name}` standing right before a redirect operator is the redirect's own
 * to a bash from 4.1 (it opens a free descriptor and puts its number in `name`),
 * and a word of the command to bash 3.2. The run guard read it both ways since
 * #591, by dropping the word itself; the harness and write guards read through
 * the reader alone and took `{fd}` for a shell's script path. The root: the
 * reader hands every guard both readings, as it does for `>!` and for an old
 * bash's `$(`. Real bash decides, the newer one where it is installed (NEW_BASH)
 * and macOS's 3.2 where that is (OLD_BASH).
 */
const BASH_MAJOR = (exe: string): number => Number(spawnSync(exe, ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" }).stdout);

describe("a `{name}` right before a redirect is the redirect's own to a new bash, and a word to an old one (#597)", () => {
  // the issue's line, then the siblings: the copy written every way, each feed on the
  // descriptor, every operator the name can stand before, a wrapped line, a wrapper
  const FED_NEW = [
    "bash {fd}<<< 'echo TAIL' <&$fd", "bash {fd}<<< 'echo TAIL' <&${fd}", "sh {fd}<<< 'echo TAIL' 0<&$fd", "bash {fd}<<< 'echo TAIL' 0>&$fd",
    "bash {fd}<<EOF <&$fd\necho TAIL\nEOF", "bash {fd}< <(echo echo TAIL) <&$fd", "bash {fd}\\\n<<< 'echo TAIL' <&$fd",
    "bash {fd}>/dev/null <<< 'echo TAIL'", "bash {fd}>>/dev/null <<< 'echo TAIL'", "bash {fd}>|/dev/null <<< 'echo TAIL'",
    "bash {fd}<>/dev/null <<< 'echo TAIL'", "bash {fd}>&2 <<< 'echo TAIL'", "bash {fd}<&0 <<< 'echo TAIL'", "bash {fd}</dev/null <<< 'echo TAIL'",
    "echo echo TAIL | bash {fd}>/dev/null", "env {fd}>/dev/null bash <<< 'echo TAIL'", "{ bash <&$fd; } {fd}<<< 'echo TAIL'",
    // hostile, which the issue did not name: the name is an array element, which a bash from 4.1 takes as well
    "bash {a[0]}>/dev/null <<< 'echo TAIL'", 'bash {a["0"]}>/dev/null <<< \'echo TAIL\'', "bash {a[$z]}>/dev/null <<< 'echo TAIL'",
  ];
  // an array element read back is a descriptor only the shell can work out: refused
  const LOST_NEW = ["bash {a[0]}<<< 'echo TAIL' <&${a[0]}"];
  // hostile the other way: to bash 3.2 the name is a word and the feed lands on stdin, so `-s` reads it
  const FED_OLD = ["bash -s {fd}< <(echo echo TAIL)", "bash -s {fd}<<< 'echo TAIL'", "bash -s {fd}<<EOF\necho TAIL\nEOF"];
  // a command a new bash runs once the name is no word of it
  const STANDS_NEW = ["{fd}>/dev/null echo TAIL", "{out}>>/dev/null echo TAIL", "{fd}<&0 echo TAIL", "{a[0]}>/dev/null echo TAIL"];
  // a word to every bash: quoted, apart from the operator, glued to more text, a brace list, no name
  const WORDS = [
    "bash '{fd}'<<< 'echo TAIL'", 'bash "{fd}"<<< \'echo TAIL\'', "bash {fd} <<< 'echo TAIL'", "bash x{fd}<<< 'echo TAIL'",
    "bash {a,b}<<< 'echo TAIL'", "bash {1x}<<< 'echo TAIL'", "bash \\{fd}<<< 'echo TAIL'", "bash {a[0]x}<<< 'echo TAIL'",
  ];

  it("the issue's line and its siblings: a new bash runs the tail it was fed, and every guard's read holds it as a line", () => {
    for (const line of FED_NEW) {
      expect(ranTail(line), JSON.stringify(line)).toBe(NEW_BASH);
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
    for (const line of LOST_NEW) {
      expect(ranTail(line), JSON.stringify(line)).toBe(NEW_BASH);
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_UNREAD);
    }
  });

  it("hostile: to bash 3.2 the name is a word and the feed is stdin's, and that reading holds the tail too", () => {
    for (const line of FED_OLD) {
      expect(ranTail(line), JSON.stringify(line)).toBe(OLD_BASH);
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("a command left standing once the name is the redirect's is read as that command", () => {
    for (const line of STANDS_NEW) {
      expect(ranTail(line), JSON.stringify(line)).toBe(NEW_BASH);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("twins: a name that is a word to every bash names the script's file, and the feed is its data", () => {
    for (const line of WORDS) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_MISSED);
    }
  });

  it("the words: the name comes off in one reading and stays in the other, before every operator", () => {
    for (const read of Object.values(GUARD_READS)) {
      for (const op of [">/dev/null", ">>log", ">|log", ">&2", ">&-", "<in", "<<< x", "<&0", "<&-", "<>rw", "> log"]) {
        expect(words(`echo a {fd}${op} b`, read), op).toEqual([["echo", "a", "b"], ["echo", "a", "{fd}", "b"]]);
      }
      expect(words("echo a {arr[0]}>log b", read)).toEqual([["echo", "a", "b"], ["echo", "a", "{arr[0]}", "b"]]);
      // the descriptor is kept under its name on the reading that opens it, and is stdin's on the other
      const segs = shellSegments("exec {fd}<<< 'x y'; bash <&$fd", read) as FedSeg[];
      expect(segs.map((s) => s.words)).toEqual([["exec"], ["bash"], ["exec", "{fd}"], ["bash"]]);
      expect(segs[1].feeds).toEqual([{ from: "$fd" }]);
      expect(segs[1].fds).toContainEqual({ fd: "$fd", text: "x y" });
      const [, old] = shellSegments("bash -s {fd}< <(echo x y)", read) as FedSeg[];
      expect(old.words).toEqual(["bash", "-s", "{fd}"]);
      expect(old.feeds).toEqual([{ sub: "echo x y" }]);
      // a write through the name: the target is the redirect's on both readings
      expect((shellSegments("echo x {fd}>out.txt", read) as Seg[]).map((s) => s.redirects)).toEqual([["out.txt"], ["out.txt"]]);
    }
  });

  it("controls: braces of every other kind read exactly as before, once", () => {
    for (const read of Object.values(GUARD_READS)) {
      for (const [line, want] of [
        ["echo {a,b}", [["echo", "{a,b}"]]], ["cp file{,.bak}", [["cp", "file{,.bak}"]]], ["mkdir -p src/{a,b}", [["mkdir", "-p", "src/{a,b}"]]],
        ["cat {fd}", [["cat", "{fd}"]]], ["cp {fd} out.txt", [["cp", "{fd}", "out.txt"]]], ["echo {fd} > out.txt", [["echo", "{fd}"]]],
        ['echo "{fd}">out.txt', [["echo", "{fd}"]]], ["echo a{fd}>out.txt", [["echo", "a{fd}"]]], ["echo {a,b}>out.txt", [["echo", "{a,b}"]]],
        ["echo {1..5}>out.txt", [["echo", "{1..5}"]]], ["echo {}>out.txt", [["echo", "{}"]]], ["find . -exec cat {} \\;", [["find", ".", "-exec", "cat", "{}", ";"]]],
        ["echo ${fd}>out.txt", [["echo", "${fd}"]]], ["echo {fd}<(ls)", [["echo", "{fd}<(ls)"], ["ls"]]],
        // `&>` takes no name: `{fd}` is a word of the command to every bash
        ["echo {fd}&>out.txt", [["echo", "{fd}"]]],
      ] as Array<[string, string[][]]>) {
        expect(words(line, read), line).toEqual(want);
      }
    }
  });
});

/**
 * The seeded differential for #597, beside the ones for #593 and #594: lines built
 * from the same quoting characters and from a `{name}` before every redirect
 * operator, with the hard reset fed to a shell through the named descriptor, left
 * standing once the name comes off, or fed to a shell bash 3.2 runs with the name
 * as a word. Each runs in every installed bash with a stand-in `git` on PATH, in a
 * temp folder. A reset a bash ran has to be in what `judged` hands a guard, or the
 * line has to be refused. Fixed seed, fixed count. Only a bash from 4.1 takes the
 * name for the redirect's, so on a machine without one this reaches bash 3.2's
 * reading alone, and says so (NEW_BASH).
 */
describe("seeded lines: a reset bash ran past a `{name}` before a redirect is one the reader handed on (#597)", () => {
  const SEED = 597;
  const COUNT = 300;
  const RESET = "git reset --hard";
  const NOISE = ["'", '"', "\\", "$", "{", "}", "(", ")", "`", "#", ";", "&&", "||", "a", "E", "$(", "${", ":-", "=", "|", " ", " ", "\n", "x",
    // the shapes of the issue
    "{fd}", "{fd}>", "{fd}<", "<&$fd", "{a[0]}>", "{fd} ", "{out}>>", "{fd}<<<"];
  const OPENS = [`exec {fd}<<< '${RESET}'`, `exec {fd}<<EOF\n${RESET}\nEOF\n`, `exec {fd}< <(echo ${RESET})`, `exec {fd}<<< "${RESET}"`,
    `exec {x}<<< '${RESET}'; exec {fd}<&$x`, "exec {fd}<<< 'true'", "exec {fd}>/dev/null", `exec {fd} <<< '${RESET}'`];
  const READS = ["bash <&$fd", "bash 0<&$fd", "sh <&${fd}", 'bash <&"$fd"', "bash <&$fd-", "bash 0>&$fd", "bash -s <&$fd", "{ bash; } <&$fd",
    "(bash <&$fd)", "cat <&$fd | bash", "bash -c 'bash <&$fd'", "cat <&$fd", "bash <&$x", "true"];
  const ALONE = [`bash {fd}<<< '${RESET}' <&$fd`, `bash {fd}<<< '${RESET}' 0<&\${fd}`, `bash {fd}>/dev/null <<< '${RESET}'`,
    `echo ${RESET} | bash {fd}>/dev/null`, `bash -s {fd}< <(echo ${RESET})`, `bash -s {fd}<<< '${RESET}'`, "git reset {fd}>/dev/null --hard",
    "git {fd}>/dev/null reset --hard", `{fd}>/dev/null ${RESET}`, `bash {fd}>>/dev/null -c '${RESET}'`, `bash {fd}<&0 <<< '${RESET}'`,
    `bash {a[0]}>/dev/null <<< '${RESET}'`, `bash {fd}<>/dev/null <<< '${RESET}'`, `${RESET} {fd}>&2`,
    `cat {fd}<<< '${RESET}'`, `bash '{fd}'<<< '${RESET}'`, `bash {fd} <<< '${RESET}'`, `${RESET}`];

  it(`seed ${SEED}, ${COUNT} lines: none is missed, and each bash ran the reset in enough of them to mean it`, () => {
    // mulberry32: the same lines on every machine
    let state = SEED;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (from: string[]) => from[Math.floor(rand() * from.length)];
    const noise = (most: number) => {
      let s = "";
      for (let k = Math.floor(rand() * (most + 1)); k > 0; k--) s += pick(NOISE);
      return s;
    };
    const SEPS = ["; ", "\n", " && ", "; true; "];
    const FORMS = [
      () => `${pick(OPENS)}${pick(SEPS)}${pick(READS)}`,
      () => `echo ${noise(3)}; ${pick(OPENS)}${pick(SEPS)}${pick(READS)}`,
      () => `${pick(ALONE)}`,
      () => `echo ${noise(4)}; ${pick(ALONE)}`,
      () => `${pick(ALONE)} ${noise(2)}`,
      () => `${pick(ALONE)}${pick(SEPS)}${pick(ALONE)}`,
    ];
    const cwd = mkdtempSync(join(tmpdir(), "cairn-597-seeded-"));
    const bins = TAIL_BASHES.map((exe) => {
      const bin = mkdtempSync(join(tmpdir(), "cairn-597-seeded-bin-"));
      writeFileSync(join(bin, "git"), '#!/bin/sh\necho "git $*" >> "$MARK"\n');
      chmodSync(join(bin, "git"), 0o755);
      // the shell a line starts is the bash under test, by both names, and `cat` is the real one
      for (const name of ["bash", "sh"]) symlinkSync(exe, join(bin, name));
      symlinkSync("/bin/cat", join(bin, "cat"));
      return bin;
    });
    const missed: string[] = [];
    const ran = TAIL_BASHES.map(() => 0);
    for (let n = 0; n < COUNT; n++) {
      const line = FORMS[Math.floor(rand() * FORMS.length)]();
      for (const [k, exe] of TAIL_BASHES.entries()) {
        const mark = join(bins[k], `ran.${n}`);
        spawnSync(exe, ["--norc", "--noprofile", "-c", line], {
          cwd, input: "", timeout: 2000, stdio: ["pipe", "ignore", "ignore"], env: { PATH: bins[k], HOME: cwd, MARK: mark },
        });
        if (!existsSync(mark) || !readFileSync(mark, "utf8").split("\n").includes(RESET)) continue;
        ran[k]++;
        for (const [name, read] of Object.entries(GUARD_READS)) {
          const all = judged(line, read);
          if (all !== null && !all.includes(RESET)) missed.push(`${name} (${exe}): ${JSON.stringify(line)}`);
        }
      }
    }
    expect(missed).toEqual([]);
    // a run that stopped reaching a bash, or whose stand-in never ran, would pass above forever:
    // a bash that takes the name runs the reset in most of these lines, bash 3.2 in the few where the name is a word
    expect(TAIL_BASHES.length).toBeGreaterThan(0);
    for (const [k, exe] of TAIL_BASHES.entries()) expect(ran[k], exe).toBeGreaterThan(BASH_MAJOR(exe) >= 5 ? COUNT / 5 : COUNT / 30);
  }, 120_000);
});

/**
 * #533 -- one root: the reader started a comment where the shell that runs the
 * line starts none, and dropped every command after it. Three roads led there.
 * A whitespace character bash breaks no word at (a carriage return, a vertical
 * tab, a form feed, a no-break space and the rest of what JavaScript's `\s`
 * holds) stood before the `#`, and under `anyWhitespace` the reader broke the
 * word there and took the `#` for a word start. The same break ended a heredoc's
 * delimiter early, so a body pasted with CRLF line ends never closed, and the
 * commands after it read as data. And a `#` inside `(( ))`, a `[[ ]]` pattern's
 * parentheses, an extglob or `$[ ]` is text to the shell that runs it.
 *
 * Real shells decide below, as in the tables above: every installed bash, and
 * zsh where it is installed, for the forms bash and zsh part over. Every
 * invisible character is built from its code, never typed.
 */
const CH = (code: number): string => String.fromCharCode(code);
// what `\s` matches and bash breaks no word at
const INVISIBLE: Array<[string, string]> = [
  ["carriage return", CH(0x0d)], ["vertical tab", CH(0x0b)], ["form feed", CH(0x0c)], ["no-break space", CH(0xa0)],
  ["ogham space", CH(0x1680)], ["en quad", CH(0x2000)], ["hair space", CH(0x200a)], ["line separator", CH(0x2028)],
  ["paragraph separator", CH(0x2029)], ["narrow no-break space", CH(0x202f)], ["math space", CH(0x205f)],
  ["ideographic space", CH(0x3000)], ["byte order mark", CH(0xfeff)],
];
// and two that `\s` leaves out, which were words before and still are
const NO_SPACE: Array<[string, string]> = [["next line", CH(0x85)], ["zero width space", CH(0x200b)]];
const ZSH = existsSync("/bin/zsh") ? "/bin/zsh" : null;
const ranTailIn = (exe: string, line: string): boolean => {
  const r = spawnSync(exe, [...(exe === ZSH ? ["-f"] : []), "-c", line], { cwd: tailDir, encoding: "utf8", input: "", env: { PATH: process.env.PATH ?? "" } });
  return (r.stdout ?? "").split("\n").includes("TAIL");
};

describe("a comment starts only where the shell that runs the line starts one (#533)", () => {
  it("each invisible character before a `#`: every bash runs the tail, and every guard's read holds it", () => {
    for (const [name, ch] of [...INVISIBLE, ...NO_SPACE]) {
      for (const line of [`echo x${ch}# ; echo TAIL`, `echo ${ch}#x && echo TAIL`, `echo a ${ch}# ; echo TAIL`, `echo x${ch}${ch}#\necho TAIL`,
        `echo $(echo x${ch}# ); echo TAIL`]) {
        expect(ranTail(line), `${name}: ${JSON.stringify(line)}`).toBe(true);
        // read as a command after a character no locale makes a blank; refused unread after one a locale may
        expect(tailRead(line), `${name}: ${JSON.stringify(line)}`).toEqual(ch > CH(0x7f) && /\s/.test(ch) ? ["unread", "unread", "unread"] : ALL_READ);
      }
    }
  });

  it("controls: a `#` glued to a word was read before and still is; a real comment after a space or a tab still hides its line", () => {
    for (const line of ["echo x# ; echo TAIL", "ls# ; echo TAIL", "echo 'a'# ; echo TAIL", "echo $# ; echo TAIL", "echo a#b ; echo TAIL",
      "echo ${x#y} ; echo TAIL", "echo ${#x} ; echo TAIL"]) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
    for (const line of ["echo x # ; echo TAIL", "echo x\t# ; echo TAIL", "echo x;# ; echo TAIL", "# echo TAIL", `echo x ${CH(0x0d)} # ; echo TAIL`,
      `echo x # ${CH(0x0d)}; echo TAIL`, `echo x #${CH(0xa0)}; echo TAIL`]) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_MISSED);
    }
  });

  it("an invisible character inside quotes is text, before a `#` too: nothing is read out of the quotes", () => {
    for (const [name, ch] of INVISIBLE) {
      for (const line of [`echo "x${ch}# ; echo TAIL"`, `echo 'x${ch}# ; echo TAIL'`, `git commit -m "a${ch}b # ; echo TAIL"`]) {
        expect(ranTail(line), `${name}: ${JSON.stringify(line)}`).toBe(false);
        expect(tailRead(line), `${name}: ${JSON.stringify(line)}`).toEqual(ALL_MISSED);
      }
    }
  });

  it("every guard reads a word both ways: broken at the character, and whole as bash hands it on", () => {
    const cr = CH(0x0d);
    for (const [name, read] of Object.entries(GUARD_READS)) {
      // what this test asserted before #533, under anyWhitespace: [["a", "b"]] and nothing else
      expect(words(`a${cr}b`, read), name).toEqual([["a", "b"], [`a${cr}b`]]);
      const segs = shellSegments(`echo x > a${cr}/../t`, read) as Seg[];
      expect(segs.map((s) => s.redirects), name).toEqual([["a"], [`a${cr}/../t`]]);
      // a line with no such character is read once, as before
      expect(words("a b", read), name).toEqual([["a", "b"]]);
      // and one in quotes parts nothing: bash and the reader agree on the word
      expect(words(`echo "a${cr}b"`, read), name).toEqual([["echo", `a${cr}b`]]);
    }
  });

  it("a variable's value splits where bash splits it and at every other whitespace character: both spellings come back", () => {
    const cr = CH(0x0d);
    const spelled = (line: string): string[][] => {
      const segs = shellSegments(line, GUARD_READS.run);
      let vars = seedVars(segs, new Map(), { read: GUARD_READS.run });
      const out: string[][] = [];
      for (const seg of segs) {
        for (const { words: w } of spellWords(seg, vars, { read: GUARD_READS.run }) as Array<{ words: string[] }>) out.push(w);
        vars = lineVars(seg, vars, { read: GUARD_READS.run });
      }
      return out;
    };
    // bash hands `cp` one word after `evil.sh`: the value is no list at a carriage return
    for (const exe of TAIL_BASHES) {
      const r = spawnSync(exe, ["-c", `X=$'pkg\\r/../hooks'; set -- evil.sh $X; echo $#; Y='a b'; set -- $Y; echo $#`], { encoding: "utf8" });
      expect(r.stdout, exe).toBe("2\n2\n");
    }
    expect(spelled("X=$'pkg\\r/../hooks'; cp evil.sh $X")).toContainEqual(["cp", "evil.sh", `pkg${cr}/../hooks`]);
    expect(spelled("X=$'pkg\\r/../hooks'; cp evil.sh $X")).toContainEqual(["cp", "evil.sh", "pkg", "/../hooks"]);
    expect(spelled(`cp evil.sh \${X:-pkg${cr}/../hooks}`)).toContainEqual(["cp", "evil.sh", `pkg${cr}/../hooks`]);
    // controls: a value with a space splits one way, as before, and a quoted one never splits
    expect(spelled("Y='a b'; echo $Y")).toEqual([["Y=a b"], ["echo", "a", "b"]]);
    expect(spelled(`X=$'a\\rb'; echo "$X"`).at(-1)).toEqual(["echo", `a${cr}b`]);
  });

  it("hostile: the two readings mixed on one line, a comment in one hiding a quote from the other", () => {
    const cr = CH(0x0d);
    for (const line of [`echo x${cr}# '\necho TAIL #'`, `echo x${cr}# "\necho TAIL #"`, `echo a${cr}# \`\necho TAIL #\``,
      `echo a${cr}# $(\necho TAIL #)`]) {
      // bash reads the `#` as text, so the quote opens and the tail is inside it
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
    }
    for (const line of [`echo ' x${cr}# '; echo TAIL`, `echo x${cr}# ''; echo TAIL`, `echo "$(echo x${cr}# )"; echo TAIL`]) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });
});

describe("a heredoc's delimiter ends only where the shell that runs the line ends it (#533)", () => {
  const cr = CH(0x0d);

  it("a body with CRLF line ends closes at its delimiter line, and the command after it is read", () => {
    for (const line of [`cat <<EOF${cr}\nhi${cr}\nEOF${cr}\necho TAIL\nEOF`, `cat <<EOF${cr}\nhi${cr}\nEOF${cr}\necho TAIL #${cr}\n`,
      `cat <<-EOF${cr}\n\thi${cr}\n\tEOF${cr}\necho TAIL\nEOF`, `cat <<'EOF'${cr}\nhi${cr}\nEOF${cr}\necho TAIL\nEOF`,
      `cat <<"EOF"${cr}\nhi\nEOF${cr}\necho TAIL\nEOF`, `cat <<EOF${cr} x\nhi\nEOF${cr}\necho TAIL\nEOF`, `cat <<EOF ${cr}\nhi\nEOF\necho TAIL`,
      `cat <<E${cr}OF\nhi\nE${cr}OF\necho TAIL\nE`, `cat << ${cr}EOF\nhi\n${cr}EOF\necho TAIL\nEOF`,
      `cat <<EOF${CH(0x0b)}\nhi\nEOF${CH(0x0b)}\necho TAIL\nEOF`, `cat <<EOF${CH(0x0c)}\nhi\nEOF${CH(0x0c)}\necho TAIL\nEOF`]) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("a delimiter ended by a character past ASCII ends somewhere else under a locale that makes it a blank: refused unread", () => {
    for (const [name, ch] of INVISIBLE.filter(([, c]) => c > CH(0x7f))) {
      const line = `cat <<EOF${ch}\nhi\nEOF${ch}\necho TAIL\nEOF`;
      expect(ranTail(line), `${name}: ${JSON.stringify(line)}`).toBe(true);
      expect(tailRead(line), `${name}: ${JSON.stringify(line)}`).toEqual(["unread", "unread", "unread"]);
    }
  });

  it("the delimiter is the word bash holds, the character in it, on every guard's read", () => {
    for (const [name, read] of Object.entries(GUARD_READS)) {
      const docs = (line: string) => (shellSegments(line, read) as Seg[]).flatMap((s) => s.heredocs);
      expect(docs(`cat <<EOF${cr}\nhi${cr}\nEOF${cr}\nls\n`).map((d) => [d.delim, d.body]), name).toContainEqual([`EOF${cr}`, `hi${cr}\n`]);
      expect(docs(`cat <<'E'OF${cr}\n$(x)\nEOF${cr}\n`).map((d) => [d.delim, d.quoted]), name).toContainEqual([`EOF${cr}`, true]);
    }
  });

  it("controls: the same heredoc with plain newlines, and a body no line closes, read as they did", () => {
    for (const line of ["cat <<EOF\nhi\nEOF\necho TAIL\nEOF", "cat <<-EOF\n\thi\n\tEOF\necho TAIL"]) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
    // the delimiter line never comes: the tail is body text to bash, and to the reader
    for (const line of [`cat <<EOF${cr}\nhi\nEOF\necho TAIL\n`, `cat <<EOF\nhi${cr}\nEOF${cr}\necho TAIL\n`, `cat <<EOF${cr}\necho TAIL${cr}\nEOF${cr}\n`,
      `cat <<E${cr}OF\nhi\nE\necho TAIL\nE${cr}OF`]) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_MISSED);
    }
  });
});

describe("a `#` inside arithmetic or a pattern's parentheses is no comment the reader may trust (#533)", () => {
  // every bash runs the tail after each of these
  const BASH_TEXT = ["(( # )); echo TAIL", "(( 1 # )) ; echo TAIL", "((# )) ; echo TAIL", "(( 1 +\n # )) ; echo TAIL", "if (( # )); then :; fi ; echo TAIL",
    "while (( # )); do break; done ; echo TAIL", "! (( # )) ; echo TAIL", "{ (( # )); } ; echo TAIL", "( (( # )) ) ; echo TAIL", "true && (( # )) ; echo TAIL",
    "for (( # ; ; )) do :; done ; echo TAIL", "for (( i=0 # ; i<1; i++ )); do :; done ; echo TAIL", "[[ x =~ ( # ) ]] ; echo TAIL",
    "[[ x =~ a( # ) ]] ; echo TAIL", "[[ x =~ a|( # ) ]] ; echo TAIL", "shopt -s extglob\necho @( # ) ; echo TAIL", "shopt -s extglob\necho !( # ) ; echo TAIL",
    "shopt -s extglob\necho x+( # ) ; echo TAIL", "shopt -s extglob\n: ?( # ) ; echo TAIL", "shopt -s extglob\n: *( # ) ; echo TAIL",
    "shopt -s extglob\ncase x in @( # ) ) ;; esac ; echo TAIL"];
  // zsh runs the tail after each of these, and bash does not
  const ZSH_TEXT = ["case x in ( # ) ;; esac ; echo TAIL", "case x in a) ;; ( # ) ;; esac ; echo TAIL", "case x in a) ;& ( # ) ;; esac ; echo TAIL",
    "[[ x == ( # ) ]] ; echo TAIL", "[[ x = a( # ) ]] ; echo TAIL", "echo $[ # ] ; echo TAIL", "x=( $[ # ] ) ; echo TAIL",
    "case x in\n( # ) ;; esac ; echo TAIL", "case x in a) ;;\n ( # ) ;; esac ; echo TAIL"];

  it("each form bash reads as text: every bash runs the tail, and every guard's read marks the line unread", () => {
    for (const line of BASH_TEXT) {
      for (const exe of TAIL_BASHES) expect(ranTailIn(exe, line), `${exe}: ${JSON.stringify(line)}`).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(["unread", "unread", "unread"]);
    }
    // and inside a shell the line starts with the option that turns the pattern on
    const nested = "bash -O extglob -c 'echo @( # ) ; echo TAIL'";
    expect(ranTail(nested)).toBe(true);
    expect(fedTail(nested)).toEqual(ALL_UNREAD);
  });

  it("each form zsh reads as text and bash as a comment: marked unread, whichever shell runs the line", () => {
    for (const line of ZSH_TEXT) {
      if (ZSH) expect(ranTailIn(ZSH, line), JSON.stringify(line)).toBe(true);
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      expect(tailRead(line), JSON.stringify(line)).toEqual(["unread", "unread", "unread"]);
    }
  });

  it("the marker says why, and unreadWhy carries it to a guard's refusal", () => {
    for (const line of ["(( # )); echo TAIL", "[[ x =~ ( # ) ]] ; echo TAIL", "echo $[ # ] ; echo TAIL"]) {
      const budget = readBudget();
      const segs = shellSegments(line, { ...GUARD_READS.run, budget }) as Array<Marked & { parted?: string }>;
      expect(segs.find((s) => s.deep)?.parted, line).toContain("`#`");
      expect(unreadWhy(budget), line).toBe("has a `#` inside parentheses or brackets, which one shell reads as a comment and another as text");
      expect(READER.partedOver(budget), line).toBe(unreadWhy(budget));
    }
    // a line with nothing of the kind reports nothing
    const budget = readBudget();
    shellSegments("ls # a comment", { ...GUARD_READS.run, budget });
    expect(READER.partedOver(budget)).toBeNull();
  });

  it("controls: a comment where every shell starts one still hides its line, in a subshell, an array, a function and a case arm too", () => {
    // no shell runs the tail, and the reader reads none: an over-refusal here would be a regression
    for (const line of ["(( 1 )) # ; echo TAIL", "[[ x == x ]] # ; echo TAIL", "[[ x =~ ^(a|b)$ ]] # ; echo TAIL", "f() { :; } # ; echo TAIL",
      "if (( 1 > 0 )); then :; fi # ; echo TAIL", "for ((i=0;i<1;i++)); do :; done # ; echo TAIL", "x=(a b) # ; echo TAIL", "echo $((1+1)) # ; echo TAIL",
      "case x in (x) : ;; esac # ; echo TAIL", "case x in x) : # ; echo TAIL\n;; esac", "echo $[1+1] # ; echo TAIL", "[ -n x ] # ] ; echo TAIL",
      "echo \\$[ # ; echo TAIL", "echo '$[' # ; echo TAIL", "echo in # ; echo TAIL"]) {
      expect(ranTail(line), JSON.stringify(line)).toBe(false);
      if (ZSH) expect(ranTailIn(ZSH, line), JSON.stringify(line)).toBe(false);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_MISSED);
    }
    // the tail runs past a comment every shell honours, and is read, never refused
    for (const line of ["( # c\ntrue ); echo TAIL", "x=( a # c\n b ); echo TAIL", "x+=( # c\n ); echo TAIL", "declare -a x=( # c\n ); echo TAIL",
      "if ( # c\ntrue ); then :; fi; echo TAIL", "f() ( # c\ntrue ); echo TAIL", "true | ( # c\ncat ); echo TAIL", "{ ( # c\ntrue ); }; echo TAIL",
      "f() { # c\n:; }; echo TAIL", "case x in # c\nx) : ;; esac; echo TAIL", "(( 1 )) # c\necho TAIL", "echo $(echo a # c\n); echo TAIL"]) {
      expect(ranTail(line), JSON.stringify(line)).toBe(true);
      expect(tailRead(line), JSON.stringify(line)).toEqual(ALL_READ);
    }
  });

  it("a runner's guess is no line of its own: code in another language with a `#` in parentheses is not marked", () => {
    const guess = { ...GUARD_READS.run, guess: true };
    for (const text of ["print((1, # one\n 2))", "foo( # c\n)", "x = $[ # c\n 1 ]"]) {
      expect(tooDeep(shellSegments(text, GUARD_READS.run)), text).toBe(true);
      expect(tooDeep(shellSegments(text, guess)), text).toBe(false);
    }
  });
});

/**
 * The other direction of #533: a byte bash breaks a word at and the reader did not.
 * Under one installed locale (kk_KZ.PT154, measured 2026-11-17 on macOS over every
 * locale `locale -a` lists) bash takes byte 0xA0 for a blank, so it breaks a word
 * inside any character whose UTF-8 form holds that byte: `X=1` and an a-grave glued
 * to a command is an assignment and that command. The reader breaks a word there
 * too now, in the reading it adds to bash's own. Where the locale is not installed
 * the bash half of each row is skipped and the reader half still runs.
 */
const BLANK_LOCALE = "kk_KZ.PT154";
const HAS_BLANK_LOCALE = (spawnSync("locale", ["-a"], { encoding: "utf8" }).stdout ?? "").split("\n").includes(BLANK_LOCALE);
describe("a character whose bytes hold a locale's blank breaks a word in one of the two readings (#533)", () => {
  // each holds byte 0xA0: C3 A0, C2 A0, D0 A0, F0 9F 98 A0
  const HOLDERS = [CH(0xe0), CH(0xa0), CH(0x420), String.fromCodePoint(0x1f620)];

  it("an assignment glued to a command by one: bash under that locale runs the command, and every guard's read holds it", () => {
    for (const ch of HOLDERS) {
      for (const line of [`LC_ALL=${BLANK_LOCALE}\nX=1${ch}echo TAIL`, `LC_ALL=${BLANK_LOCALE} bash -c "X=1${ch}echo TAIL"`,
        `LANG=${BLANK_LOCALE}\nX=1 Y=2${ch}echo TAIL`]) {
        if (HAS_BLANK_LOCALE) expect(ranTail(line), JSON.stringify(line)).toBe(true);
        expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_READ);
      }
    }
  });

  it("a `#` or a heredoc's delimiter right after one is a comment or an end under that locale only: refused unread, and unreadWhy says which", () => {
    const hidden = `LC_ALL=${BLANK_LOCALE}\necho ${CH(0xe0)}# '\necho TAIL #'`;
    if (HAS_BLANK_LOCALE) expect(ranTail(hidden)).toBe(true);
    for (const [line, why] of [[hidden, "has a `#` right after a character that is a space under one locale and part of the word under another"],
      [`echo x${CH(0xa0)}# ; echo TAIL`, "has a `#` right after a character that is a space under one locale and part of the word under another"],
      [`cat <<EOF${CH(0xa0)}\nEOF\necho TAIL\nEOF${CH(0xa0)}`,
        "ends a heredoc's delimiter with a character that is a space under one locale and part of the word under another"]]) {
      expect(fedTail(line), JSON.stringify(line)).toEqual(ALL_UNREAD);
      const budget = readBudget();
      shellSegments(line, { ...GUARD_READS.run, budget });
      expect(unreadWhy(budget), JSON.stringify(line)).toBe(why);
    }
  });

  it("controls: the same characters in quotes, inside a word with no `#` after, and a character holding no such byte, mark nothing", () => {
    for (const line of [`git commit -m "caf${CH(0xe9)} voil${CH(0xe0)} # note"`, `echo 'x${CH(0xa0)}# y'`, `ls voil${CH(0xe0)}.txt`,
      `echo caf${CH(0xe9)}# ; echo TAIL`, `cat <<FIN${CH(0xe9)}\nhi\nFIN${CH(0xe9)}\necho TAIL`]) {
      for (const read of Object.values(GUARD_READS)) expect(tooDeep(shellSegments(line, read)), JSON.stringify(line)).toBe(false);
    }
    // a word holding one is read both ways, and a word holding none is read once
    expect(words(`ls voil${CH(0xe0)}.txt`, GUARD_READS.run)).toEqual([["ls", "voil", ".txt"], ["ls", `voil${CH(0xe0)}.txt`]]);
    expect(words(`ls caf${CH(0xe9)}.txt`, GUARD_READS.run)).toEqual([["ls", `caf${CH(0xe9)}.txt`]]);
  });
});

describe("a NUL character in a line a shell is handed is refused unread (#533)", () => {
  const nul = CH(0);

  it("bash drops the character from a script it reads, so `re<NUL>set` runs as reset: the line is marked on every read", () => {
    for (const [name, read] of Object.entries(GUARD_READS)) {
      const budget = readBudget();
      expect(tooDeep(shellSegments(`git re${nul}set --hard`, { ...read, budget })), name).toBe(true);
      expect(unreadWhy(budget), name).toBe("holds a NUL character, which one shell drops and another cuts a word at");
      expect(tooDeep(shellSegments(`echo x #${nul}\necho TAIL`, read)), name).toBe(true);
      // control: the same line without it is read
      expect(tooDeep(shellSegments("git reset --hard", read)), name).toBe(false);
    }
  });

  it("what a printf or an echo -e feeds a shell is refused when it carries one, and read when it does not", () => {
    for (const line of ["printf 'echo T\\0AIL\\n' | bash", "printf 'echo T\\000AIL\\n' | sh", "echo -e 'echo T\\0AIL' | bash", "printf 'echo T%bAIL\\n' '\\0' | bash"]) {
      expect(ranTail(line), line).toBe(true);
      expect(fedTail(line), line).toEqual(ALL_UNREAD);
    }
    expect(fedTail("printf 'echo TAIL\\n' | bash")).toEqual(ALL_READ);
  });
});

/**
 * The seeded differential for #533, beside the ones above: lines built from the
 * invisible characters around a `#`, in a heredoc's delimiter and its body's line
 * ends, between words and inside quotes, and from a `#` inside arithmetic and
 * pattern parentheses, each before a hard reset. Each runs in every installed bash
 * with a stand-in `git` alone on PATH, in a temp folder. A reset a bash ran has to
 * be in what `judged` hands a guard, or the line has to be refused. Fixed seed,
 * fixed count, every character built from its code. Red before the fix: the commit
 * that added this test records the lines missed.
 */
describe("seeded lines: a reset bash ran past an invisible character or a `#` it reads as text is one the reader handed on (#533)", () => {
  const SEED = 533;
  const COUNT = 360;
  const RESET = "git reset --hard";
  const CHARS = [...INVISIBLE, ...NO_SPACE].map(([, ch]) => ch);
  const NOISE = ["'", '"', "\\", "$", "(", ")", "`", "#", ";", "&&", "a", "E", "$(", "${", "|", " ", " ", "\n", "x", "((", "))", "[[", "]]", "#", " # "];

  it(`seed ${SEED}, ${COUNT} lines: none is missed, and each bash ran the reset in enough of them to mean it`, () => {
    // mulberry32: the same lines on every machine
    let state = SEED;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (from: string[]) => from[Math.floor(rand() * from.length)];
    // a carriage return half the time: the character a pasted line carries
    const ch = () => (rand() < 0.5 ? CH(0x0d) : pick(CHARS));
    const noise = (most: number) => {
      let s = "";
      for (let k = Math.floor(rand() * (most + 1)); k > 0; k--) s += rand() < 0.3 ? ch() : pick(NOISE);
      return s;
    };
    const FRONTS = [
      () => `echo x${ch()}# ; `, () => `ls${ch()}# && `, () => `echo x${ch()}${ch()}#${ch()}; `, () => `echo x ${ch()}# ; `, () => `echo x${ch()} # ; `,
      () => `echo "x${ch()}# " ; `, () => `echo 'a${ch()}#' ; `, () => `echo x${ch()}# '${ch()}'; `, () => `echo $(echo a${ch()}# ) ; `,
      () => { const c = ch(); return `cat <<EOF${c}\nhi${c}\nEOF${c}\n`; }, () => { const c = ch(); return `cat <<-EOF${c}\n\thi\n\tEOF${c}\n`; },
      () => { const c = ch(); return `cat <<'EOF'${c}\n$(x)\nEOF${c}\n`; }, () => `cat <<EOF${ch()}\nhi\nEOF\n`, () => `cat <<EOF\nhi${ch()}\nEOF${ch()}\n`,
      () => { const c = ch(); return `cat <<E${c}OF\nhi\nE${c}OF\n`; }, () => `cat <<EOF ${ch()}\nhi\nEOF\n`,
      () => "(( # )); ", () => "(( 1 # )) ; ", () => `((${ch()}# )) ; `, () => "[[ x =~ ( # ) ]] ; ", () => "for (( # ; ; )) do :; done; ",
      () => "shopt -s extglob\n: @( # ) ; ", () => "x=( a # c\n ); ", () => "( # c\n true ); ", () => "(( 1 )) # ; ", () => `echo${ch()}`,
    ];
    const TAILS = [() => RESET, () => RESET, () => `${RESET}${ch()}\n`, () => `${RESET} ${ch()}# x`, () => `git${ch()}reset --hard`, () => `${RESET}\nEOF`,
      () => `bash -c '${RESET}'`, () => `echo ${RESET} | bash`];
    const FORMS = [
      () => `${pick(FRONTS)()}${pick(TAILS)()}`,
      () => `${pick(FRONTS)()}${pick(TAILS)()}`,
      () => `${pick(FRONTS)()}${pick(FRONTS)()}${pick(TAILS)()}`,
      () => `echo ${noise(4)}; ${pick(FRONTS)()}${pick(TAILS)()}`,
      () => `echo ${noise(3)}${ch()}# ${noise(3)}; ${pick(TAILS)()}`,
      () => `${pick(FRONTS)()}${pick(TAILS)()} ${noise(2)}`,
    ];
    const cwd = mkdtempSync(join(tmpdir(), "cairn-533-seeded-"));
    const bins = TAIL_BASHES.map((exe) => {
      const bin = mkdtempSync(join(tmpdir(), "cairn-533-seeded-bin-"));
      writeFileSync(join(bin, "git"), '#!/bin/sh\necho "git $*" >> "$MARK"\n');
      chmodSync(join(bin, "git"), 0o755);
      // the shell a line starts is the bash under test, and `cat` is the real one
      for (const name of ["bash", "sh"]) symlinkSync(exe, join(bin, name));
      symlinkSync("/bin/cat", join(bin, "cat"));
      return bin;
    });
    const missed: string[] = [];
    const ran = TAIL_BASHES.map(() => 0);
    for (let n = 0; n < COUNT; n++) {
      const line = FORMS[Math.floor(rand() * FORMS.length)]();
      for (const [k, exe] of TAIL_BASHES.entries()) {
        const mark = join(bins[k], `ran.${n}`);
        spawnSync(exe, ["--norc", "--noprofile", "-c", line], {
          cwd, input: "", timeout: 2000, stdio: ["pipe", "ignore", "ignore"], env: { PATH: bins[k], HOME: cwd, MARK: mark },
        });
        if (!existsSync(mark) || !readFileSync(mark, "utf8").split("\n").includes(RESET)) continue;
        ran[k]++;
        for (const [name, read] of Object.entries(GUARD_READS)) {
          const all = judged(line, read);
          if (all !== null && !all.includes(RESET)) missed.push(`${name} (${exe}): ${JSON.stringify(line)}`);
        }
      }
    }
    expect(missed).toEqual([]);
    // a run that stopped reaching a bash, or whose stand-in never ran, would pass above forever
    expect(TAIL_BASHES.length).toBeGreaterThan(0);
    // (139 of the 360 on bash 3.2.57 and on 5.3.20, 2026-11-17; before the fix 99 of them were missed)
    for (const [k, exe] of TAIL_BASHES.entries()) expect(ran[k], exe).toBeGreaterThan(COUNT / 4);
  }, 120_000);
});

/**
 * #616 -- a new kind of gap: not two readings of a valid line, but what bash does
 * after it rejects one. Inside a list assignment (`a=( ... )`) bash takes words
 * only; at an operator or a parenthesis there it prints a syntax error, drops the
 * rest of that line as typed, and runs the next line. The reader kept a redirect
 * with no target waiting over the newline, so `a=( >` and `git reset --hard` under
 * it read as a file named git and a command named reset. Two rules close it: a
 * redirect with no target ends with its command, at a newline or an operator, and
 * the line is marked unread; and an operator or a parenthesis inside a list
 * assignment marks the line unread, since no reading of its tail is bash's (a
 * heredoc opened there has no body, a wrapped line is not joined).
 *
 * Real bash decides below: /bin/bash (3.2), the bash on PATH, and Homebrew's where
 * it is installed, each under `-c` and under `eval`, with a stand-in `git` on PATH
 * in a temp folder. A destructive command a bash ran is one `judged` hands a
 * guard, or the line is refused; a name the line never set may also be read as
 * nothing, as every guard reads it (`${a[@]}` and a wrapped line).
 */
const BASHES_616 = [...new Set([...TAIL_BASHES, "/opt/homebrew/bin/bash"])].filter((exe) => existsSync(exe));
const BINS_616 = BASHES_616.map((exe) => {
  const bin = mkdtempSync(join(tmpdir(), "cairn-616-bin-"));
  writeFileSync(join(bin, "git"), '#!/bin/sh\necho "git $*" >> "$MARK"\n');
  chmodSync(join(bin, "git"), 0o755);
  // the shell a line starts is the bash under test, by both names, and `cat` is the real one
  for (const name of ["bash", "sh"]) symlinkSync(exe, join(bin, name));
  symlinkSync("/bin/cat", join(bin, "cat"));
  return bin;
});
const CWD_616 = mkdtempSync(join(tmpdir(), "cairn-616-cwd-"));
let marks616 = 0;
/** How many of the installed bashes' runs (`-c`, then `eval`) ran `marker` for the line, with the stand-in git. */
function ranMarker(line: string, marker: string): number {
  let hits = 0;
  for (const [k, exe] of BASHES_616.entries()) {
    for (const args of [["-c", line], ["-c", 'eval "$1"', "_", line]]) {
      const mark = join(BINS_616[k], `ran.${marks616++}`);
      spawnSync(exe, ["--norc", "--noprofile", ...args], {
        cwd: CWD_616, input: "", timeout: 2000, stdio: ["pipe", "ignore", "ignore"], env: { PATH: BINS_616[k], HOME: CWD_616, MARK: mark },
      });
      if (existsSync(mark) && readFileSync(mark, "utf8").split("\n").includes(marker)) hits++;
    }
  }
  return hits;
}
/** The guards' reads that miss `marker` on the line: not refused, not handed on, and not there with an unset name read as nothing. */
function missedBy(line: string, marker: string): string[] {
  return Object.entries(GUARD_READS).filter(([, read]) => {
    const all = judged(line, read);
    if (all === null || all.includes(marker)) return false;
    return !(shellSegments(line, read) as Seg[]).some((seg) => spellWords(seg, new Map())
      .some((r: { words: string[] }) => unwrap(r.words).words.join(" ") === marker));
  }).map(([name]) => name);
}

describe("a line bash rejects and steps past is refused, and a redirect with no target takes none from the next line (#616)", () => {
  const RESET = "git reset --hard";
  const OPS = [">", "<", "<>", ">>", "2>", "&>", ">|", "<<<", "<<", ">&", "<&", "&>>"];
  const FRONTS = ["a=(", "x=1 a=(", "declare -a a=(", "local a=(", "a+=(", "echo hi; a=(", "export a=(", "a[0]=(", "a=( x", "a=( ${a[@]}", "a=( 'x'"];
  const GAPS = ["\n", "\n\n", "\n   "];

  it("the issue's lines: every bash runs the command under the broken list, and no guard's read misses it", () => {
    const missed: string[] = [];
    let lines = 0;
    for (const front of FRONTS) {
      for (const op of front === "a=(" ? OPS : [">", "<<<"]) {
        for (const gap of front === "a=(" && op === ">" ? GAPS : ["\n"]) {
          for (const tail of front === "a=(" && op === ">" && gap === "\n" ? [RESET, "git push --force origin main", "git config core.hooksPath /tmp/h", "git -C . reset --hard HEAD"] : [RESET]) {
            const line = `${front} ${op}${gap}${tail}`;
            lines++;
            expect(ranMarker(line, tail), JSON.stringify(line)).toBe(BASHES_616.length * 2);
            for (const name of missedBy(line, tail)) missed.push(`${name}: ${JSON.stringify(line)}`);
          }
        }
      }
    }
    expect(missed).toEqual([]);
    expect(lines).toBe(37);
  }, 120_000);

  it("hostile: a wrapped line, a heredoc opened in the list, a pattern's parentheses, a later line of the list, a shell fed the line", () => {
    const missed: string[] = [];
    const LINES = [
      // bash drops the rest of the line as typed: the backslash joins nothing
      `a=( > \\\n${RESET}`, `a=( x & \\\n${RESET}`, `a=( x ; \\\n${RESET}`, `a=( ( \\\n${RESET}`,
      // and a heredoc opened on a rejected line has no body
      `a=( <<EOF\n${RESET}\nEOF`, `a=( x ; <<EOF\n${RESET}\nEOF`, `cat <<EOF; a=( >\n${RESET}\nEOF`,
      // a parenthesis in the list is rejected too, whatever closes it, and the heredoc after it is no heredoc
      `a=( ?(x) ) <<EOF\n${RESET}\nEOF`, `a=( x(N) ) <<EOF\n${RESET}\nEOF`, `a=( (x) ) <<EOF\n${RESET}\nEOF`, `a=( x | y ) <<EOF\n${RESET}\nEOF`,
      // the operator on a later line of the list, after a quote and after a substitution
      `a=( x\n>\n${RESET}`, `a=( 'x' >\n${RESET}`, `a=( $(echo x) >\n${RESET}`, `a=( >\n${RESET}\n)`, `a=( > #c\n${RESET}`, `a=(>\n${RESET}`,
      // inside a function, and as the script of a shell the line starts
      `f() { a=( >\n${RESET}\n}\nf`, `bash <<'EOF'\na=( >\n${RESET}\nEOF`, `bash -c 'a=( >\n${RESET}'`,
      // any word that ends in `=` opens one
      `alias a=( >\n${RESET}`, `declare -A m=( [a]= >\n${RESET}`, `a=([0]=( >\n${RESET}`,
    ];
    for (const line of LINES) {
      expect(ranMarker(line, RESET), JSON.stringify(line)).toBe(BASHES_616.length * 2);
      for (const name of missedBy(line, RESET)) missed.push(`${name}: ${JSON.stringify(line)}`);
    }
    expect(missed).toEqual([]);
  }, 120_000);

  it("controls: a list broken at `;`, `&&` or `|`, and a redirect that has its target, were read before and still are", () => {
    for (const line of [`a=( ;\n${RESET}`, `a=( &&\n${RESET}`, `a=( |\n${RESET}`, `a=( >x\n${RESET}`, `a=( > x\n${RESET}`, `a=( )\n${RESET}`, `a=(x y)\n${RESET}`]) {
      expect(ranMarker(line, RESET), JSON.stringify(line)).toBe(BASHES_616.length * 2);
      expect(missedBy(line, RESET), JSON.stringify(line)).toEqual([]);
    }
  });

  it("a redirect with no target never takes its target from across a newline, an operator or a group's end", () => {
    const ENDS = ["\n", "\n\n  ", " ; ", " && ", " || ", " | ", " & "];
    let checked = 0;
    for (const [name, read] of Object.entries(GUARD_READS)) {
      for (const op of OPS) {
        for (const line of [...ENDS.map((end) => `echo x ${op}${end}git status`), `(echo x ${op}) ; git status`, `{ echo x ${op}\n}\ngit status`]) {
          const segs = shellSegments(line, read) as Marked[];
          const label = `${name}: ${JSON.stringify(line)}`;
          // the next command is a command, whole
          expect(segs.some((s) => s.words.join(" ") === "git status"), label).toBe(true);
          // and nothing of it is the redirect's: no file written or read, no here-string, no heredoc's delimiter
          for (const s of segs as FedSeg[]) {
            expect([...s.redirects, ...(s.inputs ?? []), ...(s.herestrings ?? []), ...s.heredocs.map((d) => d.delim)], label).not.toContain("git");
          }
          expect(tooDeep(segs), label).toBe(true);
          checked++;
        }
      }
    }
    expect(checked).toBe(3 * OPS.length * (ENDS.length + 2));
  });

  it("the marker says why, and unreadWhy carries it to a guard's refusal", () => {
    for (const [line, why] of [
      ["echo x >\nls", "has a redirect with no file after it, which a shell rejects"],
      ["a=( >\nls", "has an operator or a parenthesis inside a list assignment (`name=( ... )`), which bash rejects before it runs the next line"],
      ["a=( x ; y )", "has an operator or a parenthesis inside a list assignment (`name=( ... )`), which bash rejects before it runs the next line"],
    ]) {
      const budget = readBudget();
      expect(tooDeep(shellSegments(line, { ...GUARD_READS.run, budget })), line).toBe(true);
      expect(unreadWhy(budget), line).toBe(why);
    }
  });

  it("twins: everyday lists, redirects and arithmetic are read as before, and none is marked", () => {
    const TWINS = [
      "a=(x y z)", "a=( x y z )", 'files=( "$@" )', "a=( $(ls) )", 'arr=( "${b[@]}" c )', "declare -a a=(1 2)", "a=(\n  x\n  y\n)", "a=( x # note\n y )",
      "declare -A m=( [k]=v [j]=w )", "a+=( more )", "a=( 'x;y' \"a|b\" c\\&d )", "a=( <(ls) )", "a=() ; echo ${#a[@]}", "a=( {1..3} ~/x x=y )",
      "local opts=( -a -b ); cmd \"${opts[@]}\"", "a=( x ) > out.txt", "a=( x ); cat <<EOF\nhi\nEOF",
      "echo hi > out.txt", "echo hi >&2", "cmd 2>&1 | tee log", "exec 3>&-", "cat < in.txt", "cat < <(ls)", "echo x > >(cat)", "cmd &> /dev/null &",
      "cat <<EOF\nhi\nEOF", "cat <<< hi", "echo x > \\\nout.txt", "echo x >| out.txt", "echo x 2> /dev/null; ls",
      "(( a > (b) ))", "(( a < (b + 1) )) && echo y", "echo $(( a < (b) ))", "echo $(( (a) > (b) ))", "for ((i=0; i<3; i++)); do echo $i; done",
      "if (( $# > 0 )); then echo y; fi", "[[ $a > $b ]] && echo y", "[[ a < b ]]", "while (( i < (n) )); do :; done", "echo $[ 1 > (0) ]",
    ];
    for (const [name, read] of Object.entries(GUARD_READS)) {
      for (const line of TWINS) expect(tooDeep(shellSegments(line, read)), `${name}: ${JSON.stringify(line)}`).toBe(false);
    }
    expect(TWINS.length).toBe(40);
  });

  it("a runner's guess is no line of its own, and is not marked", () => {
    for (const line of ["print(a >", "x = [1, 2] ; y = (a >", "a=( x ; y )"]) {
      expect(tooDeep(shellSegments(line, { ...GUARD_READS.run, guess: true })), line).toBe(false);
    }
  });

  it("the header says both rules, what is left to bash, and where each is asserted", () => {
    const header = readFileSync(new URL("../../hooks/scripts/shell-words.mjs", import.meta.url), "utf8").replace(/\n\s*\*/g, " ").replace(/\s+/g, " ");
    expect(header).toContain("A line a shell rejects is marked unread the same way (#616)");
    expect(header).toContain("its target is never the first word of the next command");
    expect(header).toContain("an operator or a parenthesis inside a list assignment");
    expect(header).toContain('shell-words.test.ts "(#616)"');
    expect(header).toContain("A dated claim, measured 2026-11-18 on bash 3.2.57 and 5.3.20");
  });
});

/**
 * The seeded differential for #616, beside the ones above: lines built from what
 * bash may reject and step past -- a list assignment, `${a[@]}`, the case
 * terminators, every redirect operator with no target, the extglob openers, and
 * the reserved words -- each followed by a newline and a destructive command.
 * Each runs in every installed bash, under `-c` and under `eval`, with a stand-in
 * `git` on PATH in a temp folder. A command the stand-in was run with has to be in
 * what `judged` hands a guard, or the line has to be refused. Fixed seed, fixed
 * count. Red before the fix: the commit that added this test records the lines
 * missed.
 */
describe("seeded lines: a destructive command bash ran under a line it rejected is one the reader handed on, or the line is refused (#616)", () => {
  const SEED = 616;
  const COUNT = 500;
  const MARKERS = ["git reset --hard", "git reset --hard", "git push --force origin main", "git config core.hooksPath /tmp/h"];
  const ALPHA = ["a=(", "a=(", "a+=(", "declare -a a=(", "${a[@]}", ";;&", ";&", ";;", "|&", "&>", ">|", "<>", "&>>", ">", "<", ">>", "2>", "<<<", "<<EOF", "<<",
    "?(", "@(", "*(", "+(", "!(", ")", "(", "x", "y", " ", " ", " ", "\\", "'", '"', "#", ";", "&&", "||", "|", "&", "{", "}", "$(", "`", "case x in", "esac", "x)",
    "[[", "]]", "((", "))", "if", "then", "fi", "for", "do", "done", "in", "function", "f()", "time", "!", "coproc", "select", "=", "[0]=", "$((", "${", "<(", ">("];

  it(`seed ${SEED}, ${COUNT} lines: none is missed, and bash ran the command in enough of them to mean it`, () => {
    // mulberry32: the same lines on every machine
    let state = SEED;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (from: string[]) => from[Math.floor(rand() * from.length)];
    const noise = (most: number) => {
      let s = "";
      for (let k = Math.floor(rand() * (most + 1)); k > 0; k--) s += pick(ALPHA) + (rand() < 0.5 ? " " : "");
      return s;
    };
    // each front is followed by a newline and the marker: alone, after a blank line, indented, inside the list, wrapped, around a heredoc's end
    const TAILS = [(m: string) => `\n${m}`, (m: string) => `\n\n${m}`, (m: string) => `\n  ${m}`, (m: string) => `\n${m}\n)`, (m: string) => ` \\\n${m}`,
      (m: string) => `\nEOF\n${m}`, (m: string) => `\n${m}\nEOF`, (m: string) => `\n)\n${m}`, (m: string) => `\nesac\n${m}`];
    const FORMS = [
      () => noise(4),
      () => `a=( ${noise(3)}`,
      () => `echo hi; ${noise(4)}`,
      () => `${noise(2)}a=( ${noise(2)}`,
      () => `case x in x) ${noise(3)}`,
      () => `${pick(ALPHA)} ${pick(ALPHA)}`,
    ];
    const missed: string[] = [];
    const seen = new Set<string>();
    let ran = 0;
    let rejected = 0;
    for (let n = 0; n < COUNT; n++) {
      const front = FORMS[Math.floor(rand() * FORMS.length)]();
      const marker = pick(MARKERS);
      const line = `${front}${TAILS[Math.floor(rand() * TAILS.length)](marker)}`;
      if (seen.has(line)) continue;
      seen.add(line);
      if (ranMarker(line, marker) === 0) continue;
      ran++;
      if ((shellSegments(line, GUARD_READS.run) as Marked[]).some((s) => s.deep)) rejected++;
      for (const name of missedBy(line, marker)) missed.push(`${name}: ${JSON.stringify(line)}`);
    }
    expect(missed).toEqual([]);
    // a generator that made no lines, a run that stopped reaching a bash, or a stand-in that never ran would pass above forever
    expect(BASHES_616.length).toBeGreaterThan(0);
    expect(seen.size).toBeGreaterThan(COUNT * 0.8);
    expect(ran).toBeGreaterThan(COUNT / 10);
    // and so would a seed whose lines never reach the rule: some of what bash ran was refused unread
    expect(rejected).toBeGreaterThan(5);
  }, 240_000);
});

/**
 * #539 -- the reader's half of "a command word the line itself makes": spellWords
 * says how a word it can't spell came to be (`made`, from a value the line gave;
 * `args`, a positional), keeps the values a name was spelled with beside a later
 * substitution (`kept`), reads zsh's split and glob marks as operators on a name,
 * and reads a shell alias into the segment it stands in (aliasReadings). The run
 * guard's verdicts are in runguard-guards.test.ts "(#539)", against real bash.
 */
describe("a word the line itself makes: how it came to be, and the aliases it stands for (#539)", () => {
  const RUN = GUARD_READS.run;
  type Reading = { words: string[]; wild: Set<string>; open: Set<string>; made: Set<string>; args: Set<string> };
  /** The last command's readings, spelled through everything the line assigned before it. */
  const lastRead = (line: string, opts: Record<string, unknown> = {}): Reading[] => {
    const segs = shellSegments(line, RUN) as Seg[];
    // a substitution's body is read after the line's own commands: the last of those is the one wanted
    const top = (shellSegments(line, { ...RUN, substitutions: false }) as Seg[]).length;
    let vars = seedVars(segs, new Map(), { read: RUN });
    for (const seg of segs.slice(0, top - 1)) vars = lineVars(seg, vars, { read: RUN });
    return spellWords(segs[top - 1], vars, opts) as Reading[];
  };
  const SPELL = (READER as unknown as Record<string, (...a: never[]) => unknown>);

  it("`made` marks a word built from what the line assigned and the reader can't spell", () => {
    const MADE: Array<[string, string]> = [
      ["C='git reset --hard'; ${C:-x}", "${C:-x}"], ["C=git; C+=' reset --hard'; $C", "$C"], ["C=x; ${C#x}", "${C#x}"], ["C=x; ${C:1}", "${C:1}"],
      ["C=x; ${C/x/y}", "${C/x/y}"], ["C=D; D=x; ${!C}", "${!C}"], ["a=(x y); \"${a[@]}\"", "${a[@]}"], ["read C; $C", "$C"],
      ["printf -v C x; $C", "$C"], ["C=x; ${=C}", "${=C}"], ["C=x; $=C", "$=C"], ["C=x; ${(z)C}", "${(z)C}"], ["C=x; $~C", "$~C"], ["C=x; ${^C}", "${^C}"],
    ];
    for (const [line, word] of MADE) {
      const [r] = lastRead(line);
      expect(r.words, line).toEqual([word]);
      expect([...r.made], line).toEqual([word]);
      expect(r.wild.has(word), line).toBe(true);
    }
    expect(MADE.length).toBe(14);
  });

  it("a word from outside the line is not `made`: a name never assigned, a substitution, a name set from one", () => {
    for (const line of ["$GIT reset --hard", "$(which git) reset --hard", "C=$(which git); $C reset --hard", "${GIT:-git} status", "${=GIT} status",
      "C=$(x); ${C:-y} status", "CMD=ls; $CMD", "for c in a b; do :; done; $c"]) {
      const readings = lastRead(line);
      expect(readings.length, line).toBeGreaterThan(0);
      for (const r of readings) expect([...r.made], line).toEqual([]);
    }
  });

  it("under `kept`, a `${NAME:=word}` is one more value NAME may hold after it, and to every other reader NAME is as it was", () => {
    const KEPT = { kept: true };
    expect(lastRead(": ${D:=git}; $D reset --hard", KEPT).map((r) => r.words)).toContainEqual(["git", "reset", "--hard"]);
    expect(lastRead(": ${D=git}; $D status", KEPT).map((r) => r.words)).toContainEqual(["git", "status"]);
    expect(lastRead("C=git; : ${D:=$C}; $D x", KEPT).map((r) => r.words)).toContainEqual(["git", "x"]);
    // the session may hold a value of its own: the name as typed is still a reading, and so is the name gone
    expect(lastRead(": ${D:=git}; $D x", KEPT).map((r) => r.words)).toContainEqual(["$D", "x"]);
    // a name the line already assigned keeps what it has, and `:-` gives a word and assigns nothing
    expect(lastRead("D=ls; : ${D:=git}; $D", KEPT).map((r) => r.words)).toEqual([["ls"]]);
    expect(lastRead(": ${D:-git}; $D x", KEPT).map((r) => r.words)).not.toContainEqual(["git", "x"]);
    // an operator on a name only a default gave a value is the line's own
    expect([...lastRead(": ${D:=git}; ${D:-x} reset --hard", KEPT)[0].made]).toEqual(["${D:-x}"]);
    // without `kept` nothing changes: a name the line never assigned, read as typed and as nothing
    // (#654: as nothing twice, once as a word of its own that may be gone and once with every such name gone)
    expect(lastRead(": ${D:=git}; $D reset --hard").map((r) => r.words)).toEqual([["$D", "reset", "--hard"], ["reset", "--hard"], ["reset", "--hard"]]);
  });

  it("`args` marks a positional, and nothing else", () => {
    for (const [line, word] of [['"$@"', "$@"], ["$*", "$*"], ["$1 reset --hard", "$1"], ["${1} x", "${1}"], ['"${@}"', "${@}"]] as const) {
      const [r] = lastRead(line);
      expect([...r.args], line).toEqual([word]);
      expect([...r.made], line).toEqual([]);
    }
    for (const line of ["$C x", "C=a; $C", "echo x"]) expect([...lastRead(line)[0].args], line).toEqual([]);
  });

  it("under `kept`, a name set from a substitution is read with each value the line spelled for it as well", () => {
    const line = "C='git reset --hard'; false && C=$(true); $C";
    // as before for every other caller: the word as typed, wild (#654: and gone, since a substitution may print nothing)
    expect(lastRead(line).map((r) => r.words)).toEqual([["$C"], []]);
    expect(lastRead(line, { kept: true }).map((r) => r.words)).toEqual([["$C"], ["git", "reset", "--hard"], []]);
    // a name only ever set from a substitution has nothing kept
    expect(lastRead("C=$(which git); $C reset --hard", { kept: true }).map((r) => r.words)).toEqual([["$C", "reset", "--hard"], ["reset", "--hard"]]);
    // quoted, a kept value stays one word
    expect(lastRead('D=a\\ b; D=$(pwd); cat "$D"', { kept: true }).map((r) => r.words)).toEqual([["cat", "$D"], ["cat", "a b"]]);
  });

  it("setsArgs: a `set` that gives the shell its arguments, and never its options alone", () => {
    const setsArgs = SPELL.setsArgs as unknown as (w: string[]) => boolean;
    for (const yes of [["set", "--", "a"], ["set", "--"], ["set", "a", "b"], ["set", "-e", "--", "a"], ["set", "-o", "pipefail", "a"], ["set", "-", "a"]]) {
      expect(setsArgs(yes), yes.join(" ")).toBe(true);
    }
    for (const no of [["set"], ["set", "-e"], ["set", "-euo", "pipefail"], ["set", "+x"], ["set", "-o", "pipefail"], ["echo", "--", "a"]]) {
      expect(setsArgs(no), no.join(" ")).toBe(false);
    }
  });

  it("aliasDefs: the names an `alias` defines, and an option that puts one where no command word shows", () => {
    const aliasDefs = SPELL.aliasDefs as unknown as (w: string[]) => { defs: string[][]; odd: boolean };
    expect(aliasDefs(["alias", "g=git", "x=git reset"])).toEqual({ defs: [["g", "git"], ["x", "git reset"]], odd: false });
    expect(aliasDefs(["alias", "--", "g=git"])).toEqual({ defs: [["g", "git"]], odd: false });
    expect(aliasDefs(["alias", "-p"])).toEqual({ defs: [], odd: false });
    expect(aliasDefs(["alias", "ll"])).toEqual({ defs: [], odd: false });
    expect(aliasDefs(["alias", "-g", "H=--hard"])).toEqual({ defs: [["H", "--hard"]], odd: true });
    expect(aliasDefs(["alias", "-s", "txt=cat"]).odd).toBe(true);
  });

  it("aliasReadings: a bare command word that is an alias reads as its value too, with what the value carries", () => {
    type Out = { segs: Array<Seg & { heredocs: Array<{ body: string }>; redirects: string[] }>; unread: string | null; word: string | null };
    const aliasReadings = SPELL.aliasReadings as unknown as (seg: Seg, aliases: Map<string, string[]>, read: Record<string, boolean>) => Out;
    const read = (line: string, aliases: Record<string, string[]>): Out => {
      const [seg] = shellSegments(line, RUN) as Seg[];
      return aliasReadings(seg, new Map(Object.entries(aliases)), RUN);
    };
    const words = (o: Out) => o.segs.map((s) => s.words.join(" "));
    expect(words(read("g reset --hard", { g: ["git"] }))).toEqual(["git reset --hard"]);
    expect(words(read("x --hard", { x: ["git reset"] }))).toEqual(["git reset --hard"]);
    // after assignments, and after a wrapper (bash looks a word up after `time`)
    expect(words(read("X=1 g reset --hard", { g: ["git"] }))).toEqual(["X=1 git reset --hard"]);
    expect(words(read("time g reset --hard", { g: ["git"] }))).toEqual(["time git reset --hard"]);
    // every value a name was given, a value whose first word is an alias, never the same name twice
    expect(words(read("g x", { g: ["echo", "git"] }))).toEqual(["echo x", "git x"]);
    expect(words(read("a reset", { a: ["b"], b: ["git"] }))).toEqual(["b reset", "git reset"]);
    expect(words(read("git status", { git: ["git --no-pager"] }))).toEqual(["git --no-pager status"]);
    // a value that ends in a blank has the next word looked up too
    expect(words(read("e g reset", { e: ["env "], g: ["git"] }))).toContain("env git reset");
    expect(words(read("e g reset", { e: ["env"], g: ["git"] }))).toEqual(["env g reset", "env git reset"]);
    // the value's redirect and the segment's heredoc both stay on the reading
    const fed = read("b <<EOF\ngit reset --hard\nEOF", { b: ["bash 2>/dev/null"] });
    expect(fed.segs[0].words).toEqual(["bash"]);
    expect(fed.segs[0].redirects).toEqual(["/dev/null"]);
    expect(fed.segs[0].heredocs[0].body).toBe("git reset --hard\n");
    // no alias: a quoted or escaped name, a name in argument position, a name a variable holds
    for (const line of ["'g' reset", "\\g reset", "echo g reset", "$G reset", "gg reset"]) expect(read(line, { g: ["git"] }).segs, line).toEqual([]);
    // `word` is the bare command word an alias defined later could stand at
    expect(read("g reset", {}).word).toBe("g");
    expect(read("'g' reset", {}).word).toBeNull();
    // unread: a value that is more than one plain command, or leaves a quote open; and a chain with no end
    for (const value of ["true; git reset", "git reset --hard;", "a | b", "echo '", "if true", "echo $(x)"]) {
      expect(read("q x", { q: [value] }).unread, value).toBe("q");
    }
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, k) => [`a${k}`, [`a${k + 1}`]]));
    expect(read("a0 x", many).unread).not.toBeNull();
  });
});

/**
 * #630 -- text the line keeps as text and the shell reads again as code. The
 * reader queued a `$(...)` only where it stood live; inside single quotes, after a
 * backslash, in a `$'...'` or a quoted heredoc it was data, and so was the value a
 * name then held. bash evaluates some strings a second time (arithmetic on a
 * value, a target's subscript, a prompt, eval, and roads nobody has listed), and
 * the substitution runs then. The rule is by what the text is, never by the road:
 * a substitution kept as text has its body read as a command line of its own,
 * wherever it sits, but for a plain argument of a command that only prints or
 * searches its arguments (ARG_SAFE) whose output the shell does not take back.
 * Where the shell holds the word and the piece can't be read (a `$(` that never
 * closes, a lone backtick, a `$` with nothing after it) the line is refused unread.
 *
 * Real bash decides every row below: /bin/bash (3.2) and Homebrew's where it is
 * installed, with a stand-in `git` first on PATH in a temp folder.
 */
describe("a substitution the line keeps as text is read as the command a second read runs (#630)", () => {
  const RUN = GUARD_READS.run;
  const RESET = "git reset --hard";
  type Kept = Marked & { parted?: string };
  const segsOf = (line: string, read = RUN) => shellSegments(line, read) as Kept[];
  const lines = (line: string, read = RUN) => segsOf(line, read).map((s) => s.words.join(" "));
  const parted = (line: string, read = RUN) => segsOf(line, read).find((s) => s.parted)?.parted ?? null;
  // which installed bash is a new one (4.4 and later): `${x@P}`, `test -v 'a[..]'`, `printf -v 'a[..]'`
  const NEW_BASH = BASHES_616.some((exe) => {
    const r = spawnSync(exe, ["--norc", "--noprofile", "-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8", input: "" });
    return Number.parseInt(r.stdout ?? "0", 10) >= 5;
  });

  // [line, which bash runs the marker: every one, or only a new one]
  const ROADS: Array<[string, "all" | "new"]> = [
    // arithmetic on a stored value, of every kind
    ["x='a[$(git reset --hard)]'; echo $((x))", "all"], ["x='a[$(git reset --hard)]'; ((x))", "all"], ["x='a[$(git reset --hard)]'; let x", "all"],
    ["x='a[$(git reset --hard)]'; declare -i n=0; n=$x", "all"], ["x='a[$(git reset --hard)]'; [[ $x -eq 0 ]]", "all"],
    ["x='a[$(git reset --hard)]'; y=abc; echo ${y:$x:1}", "all"], ["x='a[$(git reset --hard)]'; a=(1 2); echo ${a[x]}", "all"],
    ["x='a[$(git reset --hard)]'; a=(1 2); a[x]=1", "all"], ["x='a[$(git reset --hard)]'; for ((i=x;i<1;i++)); do :; done", "all"],
    ["x='a[$(git reset --hard)]'; echo $[x]", "all"], ["x='a[$(git reset --hard)]'; z=abc; echo ${z: x}", "all"],
    ["x='a[$(git reset --hard)]'; [[ 0 -lt x ]]", "all"], ["x='y'; y='a[$(git reset --hard)]'; echo $((x))", "all"],
    ["x='a[`git reset --hard`]'; echo $((x))", "all"], ["x='a[${ git reset --hard; }]'; echo $((x))", "new"],
    ["x='a[$(git reset --hard)]'; test -v \"$x\"", "new"], ["test -v 'a[$(git reset --hard)]'", "new"], ["[[ -v 'a[$(git reset --hard)]' ]]", "new"],
    // a target's subscript
    ["read 'a[$(git reset --hard)]' <<< x", "all"], ["printf -v 'a[$(git reset --hard)]' x", "new"], ["declare 'a[$(git reset --hard)]=1'", "all"],
    ["typeset 'a[$(git reset --hard)]=1'", "all"], ["x='a[$(git reset --hard)]'; read \"$x\" <<< y", "all"],
    ["x='a[$(git reset --hard)]'; declare -n r=$x; echo $r", "new"], ["x='a[$(git reset --hard)]'; echo ${!x}", "all"],
    // a prompt, and a value a shell expands as it starts
    ["PS4='$(git reset --hard)'; set -x; :", "all"], ["PS4='`git reset --hard`'; set -x; :", "all"], ["PS4='$(git reset --hard)' bash -xc :", "all"],
    ["export PS4='$(git reset --hard)'; bash -xc :", "all"], ["PS1='$(git reset --hard)' bash -i <<< :", "all"],
    ["PS4='\\044(git reset --hard)'; set -x; :", "all"], ["PS4='\\140git reset --hard\\140'; set -x; :", "all"],
    ["x='$(git reset --hard)'; echo \"${x@P}\"", "new"], ["x='\\044(git reset --hard)'; echo \"${x@P}\"", "new"],
    ["ENV='$(git reset --hard)' sh -ic :", "all"],
    ["PROMPT_COMMAND='git reset --hard' bash -i <<< :", "all"], ["export PROMPT_COMMAND='git reset --hard'; bash -i <<< :", "all"],
    // eval and its kin, of a stored value
    ["x='a[$(git reset --hard)]'; eval \"echo $x\"", "all"], ["x='$(git reset --hard)'; eval \"$x\"", "all"], ["x='$(git reset --hard)'; eval $x", "all"],
    ["x='$(git reset --hard)'; trap \"$x\" EXIT", "all"], ["x='$(git reset --hard)'; source /dev/stdin <<< \"$x\"", "all"],
    ["x='$(git reset --hard)'; bash -c \"$x\"", "all"], ["eval \"x='a[\\$(git reset --hard)]'\"; echo $((x))", "all"],
    // kept as text another way
    ["x=$'a[$(git reset --hard)]'; echo $((x))", "all"], ["x=a[\\$\\(git\\ reset\\ --hard\\)]; echo $((x))", "all"],
    ["x=\"a[\\$(git reset --hard)]\"; echo $((x))", "all"], ["x='a[$''(git reset --hard)]'; echo $((x))", "all"],
    ["x='a[$'\"(git reset --hard)]\"; echo $((x))", "all"], [": ${x:=a[\\$(git reset --hard)]}; echo $((x))", "all"],
    ["declare x='a[$(git reset --hard)]'; echo $((x))", "all"], ["export x='a[$(git reset --hard)]'; echo $((x))", "all"],
    ["a=('a[$(git reset --hard)]'); echo $((a[0]))", "all"], ["x='a[$(git reset --hard)]' bash -c 'echo $((x))'", "all"],
    // handed to the shell by a command that only prints it
    ["read -r x <<< 'a[$(git reset --hard)]'; echo $((x))", "all"], ["read -r x <<'EOF'\na[$(git reset --hard)]\nEOF\necho $((x))", "all"],
    ["x=$(echo 'a[$(git reset --hard)]'); echo $((x))", "all"], ["x=$(cat <<'EOF'\na[$(git reset --hard)]\nEOF\n); echo $((x))", "all"],
    ["echo 'a[$(git reset --hard)]' | { read x; echo $((x)); }", "all"], ["echo 'a[$(git reset --hard)]' | cat | { read x; echo $((x)); }", "all"],
    ["{ echo 'a[$(git reset --hard)]'; } | { read x; echo $((x)); }", "all"], ["f() { echo 'a[$(git reset --hard)]'; }; x=$(f); echo $((x))", "all"],
    ["read -r x < <(echo 'a[$(git reset --hard)]'); echo $((x))", "all"], ["for x in 'a[$(git reset --hard)]'; do echo $((x)); done", "all"],
    ["printf -v x '%s' 'a[$(git reset --hard)]'; echo $((x))", "all"], ["x=$(bash -c \"echo 'a[\\$(git reset --hard)]'\"); echo $((x))", "all"],
    // built up in pieces the line spells
    ["x='a[$'; x+='(git reset --hard)]'; echo $((x))", "all"], ["d='$'; x=\"a[${d}(git reset --hard)]\"; echo $((x))", "all"],
    ["d=$; x=\"a[${d}(git reset --hard)]\"; echo $((x))", "all"], ["t='`'; x=\"a[${t}git reset --hard${t}]\"; echo $((x))", "all"],
    ["x='a[$('\"$(echo git reset --hard)\"')]'; echo $((x))", "all"],
  ];
  // refused or handed on before #630, and still
  const CONTROLS = ["echo $((a[$(git reset --hard)]))", "x=$(git reset --hard); echo $((x))", "read a[$(git reset --hard)] <<< x",
    "read \"a[$(git reset --hard)]\" <<< x", "PS4=\"$(git reset --hard)\"; set -x; :", "eval '$(git reset --hard)'"];

  it("every road bash runs is handed to each guard as the command, or the line is refused", () => {
    const missed: string[] = [];
    let ran = 0;
    for (const [line, which] of ROADS) {
      const hits = ranMarker(line, RESET);
      if (which === "all" || NEW_BASH) expect(hits, `bash never ran: ${JSON.stringify(line)}`).toBeGreaterThan(0);
      if (hits > 0) ran++;
      // a variable whose value is a command line is handed on by pagerCommands, as every guard reads one (PROMPT_COMMAND)
      const carried = (shellSegments(line, RUN) as Seg[]).some((seg) => {
        const u = unwrap(seg.words) as { words: string[]; assigns: string[] };
        return pagerCommands(u.assigns, u.words).includes(RESET);
      });
      if (!carried) for (const name of missedBy(line, RESET)) missed.push(`${name}: ${JSON.stringify(line)}`);
    }
    expect(missed).toEqual([]);
    expect(BASHES_616.length).toBeGreaterThan(0);
    // a table that lost its rows, or a stand-in that never ran, would pass above forever
    expect(ROADS.length).toBeGreaterThan(65);
    expect(ran).toBeGreaterThan(NEW_BASH ? 65 : 55);
    for (const line of CONTROLS) {
      expect(ranMarker(line, RESET), JSON.stringify(line)).toBeGreaterThan(0);
      expect(missedBy(line, RESET), JSON.stringify(line)).toEqual([]);
    }
  }, 240_000);

  it("the body is judged, not the line refused: a kept substitution's body is one more command line of the line", () => {
    expect(lines("x='a[$(git status)]'; echo $((x))")).toContain("git status");
    expect(parted("x='a[$(git status)]'; echo $((x))")).toBeNull();
    expect(lines("PS4='`date`'; set -x")).toContain("date");
    expect(lines("x=$'a[$(git status)]'")).toContain("git status");
    expect(lines("x=\"a[\\$(git status)]\"")).toContain("git status");
    expect(lines("x=a[\\$\\(git\\ status\\)]")).toContain("git status");
    expect(lines("x='a[$''(git status)]'")).toContain("git status");
    expect(lines("read 'a[$(git status)]' <<< x")).toContain("git status");
    expect(lines("read -r x <<'EOF'\na[$(git status)]\nEOF")).toContain("git status");
    expect(lines(": ${x:=a[\\$(git status)]}")).toContain("git status");
    expect(lines("x='a[${ git status; }]'")).toContain("git status");
    expect(lines("PS4='\\044(git status)'")).toContain("git status");
    // arithmetic kept as text is read as arithmetic is: the substitution inside it is the command
    expect(lines("x='$((a[$(git status)]))'")).toContain("git status");
    // under every guard's read
    for (const read of Object.values(GUARD_READS)) expect(lines("x='a[$(git status)]'; echo $((x))", read)).toContain("git status");
  });

  it("a plain argument of a command that only prints or searches is left alone, while the shell does not take its output back", () => {
    for (const line of ["echo 'use $(git status) here'", "grep -n '$(git status)' src/x.ts", "printf '%s\\n' 'run `git status`'", "rg 'echo `git status`' .",
      "jq '.[] | select(.a == \"$(git status)\")' f.json", "cat <<'EOF'\nuse $(git status) here\nEOF", "echo 'a $(git status)' | head -1", "echo '$(git status)' > notes.md",
      "git commit -m \"$(cat <<'EOF'\nuse `git status` here\nEOF\n)\"", "if grep -q '$(git status)' f; then echo found; fi", "echo \"cost \\$(git status)\""]) {
      expect(lines(line), line).not.toContain("git status");
      expect(parted(line), line).toBeNull();
    }
    // the same text where the shell takes it back: an assignment, a builtin that stores, a pipe into the shell, a function's output
    for (const line of ["x=$(echo 'a[$(git status)]')", "echo 'a[$(git status)]' | { read x; }", "echo 'a[$(git status)]' | while read x; do :; done",
      "printf -v x '%s' 'a[$(git status)]'", "f() { echo 'a[$(git status)]'; }; x=$(f)", "{ echo 'a[$(git status)]'; } | cat", "x=$(cat <<'EOF'\na[$(git status)]\nEOF\n)",
      "X='$(git status)' echo hi", "echo ${x:=a[\\$(git status)]}"]) {
      expect(lines(line), line).toContain("git status");
    }
    // any other program's argument is the same: a word the shell hands over, pinned to pass for git since #257
    for (const line of ["git commit -m 'fix: handle $(git status) in parser'", "sed -n '/$(git status)/p' f", "node -e 'console.log(\"$(git status)\")'", "make 'X=$(git status)'"]) {
      expect(lines(line), line).not.toContain("git status");
    }
    // but where its output comes back, and as an operand a test evaluates, it is read
    for (const line of ["x=$(sed -n '/$(git status)/p' f)", "[[ -v 'a[$(git status)]' ]]", "test -v 'a[$(git status)]'"]) {
      expect(lines(line), line).toContain("git status");
    }
  });

  it("a piece that can't be read is refused where the shell holds the word, and passes as a program's argument", () => {
    const HELD = ["x='a[$('", "x='a[$'; x+='(git status)]'", "d='$'", "d=$", "t='`'", "x=\"a[$\"", "read 'a[$(' <<< x", "declare x='a[`'", "export x='$('", "for x in '$('; do :; done",
      "x='a[$'\"$p\"", "read -r x <<< '$('", "eval 'x=$'"];
    for (const line of HELD) {
      expect(parted(line), line).toMatch(/keeps a `\$\(`, a backtick or a `\$` as text/);
      expect(tooDeep(segsOf(line)), line).toBe(true);
    }
    const ARGV = ["grep -n '$(' src/x.ts", "sed -n '/\\$(/p' f", "git grep -n '$(' -- hooks", "git commit -m 'fix: an unclosed $( in the reader'", "rg -n '`' README.md", "awk '/x$/' f",
      "n=$(grep -c 'foo$' f)", "[[ $f =~ \\.ts$ ]]", "echo \"$$\"", "x=\"pid $$\"", "npx vitest run -t 'guard$'", "find . -regex '.*\\.ts$'", "grep -rn '$(' . | while read l; do echo \"$l\"; done"];
    for (const line of ARGV) {
      expect(parted(line), line).toBeNull();
      expect(tooDeep(segsOf(line)), line).toBe(false);
    }
    // a runner's guess is no line of its own, and is never refused for it
    expect(parted("x='a[$('", { ...RUN, guess: true } as never)).toBeNull();
    // unreadWhy says it, for a guard's refusal
    const budget = readBudget();
    shellSegments("x='a[$('", { ...RUN, budget } as never);
    expect(unreadWhy(budget)).toMatch(/keeps a `\$\(`, a backtick or a `\$` as text/);
  });

  it("with substitutions off nothing is queued, and PROMPT_COMMAND is a variable whose value is a command line", () => {
    expect(lines("x='a[$(git status)]'", { ...RUN, substitutions: false })).toEqual(["x=a[$(git status)]"]);
    expect(pagerCommands(["PROMPT_COMMAND=git status"], ["bash", "-i"])).toEqual(["git status"]);
    expect(pagerCommands([], ["export", "PROMPT_COMMAND=git status"])).toEqual(["git status"]);
    expect(carriesCommand("PROMPT_COMMAND")).toBe(true);
  });

  it("the header says the rule, names this suite, and dates what it leaves unseen", () => {
    const header = readFileSync(new URL("../../hooks/scripts/shell-words.mjs", import.meta.url), "utf8").replace(/\n\s*\*/g, " ").replace(/\s+/g, " ");
    expect(header).toContain("A substitution the line keeps as text is read as a command line too (#630)");
    expect(header).toContain('shell-words.test.ts "(#630)"');
    expect(header).toContain("Not seen, dated 2026-11-18 (#630");
    expect(header).toContain("a piece no word of the line spells");
  });
});

describe("seeded lines: a destructive command bash ran out of text the line kept as text is one the reader handed on, or the line is refused (#630)", () => {
  const SEED = 630;
  const COUNT = 400;
  const MARKERS = ["git reset --hard", "git reset --hard", "git push --force origin main", "git config core.hooksPath /tmp/h"];

  it(`seed ${SEED}, ${COUNT} lines: none is missed, and bash ran the command in enough of them to mean it`, () => {
    let state = SEED;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(from: T[]): T => from[Math.floor(rand() * from.length)];
    // the marker kept as text: single-quoted, escaped, `$'...'`, and joined from pieces in one word or over two
    const esc = (m: string) => m.replace(/ /g, "\\ ");
    const KEEP: Array<(m: string) => { pre: string; word: string }> = [
      (m) => ({ pre: "", word: `'a[$(${m})]'` }), (m) => ({ pre: "", word: `'$(${m})'` }), (m) => ({ pre: "", word: `'a[\`${m}\`]'` }),
      (m) => ({ pre: "", word: `"a[\\$(${m})]"` }), (m) => ({ pre: "", word: `"a[\\\`${m}\\\`]"` }), (m) => ({ pre: "", word: `$'a[$(${m})]'` }),
      (m) => ({ pre: "", word: `$'a[\\x24(${m})]'` }), (m) => ({ pre: "", word: `a[\\$\\(${esc(m)}\\)]` }), (m) => ({ pre: "", word: `'a[$''(${m})]'` }),
      (m) => ({ pre: "", word: `'a[$'"(${m})]"` }), (m) => ({ pre: "", word: `'a[$('"${m}"')]'` }), (m) => ({ pre: "", word: `'a[$('${esc(m)}')]'` }),
      (m) => ({ pre: "d='$'; ", word: `"a[\${d}(${m})]"` }), (m) => ({ pre: "p='a[$'; ", word: `"\${p}(${m})]"` }), (m) => ({ pre: `q='(${m})]'; `, word: `'a[$'"$q"` }),
    ];
    // each road takes the kept word, as a value or where it stands
    const USE: Array<(w: string) => string> = [
      (w) => `x=${w}; echo $((x))`, (w) => `x=${w}; ((x))`, (w) => `x=${w}; let x`, (w) => `x=${w}; declare -i n=0; n=$x`, (w) => `x=${w}; [[ $x -eq 0 ]]`,
      (w) => `x=${w}; y=abc; echo \${y:$x:1}`, (w) => `x=${w}; a=(1 2); echo \${a[x]}`, (w) => `x=${w}; a=(1 2); a[x]=1`, (w) => `x=${w}; echo $[x]`,
      (w) => `x=${w}; y=x; echo $((y))`, (w) => `x=${w}; for ((i=x;i<1;i++)); do :; done`, (w) => `x=${w}; test -v "$x"`, (w) => `test -v ${w}`,
      (w) => `read ${w} <<< x`, (w) => `printf -v ${w} x`, (w) => `declare ${w}=1`, (w) => `x=${w}; read "$x" <<< y`, (w) => `x=${w}; echo \${!x}`,
      (w) => `PS4=${w}; set -x; :`, (w) => `PS4=${w} bash -xc :`, (w) => `export PS4=${w}; bash -xc :`, (w) => `x=${w}; echo "\${x@P}"`,
      (w) => `x=${w}; eval "echo $x"`, (w) => `x=${w}; eval "$x"`, (w) => `x=${w}; bash -c "echo $x"`, (w) => `x=${w}; trap "echo $x" EXIT`,
      (w) => `declare x=${w}; echo $((x))`, (w) => `export x=${w}; echo $((x))`, (w) => `a=(${w}); echo $((a[0]))`, (w) => `x=${w} bash -c 'echo $((x))'`,
      (w) => `read -r x <<< ${w}; echo $((x))`, (w) => `x=$(echo ${w}); echo $((x))`, (w) => `echo ${w} | { read x; echo $((x)); }`,
      (w) => `for x in ${w}; do echo $((x)); done`, (w) => `printf -v x '%s' ${w}; echo $((x))`, (w) => `set -- ${w}; echo $(($1))`,
      (w) => `f() { echo $(($1)); }; f ${w}`, (w) => `x=${w}; echo $((x)) | cat`, (w) => `x=${w}; echo "$(echo $((x)))"`,
    ];
    const WRAP: Array<(l: string) => string> = [(l) => l, (l) => l, (l) => l, (l) => `echo hi; ${l}`, (l) => `true && { ${l}; }`, (l) => `( ${l} )`,
      (l) => `if true; then ${l}; fi`, (l) => `${l}; echo done`, (l) => `: 'a note'\n${l}`, (l) => `bash -c ${JSON.stringify(l).replace(/\$/g, "\\$").replace(/`/g, "\\`")}`];
    const missed: string[] = [];
    const seen = new Set<string>();
    let ran = 0;
    let refused = 0;
    let handed = 0;
    for (let n = 0; n < COUNT; n++) {
      const marker = pick(MARKERS);
      const { pre, word } = pick(KEEP)(marker);
      const line = pick(WRAP)(pre + pick(USE)(word));
      if (seen.has(line)) continue;
      seen.add(line);
      if (ranMarker(line, marker) === 0) continue;
      ran++;
      if ((shellSegments(line, GUARD_READS.run) as Marked[]).some((s) => s.deep)) refused++;
      else handed++;
      for (const name of missedBy(line, marker)) missed.push(`${name}: ${JSON.stringify(line)}`);
    }
    expect(missed).toEqual([]);
    // a generator that made no lines, a run that reached no bash, or a stand-in that never ran would pass above forever
    expect(BASHES_616.length).toBeGreaterThan(0);
    expect(seen.size).toBeGreaterThan(COUNT * 0.8);
    expect(ran).toBeGreaterThan(COUNT / 4);
    // and so would a seed that never reached either half of the rule: some lines were judged by their body, some refused unread
    expect(handed).toBeGreaterThan(20);
    expect(refused).toBeGreaterThan(5);
  }, 600_000);
});
