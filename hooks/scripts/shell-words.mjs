#!/usr/bin/env node

/**
 * Purpose: the one shell reader the PreToolUse guards share (#270) -- splits
 *   a Bash command line into simple commands the way a shell would, closely
 *   enough to find the command words and what a command writes, and peels
 *   the wrappers (sudo -u root, env -i, timeout 5, and program runners like
 *   xcrun, arch -arm64 or script -q /dev/null, #307; strace, runuser and kin,
 *   #311) that run a later word as the real command. For a runner outside
 *   that table, runnerCommands (#311) still hands back the inner command its
 *   later words form, so the table stops growing one runner at a time, and
 *   argCommands and pagerCommands (#315) hand back the program a reading
 *   command's option or a pager variable runs (man -P, GIT_PAGER=). One
 *   MCP-input reader, toolCommandLines, finds the command lines a non-Bash
 *   tool hands a shell (#310, #311). The run guard and the harness guard
 *   both read commands through here, so a parsing fix reaches both; two
 *   hand-rolled readers drifted until #254's wrapper fix reached only one.
 *
 *   The guards still read a little differently, and each says how through
 *   the `read` options it passes. Every option is a gap one of the pre-#270
 *   readers had, kept so the extraction changed no allowed or refused
 *   result. Closing one is a guard behaviour change, and lands as its own
 *   tested fix.
 *
 *   Not a full shell grammar. No imports and no I/O -- pure functions, so a
 *   guard that loads this still runs from a bare node, and setup's copy of
 *   every hooks/scripts/*.mjs carries it into Cursor projects.
 *
 * removeWhen: no cairn hook reads Bash command lines any more -- the run
 *   guard and the harness guard have both met their own removeWhen.
 * Author(s): John Reed
 */

// Constants

// #654 -- what the reader knows of a segment besides its fields, kept beside it so a
// segment stays the plain object every guard copies and compares. NESTED: read
// inside parentheses, or in the body of a substitution. SURE: a command nothing
// on the line can skip, and HEAD a loop header in such a place (markSure). A
// segment in none of them, a copy among them, is one the reader is not sure runs.
const NESTED = new WeakSet();
const SUMS = new WeakSet(); // read inside parentheses a shell may take as arithmetic
const SURE = new WeakSet();
const HEAD = new WeakSet();
const BODY = new WeakMap(); // a segment inside a loop's body, to the names of the loops around it

// Shells whose -c string is a command line of its own (look names up by commandName).
// #641 -- a list with no fixed membership, so it is the belt and never the rule: the
// five names it had, the two more macOS ships (tcsh, csh), the other shells people
// install, each one's login form (`-zsh`), and whatever the machine's own /etc/shells
// names once a guard hands it over (machineShells). The rule is maybeShell, below: a
// program off every list, fed text the line spells, is judged as a possible shell.
// (busybox is not here: `busybox sh -c ...` is read through the runner backstop, which
// finds the `sh`; as a shell its first bare word would be a script's path.)
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "tcsh", "csh", "fish", "ash", "mksh", "yash", "rc",
  "es", "elvish", "nu", "xonsh", "pwsh"]);
for (const name of [...SHELLS]) SHELLS.add(`-${name}`);

// Lines of an /etc/shells that name no shell: macOS lists /usr/bin/false for FTP users.
const NOT_SHELLS = new Set(["false", "true", "nologin", "sync", "halt", "shutdown"]);

// Set once a guard's reader of /etc/shells has been asked (scriptSource), so the file is read once a call.
let MACHINE_ASKED = false;

/**
 * Names every shell an /etc/shells lists as a shell (#641), with its login
 * form, and returns the names read. `text` is the file's, which the caller
 * read: this module does no I/O. A line that is no absolute path names nothing.
 */
export function machineShells(text) {
  const names = [];
  for (const line of String(text ?? "").split("\n")) {
    const path = line.trim();
    const name = path.startsWith("/") ? commandName(path) : "";
    if (!name || NOT_SHELLS.has(name)) continue;
    names.push(name);
    SHELLS.add(name);
    SHELLS.add(`-${name}`);
  }
  return names;
}

// Shell options that take the next word as their value (-o pipefail).
const SHELL_VALUE_OPTS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

// A NAME=value word in command position: an assignment, not the command --
// `X+=y` and `a[0]=y` too (#494), which the shell reads the same way.
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

// What follows `>&` when it is no file (#523): `>&2`, a close `>&-`, a move `>&3-`.
const DESCRIPTOR = /^(?:\d+-?|-)$/;

// A lone word before `(`: `name () { ...; }` defines a function (#593).
const FUNC_NAME = /^[A-Za-z_][\w.:-]*$/;

// A whole word that names a descriptor for the redirect right after it (#597):
// `{fd}`, and `{arr[0]}`, which a bash from 4.1 takes as well (measured, bash 5.3.20).
const REDIRECT_NAME = /^\{([A-Za-z_]\w*)(\[.+\])?\}$/;

// The key a numbered descriptor is kept under (#593): `3`, `03` and a move `3-` are one descriptor.
const fdKey = (word) => String(Number.parseInt(word, 10));

// The characters that open an operator or an expansion one more character can
// change: `<` to `<<` or `<<<`, `&` to `&&`, `$` to `$(` (#529).
const OPERATOR_START = "<>&|;$";

// A line that ends in an odd run of backslashes: its newline is escaped (#529).
const WRAPPED = /(?:^|[^\\])(?:\\\\)*\\$/;

// Reserved words that open, continue or close a compound command; the
// command word comes after them (#285).
const RESERVED = new Set(["!", "{", "}", "if", "then", "elif", "else", "fi", "while", "until",
  "do", "done", "esac"]);

/**
 * Prefixes that run a later word as the real command, each with the flags
 * that swallow a value (`sudo -u root`, `env -u NAME`, `nice -n 5`). A
 * wrapper's other flags are skipped as plain switches. `positional` counts
 * the bare words a wrapper takes before the command (timeout's duration).
 * Missing these flags is how `sudo -u root tee hooks/a` slipped past (#254).
 * `opt` letters take an optional value, only ever the rest of their cluster
 * (`-i{}`), and a long flag with an optional value takes it only after `=`
 * (`--replace=R`) -- never the next word, which is the command (#285).
 *
 * The rest say what a flag's value does, by option name (`-o`, `--output`):
 *   long      may hold one-dash names too (`xcrun -sdk X`, `arch -arch X`),
 *             read whole, never as a cluster of letters.
 *   num       letters whose value is the next word only when it is a number
 *             (macOS script -t 30; util-linux spells its file -tFILE).
 *   writes    the value is a file the wrapper itself writes (time -o).
 *   dir       the value is the folder the command runs in (env -C, sudo -D).
 *   split     the value is split into more words (env -S).
 *   assign    the value is a NAME=value the command runs with (arch -e).
 *   cmd       the value is a command line run by a shell (script -c, flock
 *             -c), and so is the word after the positionals (`flock F -c X`).
 *   record    the positional word is a file the wrapper writes (script's
 *             typescript), unless a `reads` flag plays one back (script -p).
 *   joins     the rest is joined into one line for a shell (watch).
 *   as        the name it goes by: Homebrew installs GNU tools g-prefixed.
 * Program runners joined the table in #307 (xcrun, arch, caffeinate,
 * script, flock and kin): absent from it, `xcrun git reset --hard` read as
 * a command named xcrun, and both guards let it through.
 */
export const WRAPPERS = new Map([
  ["sudo", { short: "ugpChDRTUrt", long: ["--user", "--group", "--host", "--prompt",
    "--close-from", "--chdir", "--role", "--type", "--other-user", "--command-timeout"],
  dir: ["-D", "--chdir"] }],
  ["doas", { short: "uC", long: [] }],
  // macOS env -P names the PATH to search for the command
  ["env", { short: "uCSP", long: ["--unset", "--chdir", "--split-string"], dir: ["-C", "--chdir"],
    split: ["-S", "--split-string"] }],
  ["nice", { short: "n", long: ["--adjustment"] }],
  ["timeout", { short: "sk", long: ["--signal", "--kill-after"], positional: 1 }],
  // GNU and BSD (-J -R -S) flags; -e -i -l, --eof --replace --max-lines: optional values
  ["xargs", { short: "ILnPsdEaJRS", opt: "eil", long: ["--max-args", "--max-procs",
    "--max-chars", "--delimiter", "--arg-file", "--process-slot-var"] }],
  ["exec", { short: "a", long: [] }],
  ["time", { short: "fo", long: ["--format", "--output"], writes: ["-o", "--output"] }],
  ["command", { short: "", long: [] }],
  ["nohup", { short: "", long: [] }],
  ["builtin", { short: "", long: [] }],
  ["setsid", { short: "", long: [] }],
  // zsh precommand modifiers
  ["noglob", { short: "", long: [] }],
  ["nocorrect", { short: "", long: [] }],
  ["stdbuf", { short: "ioe", long: ["--input", "--output", "--error"] }],
  // macOS program runners (#307): an Xcode tool, a chosen architecture, kept awake, throttled, sandboxed
  ["xcrun", { short: "", long: ["--sdk", "-sdk", "--toolchain", "-toolchain"] }],
  ["arch", { short: "", long: ["-arch", "-d", "-e"], assign: ["-e"] }],
  ["caffeinate", { short: "tw", long: [] }],
  ["taskpolicy", { short: "dgcpmjPStl", long: [] }],
  ["sandbox-exec", { short: "fnpD", long: [] }],
  // script: macOS/BSD `script [-aq] [-t time] file command...`, util-linux `script -c 'cmd' file`
  ["script", { short: "cIOBTEmot", num: "t", positional: 1, record: true, reads: ["-p"],
    long: ["--command", "--log-in", "--log-out", "--log-io", "--log-timing", "--echo",
      "--logging-format", "--output-limit"], cmd: ["-c", "--command"],
    writes: ["-I", "-O", "-B", "-T", "-t", "--log-in", "--log-out", "--log-io", "--log-timing", "--timing"] }],
  // flock LOCK command..., flock LOCK -c 'cmd'
  ["flock", { short: "wEc", long: ["--wait", "--timeout", "--conflict-exit-code", "--command"],
    positional: 1, cmd: ["-c", "--command"] }],
  ["chroot", { short: "Ggu", long: ["--userspec", "--groups"], positional: 1 }],
  ["unbuffer", { short: "", long: [] }],
  ["ionice", { short: "cnpPu", long: ["--class", "--classdata", "--pid", "--pgid", "--uid"] }],
  ["chrt", { short: "TPD", long: ["--sched-runtime", "--sched-period", "--sched-deadline"], positional: 1 }],
  ["taskset", { short: "", long: [], positional: 1 }],
  // watch runs its words as one shell line, over and over
  ["watch", { short: "nqs", opt: "d", long: ["--interval", "--equexit", "--shotsdir"], joins: true }],
  // Linux tracers, sandboxers and privilege switches (#311): each starts a
  // later word as the real command. Their value-taking options are consumed
  // so the command isn't misread (strace/ltrace -o is a file they write);
  // runuser's and sg's -c string is a nested command line, like script -c.
  // The long tail of runners the issue names (op run, uv run, bundle exec,
  // tmux new-session, osascript ...) isn't modelled here one entry at a time
  // -- runnerCommands backstops them, so the table stops growing.
  ["strace", { short: "oepsabEOPITux", writes: ["-o"], long: ["--output", "--trace", "--expr",
    "--string-limit", "--columns", "--attach", "--user", "--env", "--seccomp-bpf"] }],
  ["ltrace", { short: "oepsSuFX", writes: ["-o"], long: ["--output", "--expr", "--filter", "--config"] }],
  ["valgrind", { short: "", long: [] }],
  ["firejail", { short: "", long: [] }],
  ["unshare", { short: "", long: ["--map-user", "--map-group", "--setuid", "--setgid", "--wd", "--root"] }],
  ["nsenter", { short: "t", long: ["--target"] }],
  ["pkexec", { short: "", long: ["--user"] }],
  ["runuser", { short: "cugGsw", long: ["--user", "--group", "--supp-group", "--shell",
    "--whitelist-environment", "--command"], cmd: ["-c", "--command"] }],
  ["sg", { short: "", long: ["--command"], positional: 1, cmd: ["-c", "--command"] }],
]);
for (const name of ["env", "nice", "nohup", "stdbuf", "timeout", "xargs", "time", "chroot"]) {
  WRAPPERS.set(`g${name}`, { ...WRAPPERS.get(name), as: name });
}

/**
 * A command word's name the way a Mac finds the program (#300): the path
 * dropped and the letter case folded, since a case-insensitive volume runs
 * `SUDO`, `/usr/bin/GIT` and `Env` as sudo, git and env. Upper then lower
 * also folds the long s and the Kelvin sign, which APFS reads as s and k --
 * `ſudo` is sudo too. Look a name up in WRAPPERS or SHELLS through here.
 */
export function commandName(word) {
  return String(word ?? "").split("/").pop().toUpperCase().toLowerCase();
}

// How many `"$(` inside each other closeParen follows on the stack: well past
// SUBSTITUTION_DEPTH, and well short of a stack overflow, which a guard would
// have read as its own error and failed open on (#522).
const MAX_QUOTED = 256;

// The characters a word ends at: a `#` right after one opens a comment.
const WORD_BREAK = " \t\n;&|()<>";

// The one byte past space and tab that an installed locale makes a blank to bash
// (#533): a dated claim, measured 2026-11-17 on macOS 27.3 over all 288 locales,
// bash 3.2.57 and 5.3.20 -- 0xA0, under kk_KZ.PT154, and no byte under any other;
// zsh takes none. bash reads a line by its bytes, so under that locale it breaks a
// word inside every character whose UTF-8 form holds the byte: a no-break space
// (C2 A0), and an `a` with a grave too (C3 A0).
const LOCALE_BLANK = 0x20; // 0xA0, as the six bits a UTF-8 continuation byte carries

/**
 * How many UTF-16 units the character at `i` takes when it is one some reader of
 * the line breaks a word at and bash, in a C or UTF-8 locale, does not (#533), and
 * 0 for any other. Two kinds. A carriage return, a vertical tab and a form feed:
 * JavaScript's `\s` holds them, a guard's own regex or trim may too, and no shell
 * breaks a word at one under any locale (the measurement above). And a character
 * past ASCII that `\s` holds, or whose UTF-8 form holds the byte a locale makes a
 * blank: bash breaks a word there under that locale and nowhere else, so what
 * the line means there depends on who reads it.
 */
function oddBlank(line, i) {
  const c = line.charCodeAt(i);
  if (c === 0x0b || c === 0x0c || c === 0x0d) return 1;
  if (!(c > 0x7f)) return 0;
  const point = line.codePointAt(i);
  const units = point > 0xffff ? 2 : 1;
  if (units === 1 && /\s/.test(line[i])) return 1;
  for (let rest = point, k = point < 0x800 ? 1 : point < 0x10000 ? 2 : 3; k > 0; k--, rest >>= 6) {
    if ((rest & 0x3f) === LOCALE_BLANK) return units;
  }
  return 0;
}

/** True when the character right before `i` is one oddBlank counts. */
function oddBefore(line, i) {
  if (i < 1) return false;
  const low = line.charCodeAt(i - 1);
  const from = low >= 0xdc00 && low <= 0xdfff && i > 1 ? i - 2 : i - 1;
  return oddBlank(line, from) > 0 || oddBlank(line, i - 1) > 0;
}

// What a line is refused unread for when its shells part over it (#533), as unreadWhy says it.
const PARTED = {
  hash: "has a `#` inside parentheses or brackets, which one shell reads as a comment and another as text",
  after: "has a `#` right after a character that is a space under one locale and part of the word under another",
  delim: "ends a heredoc's delimiter with a character that is a space under one locale and part of the word under another",
  nul: "holds a NUL character, which one shell drops and another cuts a word at",
  // #616 -- a line a shell rejects: what bash runs after it is no reading the reader makes
  target: "has a redirect with no file after it, which a shell rejects",
  list: "has an operator or a parenthesis inside a list assignment (`name=( ... )`), which bash rejects before it runs the next line",
  // #630 -- a piece of a substitution kept as text, in a word the shell holds: joined to a later piece it is a command nobody read
  kept: "keeps a `$(`, a backtick or a `$` as text that never closes, in a word the shell holds and can read again as code",
};

/**
 * Where the heredocs opened on one line of a `$(...)` end (#582's root): `docs`
 * are their delimiters in order, `from` the start of the next line. Each body
 * runs through its delimiter line. One with no such line is not skipped: a new
 * bash ends it where the substitution ends, so its text is read like the rest.
 */
function skipDocs(line, from, docs) {
  let k = from;
  for (const { delim, strip } of docs) {
    for (;;) {
      const nl = line.indexOf("\n", k);
      const text = line.slice(k, nl < 0 ? line.length : nl);
      if ((strip ? text.replace(/^\t+/, "") : text) === delim) { k = nl < 0 ? line.length : nl + 1; break; }
      if (nl < 0) return from;
      k = nl + 1;
    }
  }
  return k;
}

/**
 * Notes the heredoc a `<<` at `i` opens in `docs`, by its delimiter as the shell
 * reads it past its quoting, and returns the index just past that word.
 */
function docOpened(line, i, docs) {
  let k = i + 2;
  const strip = line[k] === "-";
  if (strip) k++;
  while (line[k] === " " || line[k] === "\t") k++;
  let delim = "";
  for (; k < line.length && !WORD_BREAK.includes(line[k]); k++) {
    const d = line[k];
    if (d === "\\") delim += line[++k] ?? "";
    else if (d === "'" || d === '"') {
      const j = line.indexOf(d, k + 1);
      delim += line.slice(k + 1, j < 0 ? line.length : j);
      k = j < 0 ? line.length : j;
    } else delim += d;
  }
  if (delim) docs.push({ delim, strip });
  return k;
}

/**
 * Index of the `)` closing a `$(` whose body starts at `i`, as a bash that
 * parses the body as commands closes it (4 and later): nesting-aware, so parens
 * inside quotes, inner substitutions, a `${...}` (#527) and backticks don't close
 * it early, and neither does one in a `$'...'` with its escapes (#582), in a
 * comment, or in a heredoc's body; `$$` is one name, and opens nothing (#581).
 * Unterminated runs to the end of the line, and shellSegments marks the line
 * unread for it. bash 3.2 closes a `$(` differently: oldPair, read beside this.
 */
function closeParen(line, i, quoted = 0) {
  // nested past the reader's own depth anyway: runs to the end, and the reader marks it (#522)
  if (quoted > MAX_QUOTED) return line.length;
  let depth = 1;
  const start = i;
  let docs = []; // heredocs opened on this line of the body
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === "\\") { i++; continue; }
    if (c === "'") { const j = line.indexOf("'", i + 1); i = j < 0 ? line.length : j; continue; }
    if (c === "`") { i = closeTick(line, i + 1); continue; }
    if (c === "$" && line[i + 1] === "$") { i++; continue; }
    if (c === "$" && line[i + 1] === "'") {
      for (i += 2; i < line.length && line[i] !== "'"; i++) if (line[i] === "\\") i++;
      continue;
    }
    if (c === "#" && (i === start || WORD_BREAK.includes(line[i - 1]))) {
      const j = line.indexOf("\n", i);
      if (j < 0) return line.length;
      i = j - 1;
      continue;
    }
    if (c === "<" && line[i + 1] === "<") {
      if (line[i + 2] === "<") { i += 2; continue; }
      i = docOpened(line, i, docs) - 1;
      continue;
    }
    if (c === "\n" && docs.length) {
      i = skipDocs(line, i + 1, docs) - 1;
      docs = [];
      continue;
    }
    if (c === "$" && line[i + 1] === "{") { i = closeBrace(line, i + 2, false, quoted + 1); continue; }
    if (c === '"') {
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === "\\") i++;
        else if (line[i] === "$" && line[i + 1] === "(") i = closeParen(line, i + 2, quoted + 1);
        else if (line[i] === "$" && line[i + 1] === "{") i = closeBrace(line, i + 2, true, quoted + 1);
        else if (line[i] === "`") i = closeTick(line, i + 1);
      }
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return line.length;
}

/** Index of the unescaped backtick closing one whose body starts at `i`. */
function closeTick(line, i) {
  for (; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "`") return i;
  }
  return line.length;
}

// What follows `${` when the braces hold commands, not a name (#594): bash 5.3's
// `${ cmd; }` and `${| cmd; }` run cmd in the shell itself. Checked against bash
// 5.3.20 by shell-words.test.ts "(#594)"; no other character opens one there.
const FUNSUB = " \t\n|";

/** True when the `${` whose body starts at `i` holds commands (#594). */
const funsubAt = (line, i) => i < line.length && FUNSUB.includes(line[i]);

/**
 * Index of the `}` closing a `${ cmd; }` whose body starts at `i`, on the space,
 * tab, newline or `|` that makes it one (#594). bash 5.3 parses the body as
 * commands and closes it at a `}` standing where a reserved word may: after a
 * `;`, `&`, newline or `)`, after a keyword that ends a compound command (`fi`,
 * `done`, `esac`, the `}` of a `{ ...; }` group inside), or first in the body.
 * There a `}` closes it whatever follows (`${ a; }}` is the body and a `}`);
 * anywhere else it is a word (`${ echo }; b; }` runs both). Quotes, substitutions,
 * comments and a heredoc's body close nothing, and a `{` group inside is matched
 * first. Unterminated runs to the end of the line, and shellSegments marks the
 * line unread for it. Held to bash 5.3 by shell-words.test.ts "(#594)", form by
 * form and with seeded lines, where one is installed.
 */
function closeFunsub(line, i, quoted = 0) {
  // nested past the reader's own depth anyway: runs to the end, and the reader marks it (#522)
  if (quoted > MAX_QUOTED) return line.length;
  let depth = 0; // `{ ...; }` groups open inside the body
  let reserved = true; // a reserved word may stand here
  let target = false; // the next word is a redirect's, never a reserved word
  let named = false; // the next word is the name `function` or `coproc` gives
  let docs = []; // heredocs opened on this line of the body
  i++;
  while (i < line.length) {
    const c = line[i];
    if (c === " " || c === "\t") { i++; continue; }
    if (c === "\n") {
      i = docs.length ? skipDocs(line, i + 1, docs) : i + 1;
      docs = [];
      reserved = true;
      continue;
    }
    if (c === "#") {
      const j = line.indexOf("\n", i);
      if (j < 0) return line.length;
      i = j;
      continue;
    }
    if (c === "<" && line[i + 1] === "<" && line[i + 2] !== "<") { i = docOpened(line, i, docs); continue; }
    if ((c === "<" || c === ">") && line[i + 1] === "(") {
      i = closeParen(line, i + 2, quoted + 1) + 1;
      reserved = false;
      continue;
    }
    if (c === "<" || c === ">") {
      while (i < line.length && "<>&|".includes(line[i])) i++;
      target = true;
      continue;
    }
    if (";&|()".includes(c)) {
      reserved = true;
      named = false;
      i++;
      continue;
    }
    if (reserved && !target && depth === 0 && c === "}") return i;
    // one word, to the next break: its quotes and substitutions are followed, and make it no reserved word
    const from = i;
    let plain = true;
    while (i < line.length && !WORD_BREAK.includes(line[i])) {
      const d = line[i];
      const e = line[i + 1];
      if (d === "\\") { plain = false; i += 2; continue; }
      if (d === "'") { plain = false; const j = line.indexOf("'", i + 1); i = j < 0 ? line.length : j + 1; continue; }
      if (d === "`") { plain = false; i = closeTick(line, i + 1) + 1; continue; }
      if (d === "$" && e === "$") { plain = false; i += 2; continue; }
      if (d === "$" && e === "'") {
        plain = false;
        for (i += 2; i < line.length && line[i] !== "'"; i++) if (line[i] === "\\") i++;
        i++;
        continue;
      }
      if (d === "$" && e === "(") { plain = false; i = closeParen(line, i + 2, quoted + 1) + 1; continue; }
      if (d === "$" && e === "{") { plain = false; i = closeBrace(line, i + 2, false, quoted + 1) + 1; continue; }
      if (d === '"') {
        plain = false;
        for (i++; i < line.length && line[i] !== '"'; i++) {
          if (line[i] === "\\") i++;
          else if (line[i] === "$" && line[i + 1] === "(") i = closeParen(line, i + 2, quoted + 1);
          else if (line[i] === "$" && line[i + 1] === "{") i = closeBrace(line, i + 2, true, quoted + 1);
          else if (line[i] === "`") i = closeTick(line, i + 1);
        }
        i++;
        continue;
      }
      i++;
    }
    const word = line.slice(from, i);
    if (target) { target = false; continue; }
    if (reserved && plain) {
      if (word === "}") { depth--; continue; }
      if (word === "{") { depth++; named = false; continue; }
      if (word === "function" || word === "coproc") { named = true; continue; }
      if (RESERVED.has(word) || word === "time") continue;
    }
    if (named) { named = false; continue; }
    reserved = false;
  }
  return line.length;
}

// What closes each group oldPair is asked to match.
const OLD_CLOSE = { "(": ")", "{": "}", "[": "]" };

/**
 * Index of the `close` ending a pair whose body starts at `i`, as bash 3.2
 * matches one (#584): macOS's /bin/bash, which never parses a `$(...)` or a
 * `${...}` as it reads the line, only pairs it off. Inside a group it follows
 * quotes and nothing else, so `$(${a)` closes at its first `)` and the `${` in
 * it fails alone when the body runs, with the rest of the line still run. Inside
 * double quotes it follows `$(`, `${`, `$[` and a backtick, after any `$`, so
 * `"$${a"` holds its brace there. A `$'...'` in a group keeps its escapes; a `#`
 * at a word start comments out the rest of its line in a `$(...)` outside double
 * quotes (`o.cmd`), and nowhere else. `o.dq` says the pair stands in double
 * quotes, `o.first` that a bare `{` opens nothing (a `${` on the line itself),
 * `o.esc` that a backslash escapes in single quotes (`$'...'`). `o.state.over`
 * is set when pairs nest past MAX_QUOTED: the line is then marked unread.
 * A port of parse_matched_pair, bash 3.2.57's parse.y, held to that bash by
 * shell-words.test.ts "(#584)" and the seeded lines beside it.
 */
function oldPair(line, i, open, close, o = {}, hops = 0) {
  if (hops > MAX_QUOTED) {
    if (o.state) o.state.over = true;
    return line.length;
  }
  const group = open !== close;
  const inner = o.dq || open === '"';
  const start = i;
  let count = 1;
  let dollar = false; // the character before this one was a `$`
  let pass = false; // the character before this one was a backslash
  let comment = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (comment) {
      if (c === "\n") comment = false;
      continue;
    }
    if (o.cmd && !o.dq && c === "#" && (i === start || " \t\n".includes(line[i - 1]))) comment = true;
    if (pass) { pass = false; continue; }
    if (c === close) {
      if (--count === 0) return i;
    } else if (group && open === "{" && dollar && c === open) count++;
    else if (!o.first && c === open) count++;
    if (open === "'") {
      if (o.esc && c === "\\") pass = true;
      continue;
    }
    if (c === "\\") pass = true;
    if (group) {
      if (c === "'" || c === '"' || c === "`") {
        i = oldPair(line, i + 1, c, c, { esc: dollar && c === "'", dq: inner, state: o.state }, hops + 1);
      }
    } else if (open === '"' && c === "`") i = oldPair(line, i + 1, "`", "`", { dq: true, state: o.state }, hops + 1);
    else if (open !== "`" && dollar && OLD_CLOSE[c]) {
      i = oldPair(line, i + 1, c, OLD_CLOSE[c], { cmd: c === "(", dq: inner, state: o.state }, hops + 1);
    }
    dollar = c === "$";
  }
  return line.length;
}

/**
 * The bodies of the substitutions an unquoted heredoc body runs (#322):
 * each `$(...)`, backtick and `$((...))` in it, in order, read as a
 * $(...) on the line is. The shell expands such a body the way it does a
 * double-quoted string -- a backslash escapes the next character, quotes
 * are plain text, and a substitution's own quoting is honoured (closeParen)
 * -- so `print('$(rm -rf hooks)')` holds the rm. A quoted-delimiter body
 * is never scanned: its text is literal.
 */
function heredocBodies(body) {
  const out = [];
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    const n = body[i + 1];
    if (c === "\\") { i += 2; continue; }
    if (c === "$" && n === "(") {
      const end = closeParen(body, i + 2);
      const inner = body.slice(i + 2, end);
      out.push(body[i + 2] === "(" ? inner.replace(/^\((.*)\)$/s, "$1") : inner);
      i = end + 1;
      continue;
    }
    if (c === "`") {
      const end = closeTick(body, i + 1);
      out.push(body.slice(i + 1, end).replace(/\\([`\\$])/g, "$1"));
      i = end + 1;
      continue;
    }
    // #594 -- `${ cmd; }` and `${| cmd; }` run cmd too: its body is what follows the space or the `|`
    if (c === "$" && n === "{" && funsubAt(body, i + 2)) {
      const end = closeFunsub(body, i + 2);
      out.push(body.slice(i + 3, end));
      i = end + 1;
      continue;
    }
    i++;
  }
  return out;
}

/**
 * Index of a word list's command word, past the reserved words and grouping
 * in front of it (#285): `if` `then` `elif` `else` `while` `until` `do` `!`
 * `{` and the closers, a `for NAME in ...` (or select) header up to its
 * `do`, `case WORD in` (each pattern ends at its `)`, a subshell break),
 * `function NAME`, `coproc` with the name before its body, and zsh's
 * `repeat N`. Before #285 the first word was the command, so `if git reset
 * --hard; then` read as a command named `if` and nothing refused it.
 */
function commandStart(words, from = 0) {
  let i = from;
  while (i < words.length) {
    const w = words[i];
    if (RESERVED.has(w)) i++;
    else if (w === "for" || w === "select") {
      i += 2; // the keyword and the loop's NAME
      if (words[i] === "in") i = words.length; // its word list runs to the `;` or newline
    } else if (w === "case") i += 3;
    else if (w === "repeat") i += 2; // zsh: repeat N cmd, repeat N do ... done
    else if (w === "function") i += words[i + 2] === "()" ? 3 : 2;
    else if (w === "coproc") i += words[i + 2] === "{" ? 2 : 1;
    else break;
  }
  return Math.min(i, words.length);
}

/**
 * The text a `$'...'` holds, as the shell decodes it (#494): `$'--hard'` is
 * --hard, and so is `$'\x2d\x2dhard'`. `body` runs from just past the
 * opening quote; returns { text, end }, `end` the closing quote's index.
 * A null `stop` decodes the whole string, as echo -e and printf do (#530).
 */
function ansiQuoted(body, stop = "'") {
  const CODES = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v" };
  let text = "";
  let i = 0;
  for (; i < body.length && body[i] !== stop; i++) {
    if (body[i] !== "\\") { text += body[i]; continue; }
    const rest = body.slice(i + 1);
    const m = /^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/.exec(rest);
    if (m) {
      const code = m[1] ?? m[2] ?? m[3];
      const point = code === undefined ? parseInt(m[4], 8) : parseInt(code, 16);
      text += point <= 0x10ffff ? String.fromCodePoint(point) : "";
      i += m[0].length;
    } else if (rest[0] !== undefined) {
      // a wrapped line stays wrapped in here: bash keeps the backslash and the newline (#529)
      text += rest[0] === "\n" ? "\\\n" : CODES[rest[0]] ?? rest[0];
      i++;
    }
  }
  return { text, end: i };
}

// Text the line keeps as text, and the shell reads again as code (#630)

// What the shell itself runs, so that it holds the words it is given: a later
// word of the line can join one of them, and the shell can read the whole again.
// bash's builtins that take words, and zsh's. A name missing here reads as a
// program, whose kept substitutions are still read; only a piece is let by.
const SHELL_HELD = new Set([".", "source", "eval", "read", "readarray", "mapfile", "declare", "typeset", "local", "export", "readonly",
  "let", "set", "unset", "shift", "trap", "getopts", "wait", "alias", "unalias", "bind", "complete", "compgen", "compopt", "enable", "hash",
  "return", "exit", "break", "continue", "cd", "pushd", "popd", "dirs", "shopt", "ulimit", "umask", "kill", "jobs", "fg", "bg", "disown",
  "fc", "history", "help", "times", "caller", "integer", "float", "autoload", "functions", "zmodload", "vared", "emulate", "setopt",
  "unsetopt", "zstyle", "bindkey", "sched", "nameref", "private", "zparseopts", "coproc", "select"]);

// A prompt string spells `$` and a backtick by their octal codes too: bash decodes
// `\044(cmd)` in PS4 and under `${x@P}` and then runs it (measured 2026-11-18, bash 3.2.57 and 5.3.20).
const PROMPT_CODED = /\\0?44|\\140/;
const PROMPT_CODES = /\\0?44|\\140/g;

// How many openers with no close one word is searched for a later whole substitution (#522's lesson: no scan per opener).
const KEPT_TRIES = 32;

/**
 * The command substitutions a stretch of text holds, for a shell that reads the
 * text again as code (#630): { bodies: [{ body, arith }], unread }. Every `$(...)`,
 * backtick pair, `$((...))` and `${ cmd; }` in it, found flat, since nobody knows
 * which quoting the second read keeps: a backslash in front hides nothing. `kept`
 * says which characters of a word the line kept as text and `lives` where its live
 * expansions stand (read already, and skipped); with neither, all of `text` is
 * kept text (a quoted heredoc's body). `unread` marks a piece nobody can read: an
 * opener with no close, and a `$` with nothing after it. `joined` marks one the word
 * itself completes as the shell expands it, so that the command is handed a whole
 * substitution nobody read: a kept `$` with a live expansion right after it
 * (`'a[$'"$q"`), and a kept body part of which the shell fills in first.
 */
function keptFinds(text, kept = null, lives = []) {
  const bodies = [];
  let unread = false;
  let joined = false;
  let live = 0;
  let tries = KEPT_TRIES;
  const push = (body, from, to, arith = false) => {
    if (kept) for (let k = from; k < to; k++) if ((text[k] === "$" || text[k] === "`") && !kept[k]) { joined = true; return; }
    bodies.push({ body, arith });
  };
  for (let i = 0; i < text.length && tries > 0; i++) {
    while (live < lives.length && lives[live][1] <= i) live++;
    if (live < lives.length && lives[live][0] <= i) { i = lives[live][1] - 1; continue; }
    const c = text[i];
    const n = text[i + 1];
    if (c === "`") {
      const end = closeTick(text, i + 1);
      if (end >= text.length) { unread = true; tries--; continue; }
      push(text.slice(i + 1, end).replace(/\\([`\\$])/g, "$1"), i + 1, end);
      i = end;
      continue;
    }
    if (c !== "$") continue;
    if (n === "(") {
      const end = closeParen(text, i + 2);
      if (end >= text.length) { unread = true; tries--; i++; continue; }
      const inner = text.slice(i + 2, end);
      const arith = text[i + 2] === "(";
      push(arith ? inner.replace(/^\((.*)\)$/s, "$1") : inner, i + 2, end, arith);
      i = end;
      continue;
    }
    if (n === "{" && funsubAt(text, i + 2)) {
      const end = closeFunsub(text, i + 2);
      if (end >= text.length) { unread = true; tries--; i++; continue; }
      push(text.slice(i + 3, end), i + 3, end);
      i = end;
      continue;
    }
    if (!kept) continue;
    // a `$` the shell left as text with nothing after it (`$$` is the shell's own id), or with an expansion right after it
    if (i === text.length - 1) unread ||= !(i > 0 && text[i - 1] === "$" && !kept[i - 1]);
    else if (kept[i] && (n === "$" || n === "`") && !kept[i + 1]) joined = true;
  }
  if (tries <= 0) unread = true;
  return { bodies, unread, joined };
}

/** keptFinds for one word of a line, or null for a word that keeps nothing a second read would run. */
function keptIn(word, spans, lives) {
  if (!word.includes("$") && !word.includes("`") && !PROMPT_CODED.test(word)) return null;
  const first = new Array(word.length);
  for (const [a, b, k] of spans) for (let i = a; i < b; i++) first[i] ??= k;
  const found = keptFinds(word, first.map((k) => k === "'"), lives);
  if (PROMPT_CODED.test(word)) {
    found.bodies.push(...keptFinds(word.replace(PROMPT_CODES, (m) => (m === "\\140" ? "`" : "$"))).bodies);
  }
  return found.bodies.length || found.unread || found.joined ? found : null;
}

/**
 * Who holds a segment's words (#630): { kind, cmdAt }, `cmdAt` the command word's
 * index in seg.words. `held` -- the shell does: an assignment alone, a builtin that
 * takes words (SHELL_HELD), a function the line defines, arithmetic, a command word
 * the shell fills in, a `printf -v`. `inert` -- a command that only prints or
 * searches its arguments (ARG_SAFE). `shell` -- a shell, whose line the guards read
 * themselves. `test` -- `[[`, `[` and `test`, which evaluate an operand (`-v
 * 'a[...]'`) and store none. `program` -- anything else.
 */
function wordHolder(seg, funcs, read) {
  const held = { kind: "held", cmdAt: Infinity };
  if (seg.arith) return held;
  const { words: w } = unwrap(seg.words, read);
  const cmdAt = seg.words.length - w.length;
  if (!w.length || cmdAt < 0 || seg.words[cmdAt] !== w[0]) return held;
  if (funcs.has(w[0]) || expansions(w[0], seg.quotes?.[cmdAt] ?? null).length) return { kind: "held", cmdAt };
  const name = commandName(w[0]);
  if (SHELL_HELD.has(name)) return { kind: "held", cmdAt };
  if (SHELLS.has(name)) return { kind: "shell", cmdAt };
  if (name === "[[" || name === "[" || name === "test") return { kind: "test", cmdAt };
  if (!ARG_SAFE.has(name)) return { kind: "program", cmdAt };
  const stores = (name === "printf" || name === "print") && w.slice(1).some((a) => /^-[a-zA-Z]*[vz]/.test(a));
  return { kind: stores ? "held" : "inert", cmdAt };
}

/**
 * Splits a shell command line into simple-command segments, each
 * { words, quotes, reserved, redirects, heredocs: [{ delim, body, quoted }],
 * herestrings, inputs, op }. `quotes` runs beside `words`: what each word's
 * quoting said, as [start, end, kind] spans of its text -- `'` for a stretch
 * the shell keeps literal (single quotes, a backslash), `"` for a double-quoted
 * one, which a variable fills without splitting -- or null for a word with no
 * quote in it (#494, read by spellWords). Single and double quotes and backslashes are honoured, so
 * quoted text stays inside its word: `git commit -m "explain git reset
 * --hard"` is one git commit with a message, never a reset, and a `>` in a
 * quoted pattern is text. Segments break at ; & | and newlines, plus
 * whatever `read` turns on. `words` start at the command word: the
 * reserved words and grouping in front of it (`if`, `do`, `{`, a `for`
 * header -- see commandStart) move to `reserved`, so they never stand in
 * for the command (#285). `op` is the operator that ended the segment (`|`
 * `|&` `||` `&&` `;` `&`, a newline, a subshell character, or null at the
 * end), so a reader can tell a pipeline from a list (#258). A pipe right after
 * a `)` gets a segment of its own, with no words and `)` reserved, so the group
 * it feeds from is what a reader sees piping in, never the group's last
 * command (#530):
 *
 *   redirects      `>` `>>` `&>` `>|` and zsh's `>!` targets go to `redirects`,
 *                  and so does what follows `>&` unless it is a number or `-`, a
 *                  descriptor: bash and zsh write any other word as a file (#523,
 *                  asserted against both by hooks.test.ts). `<` operands go to `inputs` and
 *                  `<<<` text to `herestrings` -- read, never words; a `<<`
 *                  heredoc body is data -- skipped through its delimiter line
 *                  and kept on its segment (see heredocs). A bare number right
 *                  before `<` is its descriptor, as before `>`, and what
 *                  follows `<&` is one too when it is a number or `-`: neither
 *                  is a word (#583, asserted against real bash by
 *                  shell-words.test.ts "(#583)"). Off: those
 *                  characters are word text and body lines are commands.
 *   heredocs       just the `<<`, `<<<` and `<&` parts of redirects: a heredoc body
 *                  is data on its segment, never command lines, and a
 *                  here-string's text goes to `herestrings` (#530), while `<`
 *                  and `>` stay word text. An unquoted delimiter (`<<EOF`)
 *                  leaves the shell expanding the body before the command
 *                  reads it, so each `$(...)`, backtick and `$((...))` in
 *                  the body runs: with substitutions on, each is queued
 *                  like one on the line (#322). A quoted delimiter
 *                  (`<<'EOF'`, `<<"EOF"`, `<<\EOF`) keeps the body literal,
 *                  so nothing in it is read; `quoted` says which.
 *   subshells      `(` and `)` end a command: `(cd x && rm y)` is a cd and
 *                  an rm. Off: they are word text.
 *   comments       an unquoted `#` at a word start comments out its line, where the
 *                  shell that runs the line starts a comment (#533): after a space,
 *                  a tab, a newline or an operator. Right after a carriage return, a
 *                  vertical tab or a form feed bash has no word start, so the `#` is
 *                  text and the rest of the line is read. Where shells part, the
 *                  line is marked unread (see below): inside the parentheses of
 *                  `(( ))`, of a `[[ ]]`, of a pattern or of a case arm, inside
 *                  `$[ ]`, and right after a character past ASCII that a locale
 *                  makes a blank. Held to bash and zsh by shell-words.test.ts "(#533)".
 *                  Not seen, dated 2026-11-17 (#533, open, measured on bash 3.2.57
 *                  and 5.3.20): an interactive bash with its comments turned off
 *                  reads no comment at all, so `bash +O interactive_comments -ic
 *                  'echo x # ; cmd'` runs cmd, and so does `shopt -u
 *                  interactive_comments` on an earlier line of a `bash -i`; the
 *                  reader takes the `#` for a comment there. And a byte only
 *                  another platform's locale makes a blank: LOCALE_BLANK is what
 *                  this machine's locales hold.
 *   substitutions  `$(...)` and backtick bodies, quoted or not, are run by
 *                  the shell (#257): each is split as a command line of its
 *                  own and appended after the line's segments. So are the
 *                  bodies of `<(...)`, `>(...)` and `$((...))` (#320): a
 *                  substitution runs inside arithmetic, and a body that
 *                  isn't arithmetic is a command substitution after all.
 *                  And the body of `${ cmd; }` and `${| cmd; }` (#594), the
 *                  command substitution bash 5.3 spells with braces: a `${`
 *                  followed by a space, a tab, a newline or a `|`, closed
 *                  where its commands end (closeFunsub). A `${` followed by
 *                  anything else is a parameter expansion, as before.
 *                  Bodies nest up to SUBSTITUTION_DEPTH levels; past that
 *                  a `deep` segment stands in (#321, tooDeep) and nothing
 *                  below it is read.
 *
 * Whatever `read` says, a `$(...)`, backtick, `$((...))`, `<(...)` or
 * `>(...)` outside quotes is one word, however many words run inside it
 * (#319): the shell replaces the whole thing before the command sees its
 * arguments, so `cp $(echo x) hooks/hooks.json` is a cp with two operands,
 * never three commands -- and the literal target after it is never lost.
 * Nesting and quotes inside are honoured, and `foo$(x)bar` stays one word.
 *   continuation   backslash-newline joins lines, and a lone trailing
 *                  backslash is dropped -- between words, inside double
 *                  quotes, inside an operator (`<\` over `<< x` is `<<<`), and
 *                  where an unquoted heredoc body ends (`E\` over `OF` ends
 *                  `<<EOF`), as bash joins them (#529); single quotes, `$'...'`
 *                  and a quoted heredoc body keep it. Asserted against real
 *                  bash by shell-words.test.ts (#529). Off: the backslash is
 *                  word text.
 *   posixEscapes   inside double quotes a backslash escapes only " \ $ and
 *                  a backtick, and is text before anything else. Off: it
 *                  escapes any character.
 *   anyWhitespace  every whitespace character separates words, and so does a
 *                  character whose UTF-8 form holds a byte a locale makes a blank
 *                  (oddBlank). Off: only space and tab do. Since #270, where it
 *                  kept the run guard's own reader as it was; what it buys is that
 *                  no flag hides behind a character a guard's own `\s` or trim
 *                  would drop, or one bash breaks at under another locale. bash
 *                  breaks a word at none of them in a C or UTF-8 locale, so a line
 *                  holding one is read that way too (`plainSpace`), and its
 *                  segments added to the rest (#533): `a`, a carriage return and
 *                  `b` is two words and one. Three things never follow this
 *                  option's breaks, only bash's: where a comment starts (see
 *                  comments), where a heredoc's delimiter ends (`<<EOF` before a
 *                  carriage return ends at the line holding both), and a line's end.
 *   plainSpace     only space and tab separate words, as bash reads a line in a C
 *                  or UTF-8 locale. Set only by the reader, on a line holding a
 *                  character anyWhitespace breaks at, whose segments it adds to
 *                  the rest (#533; shell-words.test.ts "(#533)" "both ways").
 *   budget         one call's readBudget (#522): every read is charged to it,
 *                  a heredoc body excepted, and once it is spent a `deep`
 *                  segment stands in for whatever was left (tooDeep). Off: the
 *                  line is read whatever it costs. `guess` marks a runner's guess
 *                  being read: its characters and the clock count, its segments
 *                  don't, or every line of a long `python -c` would spend the
 *                  budget of a command count on words that are no commands.
 *   plainQuote     a `'` in a double-quoted `${...}` is plain text, as a POSIX sh
 *                  and zsh read it. Off: it pairs, as bash reads it. Set only by
 *                  the reader, on a line whose reading depends on it (#527).
 *   old            a `$(...)` and a `${...}` close where bash 3.2 closes them
 *                  (oldPair). Off: where a bash that parses the body does
 *                  (closeParen, closeBrace). Set only by the reader, on a line
 *                  the two part over, whose segments it adds to the rest (#584).
 *   plainBang      a `!` right after `>`, `>>` or `>&` opens the redirect's target,
 *                  as bash reads it (`>! x` writes a file named `!`, and `x` is a
 *                  word). Off: it is the operator's, as zsh reads it. Set only by
 *                  the reader, on a line the two part over, whose segments it adds
 *                  to the rest (#591; held to bash by runguard-guards.test.ts
 *                  "(#591)", "hostile: zsh's").
 *   plainName      a `{name}` or `{name[n]}` right before a redirect operator is a
 *                  word of the command, as bash 3.2 reads it, and what the redirect
 *                  reads lands on stdin (`bash -s {fd}< <(...)`). Off: it is the
 *                  redirect's own and no word, as a bash from 4.1 reads it, and
 *                  the descriptor is kept under `$name` for the `<&$name` that
 *                  reads it back. Set only by the reader, on a line the two part
 *                  over, whose segments it adds to the rest (#597): one reading for
 *                  every guard, where the run guard used to drop the word itself
 *                  (#591). Only `<` and `>` operators take a name; `&>` takes none,
 *                  and a quoted name, one apart from its operator and one glued to
 *                  more text are words to every bash. Asserted against bash 3.2 and
 *                  5.3 by shell-words.test.ts "(#597)", the last with seeded lines.
 *   flows          what the line prints comes back to the shell: it is the body of a
 *                  substitution an assignment or a builtin takes. Set only by the
 *                  reader, on such a body (#630): text a printing command keeps is
 *                  then read like any other command's.
 *
 * A quote, a `${` or a substitution the line never closes marks the line unread
 * (#581, #582, #584): a `deep` segment whose `open` names what was open stands in
 * for the tail, and `budget.open` carries the same to unreadWhy, so a guard
 * refuses the line where it used to read the tail as one long word. A runner's
 * guess (`guess`) is no line of its own and is not marked, nor is a reading only
 * another shell makes (`old`, `plainQuote`). Asserted against real bash by
 * shell-words.test.ts "(#581)", "(#582)" and "(#584)", the last with seeded lines.
 *
 * A line whose shells part over what it means is marked unread the same way (#533):
 * the `deep` segment's `parted` and `budget.parted` carry a PARTED sentence to
 * unreadWhy. Four things mark one: a `#` at a word start inside parentheses or
 * `$[ ]` that one shell reads as arithmetic or a pattern (text) and another as a
 * subshell (a comment); a `#` right after a character past ASCII that a locale
 * makes a blank; a heredoc's delimiter ended by such a character; and a NUL, which
 * bash drops from a script it reads, so `re`, a NUL and `set` runs as `reset`. A
 * runner's guess is not marked. Asserted by shell-words.test.ts "(#533)": against
 * every installed bash, against zsh for the forms bash and zsh part over, and
 * against bash under kk_KZ.PT154 where that locale is installed.
 *
 * A line a shell rejects is marked unread the same way (#616), by two more PARTED
 * sentences. A redirect with no target ends with its command, at a newline, an
 * operator, a group's end or the line's: its target is never the first word of the
 * next command, and the line is marked. Before, `a=( >` held "the next word is my
 * target" over the newline, so the `git` of `git reset --hard` under it was read as
 * a file name. Arithmetic, a `[[ ]]`, `$[ ]` and a pattern's parentheses are not
 * marked for it: a `<` or `>` there is no redirect to the shell (`(( a < (b) ))`).
 * Nor is zsh's `>!` with nothing after it, which to bash is a `>` and its target, a
 * file named `!` (`plainBang`; runguard-guards.test.ts "(#591)" "hostile: zsh's").
 * And an operator or a parenthesis inside a list assignment (`;` `&` `|` `<` `>`
 * `(` after a word ending in `=` and its `(`, up to the `)` that closes it) marks
 * the line: bash takes only words there, and at anything else reports a syntax
 * error, drops the rest of that line as typed and runs the next one, so a heredoc
 * opened there has no body and a backslash at its end joins nothing. No reading of
 * the tail is the one bash makes, and the line is refused rather than bash's
 * recovery modelled. A `$(...)`, `<(...)` or `>(...)` in a list is a word. A
 * runner's guess is not marked. Asserted against bash 3.2 and 5.3, under `-c` and
 * `eval`, by shell-words.test.ts "(#616)", the last with seeded lines. A dated
 * claim, measured 2026-11-18 on bash 3.2.57 and 5.3.20 under `-c`, `eval` and a
 * script on stdin: a redirect with no target outside a list assignment and outside
 * a substitution ends the script, and bash runs nothing after it; zsh 5.9 runs
 * nothing of a script holding `a=( >` or `echo x >`, and takes `a=( x ; y )` whole.
 *
 * A substitution the line keeps as text is read as a command line too (#630), with
 * substitutions on. The shell reads some strings a second time -- arithmetic on a
 * value, a target's subscript (`read 'a[...]'`), a prompt, eval, and roads nobody
 * has listed -- and a `$(...)` kept as text runs then. So the rule is by what the
 * text is, never by the road. In a word's text, a quoted heredoc's body and the
 * escaped part of an unquoted one or of a `${...}`, every `$(...)`, backtick pair,
 * `$((...))` and `${ cmd; }` that the line kept as text (single quotes, a
 * backslash, `$'...'`, pieces joined in one word) has its body queued like a live
 * one, found flat: a backslash inside the text hides nothing, and a prompt's octal
 * `\044(` and `\140` count. The body is judged, the line is not refused for holding
 * one: `x='a[$(git status)]'; echo $((x))` hands on a `git status`. One place is
 * left alone: an argument of a program, or what one is fed -- a word the shell
 * hands over and does not hold (`printf -v` and an operand of `[[`, `[` or `test`
 * are the shell's) -- while nothing takes the program's output back to the shell:
 * its pipe leads only to programs, no group or function of the line prints it on,
 * and it stands in no substitution whose output the shell keeps (`flows`). `echo
 * 'use $(pwd)'`, `grep -n '$(' f`, `git commit -m '$(git reset --hard)'` (pinned
 * to pass since #257) and a `git commit -m "$(cat <<'EOF' ... EOF)"` read as
 * before; `x=$(echo '...')` and `echo '...' | { read x; ...; }` are read.
 *
 * A piece nobody can read marks the line unread, by the PARTED sentence `kept`,
 * where the shell holds the word: an assignment, a word in front of the command, a
 * loop's list, a list assignment, the words of a builtin that takes them
 * (SHELL_HELD), of a function the line defines or of a command word the shell fills
 * in. A piece is an opener with no close (`x='a[$('`) and a `$` kept or left with
 * nothing after it (`d='$'`, `d=$`). As a program's argument a piece is let by
 * (`sed -n '/\$(/p' f`, `[[ $f =~ \.ts$ ]]`): a program hands no word back for a
 * later one to join, and a kept body outside a held word is read as a runner's
 * guess is, so one that is no whole line marks nothing. A piece the word
 * itself completes as the shell expands it -- a kept `$` with an expansion right
 * after it (`'a[$'"$q"`), a kept body part of which the shell fills in first
 * (`'$('"$c"' x)'`) -- hands the command a whole substitution nobody read: the line
 * is marked wherever the shell reads the result, so in a held word, in an operand
 * of `[[`, `[` or `test`, and where the output comes back to the shell. A runner's
 * guess is not marked. Asserted against bash 3.2 and 5.3 by shell-words.test.ts
 * "(#630)": each road with a stand-in git, and seeded lines (seed 630).
 *
 * Not seen, dated 2026-11-18 (#630, by the decision that the guard reads what a
 * line spells; pinned by runguard-guards.test.ts "(#630)" "Not seen"): a piece no
 * word of the line spells, so that no text of the line holds the substitution --
 * the `$` printed by another command (`d=$(printf '\44')`, `printf -v d '\44'`),
 * and text a file hands back (`echo '...' > f; read x < f`). And a function or an
 * alias the session already holds under a program's name: a name the line does not
 * define is read as a program (a dated claim, 2026-11-18: a non-interactive bash
 * starts with no functions but the ones its environment exports).
 */
export function shellSegments(command, read = {}, depth = 0) {
  const budget = read.budget ?? null;
  if (budget) {
    budget.raw += command.length;
    if (overBudget(budget)) return [deepSegment()];
  }
  // what this read may still charge, and the heredoc text it has skipped: data, and never charged
  const room = budget ? MAX_READ - budget.chars : Infinity;
  let data = 0;
  const segs = [];
  const subs = []; // bodies of command substitutions, split at the end
  const ariths = new Set(); // which of them are `$((...))` bodies, by index (#556)
  const pending = []; // heredocs whose bodies start on the next line
  let words = [];
  let quotes = []; // beside `words`: what each word's quoting said (#494)
  let redirects = [];
  let heredocs = [];
  let herestrings = [];
  let inputs = [];
  let feeds = []; // what feeds this command's stdin besides a heredoc, a here-string or a file (#593)
  const opens = []; // the descriptors the line opens for reading, other than stdin (#593)
  const around = []; // what a group's own redirect feeds the commands inside it (#593)
  const funcs = new Set(); // the functions the line defines, by name (#593)
  let cur = null;
  let spans = []; // the same, for the word being read
  // what the next completed word is: word | redirect | dup | heredoc | herestring | input | copy
  let next = "word";
  let strip = false; // `<<-` strips leading tabs before matching the delimiter
  let quoted = false; // any quote or backslash in the delimiter word keeps the body literal
  let fd = null; // the descriptor in front of the `<` being read: null for stdin, else its key (#593)
  let onto0 = false; // the `>` being read has a 0 in front of it: `0>&3` (#593)
  let whole = null; // a process substitution that is the whole of the word being read, as typed (#593)
  let bangs = false; // the `>` being read took a `!` as zsh takes it; to bash that `!` is its target (#591, #616)
  // #630 -- text the line keeps as text and a second read would run. `lives` is where
  // the word being read holds its live expansions; `kept` what this command's words
  // keep (keptFinds, each with its word's index, -1 for what the command is fed and -2
  // for text inside a `${...}`); `owned` which substitutions stand in which of its
  // words; `ledger` both, for every command of the line, judged once the line is read.
  let lives = [];
  let kept = [];
  let owned = [];
  let subFrom = 0;
  const ledger = [];
  let flowing = false; // a group's or a function's output goes somewhere the reader does not follow
  let listed = false; // inside a list assignment, whose words the shell holds
  const live = (len) => lives.push([(cur ?? "").length, (cur ?? "").length + len]);
  // a `${...}` holds its own quoting: a `$(` or backtick escaped in it is kept text of a value
  const keptBrace = (text) => {
    if (!read.substitutions || !/\\[$`]/.test(text)) return;
    kept.push({ bodies: keptFinds(text.replace(/\\([$`])/g, "$1")).bodies, unread: false, word: -2 });
  };

  // #593 -- what one redirect read from: onto stdin it feeds the command, onto
  // any other descriptor it is kept for the `<&N` or /dev/fd/N that reads it later
  const feed = (source) => {
    if (fd === null) feeds.push(source);
    else opens.push({ fd, ...source });
  };
  const pushWord = () => {
    if (cur === null) { subFrom = subs.length; return; }
    // #630 -- what this word keeps as text, and the substitutions that stand in it
    if (read.substitutions && next !== "heredoc") {
      const where = next === "word" ? words.length : -1;
      const found = keptIn(cur, spans, lives);
      if (found) kept.push({ ...found, word: where });
      if (subs.length > subFrom) owned.push({ from: subFrom, to: subs.length, word: where });
    }
    lives = [];
    subFrom = subs.length;
    if (next === "redirect") redirects.push(boundNames(cur, spans));
    else if (next === "dup") {
      if (!DESCRIPTOR.test(cur)) redirects.push(boundNames(cur, spans));
      // `0>&3` puts descriptor 3 on stdin as `0<&3` does: a copy has no direction (#593)
      else if (onto0 && cur !== "-" && Number.parseInt(cur, 10) !== 0) feeds.push({ from: fdKey(cur) });
    } else if (next === "heredoc") {
      const doc = { delim: cur, body: "", quoted };
      heredocs.push(doc);
      pending.push({ doc, strip, kept });
      quoted = false;
      if (fd !== null) opens.push({ fd, doc });
    } else if (next === "herestring") {
      herestrings.push(cur);
      if (fd !== null) opens.push({ fd, text: cur });
    } else if (next === "input") {
      // `< <(cmd)` reads what cmd prints (#593); any other word is a file
      const sub = whole !== null && cur === whole && !spans.length;
      inputs.push(cur);
      if (sub) feed({ sub: cur.slice(2, -1) });
      else if (fd !== null) opens.push({ fd, file: cur });
    } else if (next === "copy") {
      // what follows `<&` (#583): a descriptor is dropped, any other word is a file bash reads.
      // #593 -- and the descriptor it copies is where the command reads from: a
      // number, the name a `{name}<` gave one, or one only the shell can work out
      if (!DESCRIPTOR.test(cur)) {
        inputs.push(cur);
        const named = /^\$\{?([A-Za-z_]\w*)\}?-?$/.exec(cur);
        if (named) feed({ from: `$${named[1]}` });
        else if (/[$`]/.test(cur)) feed({ lost: true });
      } else if (cur !== "-" && (fd !== null || Number.parseInt(cur, 10) !== 0)) feed({ from: fdKey(cur) });
    } else if (next === "word") {
      words.push(cur);
      quotes.push(spans.length ? spans : null);
      // #533 -- a `[[` opens a conditional and a `]]` closes it; quoted, each is a plain word
      if (!spans.length && (cur === "[[" || cur === "]]")) cond = cur === "[[";
    }
    next = "word";
    cur = null;
    spans = [];
    fd = null;
    onto0 = false;
    whole = null;
    bangs = false;
  };
  // `text` joins the word being read, its quoting noted
  const addQuoted = (text, kind) => {
    const from = (cur ?? "").length;
    cur = (cur ?? "") + text;
    spans.push([from, from + text.length, kind]);
  };
  const endSeg = (op = null) => {
    pushWord();
    // #616 -- a redirect whose target never came ends here with its command: the word
    // after a newline or an operator is a command's, never the file this one writes.
    // Before, `a=( >` held "the next word is my target" over the newline, and the `git`
    // of the next line was read as a file name. A shell rejects the line, so it is
    // marked unread as well -- but for arithmetic, a `[[ ]]` and a pattern, where a
    // `<` or `>` is no redirect to the shell and a `(` may follow it (`(( a < (b) ))`),
    // and for zsh's `>!`, which to bash is a `>` with its target, a file named `!`.
    if (next !== "word") {
      if (!bangs && !read.arith && !cond && !brackets && !groups.includes(true)) part(PARTED.target);
      next = "word";
      strip = false;
      quoted = false;
      fd = null;
      onto0 = false;
      whole = null;
      bangs = false;
    }
    const at = commandStart(words);
    const pushed = words.length > 0 || redirects.length > 0;
    if (pushed) {
      segs.push({ words: words.slice(at), quotes: quotes.slice(at), reserved: words.slice(0, at), redirects, heredocs,
        herestrings, inputs, op, ...(read.arith ? { arith: true } : {}), ...(feeds.length ? { feeds } : {}) });
      // #654 -- a command inside parentheses runs in a shell of its own, or is no command at all
      if (groups.length || op === ")" || op === "(") NESTED.add(segs.at(-1));
      // and one inside parentheses a shell may read as arithmetic (`((x=0))`) may assign what the reader won't work out
      if (groups.includes(true) || (op === ")" && popped === true)) SUMS.add(segs.at(-1));
      if (budget && !read.guess) budget.segments++;
    }
    // #630 -- what this command keeps as text is judged once the whole line is read: who
    // holds a word depends on the command, and on where its output goes after it
    if (read.substitutions && (kept.length || owned.length || heredocs.length)) {
      ledger.push({ seg: pushed ? segs.at(-1) : null, index: segs.length - 1, at, kept, owned, listed: listed || lists.length > 0 });
    }
    // a group's output piped or redirected on, a coprocess, and an `exec` that moves the
    // shell's own output: what a command inside prints may come back to the shell
    if ((at >= words.length && words.length > 0 && (op === "|" || op === "|&" || redirects.length > 0))
      || words.slice(0, at).includes("coproc") || (words[at] === "exec" && redirects.length > 0)) flowing = true;
    listed = lists.length > 0;
    kept = [];
    owned = [];
    // #593 -- a redirect with no command of its own is a group's: `{ bash; } <<< '...'`,
    // `(bash) < <(...)`, `done <<EOF`. It feeds whatever reads stdin inside the group, and
    // the reader keeps no track of which commands those are, so it is kept for the line.
    if (at >= words.length) {
      for (const doc of heredocs) around.push({ doc });
      for (const text of herestrings) around.push({ text });
      around.push(...feeds);
    }
    // a coprocess reads a pipe the line writes to later, by a name only the shell holds (#593)
    if (words.slice(0, at).includes("coproc")) around.push({ lost: true });
    // and a function's body reads what a call to it is fed: its name, for the calls (#593)
    const fn = at > 0 ? words.lastIndexOf("function", at - 1) : -1;
    if (fn >= 0 && words[fn + 1]) funcs.add(words[fn + 1]);
    else if (op === "(" && words.length - at === 1 && FUNC_NAME.test(words[at])) funcs.add(words[at]);
    words = [];
    quotes = [];
    redirects = [];
    heredocs = [];
    herestrings = [];
    inputs = [];
    feeds = [];
  };
  // #533 -- a word breaks at a space or a tab, as bash breaks it, and under anyWhitespace
  // at every character oddBlank counts as well. A line that holds one is read bash's
  // way too (`plainSpace`), so neither reading's words are lost.
  const generous = Boolean(read.anyWhitespace) && !read.plainSpace;
  let spaced = false;
  // What the line's shells part over (#533), and the line is refused unread for: a
  // PARTED entry. A runner's guess is no line of its own, and is not marked.
  let apart = null;
  const part = (what) => {
    if (!read.guess) apart ??= what;
  };
  if (command.includes("\0")) part(PARTED.nul);
  // #533 -- where a `#` at a word start is a comment to one shell and text to another:
  // inside the parentheses of `(( ))`, of a pattern or of a `[[ ]]`, and inside `$[ ]`.
  // `groups` holds one entry for each `(` still open, true when it is such a one;
  // `cond` says a `[[` is open, `brackets` how many `$[` are.
  const groups = [];
  let popped = null;
  let cond = false;
  let brackets = 0;
  // #616 -- the list assignments still open (`a=( ...`), each by how many `(` were open before its own
  const lists = [];
  // True for a `(` at `i` that some shell reads as no subshell: glued to another `(`
  // or to a word (`((`, `@(`, `x(`, but for an array's `=(`), inside `[[ ]]`, after a
  // command's first word, or where a `case` pattern stands (after `in`, `;;`, `;&`, `;|`).
  const patternParen = () => {
    if (cur !== null) return !cur.endsWith("=");
    if (command[i - 1] === "(" || cond || commandStart(words) < words.length) return true;
    let k = i - 1;
    while (k >= 0 && " \t\n".includes(command[k])) k--;
    if (k > 0 && command[k - 1] === ";" && ";&|".includes(command[k])) return true;
    // the `in` of a `case`, on this line or the one before
    return k > 0 && command[k] === "n" && command[k - 1] === "i" && (k < 2 || WORD_BREAK.includes(command[k - 2]));
  };
  const breaks = read.subshells ? ";&|()" : ";&|";
  // A substitution's text joins the word being read; its body is read as a command line after the line.
  // (#556: an arithmetic body is noted, so its own words read as `arith` -- a
  // command only in a shell that fails to parse it as arithmetic)
  const substitute = (end, body, arith = false) => {
    if (body !== null && read.substitutions) {
      if (arith) ariths.add(subs.length);
      subs.push(body);
    }
    live(end + 1 - i);
    cur = (cur ?? "") + command.slice(i, end + 1);
    i = end + 1;
  };
  // Where a `${` closes, noting a line whose shells part over a `'` in it: the
  // line is then read their way too, so what either runs reaches the guard (#527).
  let parted = false;
  // #529 -- with continuation read, every backslash-newline at `at` goes, as bash
  // drops it before it reads the characters on either side of it
  const joinWrapped = (at) => {
    if (!read.continuation) return;
    while (command.startsWith("\\\n", at)) command = command.slice(0, at) + command.slice(at + 2);
  };
  // #584 -- and a line bash 3.2 pairs off differently (oldPair): read its way too,
  // so what an old bash runs after an early close reaches the guard as well
  let aged = false;
  // #591 -- and a line with a `!` right after a redirect, which zsh and bash part over
  let banged = false;
  // #597 -- and a line with a `{name}` right before a redirect, which a bash from 4.1 and bash 3.2 part over
  let named = false;
  // The `{name}` the word being read is, standing right before the redirect operator
  // at hand, or null. Quoting makes it a word to every bash, but for a subscript's own.
  const nameHere = () => {
    const m = cur !== null && next === "word" ? REDIRECT_NAME.exec(cur) : null;
    if (!m) return null;
    const subscript = m[1].length + 1; // where a `[` stands, when there is one
    return spans.some(([from]) => !m[2] || from <= subscript) ? null : m;
  };
  const pairs = { over: false };
  const braceEnd = (at, dq) => {
    const old = oldPair(command, at, "{", "}", { dq, first: !dq, state: pairs });
    if (read.old) return old;
    const end = closeBrace(command, at, dq, 0, read.plainQuote);
    if (!read.plainQuote && closeBrace(command, at, dq, 0, true) !== end) parted = true;
    if (!read.plainQuote && old !== end) aged = true;
    return end;
  };
  // Where a `$(`, `<(` or `>(` closes; `cmd` says an old bash reads comments in it (a `$(`)
  const parenEnd = (at, dq, cmd = true) => {
    const old = oldPair(command, at, "(", ")", { cmd, dq, state: pairs });
    if (read.old) return old;
    const end = closeParen(command, at);
    if (!read.plainQuote && old !== end) aged = true;
    return end;
  };
  // What the line leaves open at its end (#581, #582, #584): a quote, brace or
  // substitution with no close. A new bash runs nothing of such a line, and what
  // an old one runs is in its own reading, so the line is marked unread and never
  // has its tail taken for one long harmless word. A runner's guess is no line of
  // its own (`grep "don't"`), and the other shells' readings only add to this one.
  let unclosed = null;
  const noteOpen = (what) => {
    if (!read.old && !read.plainQuote && !read.guess) unclosed ??= what;
  };

  let i = 0;
  while (i < command.length) {
    if (budget && (i - data > room || budget.segments > MAX_SEGMENTS)) {
      budget.chars += i - data;
      budget.over = true;
      segs.push(deepSegment());
      return segs;
    }
    const c = command[i];
    // #529 -- bash joins a wrapped line before it reads an operator, so `<\` and
    // `<< x` on the next line are one `<<<`, never a `<` and a heredoc
    if (OPERATOR_START.includes(c)) {
      joinWrapped(i + 1);
      // and inside a longer one: `<<` and `<`, `>>` and `|`, `&>` and `>`
      for (let j = i + 2; j <= i + 3 && "<>&|-!".includes(command[j - 1]) && c !== "$"; j++) joinWrapped(j);
    }
    const n = command[i + 1];

    // a quote or backslash anywhere in a heredoc's delimiter word keeps
    // its body literal (#322): `<<'EOF'`, `<<"EOF"`, `<<E'O'F`, `<<\EOF`
    if (next === "heredoc" && (c === "'" || c === '"' || (c === "\\" && n !== undefined && n !== "\n"))) {
      quoted = true;
    }

    // 'single quotes' -- everything literal up to the next quote
    if (c === "'") {
      const j = command.indexOf("'", i + 1);
      const end = j < 0 ? command.length : j;
      if (j < 0) noteOpen("a single quote");
      addQuoted(command.slice(i + 1, end), "'");
      i = end + 1;
      continue;
    }

    // $'...' -- the shell decodes the escapes, and the text is literal;
    // $"..." is a plain double-quoted string (#494)
    // $$ -- the shell's own id, one name: its second `$` opens nothing (#581).
    // Before, `echo $${a; git reset --hard` read as a brace to the end of the line.
    if (c === "$" && n === "$") {
      live(2);
      cur = (cur ?? "") + "$$";
      i += 2;
      continue;
    }

    if (c === "$" && n === "'") {
      const { text, end } = ansiQuoted(command.slice(i + 2));
      if (i + 2 + end >= command.length) noteOpen("a $'...' quote");
      addQuoted(text, "'");
      i += 2 + end + 1;
      continue;
    }
    if (c === "$" && n === '"') { i++; continue; }

    // "double quotes" -- literal but for escapes and, if read, substitutions
    if (c === '"') {
      let s = "";
      const escaped = []; // where an escape left a character the shell keeps literal
      const base = (cur ?? "").length;
      // #630 -- a live expansion's place in the word, by where its text starts in `s`
      const lit = (from) => lives.push([base + from, base + s.length]);
      i++;
      while (i < command.length && command[i] !== '"') {
        const d = command[i];
        // #529 -- a wrapped line joins inside double quotes too: `"hoo\` and `ks"` is
        // "hooks", and `"$\` and `(cmd)"` is a substitution
        if (read.continuation && d === "\\" && command[i + 1] === "\n") { i += 2; continue; }
        if (d === "$") joinWrapped(i + 1);
        const e = command[i + 1];
        if (d === "\\" && i + 1 < command.length && (!read.posixEscapes || '"\\$`'.includes(e))) {
          escaped.push(s.length);
          s += e;
          i += 2;
          continue;
        }
        // "$( ... )" and "` ... `" run a command -- keep the text in the
        // word, and queue the body to be read as a command line itself
        if (read.substitutions && d === "$" && e === "(") {
          const end = parenEnd(i + 2, true);
          if (command[i + 2] === "(") ariths.add(subs.length); // "$((...))", quoted (#556)
          subs.push(command.slice(i + 2, end));
          s += command.slice(i, end + 1);
          lit(s.length - (end + 1 - i));
          i = end + 1;
          continue;
        }
        if (read.substitutions && d === "`") {
          const end = closeTick(command, i + 1);
          subs.push(command.slice(i + 1, end).replace(/\\([`\\$])/g, "$1"));
          s += command.slice(i, end + 1);
          lit(s.length - (end + 1 - i));
          i = end + 1;
          continue;
        }
        // "${ ... }" has quoting of its own, so a `"` in its default closes nothing out here (#527)
        if (d === "$" && e === "{") {
          const end = braceEnd(i + 2, true);
          const text = command.slice(i, end + 1);
          if (read.substitutions) for (const body of heredocBodies(text)) subs.push(body);
          keptBrace(text);
          s += text;
          lit(s.length - text.length);
          i = end + 1;
          continue;
        }
        s += d;
        i++;
      }
      if (i >= command.length) noteOpen("a double quote");
      const from = (cur ?? "").length;
      // an escaped `$` first: the first span covering a character is its kind
      for (const at of escaped) spans.push([from + at, from + at + 1, "'"]);
      addQuoted(s, '"');
      i++;
      continue;
    }

    // ${ ... } outside quotes -- whatever is in the braces stays in the word
    // (#494): `${X:-a b}` is one expansion, never `${X:-a` and `b}`, and a
    // substitution in it runs like any other
    if (c === "$" && n === "{") {
      const end = braceEnd(i + 2, false);
      if (end >= command.length) noteOpen("a ${");
      const text = command.slice(i, end + 1);
      if (read.substitutions) for (const body of heredocBodies(text)) subs.push(body);
      keptBrace(text);
      live(text.length);
      cur = (cur ?? "") + text;
      i = end + 1;
      continue;
    }

    // $( ... ), $(( ... )), <( ... ) and >( ... ) outside quotes -- one word
    // to the matching paren (#319), and each body runs, so each is queued
    // (#320). A `$((...))` is read as a command line too, whatever it is: a
    // $(...) or backtick inside arithmetic runs, and a shell that can't
    // parse the body as arithmetic falls back to a command substitution
    // holding a subshell, so `$((git reset --hard))` may well be the reset.
    if ((c === "$" || c === "<" || c === ">") && n === "(") {
      const end = parenEnd(i + 2, false, c === "$");
      if (end >= command.length) noteOpen("a substitution");
      if (c === "<" && cur === null) whole = command.slice(i, end + 1);
      const body = command.slice(i + 2, end);
      const arith = c === "$" && command[i + 2] === "(";
      substitute(end, arith ? body.replace(/^\((.*)\)$/s, "$1") : body, arith);
      continue;
    }

    // ` ... ` outside quotes -- one word to the closing backtick (#319)
    if (c === "`") {
      const end = closeTick(command, i + 1);
      if (end >= command.length) noteOpen("a backtick");
      substitute(end, command.slice(i + 1, end).replace(/\\([`\\$])/g, "$1"));
      continue;
    }

    // backslash outside quotes -- the next character is literal
    if (c === "\\") {
      if (n !== undefined && n !== "\n") {
        addQuoted(n, "'");
        i += 2;
        continue;
      }
      if (read.continuation) { i += 2; continue; }
      cur = (cur ?? "") + c;
      i++;
      continue;
    }

    if (c === "\n") {
      endSeg("\n");
      // Heredoc bodies begin on the next line; they are data, so skip each
      // one through its delimiter line, keeping the text on its segment.
      // The shell expands an unquoted body before the command reads it,
      // so each substitution in one runs: queue its body like one on the
      // line (#322). A quoted delimiter keeps the body literal.
      while (pending.length) {
        const { doc, strip: tabs, kept: fed } = pending.shift();
        const start = i + 1;
        let k = start;
        for (;;) {
          let nl = command.indexOf("\n", k);
          let line = command.slice(k, nl < 0 ? command.length : nl);
          // #529 -- bash joins an unquoted body's wrapped lines before it looks for
          // the end, so `E\` over `OF` ends `<<EOF`; a quoted body is kept as typed
          while (!doc.quoted && read.continuation && nl >= 0 && WRAPPED.test(line)) {
            const more = command.indexOf("\n", nl + 1);
            line = line.slice(0, -1) + command.slice(nl + 1, more < 0 ? command.length : more);
            nl = more;
          }
          const done = (tabs ? line.replace(/^\t+/, "") : line) === doc.delim;
          if (done || nl < 0) {
            doc.body = command.slice(start, done ? k : command.length);
            data += doc.body.length;
            if (!doc.quoted && read.substitutions) for (const body of heredocBodies(doc.body)) subs.push(body);
            // #630 -- a quoted body is kept text whole, and an unquoted one keeps what it escapes:
            // either is what the command it feeds is handed, like a word of its own
            if (read.substitutions && doc.quoted) {
              const found = keptFinds(doc.body);
              if (found.bodies.length || found.unread) fed.push({ ...found, word: -1 });
            } else if (read.substitutions && /\\[$`]/.test(doc.body)) {
              fed.push({ bodies: keptFinds(doc.body.replace(/\\([$`])/g, "$1")).bodies, unread: false, word: -1 });
            }
            subFrom = subs.length;
            i = nl < 0 ? command.length : nl;
            break;
          }
          k = nl + 1;
        }
      }
      i++;
      continue;
    }

    if (c === " " || c === "\t") { pushWord(); i++; continue; }

    // #533 -- a character only some reader breaks a word at. A heredoc's delimiter
    // runs through it, as bash holds the word: `<<EOF` before a carriage return ends
    // at the line `EOF` and a carriage return. Anywhere else the word breaks here in
    // this reading, and stays whole in bash's (`plainSpace`).
    const odd = generous ? oddBlank(command, i) : 0;
    if (odd) {
      if (next === "heredoc") {
        // one a locale makes a blank ends the delimiter there, and the body somewhere else
        if (c > "\x7f") part(PARTED.delim);
        cur = (cur ?? "") + command.slice(i, i + odd);
      } else {
        spaced = true;
        pushWord();
      }
      i += odd;
      continue;
    }

    // #616 -- inside a list assignment bash takes words and nothing else. At an operator
    // or a parenthesis there it reports a syntax error, drops the rest of that line as
    // typed, and runs the next one: no reading of the tail is the one bash makes (a
    // heredoc opened there has no body, a wrapped line is not joined), so the line is
    // refused unread. A `$(...)`, `<(...)` or `>(...)` is a word, and was read above.
    if (lists.length && ";&|<>(".includes(c)) part(PARTED.list);

    if (read.redirects && (c === ">" || (c === "&" && n === ">"))) {
      // a bare number right before `>` is the descriptor, not a word
      // (a number that is the word of the redirect before it is that redirect's: `<&3>&2`, #593)
      const zero = c === ">" && next === "word" && cur !== null && /^0+$/.test(cur);
      // #597 -- a `{name}` right before `>` is the redirect's own to a bash from 4.1, and
      // comes off the words like the number; bash 3.2's reading keeps it (`plainName`)
      const name = c === ">" && !read.plainName ? nameHere() : null;
      if (name) named = true;
      if (name || (cur !== null && next === "word" && /^\d+$/.test(cur))) { cur = null; spans = []; } else pushWord();
      onto0 = zero;
      bangs = false;
      let j = i + (c === "&" ? 2 : 1);
      // #591 -- zsh's `!` is the operator's; to bash it opens the target, a file named
      // `!`, and the word after it is still the command's. Read zsh's way here, and
      // bash's in a second reading (`plainBang`), so neither shell's word is lost.
      const bang = () => {
        if (command[j] !== "!" || read.plainBang) return false;
        banged = true;
        bangs = true;
        return true;
      };
      if (command[j] === ">") j++;
      if (command[j] === "|" || bang()) j++; // >|, and zsh's >! and >>!
      next = "redirect";
      if (command[j] === "&") {
        next = "dup"; // a descriptor (>&2) or a file (>& f): the word says which
        j++;
        if (command[j] === "|" || bang()) j++; // zsh's >&| and >&!
      }
      i = j;
      continue;
    }

    // `<` is read when redirects are; `<<` when heredocs alone are (#322), and
    // `<<<` with it, since a here-string is a shell's script as much as a heredoc (#530);
    // `<&` with either, since a descriptor copied onto another is no word and no file (#583)
    if (c === "<" && (read.redirects || (read.heredocs && ((n === "<" && command[i - 1] !== "<") || n === "&")))) {
      // a bare number right before `<` is the descriptor, not a word (#583), as before `>`:
      // `bash 0<<< x` is fed x on stdin, and runs no script named 0. A quoted or
      // escaped number is a word to bash (`bash '0'<<< x`), and stays one.
      // #593 -- which descriptor is kept: 0 is stdin, any other is one the line opens.
      // #597 -- a `{name}` there names the descriptor a bash from 4.1 opens, and is no
      // word of the command. To bash 3.2 it is a word and the redirect is stdin's:
      // that reading is made too (`plainName`), and its segments added to the rest.
      let key = null;
      if (cur !== null && next === "word" && !spans.length && /^\d+$/.test(cur)) {
        key = Number.parseInt(cur, 10) === 0 ? null : fdKey(cur);
        cur = null;
      } else {
        const name = read.plainName ? null : nameHere();
        if (name) {
          key = `$${name[1]}${name[2] ?? ""}`;
          cur = null;
          spans = [];
          named = true;
        } else pushWord();
      }
      fd = key;
      if (n === "&") { next = "copy"; i += 2; continue; } // `<&0`, `<&-`, `<&3-`: the word says which
      if (command.startsWith("<<<", i)) { next = "herestring"; i += 3; continue; }
      if (n === "<") {
        strip = command[i + 2] === "-";
        next = "heredoc";
        i += strip ? 3 : 2;
        continue;
      }
      next = "input"; // `< file` is read
      i++;
      continue;
    }

    // #533 -- which parentheses are open, and whether a shell reads each as a subshell
    if (c === "(") {
      // a `(` glued to a word that ends in `=` opens a list: `a=(`, `a+=(`, `a[0]=(`
      if (cur !== null && cur.endsWith("=")) lists.push(groups.length);
      groups.push(patternParen());
      popped = null;
    } else if (c === ")") {
      popped = groups.pop() ?? null; // #654 -- what this `)` closes, for the segment it ends

      if (lists.length && groups.length <= lists.at(-1)) lists.pop();
    }

    if (breaks.includes(c)) {
      // name the operator, and take both characters of `||` `&&` `|&`
      const pair = c + (n ?? "");
      const op = pair === "||" || pair === "&&" || pair === "|&" ? pair : c;
      // #530 -- a pipe right after a `)` feeds the whole group: an empty
      // segment stands for it, so no command in it passes for the pipe's feed
      const group = (op === "|" || op === "|&") && cur === null && !words.length && !redirects.length
        && segs.at(-1)?.op === ")";
      endSeg(op);
      if (group) {
        segs.push({ words: [], quotes: [], reserved: [")"], redirects: [], heredocs: [], herestrings: [], inputs: [], op });
        flowing = true; // #630 -- a subshell's output piped on
      }
      i += op.length;
      continue;
    }

    // #533 -- a `#` at a word start opens a comment only where the shell that runs the
    // line opens one. Right after a character only this reading breaks a word at, bash
    // has no word start: the `#` is text, and the rest of the line still runs. After
    // one a locale makes a blank, and inside parentheses or brackets a shell reads as
    // arithmetic or a pattern, the shells part: the line is refused unread.
    if (read.comments && c === "#" && cur === null) {
      const glued = oddBefore(command, i);
      if (glued && command[i - 1] > "\x7f") part(PARTED.after);
      else if (!glued && (brackets > 0 || groups.includes(true))) part(PARTED.hash);
      if (!glued) {
        const j = command.indexOf("\n", i);
        i = j < 0 ? command.length : j;
        continue;
      }
    }

    // #533 -- a `$[` opens old-style arithmetic, where zsh reads a `#` as text
    if (c === "[" && cur !== null && command[i - 1] === "$" && command[i - 2] !== "\\") brackets++;
    else if (c === "]" && brackets > 0) brackets--;

    cur = (cur ?? "") + c;
    i++;
  }
  endSeg();
  if (budget) {
    budget.chars += Math.max(0, command.length - data);
    if (overBudget(budget)) { segs.push(deepSegment()); return segs; }
  }
  // #630 -- text the line keeps as text, judged now that the line is read. A kept
  // substitution's body is one more body to read, unless it is a plain argument of a
  // command that only prints or searches and nothing takes that output back to the
  // shell (`runsFree`); a piece nobody can read marks the line unread where the shell
  // holds its word. `free` is the substitutions whose output lands in a program's own
  // arguments: what their bodies print is not the shell's to read again.
  const free = new Set();
  const guessed = new Set();
  if (ledger.length) {
    const own = segs.slice();
    const holders = new Map();
    const holder = (seg) => {
      if (!holders.has(seg)) holders.set(seg, wordHolder(seg, funcs, read));
      return holders.get(seg);
    };
    const taken = Boolean(read.flows) || flowing || funcs.size > 0;
    const runsFree = (index, hops = 0) => {
      const seg = own[index];
      if (!seg || taken || hops > 64) return false;
      const { kind } = holder(seg);
      if (kind === "held" || (hops > 0 && kind === "shell") || seg.redirects.some((r) => r.startsWith(">("))) return false;
      return seg.op === "|" || seg.op === "|&" ? runsFree(index + 1, hops + 1) : true;
    };
    for (const e of ledger) {
      const who = e.seg && !e.listed ? holder(e.seg) : { kind: "held", cmdAt: Infinity };
      const loose = e.seg !== null && runsFree(e.index);
      for (const f of e.kept) {
        // a word in front of the command (an assignment, a loop's list) is the shell's; what a command is fed goes where its arguments go
        const held = f.word !== -2 && (who.kind === "held" || (f.word >= 0 && f.word - e.at < who.cmdAt));
        // a program's own arguments are no word of the shell's: with its output going nowhere the
        // shell reads, nothing reads them twice (`git commit -m '$(...)'`, pinned since #257)
        if (f.word !== -2 && !held && loose && who.kind !== "test") continue;
        for (const b of f.bodies) {
          if (b.arith) ariths.add(subs.length);
          // outside a held word a body is read like a runner's guess: one that is no whole line is let by
          if (!held) guessed.add(subs.length);
          subs.push(b.body);
        }
        // a piece is refused where the shell holds the word; one the word itself completes,
        // wherever the shell reads the result: a test's operand, and output that comes back
        if ((f.unread && held) || (f.joined && (held || who.kind === "test" || !loose))) part(PARTED.kept);
      }
      if (!loose || who.kind === "held") continue;
      for (const o of e.owned) {
        if (o.word >= 0 && o.word - e.at >= who.cmdAt) for (let k = o.from; k < o.to; k++) free.add(k);
      }
    }
  }
  // an unread segment stands in for the tail the line never closed, and says what was open
  if (unclosed) {
    if (budget) budget.open ??= unclosed;
    segs.push({ ...deepSegment(), open: unclosed });
  }
  // #533 -- and so does one for a line whose shells part over a comment, a delimiter or a NUL
  if (apart) {
    if (budget) budget.parted ??= apart;
    segs.push({ ...deepSegment(), parted: apart });
  }
  if (pairs.over) segs.push(deepSegment());
  if (spaced) for (const seg of shellSegments(command, { ...read, plainSpace: true }, depth)) segs.push(seg);
  if (parted) for (const seg of shellSegments(command, { ...read, plainQuote: true }, depth)) segs.push(seg);
  if (aged) for (const seg of shellSegments(command, { ...read, old: true }, depth)) segs.push(seg);
  if (banged) for (const seg of shellSegments(command, { ...read, plainBang: true }, depth)) segs.push(seg);
  if (named) for (const seg of shellSegments(command, { ...read, plainName: true }, depth)) segs.push(seg);
  // Each body is read once, as a line of its own, one level deeper. Past
  // SUBSTITUTION_DEPTH levels the rest is not read at all (#321): a deep
  // segment stands in for it, and the guards refuse the line on sight.
  // (#556: only an arithmetic body's own words are `arith`; a substitution inside it runs, and is read plain)
  const plain = read.arith ? { ...read, arith: false } : read;
  for (const [k, body] of subs.entries()) {
    if (depth >= SUBSTITUTION_DEPTH) {
      if (budget) budget.nest = true;
      segs.push(deepSegment());
      break;
    }
    // #630 -- `flows`: what this body prints comes back to the shell, unless it lands in a program's own arguments
    const inner = { ...plain, ...(ariths.has(k) ? { arith: true } : {}), ...(guessed.has(k) ? { guess: true } : {}),
      flows: Boolean(read.flows) || !free.has(k) };
    for (const seg of shellSegments(body, inner, depth + 1)) {
      NESTED.add(seg); // #654 -- a substitution's body runs in a shell of its own
      segs.push(seg);
    }
  }
  // #593 -- what the line opened and what its groups are fed reach every command
  // on it, the bodies of its substitutions too: a `<&3` reads what `exec 3<<<`
  // opened two commands earlier, and a shell inside `{ ...; } <<< x` reads x
  for (const seg of funcs.size ? segs : []) {
    if (!funcs.has(seg.words[0])) continue;
    for (const doc of seg.heredocs) around.push({ doc });
    for (const text of seg.herestrings ?? []) around.push({ text });
    around.push(...(seg.feeds ?? []));
  }
  if (opens.length) for (const seg of segs) seg.fds = [...(seg.fds ?? []), ...opens];
  if (around.length) for (const seg of segs) seg.around = [...(seg.around ?? []), ...around];
  return segs;
}

/**
 * How many levels of substitution bodies are read: `echo $(a $(b $(c)))`
 * is three. A line nested deeper is pathological -- each level is one more
 * pass over the rest of the line, and the guards' own re-reads of a
 * runner's inner line multiplied that until 120 levels held a guard for
 * nine seconds (#321) -- so the reader stops here and marks the line, and
 * a marked line is refused unread (tooDeep).
 */
export const SUBSTITUTION_DEPTH = 8;

/**
 * How many lines within lines a guard reads, the one depth all three hold
 * (#521): a shell's -c string, an eval, a heredoc fed to a shell, a pager
 * value, a runner's inner line. Past it the line is refused unread, the way a
 * body past SUBSTITUTION_DEPTH is. Before #521 the run and harness guards just
 * stopped reading at three, and passed what they had not read, so four `sh -c`
 * around a hard reset was the bypass. Asserted: runguard-guards.test.ts and
 * hooks.test.ts "(#521)", writeguard.test.ts "a nest deeper than the guard reads".
 */
export const MAX_NEST = SUBSTITUTION_DEPTH;

/**
 * How many runner guesses in a row a guard re-reads (#521). runnerCommands is a
 * guess at which later word is the command, so each bare word of `foo a b c`
 * opens another line that is no nest at all, and a long word list reaches any
 * depth: that is a limit to stop at, never one to refuse at. A shell string
 * starts the count again, so a runner at the bottom of a nest is still read. What
 * this leaves unread is in each guard's Not seen block (asserted: "(#521)").
 */
export const RUNNER_HOPS = 3;

/**
 * What one tool call may cost to read, nested re-reads included, so a line
 * built to outlast a guard's hook timeout is refused rather than read. On
 * `PreToolUse`, a timed-out command hook doesn't block the call (a dated claim:
 * read 2026-11-06 from the Claude Code hooks reference, Timeouts section), so a
 * limit a line can run past is a bypass, and every guard holds this one (#522):
 * asserted by shell-words.test.ts, runguard-guards.test.ts and hooks.test.ts
 * "(#522)". A heredoc's body is data and never counts against MAX_READ, only
 * against MAX_RAW, the most text a line can hold at all. A body fed to a shell is
 * read as a line, and counts then. This charges reading and git questions, not what
 * a guard does with what it read, which is bounded where it happens (#528): the
 * folders and locations in the run guard, a typed pattern in the harness guard.
 */
export const MAX_READ = 1_000_000;
export const MAX_SEGMENTS = 4096;
const MAX_RAW = 16 * MAX_READ;

/**
 * When a line that has done real work stops being read, in ms since the guard's
 * process started: half of a 3000 ms timeout, so the refusal lands with room on a
 * loaded machine, where the counts above can't promise a time and a git process
 * per question costs the most. hooks.json says 3000, and the Claude Code hooks
 * reference reads that field in seconds (a dated claim, read 2026-11-06), so there
 * a stall may hold the session instead of timing out; a refusal this early is right
 * on either reading. Under the WORK figures the clock is never read, so an `ls` on
 * a loaded machine can't be refused for the load: it has too little to do to overrun.
 */
const READ_MS = 1500;
const WORK = { chars: 20_000, segments: 128, asks: 32 };

/** One call's budget: the guard's READ carries it, and every read and git question is charged to it. */
export function readBudget(deadline = READ_MS) {
  return { chars: 0, segments: 0, raw: 0, asks: 0, deadline, over: false };
}

/** True once a call has spent its budget, and from then on: a spent budget is never unspent. */
export function overBudget(budget) {
  if (!budget || budget.over) return Boolean(budget?.over);
  const worked = budget.chars >= WORK.chars || budget.segments >= WORK.segments || budget.asks >= WORK.asks;
  budget.over = budget.chars > MAX_READ || budget.segments > MAX_SEGMENTS || budget.raw > MAX_RAW
    || (worked && performance.now() > budget.deadline);
  return budget.over;
}

/**
 * True when a call's line went unread for what it left open at its end, and for
 * nothing else (#581, #582, #584): `budget.open` is what the reader found open.
 * A line past the budget or the depth as well is refused for that, as before.
 */
export function leftOpen(budget) {
  return Boolean(budget?.open) && !budget.over && !budget.nest;
}

/**
 * What a call's line went unread for when its shells part over it, and for nothing
 * else (#533): a `#` one shell reads as a comment and another as text, a heredoc's
 * delimiter ended by a character only a locale makes a blank, or a NUL. Null for
 * any other line. A line past the budget or the depth as well is refused for that.
 */
export function partedOver(budget) {
  return budget?.parted && !budget.over && !budget.nest ? budget.parted : null;
}

/** Why a line went unread, for a guard's refusal: its shells part over it, left open at its end, past the budget, or past the depth. */
export function unreadWhy(budget) {
  if (partedOver(budget)) return budget.parted;
  if (leftOpen(budget)) return `leaves ${budget.open} unclosed at its end`;
  return budget?.over
    ? `runs longer than the guard reads in a hook's time (${MAX_READ} characters, ${MAX_SEGMENTS} commands)`
    : `nests commands deeper than the guard reads (${MAX_NEST} levels)`;
}

/**
 * True the first time a runner's guess is read this close to the runner (#522):
 * its later words re-read as suffixes of each other, so each is read once, and
 * again only if it turns up with more guesses left. `family` is one runner's.
 */
export function freshGuess(family, key, hops) {
  const had = family.get(key);
  if (had !== undefined && had <= hops) return false;
  family.set(key, hops);
  return true;
}

/** The segment that stands in for the bodies the reader stopped at. */
const deepSegment = () => ({ words: [], quotes: [], reserved: [], redirects: [], heredocs: [], herestrings: [],
  inputs: [], op: null, deep: true });

/** True when a line's segments hold a body nested deeper than the reader reads (#321). */
export function tooDeep(segs) {
  return segs.some((s) => s.deep === true);
}

// The most words one brace expansion is spelled out to.
const BRACE_CAP = 64;

/**
 * The `{...}` in `word` that bash would expand, as { start, end, alts }, or
 * null: a comma list (`{hooks,}`) or a sequence (`{1..3}`, `{a..c}`). A
 * `${...}` is a parameter, and a brace with neither is literal (`{}`).
 * `alts` is null for a sequence too long to spell out.
 */
function braceAt(word) {
  // one pass, every brace matched as it closes: a scan per `{` is quadratic on `{{{{...}}}}` (#522)
  const braces = [];
  const open = [];
  for (let j = word.indexOf("{"); j >= 0 && j < word.length; j++) {
    if (word[j] === "{") {
      const b = { i: j, end: -1, commas: [] };
      braces.push(b);
      open.push(b);
    } else if (word[j] === "}" && open.length) open.pop().end = j;
    else if (word[j] === "," && open.length) open.at(-1).commas.push(j);
  }
  for (const { i, end, commas } of braces) {
    if (word[i - 1] === "$") continue;
    if (end < 0) return null;
    const body = word.slice(i + 1, end);
    if (commas.length) {
      const cuts = [i, ...commas, end];
      return { start: i, end, alts: cuts.slice(1).map((c, k) => word.slice(cuts[k] + 1, c)) };
    }
    const m = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])$/.exec(body);
    if (!m) continue;
    const num = /\d/.test(m[1]);
    if (num !== /\d/.test(m[2])) continue;
    const [a, b] = num ? [Number(m[1]), Number(m[2])] : [m[1].charCodeAt(0), m[2].charCodeAt(0)];
    if (Math.abs(b - a) >= BRACE_CAP) return { start: i, end, alts: null };
    const alts = [];
    for (let v = a; ; v += a <= b ? 1 : -1) {
      alts.push(num ? String(v) : String.fromCharCode(v));
      if (v === b) break;
    }
    return { start: i, end, alts };
  }
  return null;
}

/**
 * True when a word holds a `{...}` with a comma or a `..` in it, a list the shell
 * may spell out. One pass, where the regular expression it replaced walked to the
 * end of the word from every `{`, so a `cd` word of open braces held a guard (#528).
 */
export function holdsBraceList(word) {
  let from = 0;
  for (let close = word.indexOf("}"); close >= 0; close = word.indexOf("}", from)) {
    const open = word.indexOf("{", from);
    if (open >= 0 && open < close) {
      const body = word.slice(open + 1, close);
      if (body.includes(",") || body.includes("..")) return true;
    }
    from = close + 1;
  }
  return false;
}

/**
 * The words one word brace-expands to, the way bash spells them out before
 * running a command (#258): `rm -rf {hooks,}` removes hooks. Past BRACE_CAP
 * words, or for a sequence too long to list, the rest of the brace is
 * `wild` -- a stand-in the caller treats as any name.
 */
export function braceExpand(word, wild = "*") {
  // more braces than BRACE_CAP words could ever spell, read as such without walking them (#522)
  let braces = 0;
  for (let i = word.indexOf("{"); i >= 0; i = word.indexOf("{", i + 1)) {
    if (++braces > BRACE_CAP) return [wild];
  }
  const out = [];
  // past this many steps a word has more braces than BRACE_CAP words can spell (#522)
  let steps = 0;
  const walk = (w) => {
    if (++steps > 2 * BRACE_CAP) {
      if (steps === 2 * BRACE_CAP + 1) out.push(wild);
      return;
    }
    const b = braceAt(w);
    if (!b) { out.push(w); return; }
    const alts = b.alts && out.length + b.alts.length <= BRACE_CAP ? b.alts : [wild];
    for (const alt of alts) walk(w.slice(0, b.start) + alt + w.slice(b.end + 1));
  };
  walk(word);
  return out;
}

/**
 * The words bash makes of one word's braces (#642): braceExpand's, less every
 * empty one. A choice left empty and standing alone is no word at all -- `cp f
 * {x,}` is `cp f x`, and the last word a copy writes is then `x` -- while one
 * glued to text keeps its word (`file{,.bak}`). A word with no brace to spell
 * is handed back as it is, empty or not: its quoting is the caller's to know.
 * Dated 2026-11-23, measured on bash 3.2.57 and 5.3.20: `""{,}` is two empty
 * words to bash and none here, since the reader keeps no quote in a word; an
 * empty word names no file, so the reading with fewer words is the one that
 * refuses. Held to bash by guards-vanish.test.ts "the words bash hands it".
 */
export function braceWords(word, wild = "*") {
  const out = braceExpand(word, wild);
  return out.length === 1 && out[0] === word ? out : out.filter((w) => w !== "");
}

/** Words of a string as the shell would split them (env -S). */
function splitWords(str, read) {
  return shellSegments(str, read).flatMap((s) => s.words);
}

/**
 * Peels assignments and wrappers (with their flags) off the front of a
 * word list, leaving the real command first. Returns the remaining words,
 * every NAME=value applied to the command along the way (`sudo FOO=1 env
 * BAR=2 cmd` carries both), any file a wrapper itself writes (GNU `time -o
 * FILE`), each wrapper peeled with the option words it took (#258:
 * xargs's -I string says where its stdin lands), and the folders a wrapper
 * moves the command into, in order (`env -C DIR`, `sudo -D DIR`, #258). An
 * env -S string is split the way `read` reads words. A wrapper is known by
 * its commandName, in any letter case (`SUDO`, `/usr/bin/Env`, #300), and
 * reported under it -- a g-prefixed GNU tool under its plain name (#307);
 * the words left over keep the spelling they were typed in. A wrapper that
 * runs a command line through a shell (script -c, flock -c, watch, #307)
 * leaves `sh -c LINE` as the command, which both guards already read.
 */
export function unwrap(words, read = {}) {
  // `w` is read from `at` and never shifted: a shift per word is quadratic on a long line (#522)
  let w = words;
  let at = 0;
  const assigns = [];
  const writes = [];
  const wrappers = [];
  const dirs = [];
  for (;;) {
    while (at < w.length && ASSIGNMENT.test(w[at])) assigns.push(w[at++]);
    if (at >= w.length || overBudget(read.budget)) break;
    const spec = WRAPPERS.get(commandName(w[at]));
    if (!spec) break;
    const name = spec.as ?? commandName(w[at]);
    at++;
    const args = [];
    const take = () => { const x = w[at++]; args.push(x); return x; };
    wrappers.push({ name, args });
    let positional = spec.positional ?? 0;
    let line = null; // a command line the wrapper hands a shell
    let reading = false; // a flag that makes the positional a file read, not written
    // What one option's value does, by the option's name (see WRAPPERS).
    const act = (flag, val) => {
      if (val === null) return;
      // script -t 30 is a flush interval; only util-linux's -tFILE names a file
      const numeric = flag.length === 2 && spec.num?.includes(flag[1]) && /^\d+$/.test(val);
      if (spec.split?.includes(flag)) { w = splitWords(val, read).concat(w.slice(at)); at = 0; }
      if (spec.writes?.includes(flag) && !numeric) writes.push(val);
      if (spec.dir?.includes(flag)) dirs.push(val);
      if (spec.assign?.includes(flag)) assigns.push(val);
      if (spec.cmd?.includes(flag)) line = val;
    };
    // Read the wrapper's own options, stopping at its first bare word.
    while (at < w.length) {
      const a = w[at];
      if (a === "--") { take(); break; }
      if (a === "-") { take(); continue; } // `env -` is `env -i`
      const eq = a.indexOf("=");
      const flag = eq < 0 ? a : a.slice(0, eq);
      if (a.startsWith("--") || (a.startsWith("-") && spec.long.includes(flag))) {
        take();
        let val = eq < 0 ? null : a.slice(eq + 1);
        if (eq < 0 && spec.long.includes(flag) && at < w.length) val = take();
        if (spec.reads?.includes(flag)) reading = true;
        act(flag, val);
        continue;
      }
      if (a.startsWith("-") && a.length > 1) {
        take();
        // A short cluster: the first value-taking letter eats the rest of
        // the cluster, or the next word when it ends the cluster -- unless
        // its value is optional, when the next word is never it, or must be
        // a number and the next word isn't one.
        for (let k = 1; k < a.length; k++) {
          if (spec.reads?.includes(`-${a[k]}`)) reading = true;
          if (spec.opt?.includes(a[k])) break;
          if (!spec.short.includes(a[k])) continue;
          const next = spec.num?.includes(a[k]) && !/^\d/.test(w[at] ?? "") ? null : w[at];
          const val = k + 1 < a.length ? a.slice(k + 1) : (next !== undefined && next !== null ? take() : null);
          act(`-${a[k]}`, val);
          break;
        }
        continue;
      }
      break;
    }
    while (positional-- > 0 && at < w.length) {
      const x = take();
      if (spec.record && !reading) writes.push(x);
    }
    // flock LOCK -c 'cmd': the command line comes after the lock file
    if (spec.cmd && at < w.length) {
      const eq = w[at].indexOf("=");
      if (spec.cmd.includes(w[at])) {
        take();
        if (at < w.length) line = take();
      } else if (eq > 0 && spec.cmd.includes(w[at].slice(0, eq))) line = take().slice(eq + 1);
    }
    if (line !== null) { w = ["sh", "-c", line, ...w.slice(at)]; at = 0; }
    else if (spec.joins && at < w.length) { w = ["sh", "-c", w.slice(at).join(" ")]; at = 0; }
    // `time` is a keyword too: `time { git reset --hard; }` times the group (#285)
    if (name === "time") at = commandStart(w, at);
  }
  return { words: w.slice(at), assigns, writes, wrappers, dirs };
}

// Spelling a line's variables (#291, #494, #509)

// In a target the reader spelled, the first thing only the run can fill in: an expansion left as typed, or a glob.
const UNSPELLED = /\$[({A-Za-z_0-9@*]|`|[*?[]/;

/**
 * The literal folder in front of the first thing only the run can fill in, with
 * its slash, or null for a target with none (#512, #524): `/` for `/$X/a`,
 * `/opt/` for `/opt/$X/a`, and "" for `$X/a`. Whether a root sits at or below it
 * is the guard's to say, since what the shell fills in then decides where the
 * write lands (writeguard.test.ts "a target is spelled", hooks.test.ts "(#524)").
 */
export function literalHead(target) {
  const at = target.search(UNSPELLED);
  return at < 0 ? null : target.slice(0, target.lastIndexOf("/", at) + 1);
}

// The most spellings of one word before the rest count as lost.
const SPELL_CAP = 16;

// The longest a spelled value or word is carried: `B=$A$A; C=$B$B ...` doubles a
// value per assignment, in a few characters each, and past this it is unreadable (#522).
const MAX_VALUE = 65536;

// Names the shell always holds, so neither can be read as nothing.
const ALWAYS_SET = new Set(["HOME", "PWD"]);

/**
 * What a variable holds when the line assigned it from something the guard
 * can't read and no folder can be said to be safe from it (#509): a `read`,
 * `printf -v`, `mapfile`, `getopts`, a `+=`, an array, a transforming
 * `declare`, or any operator on an assigned name. null in `vars` is the older
 * case, a $(...) or backtick (#291): `F=$(mktemp); echo x > $F` is a daily
 * shape, pinned to pass, where these lead a write nowhere the guard can place.
 * Both are wild to spellWords.
 */
export const UNREADABLE = Symbol("unreadable");

/**
 * The variables one line holds, over the ones its caller stood in (#522): writes
 * land here and the caller's stay as they were, which a copy of the map per
 * assignment used to promise at a cost that grew with the square of the line. A
 * read walks up, at most one step per level of nesting. An entry deleted here
 * hides the caller's.
 */
class Scope {
  constructor(parent) {
    this.parent = parent ?? null;
    this.own = new Map();
    // #539 -- every value the line spelled for a name, for the whole line: one set from
    // a substitution afterwards (null, which wins in `own`) may still hold any of them
    this.kept = parent?.kept ?? new Map();
  }

  get(name) {
    return this.own.has(name) ? this.own.get(name) : this.parent?.get(name);
  }

  has(name) {
    return this.get(name) !== undefined;
  }

  set(name, value) {
    this.own.set(name, value);
    return this;
  }

  delete(name) {
    this.own.set(name, undefined);
  }
}

/** A scope of its own for a line or command under `vars`, which it never writes to. */
export const childVars = (vars) => new Scope(vars);

// What a scope keeps that is no variable (#642), under keys no line can assign: the
// arguments its shell runs with, that shell's `$0`, and whether a glob with nothing
// to match is dropped. The arguments are { lists, bare }: every list the line gave
// (`set -- a b`, the words after a `-c` string), each one the shell may hold since a
// `set` may sit in a branch that never runs, and `bare`, true while the arguments
// the shell started with may still stand. Those are the session's: none at all in a
// tool call's shell, so a positional there is read both as typed and as nothing, the
// way a name the line never assigned is. UNREADABLE once the guard can't follow
// them (a `shift`, a `set` whose words it can't spell, more lists than ARG_LISTS).
const ARGS = "@";
const ZERO = "0";
const NULLGLOB = "\0nullglob";
const ARG_LISTS = 4;
// #664 -- bash's keyword mode (`set -k`, `set -o keyword`, `bash -k`), tracked across
// the line like nullglob: while it is on, a NAME=value word ANYWHERE in a simple command
// is an assignment the shell strips from the argument list. KW_SURE when nothing on the
// line can skip the command that turned it on (gone one way); KW_MAYBE when the reader
// cannot place it -- a set in a branch or subshell, a `set +k` it cannot follow, an `-o`
// value it cannot spell -- so the word is read both ways (as it stands and gone, #654).
const KEYWORD = "\0keyword";
const KW_SURE = "sure";
const KW_MAYBE = "maybe";

// What a scope keeps about a name besides its values (#654), under keys no line can
// assign. MAYBE + name: true while the values the line gave it may not hold, because
// the assignment sits where the line can skip it (a branch, a loop or function body,
// a subshell, a pipe, after `&&`) or has not run yet where a body reads it; false once
// an assignment nothing can skip gave it plain text. GONE + name: the line may have
// unset it (`unset`, a `local` or `declare` with no value), so it holds nothing as
// well. GONE_ALL: an `unset` whose names the reader could not read, or a nameref,
// through which any name is another's. ALIASED: the line defines an alias, so a
// command word may be `unset` under another name.
// BOUNDARY: this scope is a shell the line starts (`bash -c`), which holds the line's
// names only where they were exported, and loses them to `env -u` or a startup file:
// a name it did not assign itself is one that may hold nothing.
const MAYBE = "\0maybe:";
const GONE = "\0gone:";
const GONE_ALL = "\0gone*";
const ALIASED = "\0aliased";
const BOUNDARY = "\0shell";

/**
 * True for a name whose values may not hold where it is read (#654): the
 * nearest scope that says so decides, and a name only a shell's caller gave a
 * value says so by being read across the BOUNDARY.
 */
function maybeName(vars, name) {
  for (let s = vars; s; s = s.parent) {
    if (!(s instanceof Scope)) return Boolean(s.get?.(MAYBE + name));
    if (s.own.has(MAYBE + name)) return Boolean(s.own.get(MAYBE + name));
    if (s.own.get(BOUNDARY)) return true;
  }
  return false;
}

/** Every name a scope holds a value for, its callers' too. */
function knownNames(vars) {
  const names = new Set();
  for (let s = vars; s; s = s.parent) {
    const keys = s instanceof Scope ? s.own.keys() : typeof s.keys === "function" ? s.keys() : [];
    for (const k of keys) if (typeof k === "string" && /^[A-Za-z_]\w*$/.test(k)) names.add(k);
    if (!(s instanceof Scope)) break;
  }
  return names;
}

/**
 * The variables a shell the line starts runs its script under (#654): the
 * line's own, each one that may hold nothing there, since only an exported name
 * is handed on and the reader does not say which were. For a guard that walks a
 * `bash -c` script itself; assignVars' `shell` makes the same scope.
 */
export function inheritedVars(vars) {
  const out = new Scope(vars);
  out.set(BOUNDARY, true);
  return out;
}

// The most words one brace under nullglob is spelled out to, each a glob that may
// match nothing on its own; and what the reader throws past it, or past its cap on
// readings, for a word that may leave none. A RangeError is the line's doing and
// each guard already refuses the line unread for one (#522), where the cap's
// older answer, the word as typed, would pass the reading that matters.
const VANISH_PIECES = 4;
const VANISH_UNREAD = "more words that may come to nothing than the reader spells";

// zsh reads an option's name with its case and underscores dropped: NULL_GLOB, nullglob, CSH_NULL_GLOB.
const NULLGLOB_WORD = /n_*u_*l_*l_*g_*l_*o_*b/i;

/**
 * True when a command's words may turn on the option that drops a glob with
 * nothing to match (#642): bash's `shopt -s nullglob`, zsh's `setopt null_glob`,
 * `set -o nullglob` and `set -G`, a shell started with it (`bash -O nullglob`,
 * `zsh -G`, `BASHOPTS=`), and an option command whose option the reader can't
 * spell (`shopt -s $O`). Read off the words alone, wherever the name stands, so a
 * `shopt -u` and a subshell's count too: the reading that drops a word is the
 * one that refuses. `words` are a command's, as typed or spelled.
 */
export function globsVanish(words) {
  const at = words.findIndex((w) => !ASSIGNMENT.test(w));
  const name = at < 0 ? "" : commandName(words[at]);
  // the one command that says it turns the option off, and names no other switch
  if (name === "shopt" && words.includes("-u") && !words.some((w) => /^-[A-Za-z]*s/.test(w) || /[$`]/.test(w))) return false;
  const options = name === "shopt" || name === "setopt";
  return words.some((w, k) => NULLGLOB_WORD.test(w)
    || (options && k > at && /[$`]/.test(w))
    || (name === "set" && /[$`]/.test(w) && /^[-+][A-Za-z]*o$/.test(words[k - 1] ?? ""))
    || ((name === "set" || name === "zsh") && k > at && /^-[A-Za-z]*G/.test(w)));
}

// The option letters bash's `set` builtin accepts (its own usage string,
// `[-abefhkmnptuvxBCEHPT] [-o option-name]`, measured on bash 3.2.57 and 5.3.20),
// with `o` added -- it is valid and takes the next word. A cluster carrying any
// other letter bash rejects whole, so the command changes nothing (#680 R3).
const SET_FLAGS = "abefhkmnoptuvxBCEHPT";

/**
 * Whether a run of option words turns bash's keyword mode (`-k`) on or off
 * (#664, #680), scanning from `from` the way the shell does, left to right, the
 * last of `-k`/`+k` and `-o keyword`/`+o keyword` winning: "on", "off", "maybe"
 * (a flag the reader can't spell -- `set -o $X`, `set $K`, `set "$1"` -- which
 * could be keyword), or null for none. `forSet` (a `set` builtin, the default
 * past word 1) reads each cluster's letters against SET_FLAGS: one bash does not
 * accept means it rejects the whole command, so nothing changes (#680 R3). For a
 * shell's own invocation (`from` 0, `forSet` false) `-c`/`-s` end the options,
 * `-O`/`+O` and the `--rcfile`/`--init-file` long options take the next word, and
 * any other `--long` is skipped, so the scan reaches a later `-k` (#680 R4).
 * Measured against bash 3.2.57 and 5.3.20 (2026-12-01, macOS 27.3): `set -k`,
 * `set -o keyword`, `-ek`, `-ko`, `-ok` turn it on; `+k`/`+o keyword` off;
 * `-euo pipefail` and `-o pipefail` leave it off; keyword is a `set` option.
 */
function keywordMode(words, from, forSet = from > 0) {
  let effect = null;
  let maybe = false;
  for (let k = from; k < words.length; k++) {
    const a = words[k];
    if (a === "--" || a === "-") break; // options end; the script or positionals follow
    if (!forSet && (a === "-c" || a === "-s")) break; // a shell's -c string or -s stdin ends its options
    if (!forSet && /^--./.test(a)) { if (a === "--rcfile" || a === "--init-file") k++; continue; } // a long option; two of them take a word
    const sign = a[0] === "+" ? "off" : "on";
    if (/[$`]/.test(a)) { maybe = true; break; } // a flag word the reader can't spell -- it could be -k (#680 R2)
    if (/^[-+][A-Za-z]*o$/.test(a)) { // a cluster ending in `o` takes the next word as the set -o option's name
      if (forSet && [...a.slice(1, -1)].some((c) => !SET_FLAGS.includes(c))) return null; // a bad letter beside it: bash rejects the command
      if (a.includes("k")) effect = sign;
      const name = words[++k];
      if (name === "keyword") effect = sign;
      else if (name === undefined || /[$`*?[{]/.test(name)) maybe = true;
      continue;
    }
    if (!forSet && /^[-+][A-Za-z]*O$/.test(a)) { if (a.includes("k")) effect = sign; k++; continue; } // bash -O/+O takes a shopt name (never keyword)
    if (/^[-+][A-Za-z]+$/.test(a)) { // a cluster of single-letter flags
      if (forSet && [...a.slice(1)].some((c) => !SET_FLAGS.includes(c))) return null; // bash validates every flag first, then rejects the whole command (#680 R3)
      if (a.includes("k")) effect = sign;
      continue;
    }
    break; // a plain word: the options are over
  }
  return effect ?? (maybe ? "maybe" : null);
}

/**
 * Whether a `shopt` turns keyword mode on or off in this shell (#680 R1):
 * "on", "off", "maybe", or null. `shopt -o` operates on the `set -o` options, so
 * `shopt -os keyword` enables keyword mode; `-s` sets, `-u` unsets, neither (or
 * both) only displays. Without `-o` the operands are shopt names, and keyword is
 * not one. An operand the reader can't spell could be keyword, so it is maybe.
 */
function shoptKeyword(w) {
  let o = false; let s = false; let u = false;
  const operands = [];
  for (let k = 1; k < w.length; k++) {
    const a = w[k];
    if (/^-[A-Za-z]+$/.test(a)) { if (a.includes("o")) o = true; if (a.includes("s")) s = true; if (a.includes("u")) u = true; }
    else operands.push(a);
  }
  if (!o || s === u) return null; // no -o (shopt names, not keyword), or neither/both of -s and -u (a display, or an error)
  if (operands.some((x) => /[$`*?[{]/.test(x))) return "maybe";
  return operands.includes("keyword") ? (s ? "on" : "off") : null;
}

/**
 * Whether an assignment puts keyword mode in a child shell's environment (#680
 * R1/R4): "on" when a SHELLOPTS value lists `keyword`, "maybe" when the reader
 * can't read the value, else null. SHELLOPTS is the `:`-joined list of the set
 * -o options that are on, and a child shell starts in every mode it names
 * (`env SHELLOPTS=keyword bash -c ...`).
 */
function shelloptsKeyword(assigns) {
  let effect = null;
  for (const a of assigns ?? []) {
    const eq = a.indexOf("=");
    if (eq < 0 || a.slice(0, eq) !== "SHELLOPTS") continue;
    const val = a.slice(eq + 1);
    if (/[$`]/.test(val)) effect = "maybe";
    else if (val.split(":").includes("keyword")) return "on";
  }
  return effect;
}

/** True when a word is a NAME=value bash recognizes as an assignment (#664): its name and
 * `=` are outside every quoted or escaped stretch of `spans` (the value may be quoted). */
function kwAssign(word, spans) {
  const m = ASSIGNMENT.exec(word);
  if (!m) return false;
  const end = m[0].length; // the name, optional [sub] and +, and the `=`
  return !spans || !spans.some(([a, b]) => a < end && b > 0); // no quoted span overlaps [0, end)
}

/**
 * The scope a shell started by this line runs its script under (#642): the
 * caller's variables, with the arguments the line hands it. `rest` are the
 * words after its `-c` string -- `$0`, then `$1` on -- and with none the shell
 * has no arguments at all, which the reader then knows. A word of them the guard
 * could not spell leaves them unreadable. `nullglob` says its own words turn the
 * option on (globsVanish); `keyword` says the shell was started in keyword mode
 * (`bash -k`, `bash -o keyword`), which its script runs under (#664).
 */
export function shellScope(vars, rest = [], nullglob = false, keyword = null) {
  const out = new Scope(vars);
  // null: arguments the caller could not count (the bare words of a shell reading its script from stdin)
  const spelled = rest !== null && rest.every((w) => !/[$`]/.test(w));
  out.set(ARGS, spelled ? { lists: [rest.slice(1)], bare: false } : UNREADABLE);
  if (spelled && rest.length) out.set(ZERO, rest[0]);
  else out.delete(ZERO);
  if (nullglob) out.set(NULLGLOB, true);
  if (keyword === "on" || keyword === "maybe") out.set(KEYWORD, keyword === "on" ? KW_SURE : KW_MAYBE);
  return out;
}

/** True when `word` holds a glob character outside every quoted stretch of `spans`, from `from` up to `to`. */
function bareGlob(word, spans, from = 0, to = word.length) {
  for (let i = from; i < to; i++) {
    if ("*?[".includes(word[i]) && !(spans ?? []).some(([a, b]) => i >= a && i < b)) return true;
  }
  return false;
}

/**
 * What one positional reference asks for (#642), read off its text: { n } for
 * `$1` and `${1}` (`$0` is n 0), { all } for `$@`, `$*` and their braced forms,
 * with `from` and `count` for a slice counted from 1 (`${@:2}`, `${@:2:1}`); and
 * `def` or `alt`, the word a default (`:-`, `-`, `:=`, `=`) or an alternative
 * (`:+`, `+`) puts in its place, `colon` when an empty value counts as none.
 * Null for any other operator on one: the reader won't work it out.
 */
function argRef(typed) {
  const body = typed[1] === "{" ? typed.slice(2, typed.endsWith("}") ? -1 : undefined) : typed.slice(1);
  const m = /^([0-9]+|[@*])([^]*)$/.exec(body);
  if (!m) return null;
  const which = m[1] === "@" || m[1] === "*" ? { all: m[1] } : { n: Number(m[1]) };
  if (!m[2]) return which;
  const d = /^(:?)([-=+])([^]*)$/.exec(m[2]);
  if (d) return { ...which, colon: d[1] === ":", [d[2] === "+" ? "alt" : "def"]: d[3].replace(/["']/g, "") };
  const s = which.all ? /^:(\d+)(?::(\d+))?$/.exec(m[2]) : null;
  if (s && Number(s[1]) >= 1) return { ...which, from: Number(s[1]), count: s[2] === undefined ? undefined : Number(s[2]) };
  return null;
}

/**
 * What a positional reference holds under one list of arguments (#642): { vals },
 * the argument or arguments it names; { word }, the default written in it, for
 * its caller to spell; or null, for one the reader can't follow (`$0`, an
 * operator argRef won't read, an alternative taken).
 */
function argValue(p, list) {
  if (!p || p.n === 0) return null;
  const vals = p.all ? list.slice((p.from ?? 1) - 1, p.count === undefined ? undefined : (p.from ?? 1) - 1 + p.count)
    : list[p.n - 1] === undefined ? [] : [list[p.n - 1]];
  const set = p.colon ? vals.some((v) => v !== "") : vals.length > 0;
  if (p.alt !== undefined) return set ? null : { vals: [] };
  if (p.def !== undefined && !set) return { word: p.def };
  return { vals };
}

/** The arguments a scope holds, as { lists, bare, lost }: `lost` when the guard can't follow them. */
function argsHeld(vars) {
  const held = vars?.get(ARGS);
  if (held === UNREADABLE) return { lists: [], bare: false, lost: true };
  return held ?? { lists: [], bare: true };
}

/** One more list of arguments the line gave its shell, kept beside the ones before it; null for one the guard can't spell. */
function rememberArgs(vars, list) {
  const held = argsHeld(vars);
  if (held.lost || list === null) { vars.set(ARGS, UNREADABLE); return; }
  const same = (a) => a.length === list.length && a.every((x, i) => x === list[i]);
  const lists = held.lists.some(same) ? held.lists : [...held.lists, list];
  vars.set(ARGS, lists.length > ARG_LISTS ? UNREADABLE : { lists, bare: held.bare });
}

/** True for a `vars` entry the guard can't spell: assigned from a substitution, or UNREADABLE. */
const isWild = (v) => v === null || v === UNREADABLE;

// Set while a word is spelled, and never in a word: a place an unquoted value splits.
const BREAK = "\0";

/**
 * A redirect target carries no spans past the parser, so a name its quoting
 * ends is braced here (#494): `"$H"oks` is ${H}oks, never a name H-o-k-s, and
 * every guard reading seg.redirects then spells it right. Without this, `H=ho;
 * echo x > "$H"oks/hooks.json` reads as an unknown name and passes, while the
 * same word on `cp` is refused (hooks.test.ts #509, shell-words.test.ts).
 */
function boundNames(word, spans) {
  if (!spans.length) return word;
  let out = "";
  let at = 0;
  for (const ref of expansions(word, spans)) {
    if (ref.kind !== "name" || word[ref.start + 1] === "{" || !/\w/.test(word[ref.end] ?? "")) continue;
    out += `${word.slice(at, ref.start)}\${${ref.name}}`;
    at = ref.end;
  }
  return out + word.slice(at);
}

// What closeBrace has open: a `${` outside double quotes, one inside them, and a `"` inside a `${`.
const IN_BRACE = 0;
const IN_QUOTED_BRACE = 1;
const IN_QUOTE = 2;

/**
 * Index of the `}` closing a `${` whose body starts at `i`, read as the shell
 * reads it (#527): a brace inside quotes or a substitution closes nothing, and
 * every level keeps its own quoting. `dq` says the `${` itself stands inside
 * double quotes. There a `"` still opens a quote, and shells part over a `'`: bash
 * pairs it, so `"${X:-'"'}"` is one word, while a POSIX sh and zsh read it as plain
 * text (`plain`), and the reader reads such a line both ways (shellSegments). One
 * pass with no stack of its own, so a thousand nested defaults cost what one long
 * word does. Before #527 a quoted `}` closed the `${`, its partner quote opened a
 * string to the end of the line, and every command after it read as text: `echo
 * ${J:-'{}'}; git reset --hard`. Asserted against the shells themselves by
 * shell-words.test.ts "(#527)".
 */
function closeBrace(word, i, dq = false, quoted = 0, plain = false) {
  // #594 -- braces that hold commands close where the commands end, quoted or not
  if (funsubAt(word, i)) return closeFunsub(word, i, quoted);
  const open = [dq ? IN_QUOTED_BRACE : IN_BRACE];
  for (; i < word.length; i++) {
    const c = word[i];
    const n = word[i + 1];
    const at = open[open.length - 1];
    if (c === "\\") i++;
    else if (c === "`") i = closeTick(word, i + 1);
    else if (c === "$" && n === "(") i = closeParen(word, i + 2, quoted + 1);
    else if (c === "$" && n === "{" && funsubAt(word, i + 2)) i = closeFunsub(word, i + 2, quoted + 1);
    else if (c === "$" && n === "{") {
      open.push(at === IN_BRACE ? IN_BRACE : IN_QUOTED_BRACE);
      i++;
    } else if (at === IN_QUOTE) {
      if (c === '"') open.pop();
    } else if (c === '"') open.push(IN_QUOTE);
    else if (c === "}") {
      open.pop();
      if (!open.length) return i;
    } else if (at === IN_BRACE && c === "$" && n === "'") {
      for (i += 2; i < word.length && word[i] !== "'"; i++) if (word[i] === "\\") i++;
    } else if (c === "'" && (at === IN_BRACE || !plain)) {
      const j = word.indexOf("'", i + 1);
      i = j < 0 ? word.length : j;
    }
  }
  return word.length;
}

// A default that proves its word (#654): `:-` or `:=`, which also stand in for an empty
// value, and then plain text, which no expansion, quote, glob or brace can empty.
const PLAIN_DEFAULT = /^:[-=][\w./:@%+,-]+$/;

/**
 * What one `${...}` body asks for, as the ref expansions lists: a plain
 * name, a positional, or an operator (`op`) on a name -- anything with more
 * in the braces than the name, indirection (${!N}), a length (${#N}) and an
 * array element (${N[0]}) among them. A `def` is the word a default-taking
 * operator (`:-`, `-`, `:=`, `=`, `:+`, `+`) gives the shell when the name is
 * not set. Null for the few that always leave text and never an empty word, which
 * stay as typed (#654): a count or a length of a positional (`${#}`, `${#1}`,
 * `${#@}`), `${?}` and `${$}`. `sure` marks an operator of the same kind on a
 * name: its length (`${#N}`, `${#N[@]}`), and a default that is plain text and
 * also stands in for an empty value (`${N:-word}`, `${N:=word}`). Every other
 * body with no name in it is `special`, a value only the shell holds and that
 * may be empty: `${!}`, `${-}`, and any operator on one (`${$//x/}`, `${?#0}`).
 */
function braceRef(body) {
  // #539 -- zsh's `${=N}`, `${~N}`, `${^N}` and `${(z)N}` split, glob or spread N's value: operators too
  const m = /^((?:\([^)]*\))?[!#=~^]*)([A-Za-z_]\w*|[0-9]+|[@*])?([^]*)$/.exec(body);
  if (m[2] === undefined) return /^[?#$]$/.test(body) ? null : { kind: "special" };
  if (!/^[A-Za-z_]/.test(m[2])) return m[1] === "#" ? (m[3] ? { kind: "special" } : null) : { kind: "positional" };
  if (!m[1] && !m[3]) return { kind: "name", name: m[2] };
  const def = m[1] ? null : /^:?[-=+]([^]*)$/.exec(m[3]);
  const sure = (m[1] === "#" && /^(?:\[[^\]]*\])?$/.test(m[3])) || (!m[1] && PLAIN_DEFAULT.test(m[3]));
  // #539 -- `${N:=word}` and `${N=word}` give N the word when it has no value: `sets`
  return { kind: "op", name: m[2], def: def ? def[1].replace(/["']/g, "") : undefined, ...(def && /^:?=/.test(m[3]) ? { sets: true } : {}),
    ...(sure ? { sure: true } : {}) };
}

/**
 * Every expansion in a word, in order, as { start, end, kind, dq, name, def }:
 * `kind` is `sub` for a $(...) or backtick, `name` for $NAME and ${NAME},
 * `op` for an operator on a name (braceRef), `positional` for $1, $@, $*,
 * `special` for a value only the shell holds that may be empty (#654): `$!`,
 * `$-`, `${!}`, `${-}`, and any operator on a special parameter (braceRef).
 * `spans` is the word's quoting from shellSegments: nothing in a literal
 * stretch expands, and `dq` marks one a value fills without splitting.
 * Arithmetic and process substitution are skipped -- a number and a /dev/fd
 * path are no flag, and the reader queues their bodies as commands anyway.
 * So are `$?`, `$#` and `$$`, which bash never leaves empty (measured on
 * 3.2.57 and 5.3.20, 2026-11-25: guards-vanish.test.ts "proven words").
 */
function expansions(word, spans) {
  const out = [];
  // what each character's quoting says, the first span covering it winning, worked
  // out once for the word: a search of the spans per `$` is quadratic on one long word (#522)
  let quoting = null;
  const quoted = () => {
    if (quoting) return quoting;
    const kind = new Array(word.length);
    const end = new Array(word.length);
    for (const [a, b, k] of spans ?? []) {
      for (let i = a; i < b; i++) if (kind[i] === undefined) { kind[i] = k; end[i] = b; }
    }
    quoting = { kind, end, starts: (spans ?? []).map(([a]) => a).sort((a, b) => a - b), next: 0 };
    return quoting;
  };
  const quoteAt = (i) => quoted().kind[i];
  // a name stops where its quoting does: `"$F"x` is $F, then an x. `i` only grows, so `next` only does
  const nameEnd = (i) => {
    const q = quoted();
    if (q.end[i] !== undefined) return q.end[i];
    while (q.next < q.starts.length && q.starts[q.next] <= i) q.next++;
    return q.next < q.starts.length ? Math.min(word.length, q.starts[q.next]) : word.length;
  };
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    const n = word[i + 1];
    if (c !== "$" && c !== "`" && !((c === "<" || c === ">") && n === "(")) continue;
    const q = quoteAt(i);
    if (q === "'") continue;
    const dq = q === '"';
    if (c === "`") {
      const end = closeTick(word, i + 1);
      out.push({ start: i, end: end + 1, kind: "sub", dq });
      i = end;
    } else if (c !== "$") {
      if (!dq) i = closeParen(word, i + 2);
    } else if (n === "(") {
      const end = closeParen(word, i + 2);
      if (word[i + 2] !== "(") out.push({ start: i, end: end + 1, kind: "sub", dq });
      i = end;
    } else if (n === "{") {
      const end = closeBrace(word, i + 2, dq);
      // #594 -- braces that hold commands are a substitution, like `$(...)`
      const ref = funsubAt(word, i + 2) ? { kind: "sub" } : braceRef(word.slice(i + 2, end));
      if (ref) out.push({ start: i, end: end + 1, dq, ...ref });
      i = end;
    } else if (n !== undefined && /[0-9@*]/.test(n)) {
      out.push({ start: i, end: i + 2, kind: "positional", dq });
      i++;
    } else if (n === "!" || n === "-") {
      // #654 -- the last background job's id, with none started, and the shell's option
      // letters, with none set: each may be nothing at all. `$?`, `$#` and `$$` never are
      out.push({ start: i, end: i + 2, kind: "special", dq });
      i++;
    } else {
      // #539 -- zsh's `$=NAME`, `$~NAME` and `$^NAME`: an operator on the name, as `${=NAME}` is
      const z = /^[=~^]+([A-Za-z_]\w*)/.exec(word.slice(i + 1, nameEnd(i)));
      if (z) {
        out.push({ start: i, end: i + 1 + z[0].length, kind: "op", name: z[1], dq });
        i += z[0].length;
        continue;
      }
      const m = /^[A-Za-z_]\w*/.exec(word.slice(i + 1, nameEnd(i)));
      if (!m) continue;
      out.push({ start: i, end: i + 1 + m[0].length, kind: "name", name: m[0], dq });
      i += m[0].length;
    }
  }
  return out;
}

/**
 * What a ref holds on this line: undefined when the line never assigned the
 * name, UNREADABLE for any operator on a name it did, else the `vars` entry.
 */
function refValue(ref, vars) {
  if (ref.kind === "special") return undefined;
  if (ref.kind === "op") return vars?.get(ref.name) !== undefined ? UNREADABLE : undefined;
  const held = vars?.get(ref.name);
  // #654 -- a name the line may have unset holds nothing as well as what it was given
  if (held === undefined || !goneName(vars, ref.name)) return held;
  if (!Array.isArray(held)) return UNREADABLE;
  return held.includes("") ? held : [...held, ""];
}

/** True for a name the line may have unset (#654): by name, or by an `unset` the reader could not read the names of. */
const goneName = (vars, name) => Boolean(vars?.get(GONE + name) || vars?.get(GONE_ALL));

/** True for a bare `$HOME` or `$PWD` the line did not unset: the shell always holds one, so it is never read as nothing. */
const alwaysSet = (ref, vars) => ref.kind === "name" && ALWAYS_SET.has(ref.name) && !goneName(vars, ref.name);

// The word a default or an alternative writes, when it is plain text or nothing: no `$@` can hide in it.
const PLAIN_OR_EMPTY = /^[\w./:@%+,-]*$/;

/** True for a positional that is one word inside quotes: `$1`, `${1}`, `$*`, and those with a plain default or alternative. Never `$@`. */
function oneArg(typed, ref) {
  if (ref.kind !== "positional") return false;
  const p = argRef(typed);
  return p !== null && p.all !== "@" && p.from === undefined && PLAIN_OR_EMPTY.test(p.def ?? p.alt ?? "");
}

/**
 * True when the reader can prove a word with expansions in it leaves at least
 * one word, whatever they hold (#654). Two things prove it. Text of the line's
 * own glued to the expansion outside every quote (`$x.txt`, `pre$x`), unless
 * the word holds a brace list, whose choices each stand alone (`{$x,}`). And a
 * quoted stretch, which is one word even when empty (`"$x"`, `''`, `$x""`),
 * unless all it holds is an expansion that can be no word at all inside quotes:
 * `"$@"`, `"${a[@]}"`, and any operator, which may hold one of those
 * (`"${!prefix@}"`, `"${x:-$@}"`). `refs` are the word's expansions.
 */
function anchored(word, spans, refs) {
  const held = new Uint8Array(word.length);
  for (const r of refs) held.fill(1, r.start, r.end);
  // one pass over both, each in the order it stands in the word: a long word of quotes and names costs its length (#522)
  let k = 0;
  for (const [a, b, kind] of [...(spans ?? [])].sort((x, y) => x[0] - y[0])) {
    while (k < refs.length && refs[k].end <= a) k++;
    // quotes inside an expansion are the expansion's own (`${x:+"-n"}`), and prove nothing of the word
    const around = refs[k];
    if (around && around.start <= a && around.end >= b && around.end - around.start > b - a) continue;
    if (kind !== '"') return true;
    let covered = 0;
    let one = true;
    for (let j = k; j < refs.length && refs[j].start < b; j++) {
      const r = refs[j];
      covered += Math.min(r.end, b) - r.start;
      // (an expansion that runs past the quotes is none the reader can call one word)
      one &&= r.end <= b && (r.kind === "name" || r.kind === "sub" || r.kind === "special" || Boolean(r.sure)
        || (r.kind === "op" && r.def !== undefined && PLAIN_OR_EMPTY.test(r.def)) || oneArg(word.slice(r.start, r.end), r));
    }
    if (covered < b - a || covered === 0 || one) return true;
    held.fill(1, a, b);
  }
  return !holdsBraceList(word) && held.includes(0);
}

/**
 * `raw` with every variable the line assigned earlier spelled out (#291):
 * each $NAME / ${NAME} whose NAME is in `vars`, in every value a loop gave
 * it, so `D=hooks; echo x > $D/hooks.json` is judged at hooks/. One the
 * line assigned from a substitution (null in `vars`), at the front of the
 * path with a folder after it, leads the write where the guard can't
 * follow -- `lost`, as a cd it can't read (#258) and a substitution leading
 * a path (#319) do; elsewhere in the path it stays as typed, judged under
 * the folder before it, as `/tmp/$(date).bak` is. An UNREADABLE one at the
 * front is `lost` with or without a folder after it (#509). A variable the
 * line never assigned stays as typed (the guard's Not seen block), and is also
 * read with the name gone, since an unset name is no part of the path at all
 * (`> $X.claude/settings.json`, #494), but a default written in the word is a
 * value too (`${X:-hooks}`), so it is judged as well. Past `cap` values the
 * rest is lost too. `typed` lists the readings with every name still as typed.
 */
export function expandAssigned(raw, vars, cap = SPELL_CAP, nest = 0) {
  const typed = spellRaw(raw, vars, cap, false, nest);
  if (!typed.open) return { raws: typed.raws, typed: typed.raws, lost: typed.lost };
  const gone = spellRaw(raw, vars, cap, true, nest);
  return { raws: [...new Set([...typed.raws, ...gone.raws.filter(Boolean)])], typed: typed.raws, lost: typed.lost || gone.lost };
}

function spellRaw(raw, vars, cap, vanish, nest) {
  let raws = [""];
  let lost = false;
  let open = false;
  let at = 0;
  for (const ref of expansions(raw)) {
    const text = raw.slice(at, ref.start);
    const typed = raw.slice(ref.start, ref.end);
    const front = /^(?:\.\/)*$/.test(raw.slice(0, ref.start));
    at = ref.end;
    let vals = ref.kind === "sub" || ref.kind === "positional" ? undefined : refValue(ref, vars);
    // #642 -- a positional the line never set is the session's, read like a name it never
    // assigned: as typed, and as the nothing a tool call's shell holds (or the default
    // written in it). One the line set is spelled from what it set, and where the guard
    // can't (a `shift`, an operator argRef won't read), leading a path, it is lost. `$0`
    // stays as typed, and so does an operator argRef won't read on arguments never set
    const arg = ref.kind === "positional" ? argRef(typed) : null;
    const held = ref.kind === "positional" && arg?.n !== 0 ? argsHeld(vars) : null;
    const bare = Boolean(held) && arg !== null && held.bare && !held.lists.length;
    // one the line set, in each value its lists give it (and none, while the session's may stand)
    const given = held && arg !== null && !held.lost && held.lists.length
      ? [...held.lists, ...(held.bare ? [[]] : [])].map((list) => argValue(arg, list)) : null;
    const spelled = Boolean(given) && given.every((g) => g !== null && g.word === undefined);
    if (held && !bare && !spelled && (held.lost || held.lists.length) && front) lost = true;
    if (spelled) vals = [...new Set(given.map((g) => g.vals.join(" ")))];
    const def = bare ? arg.def : ref.def;
    // a substitution stays as typed, never read as nothing: it has its own rules
    // (#654: a value only the shell holds, and any operator on $HOME or $PWD, may leave
    // nothing; a length and a plain default always leave text, `sure`, and are never read as gone)
    const unset = bare || (ref.kind !== "sub" && ref.kind !== "positional" && vals === undefined && !alwaysSet(ref, vars));
    open ||= unset;
    const asTyped = unset && !ref.sure && vanish ? "" : typed;
    if (vals === undefined && def !== undefined && nest >= MAX_NEST) { // defaults in defaults, past the depth (#522)
      lost = true;
      raws = raws.map((r) => r + text + typed);
    } else if (vals === undefined && def !== undefined) { // never assigned, with a default in the word
      const inner = expandAssigned(def, vars, cap, nest + 1);
      lost ||= inner.lost;
      raws = raws.flatMap((r) => [r + text + asTyped, ...inner.raws.map((v) => r + text + v)]);
    } else if (vals === undefined) { // never assigned on the line
      raws = raws.map((r) => r + text + asTyped);
    } else if (isWild(vals)) { // assigned from something the guard can't read
      if (front && (vals === UNREADABLE || raw.slice(at).includes("/"))) lost = true;
      raws = raws.map((r) => r + text + typed);
    } else {
      raws = raws.flatMap((r) => vals.map((v) => r + text + v));
    }
    if (raws.length > cap) { lost = true; raws = raws.slice(0, cap); }
    if (raws.some((r) => r.length > MAX_VALUE)) return { raws: [raw], lost: true, open };
  }
  return { raws: raws.map((r) => r + raw.slice(at)), lost, open };
}

/**
 * The values one assignment's right-hand side can take (#291), spelled out
 * through the variables assigned before it and the ones the guard knows
 * (`known`: the harness guard's ~, $HOME, $CAIRN_HOME ...), one per value
 * a loop variable in it holds. Null when a $(...) or backtick computes it,
 * or a variable it names was itself; UNREADABLE when an operator or an
 * UNREADABLE variable does, or a positional (#509).
 */
function valueOf(v, vars, { known = (x) => x, cap = SPELL_CAP } = {}) {
  if (/\$\(|`/.test(v)) return null;
  const refs = expansions(v);
  // (#654: a value only the shell holds is one the reader won't work out either)
  const held = refs.map((r) => (r.kind === "positional" || r.kind === "special" ? UNREADABLE : refValue(r, vars)));
  if (held.includes(null)) return null;
  if (held.includes(UNREADABLE)) return UNREADABLE;
  const { raws, lost } = expandAssigned(v, vars, cap);
  return lost ? null : v.length > MAX_VALUE ? UNREADABLE : raws.map((x) => known(x));
}

/**
 * Sets `name` in `vars`, keeping what it held (#494): a line's later
 * assignment may sit in a branch that never runs (`F=--hard; false && F=x`),
 * so every value it was ever given counts. Wild wins; past `cap` values it is
 * as good as unreadable.
 *
 * `how` says what the reader knows of this assignment (#654). "sure": plain text,
 * given where nothing on the line can skip it, so the name holds text from here
 * on. "plain": plain text given where the line may skip it, which proves nothing
 * of a name with no value yet and takes nothing from one that has. Anything
 * else, the default: a value with an expansion left in it as typed, or one the
 * reader can't read, after which the name may hold nothing (MAYBE).
 */
function remember(vars, name, vals, cap = SPELL_CAP, how = "typed") {
  if (Array.isArray(vals) && vars.kept) vars.kept.set(name, [...new Set([...(vars.kept.get(name) ?? []), ...vals])].slice(0, cap));
  const had = vars.get(name);
  if (how === "sure") vars.set(MAYBE + name, false);
  else if (how !== "plain" || had === undefined) vars.set(MAYBE + name, true);
  if (had === undefined) vars.set(name, vals);
  else if (had === UNREADABLE || vals === UNREADABLE) vars.set(name, UNREADABLE);
  else if (had === null || vals === null) vars.set(name, null);
  else {
    const all = [...new Set([...had, ...vals])];
    vars.set(name, all.length > cap ? UNREADABLE : all);
  }
}

/**
 * `vars` with each NAME=value of `assigns` set, in order, each read through
 * the ones before it (#291). `X+=y` and `a[0]=y` build on a value the guard
 * won't work out: UNREADABLE (#509).
 */
export function assignVars(assigns, vars, opts = {}) {
  // #642 -- `opts.shell`, for the line a shell the command starts will run: { rest, words },
  // the words after its `-c` string (null when the guard could not count them) and the
  // shell's own, which may turn nullglob or keyword mode on. Its arguments are those,
  // never its caller's. (#664: `bash -k -c` runs its script in keyword mode)
  if (opts.shell) {
    // #680 -- the child shell is in keyword mode when its own flags say so, or when SHELLOPTS
    // in its environment names keyword (`env SHELLOPTS=keyword bash -c ...`): "on" beats "maybe".
    const byFlag = keywordMode(opts.shell.words, 0);
    const byEnv = shelloptsKeyword(assigns);
    const kw = byFlag === "on" || byEnv === "on" ? "on" : byFlag === "maybe" || byEnv === "maybe" ? "maybe" : null;
    const scope = shellScope(vars, opts.shell.rest, globsVanish([...assigns, ...opts.shell.words]), kw);
    // (#654: the shell's own prefix too is no proof of a word: an `env -u` between them takes it away)
    scope.set(BOUNDARY, true);
    assignInto(scope, assigns, opts, false);
    return scope;
  }
  // no assignment, nothing to scope: only a prefix on a command needs a scope of its own (#522)
  if (!assigns.length) return vars ?? new Scope(null);
  const out = new Scope(vars);
  // (#654: a prefix on a command is that command's for certain, in a scope only it reads)
  assignInto(out, assigns, opts, true);
  return out;
}

/**
 * Each NAME=value of `assigns` written into `out`, in order, each read through
 * the ones before it. `sure` says nothing on the line can skip them (#654); a
 * value the reader left an expansion in as typed is still no proof of a word.
 */
function assignInto(out, assigns, opts, sure = false) {
  for (const a of assigns) {
    const eq = a.indexOf("=");
    if (eq <= 0) continue;
    const m = /^([A-Za-z_]\w*)(\[[^\]]*\])?(\+)?$/.exec(a.slice(0, eq));
    if (!m) continue;
    const vals = m[2] || m[3] ? UNREADABLE : valueOf(a.slice(eq + 1), out, opts);
    const plain = Array.isArray(vals) && !vals.some((v) => /[$`]/.test(v));
    remember(out, m[1], vals, opts.cap, !plain ? "typed" : sure ? "sure" : "plain");
  }
}

// The letters of `read` and `mapfile` that take a value, which is no variable's name.
const READ_VALUED = "dinNptu";
const MAPFILE_VALUED = "dnOsuCc";

/**
 * The names a command that isn't an assignment sets (#509), each from
 * something the guard can't read: `read` (REPLY with no name), `mapfile` and
 * `readarray` (MAPFILE), `printf -v`, `getopts`. A `cd` and its kin move
 * $OLDPWD to a folder the line left.
 */
function readNames(w) {
  const skipping = (valued, fallback) => {
    const names = [];
    for (let k = 1; k < w.length; k++) {
      if (w[k].startsWith("-")) {
        if (valued.includes(w[k].at(-1))) k++;
      } else if (/^[A-Za-z_]\w*$/.test(w[k])) names.push(w[k]);
    }
    return names.length ? names : [fallback];
  };
  switch (w[0]) {
    case "read": return skipping(READ_VALUED, "REPLY");
    case "mapfile":
    case "readarray": return skipping(MAPFILE_VALUED, "MAPFILE");
    case "getopts": return w[2] ? [w[2]] : [];
    case "printf": {
      const m = /^-v(.*)$/.exec(w[1] ?? "");
      return m ? [m[1] || w[2]].filter(Boolean) : [];
    }
    case "cd":
    case "pushd":
    case "popd": return ["OLDPWD"];
    default: return [];
  }
}

/** Where the arguments a `set` gives the shell start in its words (#539, #642), or -1 when it gives none: setsArgs' reading. */
function argsAt(words) {
  for (let k = 1; k < words.length; k++) {
    const a = words[k];
    if (a === "--" || a === "-") return k + 1;
    if (/^[-+][A-Za-z]*o$/.test(a)) { k++; continue; }
    if (!/^[-+]/.test(a)) return k;
  }
  return -1;
}

/**
 * The arguments a `set` gives the shell (#642), from `at` in its words `w`, or
 * null when one of them is no plain text: an expansion, a glob, a `~`, or a
 * brace beside a quote. A bare word's braces are spelled, as the shell spells
 * them. `w` are the segment's words past what unwrap peeled.
 */
function setWords(seg, w, at) {
  const off = seg.words.length - w.length;
  const aligned = off >= 0 && seg.words[off] === w[0];
  const out = [];
  for (let k = at; k < w.length; k++) {
    const word = w[k];
    const spans = aligned ? seg.quotes?.[off + k] ?? null : null;
    if (!aligned && /[$`]/.test(word)) return null;
    if (expansions(word, spans).length || bareGlob(word, spans)) return null;
    if (!spans && word.startsWith("~")) return null;
    if (spans && holdsBraceList(word)) return null;
    out.push(...(spans ? [word] : braceWords(word)));
  }
  return out;
}

/**
 * The variables one segment leaves set for the commands after it (#291):
 * a bare NAME=value (one or several), an export, declare, typeset,
 * readonly or local one, and a `for NAME in WORDS` (or select) header,
 * which gives NAME each word in turn -- every word, since the body runs
 * for each. A prefix assignment on a real command (`D=x cmd`) is that
 * command's alone, as the shell gives it: the guard hands it to the line
 * the command nests, and nothing after it sees it. `opts`: `read`, how the
 * guard reads a line, `known` and `cap`, as valueOf takes them.
 *
 * Unreadable, past that (#509): an array (`a=(x y)`, `declare -a`), a
 * `declare -n` or one that transforms its value (-i -l -u -c), a `for NAME`
 * with no word list (the positionals), and each of readNames'. An `eval`'s
 * line assigns in this shell too, so it is read for them (#494).
 */
export function lineVars(seg, vars, opts = {}) {
  const { words: w, assigns } = unwrap(seg.words, opts.read);
  // the scope seedVars made for this line is written in place, so a line's cost
  // grows with its length (#522); a plain map stays as it was, a scope over it coming back
  const out = vars instanceof Scope ? vars : new Scope(vars);
  const unreadable = (names) => {
    for (const n of names) remember(out, n, UNREADABLE, opts.cap);
  };
  // #642 -- what the command does to the words the shell makes after it: the option
  // that drops a glob with nothing to match, the arguments a `set` gives the shell
  // (kept beside the ones it had: the `set` may sit in a branch that never runs), a
  // `shift`, and zsh's `argv=`, both past what the guard follows
  if (globsVanish(seg.words)) out.set(NULLGLOB, true);
  const given = w[0] === "set" ? argsAt(w) : -1;
  if (given >= 0) rememberArgs(out, setWords(seg, w, given));
  else if (w[0] === "shift" && argsHeld(out).lists.length) out.set(ARGS, UNREADABLE);
  if (assigns.some((a) => /^argv(?:\[.*\])?\+?=/.test(a))) out.set(ARGS, UNREADABLE);
  // #539 -- a `${NAME:=word}` anywhere in the command's words gives NAME the word when
  // it has no value (`: ${D:=git}; $D reset --hard`). Whether it has one is the
  // session's to say, so NAME stays a name the line never assigned -- as typed, to
  // every guard that reads it so -- and the word is kept as one more value it may hold,
  // for a reader that asks (`kept`). A name the line already assigned keeps what it has.
  seg.words.forEach((word, k) => {
    if (!word.includes("${") || !word.includes("=")) return;
    for (const ref of expansions(word, seg.quotes?.[k] ?? null)) {
      if (!ref.sets || out.has(ref.name)) continue;
      const vals = valueOf(ref.def, out, opts);
      if (Array.isArray(vals)) out.kept.set(ref.name, [...new Set([...(out.kept.get(ref.name) ?? []), ...vals])].slice(0, opts.cap ?? SPELL_CAP));
    }
  });
  // #654 -- an assignment nothing on the line can skip (markSure), unless the line is
  // only being read ahead for a loop or a function body that may run before it
  const sure = SURE.has(seg) && !opts.seeding;
  // #664 -- keyword mode, tracked across the line like nullglob: a `set -k`/`set -o
  // keyword` turns it on for the commands after it, a `set +k` off. On where nothing
  // can skip the `set` it is KW_SURE (a NAME=value word later is gone one way); where
  // the reader cannot place it -- in a branch or subshell, or a `set +k` it cannot be
  // sure of -- it is KW_MAYBE, and the word is read both ways. On stays on until an
  // off, and the dangerous reading (a word promoted past it) is the one that refuses.
  const kw = w[0] === "set" ? keywordMode(w, 1) : w[0] === "shopt" ? shoptKeyword(w) : null;
  if (kw) {
    const had = out.get(KEYWORD);
    if (kw === "off") {
      if (sure) out.delete(KEYWORD);
      else if (had) out.set(KEYWORD, KW_MAYBE); // a `set +k` the reader cannot place leaves it maybe-on
    } else {
      out.set(KEYWORD, kw === "on" && sure ? KW_SURE : KW_MAYBE); // a sure `set -k` is definitely on, whatever came before
    }
  }
  // The opposite of an assignment: a name an `unset` names holds nothing afterwards,
  // with -v, -f or -n as well, since which one the shell takes is its own to say. A
  // name the reader can't read off the word (`unset $n`, `unset "$y"`) is any name. A
  // command word the reader can't spell, or any at all once the line defines an alias,
  // may be `unset` itself, so the names after it count too.
  const blind = w.length > 0 && (/[$`]/.test(w[0]) || Boolean(out.get(ALIASED)));
  if (w[0] === "unset" || blind) {
    for (const a of w.slice(1)) {
      const m = /^([A-Za-z_]\w*)(?:\[[^]*\])?$/.exec(a);
      if (m) out.set(GONE + m[1], true);
      else if (w[0] === "unset" && !/^-[A-Za-z]*$/.test(a)) out.set(GONE_ALL, true);
    }
  }
  if (w[0] === "alias") out.set(ALIASED, true);
  // A file or text the line sources runs in this shell and may unset or empty any name
  // the line has given a value: none of them is proof of a word after it
  if (w[0] === "." || w[0] === "source") for (const n of knownNames(out)) out.set(MAYBE + n, true);
  // Arithmetic assigns too, and the reader does not work it out: `x=-n; let x=0`, `((x=0))`
  // and `: $((x=0))` leave x a number. Every name inside one is unreadable from here on
  const sums = seg.arith || SUMS.has(seg) || w[0] === "let" ? seg.words : seg.words.filter((a) => a.includes("$((") || a.includes("$["))
    .map((a) => a.slice(Math.min(...["$((", "$["].map((open) => a.indexOf(open)).filter((k) => k >= 0))));
  for (const sum of sums) unreadable(sum.match(/[A-Za-z_]\w*/g) ?? []);
  // `a=(x y)`: the reader ends the word at the `(`, so the value is never in it
  const array = (word) => seg.op === "(" && word === seg.words.at(-1) && /^[A-Za-z_]\w*\+?=$/.test(word);
  if (!w.length) {
    assignInto(out, assigns.filter((a) => !array(a)), opts, sure);
    unreadable(assigns.filter(array).map((a) => a.replace(/\+?=$/, "")));
  } else if (/^(export|declare|typeset|readonly|local)$/.test(w[0])) {
    const given = w.slice(1).filter((a) => ASSIGNMENT.test(a));
    const transforms = w.slice(1).some((a) => /^-[a-zA-Z]*[aAinluc]/.test(a));
    const plain = new Set(transforms ? [] : given.filter((a) => !array(a)));
    assignInto(out, plain, opts, sure);
    unreadable(given.filter((a) => !plain.has(a)).map((a) => a.slice(0, a.indexOf("=")).replace(/(\[.*\])?\+?$/, "")));
    // #654 -- a `local`, `declare` or `typeset` of a bare name makes a new one with no
    // value inside a function; and through a nameref any name is another's
    if (w[0] !== "export" && w[0] !== "readonly") {
      for (const a of w.slice(1)) if (/^[A-Za-z_]\w*$/.test(a)) out.set(GONE + a, true);
      if (w.slice(1).some((a) => /^-[a-zA-Z]*n/.test(a) || /^[^=]*[$`]/.test(a))) out.set(GONE_ALL, true);
    }
  } else if (w[0] === "eval") {
    // #681 -- the eval's words carry the scope's values, as the command-reading path spells
    // them before evalCommandString: `s='unset x'; eval "$s"` runs `unset x` in this shell, so
    // `x` is gone for the words after it. Spell each word through the scope so the word-expansion
    // path applies the eval's effect the command path already does; fall back to the words as
    // typed when one can't be read off the scope.
    const spelled = w.slice(1).map((a) => valueOf(a, out, opts));
    const words = spelled.every((v) => Array.isArray(v) && v.length === 1) ? spelled.map((v) => v[0]) : w.slice(1);
    for (const inner of shellSegments(evalCommandString(words) ?? "", opts.read ?? {})) lineVars(inner, out, opts);
  } else if (w[0] === "trap") {
    // #654 -- a trap's command runs in this shell, between the line's own: read for what it assigns and unsets
    const body = w.slice(1).find((a) => !/^-/.test(a));
    for (const inner of shellSegments(body ?? "", opts.read ?? {})) lineVars(inner, out, opts);
  } else {
    unreadable(readNames(w));
  }
  const r = seg.reserved ?? [];
  const at = r.findIndex((x) => x === "for" || x === "select");
  if (at >= 0 && r[at + 1] !== undefined) {
    if (r[at + 2] === "in") {
      const list = r.slice(at + 3).filter((x) => x !== "do");
      const vals = list.map((x) => valueOf(x, out, opts));
      // (#654: a loop over plain words, in a place nothing skips, leaves its name one of them, in the body and after it)
      const plain = plainList(list);
      const held = vals.includes(UNREADABLE) ? UNREADABLE : vals.includes(null) ? null : vals.flat();
      remember(out, r[at + 1], held, opts.cap, !plain ? "typed" : at === 0 && r[0] === "for" && HEAD.has(seg) && !opts.seeding ? "sure" : "plain");
    } else unreadable([r[at + 1]]);
  }
  return out;
}

// Reserved words that open a compound command, and the ones that close one; and the
// ones that do neither. Any other the reader does not know how to count (#654).
const OPENERS = new Set(["if", "case", "while", "until", "for", "select", "{"]);
const CLOSERS = new Set(["fi", "esac", "done", "}"]);
const NEUTRAL = new Set(["then", "else", "elif", "do", "in", "!", "time", "function"]);

/**
 * Marks the commands of a line that nothing on it can skip (#654), in SURE, and
 * the loop headers that stand in such a place, in HEAD. A command is sure when
 * the reader can prove the shell reaches it and runs it in the line's own
 * shell: every command before it is joined by `;` or a newline, so no `&&`,
 * `||`, pipe or `&` decides whether it runs or where; no `if`, `case`, loop,
 * group or function body is open around it; it is not inside parentheses or a
 * substitution; and it carries no reserved word of its own. Past a reserved
 * word the reader does not count, nothing more is sure. Kept what is known
 * safe: any segment not marked is one whose assignments may not have run.
 */
function markSure(segs) {
  const seq = (op) => op === ";" || op === "\n";
  let depth = 0;
  let prev = ";";
  // the loops open around a segment, each by its name and how deep the line was before it:
  // inside its own body a loop's name holds one of its words, wherever the loop stands (BODY)
  const loops = [];
  for (const seg of segs) {
    const r = seg.reserved ?? [];
    if (loops.length) BODY.set(seg, new Set(loops.map((l) => l.name)));
    if (r[0] === "for" && r[2] === "in" && Number.isFinite(depth) && plainList(r.slice(3).filter((x) => x !== "do"))) loops.push({ name: r[1], depth });
    const here = depth === 0 && seq(prev) && !NESTED.has(seg) && !seg.arith;
    if (here && !r.length && (seq(seg.op) || seg.op === null || seg.op === undefined)) SURE.add(seg);
    if (here && r[0] === "for") HEAD.add(seg);
    // a `for`, `select` or `case` header holds the line's own words after its first: one compound opened
    const counted = r.length && (r[0] === "for" || r[0] === "select" || r[0] === "case") ? [r[0]] : r;
    for (const word of counted) {
      if (OPENERS.has(word)) depth++;
      else if (CLOSERS.has(word)) depth--;
      else if (!NEUTRAL.has(word) && counted === r && r[0] !== "function") depth = Infinity;
    }
    if (depth < 0) depth = Infinity;
    if (!Number.isFinite(depth)) loops.length = 0;
    while (loops.length && depth <= loops.at(-1).depth) loops.pop();
    prev = seg.op ?? null;
  }
}

/**
 * True for a loop's word list that is plain text, and not empty: no expansion,
 * quote or brace the reader would have to work out. A glob counts as plain:
 * with nothing to match it stays as typed and the loop runs once, and under
 * nullglob a word made of its value is read as gone anyway (spellWord's `globby`).
 */
const plainList = (list) => list.length > 0 && list.every((x) => /^[\w./:@%+,=*?[\]~-]+$/.test(x));

// Reserved words whose body runs again, later or alongside: order on the line can't be trusted.
const LOOPS = new Set(["while", "until", "for", "select", "repeat", "function", "coproc"]);

/**
 * The variables a line starts from (#494): `vars`, and when a loop or a
 * function body can run after what the line assigns below it (`f() { git
 * reset $F; }; F=--hard; f`), everything the line assigns anywhere. A scope of
 * the line's own over `vars`, or `vars` itself under `opts.shared`, as an eval
 * has it: what it assigns is its caller's (#522).
 */
export function seedVars(segs, vars, opts = {}) {
  const out = opts.shared && vars instanceof Scope ? vars : new Scope(vars);
  const repeats = segs.some((s) => (s.reserved ?? []).some((w) => LOOPS.has(w))
    || (s.op === "(" && s.words.length === 1 && /^[A-Za-z_][\w.:-]*$/.test(s.words[0])));
  // #654 -- which of the line's commands nothing can skip, for lineVars; read ahead, none is
  markSure(segs);
  if (repeats) for (const s of segs) lineVars(s, out, { ...opts, seeding: true });
  return out;
}

/**
 * One word spelled through `vars` (#494): { alts, wild }. `alts` holds a word
 * list per value it can take, an unquoted value split the way the shell splits
 * it and a double-quoted one kept whole; a value that leaves an unquoted word
 * empty leaves no word. An assignment word never splits, and with several
 * values stays as typed (a folder the guard then calls lost). `wild` says part
 * of it can't be spelled: it stays as typed. $IFS, which the line never set,
 * is the break it stands for. A word with no expansion and no quote has its
 * braces spelled (`{--hard,}`), as the shell does first, unless `braces` is
 * off: a guard that spells them itself keeps its own marker for "anything".
 */
function spellWord(word, spans, vars, { cap, braces, vanish = false, nest = 0, kept = false, argv = null, lostArgs = false, globs = false, tail = false, body = null }) {
  const refs = expansions(word, spans);
  const assign = ASSIGNMENT.test(word);
  // #654 -- once the line gives IFS a value, where a value splits and what `$*` is joined
  // with are the line's to say: `IFS=:; x=reset:--hard; git $x` is the hard reset, and
  // `x=-n; IFS=n-; git clean -fd $x` hands git no `-n` (bash 3.2.57 and 5.3.20, measured
  // 2026-11-25). A value that would split, and every `$*` and `$@`, stays as typed, wild
  const ifs = vars?.get("IFS") !== undefined;
  if (!refs.length) {
    const bare = !spans && !assign; // braces are spelled in a word with no quote
    // #642 -- a glob that may come to nothing: any under nullglob, and one before a `(`
    // in any shell (zsh's `x*(N)`). An extended glob is cut in two at its `(`, and
    // under nullglob what stands after it is no command of its own: unread
    if (globs && tail && /[?*+@!]$/.test(word)) throw new RangeError(VANISH_UNREAD);
    const may = !assign && ((globs || tail) && bareGlob(word, spans));
    // #654 -- a bare `~` is $HOME, and bash 3.2 hands on no word for one the line emptied (measured 2026-11-25)
    if (!may && word === "~" && !spans && (vars?.get("HOME") !== undefined || goneName(vars, "HOME"))) return { alts: [[word], []], wild: false, open: false, may: true };
    if (!may) return { alts: [bare && braces ? braceWords(word) : [word]], wild: false, open: false };
    if (!holdsBraceList(word) || tail) return { alts: [[word], []], wild: false, open: false, may };
    // each word its braces make may come to nothing on its own: bash globs them one by one
    const pieces = bare ? braceWords(word) : [];
    if (!pieces.length || pieces.length > VANISH_PIECES) throw new RangeError(VANISH_UNREAD);
    let alts = [[]];
    for (const p of pieces) alts = bareGlob(p, null) ? alts.flatMap((a) => [[...a, p], a]) : alts.map((a) => [...a, p]);
    return { alts, wild: false, open: false, may };
  }
  // #539 -- what a word the reader can't spell is made from: `made`, a value the line
  // itself gave (a `+=`, an array, a `read`, or an operator on a name it assigned or
  // ever spelled); `args`, a positional. A name only ever set from a substitution is
  // neither: its value is the run's.
  const madeBy = (ref) => {
    const held = vars?.get(ref.name);
    return held === UNREADABLE || Array.isArray(held) || (ref.kind === "op" && Boolean(vars?.kept?.get(ref.name)?.length));
  };
  let made = false;
  let args = false;
  // #533 -- an unquoted value splits where the shell splits it, at a space, a tab or
  // a newline, and at every other whitespace character as well: both ways when they
  // differ, so `pkg`, a carriage return and `/../hooks` is two words and the one path
  // bash hands on. Held to bash by shell-words.test.ts "(#533)" "a variable's value".
  const fills = (v, dq) => {
    if (dq || assign) return [v];
    const loose = v.split(/\s+/).join(BREAK);
    const whole = v.split(/[ \t\n]+/).join(BREAK);
    return loose === whole ? [loose] : [loose, whole];
  };
  let raws = [""];
  let wild = false;
  let open = false;
  let at = 0;
  // #642 -- what the word holds that may leave no word at all: a positional (`usesArgs`,
  // read under each list of arguments the shell may hold, `argv` this time and null for
  // as typed), a quoted `"$@"` or `"${a[@]}"` that came to nothing (`atGone`: quotes
  // around one keep no empty word), and under nullglob an unquoted glob the line
  // wrote or spelled (`globby`)
  let usesArgs = false;
  let globby = false;
  let several = false;
  const atGone = [];
  const hasGlob = (vals) => vals.some((v) => /[*?[]/.test(v));
  // #654 -- `unsure`: the word holds an expansion the reader has not followed to text it
  // knows. Unless the word is proven one anyway (anchored), it is read as gone as well:
  // `vanishing` adds that reading to the ones the word has
  let unsure = false;
  const vanishing = (alts) => {
    if (!unsure || assign || anchored(word, spans, refs)) return { alts, may: false };
    return { alts: alts.some((list) => !list.length) ? alts : [...alts, []], may: true };
  };
  for (const ref of refs) {
    const text = word.slice(at, ref.start);
    const typed = word.slice(ref.start, ref.end);
    if (globs && bareGlob(word, spans, at, ref.start)) globby = true;
    at = ref.end;
    if (ref.kind === "positional") {
      usesArgs = true;
      const p = argRef(typed);
      const zero = p?.n === 0 ? vars?.get(ZERO) : undefined;
      let got = typeof zero === "string" ? { vals: [zero] } : argv === null ? null : argValue(p, argv);
      if (ifs && got && (!ref.dq || p?.all)) got = null; // split or joined by an IFS the line set (#654)
      if (got?.word !== undefined && nest >= MAX_NEST) got = null; // defaults in defaults, past the depth (#522)
      let filled = null;
      if (got?.word !== undefined) {
        const inner = spellWord(got.word, null, vars, { cap, braces, vanish, nest: nest + 1, kept, argv, globs });
        wild ||= inner.wild;
        made ||= Boolean(inner.made);
        args ||= Boolean(inner.args);
        filled = [...new Set(inner.alts.flatMap((list) => [0, -1].map((way) =>
          list.map((v) => fills(v, ref.dq).at(way)).join(ref.dq ? " " : BREAK))))];
      } else if (got) {
        // `"$@"` is a word an argument, `"$*"` one word of them all, and bare they split like any value
        filled = p.all === "@" && ref.dq ? [got.vals.join(BREAK)] : p.all && ref.dq ? [got.vals.join(" ")] : fills(got.vals.join(" "), ref.dq);
        if (p.all === "@" && ref.dq && !got.vals.length) atGone.push(ref);
      }
      // quoted, alone in its word and holding nothing, it is ONE empty word to bash: it
      // moves no other word and names no file, and a function's `"$1"` is its caller's --
      // left as typed
      const lone = ref.dq && ref.start === 0 && ref.end === word.length && p?.all !== "@";
      if (filled === null || (lone && filled.every((v) => v === ""))) {
        wild = true;
        args = true;
        raws = raws.map((r) => r + text + typed);
        // (#654: left as typed it may hold nothing, but for `$0` and a plain default)
        if (p?.n !== 0 && !(p?.colon && p.def !== undefined && /^[\w./:@%+,-]+$/.test(p.def))) unsure = true;
        // one the line set that the reader can't follow (a `shift`, an operator it won't
        // work out) may be several words, unless quotes hold it to one: `several`
        if (filled === null && p?.n !== 0 && (argv !== null || lostArgs) && (!ref.dq || !p || p.all === "@")) several = true;
      } else {
        if (globs && !ref.dq && hasGlob(filled)) globby = true;
        raws = raws.flatMap((r) => filled.map((v) => r + text + v));
      }
      if (raws.length > cap || raws.some((r) => r.length > MAX_VALUE)) {
        unsure = true;
        return { ...vanishing([[word]]), wild: true, open, made: true, args, usesArgs };
      }
      continue;
    }
    const held = ref.kind === "sub" ? null : refValue(ref, vars);
    // (#654: a value the reader knows, split by an IFS the line set, is one it can't spell)
    // (and one whose values may not hold is read as holding nothing as well: gone where it
    // stands alone, an empty word inside quotes, `git clean -fd "$x"` with no `-n` in it)
    const known = Array.isArray(held) && !held.includes("") && maybeName(vars, ref.name) && !body?.has(ref.name) ? [...held, ""] : held;
    const vals = ifs && !ref.dq && !assign && Array.isArray(known) && ref.name !== "IFS" ? UNREADABLE : known;
    if (globs && !ref.dq && Array.isArray(vals) && hasGlob(vals)) globby = true;
    if (vanish && ref.dq && vals === undefined && /\[@\]\}$/.test(typed)) atGone.push(ref);
    const unset = vals === undefined && !alwaysSet(ref, vars);
    open ||= unset;
    // #654 -- not followed to text the reader knows: never assigned, assigned from what it
    // can't read, an operator, or a value only the shell holds
    if (!ref.sure && (unset || isWild(vals))) unsure = true;
    if (ref.kind === "special") wild = true;
    // #539 -- under `kept`, the values the line spelled for a name it has no readable
    // value for now: one set from a substitution afterwards (`C='git reset --hard'; false
    // && C=$(true); $C`), or given by a default that assigns (`: ${D:=git}; $D reset --hard`)
    const had = kept && ref.name !== undefined && (vals === null || vals === undefined) ? vars?.kept?.get(ref.name) ?? [] : [];
    if (ref.kind !== "sub" && isWild(vals) && madeBy(ref)) made = true;
    // an operator on a name that only a default gave a value is the line's as well
    else if (ref.kind === "op" && vals === undefined && had.length) { made = true; wild = true; }
    // (#654: a length and a plain default always leave text, and are never read as gone)
    const asTyped = unset && !ref.sure && vanish ? "" : typed;
    if (vals === undefined && ref.name === "IFS" && ref.kind === "name") {
      raws = raws.map((r) => r + text + (ref.dq ? " " : BREAK));
    } else if (vals === undefined && ref.def !== undefined && nest >= MAX_NEST) { // defaults in defaults, past the depth (#522)
      wild = true;
      raws = raws.map((r) => r + text + typed);
    } else if (vals === undefined && ref.def !== undefined) {
      const inner = spellWord(ref.def, null, vars, { cap, braces, vanish, nest: nest + 1, kept, argv, globs });
      wild ||= inner.wild;
      made ||= Boolean(inner.made);
      args ||= Boolean(inner.args);
      const defs = [...new Set(inner.alts.flatMap((list) => [0, -1].map((way) =>
        list.map((v) => fills(v, ref.dq).at(way)).join(ref.dq ? " " : BREAK))))];
      raws = raws.flatMap((r) => [r + text + asTyped, ...defs.map((v) => r + text + v)]);
    } else if (vals === undefined) {
      const more = ref.kind === "name" ? had : [];
      raws = raws.flatMap((r) => [r + text + asTyped, ...more.flatMap((v) => fills(v, ref.dq).map((filled) => r + text + filled))]);
    } else if (isWild(vals)) {
      wild = true;
      const more = vals === null && ref.kind === "name" ? had : [];
      raws = raws.flatMap((r) => [r + text + typed, ...more.flatMap((v) => fills(v, ref.dq).map((filled) => r + text + filled))]);
    } else {
      raws = raws.flatMap((r) => vals.flatMap((v) => fills(v, ref.dq).map((filled) => r + text + filled)));
    }
    // past the cap the values are still the line's own
    if (raws.length > cap || raws.some((r) => r.length > MAX_VALUE)) {
      unsure = true;
      return { ...vanishing([[word]]), wild: true, open, made: true, args, usesArgs };
    }
  }
  if (globs && bareGlob(word, spans, at)) globby = true;
  raws = raws.map((r) => r + word.slice(at));
  if (assign) return { alts: [raws.length === 1 ? [raws[0].split(BREAK).join(" ")] : [word]], wild, open, made, args, usesArgs };
  // #642 -- handed on twice, as typed: a program that writes its last word is then judged
  // with this one there, where the guard calls it lost (`set -- $(...); cp "$@"`)
  if (several) return { ...vanishing([[word, word]]), wild: true, open, made, args, usesArgs };
  // quoting can leave an empty word (`""`); a bare value that was empty leaves none,
  // and neither do quotes that hold nothing but a `"$@"` with no arguments (#642)
  const atOnly = atGone.length > 0 && (spans ?? []).every(([a, b]) => atGone.some((ref) => ref.start === a && ref.end === b));
  const alts = raws.map((r) => {
    const list = r.split(BREAK).filter((x) => x !== "");
    return list.length || !spans || atOnly ? list : [""];
  });
  // #642 -- under nullglob a word with a glob in it may match nothing and leave no word
  if (globby) {
    // its braces would each glob on their own, which a word with an expansion in it is not spelled for
    if (holdsBraceList(word)) throw new RangeError(VANISH_UNREAD);
    if (!alts.some((list) => !list.length)) alts.push([]);
  }
  // #654 -- and so may any word the reader cannot prove expands to one
  const read = vanishing(alts);
  return { alts: read.alts, wild, open, made, args, usesArgs, may: globby || read.may };
}

/**
 * A segment's words spelled through what the line assigned (#494), before
 * any guard judges them: one { words, wild } per way the words can read, a
 * variable a loop gave several values adding a reading each, so `for s in log
 * reset; do git $s --hard; done` is read as both. `wild` is the Set of the
 * words -- as typed -- the reader can't spell: a substitution, a positional
 * it can't fill (below), a variable assigned from something it can't read, any
 * operator on a name the line assigned. A name the line never assigned is not wild: it is read
 * twice, because the shell gives it one of two things. Its value, which only
 * the session knows, stays as typed (the Not seen decision of #291, and `open`
 * lists those words for a guard that can't afford to not know, #501). Or
 * nothing, which the reader does know: `git $X reset --hard` with X unset is
 * `git reset --hard`, so a second set of readings has the name gone, a bare
 * word dropped and a quoted one left empty, as bash does (asserted against
 * bash by runguard-guards.test.ts #494). A bare $HOME and $PWD are set in every
 * shell and are not read as gone, unless the line unset them or put an operator
 * on them (#654, below). `opts.wild` carries the wild words of a line a runner
 * re-reads, its words requoted (#311). Past SPELL_CAP readings a word the reader
 * has proven stays as typed, wild; one it has not is a line refused unread (#654).
 *
 * Each reading also says how a word it could not spell came to be (#539), for a
 * guard that must tell a command word the line itself makes from one that
 * comes from outside it. `made` holds the words built from a value the line
 * gave and the reader won't work out: an operator on a name the line assigned
 * (zsh's `${=N}`, `$=N`, `${~N}`, `${^N}` and `${(z)N}` among them), a `+=`, an
 * array, a `read`, a `printf -v`, a `mapfile`. `args` holds the words with a
 * positional in them. A substitution, and a name the line only ever set from
 * one, are in neither: their value is the run's. Under `opts.kept` a name the
 * line spelled and later set from a substitution is read with each value it
 * spelled as well, a reading each, where it used to stay as typed alone
 * (`C='git reset --hard'; false && C=$(true); $C`), and so is a name a
 * default that assigns gave a word (`: ${D:=git}; $D reset --hard`), which
 * stays a name the line never assigned besides, since the session may hold a
 * value of its own. Only the run guard asks, so the other guards read such
 * words as before (a dated claim, 2026-11-18: with a default's word read as
 * the name's one value, the harness guard passed `: ${D:=build}; rm -rf "$D"`,
 * which it refuses, and with D=hooks in the session that is hooks). Asserted
 * by shell-words.test.ts "(#539)".
 *
 * A word bash expands to NO word is no word in a reading (#642), since a program
 * that writes its last word (cp, install, ln, rsync, mv) then writes the one
 * before it. Three roads, each held to bash 3.2.57 and 5.3.20 by
 * guards-vanish.test.ts "the words bash hands it" and its seeded lines:
 *   An empty brace choice standing alone (braceWords): `{,}`, `{x,}`.
 *   A positional. One the line set is filled in, a reading per list it may
 *   hold (`set -- a b`, `set a b`, the words after a `-c` string through
 *   assignVars' `shell`): `$1`, `${1}`, `$@`, `$*`, `"$@"` a word an argument,
 *   `"$*"` one word, a slice counted from 1 (`${@:2}`), and a default or an
 *   alternative on one with no value (`${3:-x}`, `${3:+x}`). Past what the
 *   reader follows -- a `shift`, a `set` whose words it can't spell, zsh's
 *   `argv=`, more than ARG_LISTS lists, any other operator -- the word stays as
 *   typed, wild, and is handed on twice where it may be several words, so the
 *   last word a writer is judged by is this one (which expandAssigned calls
 *   lost). One the line never set is the session's, read as a name it never
 *   assigned is: as typed, and as nothing, which is what a tool call's shell
 *   holds (a dated claim, measured 2026-11-23: `bash -c LINE` and the Bash
 *   tool's `eval` both run a line with no arguments), so `$1` and `"$@"` leave
 *   no word there and `${1:-x}` leaves `x`. Quoted, alone in its word and
 *   empty (`"$1"`, `"$*"`, `"${1:-}"`), it is ONE empty word to bash: it moves
 *   no other word and names no file, and inside a function it is the caller's,
 *   which the reader does not follow -- left as typed. A function's arguments
 *   are not filled from its call.
 *   A glob with nothing to match, on a line that turns nullglob on
 *   (globsVanish) before the word: read as typed and as gone, each such word
 *   on its own, a brace's words each on their own. So is a glob cut at a `(`
 *   (zsh's `x*(N)`). More of them than the cap on readings spells, an extended
 *   glob (`+(x)`, which the reader cuts at its `(`), or a brace beside an
 *   expansion, and the reader throws a RangeError, which each guard refuses
 *   the line unread for (#522). failglob needs no reading: measured the same
 *   day, bash prints `no match` and runs nothing.
 * Not seen, dated 2026-11-23 (#642; pinned by guards-vanish.test.ts "Not
 * seen"): nullglob turned on by a file the line sources or by the session
 * before the line; and a glob a variable the line never assigned brings, by
 * the decision of #291.
 *
 * Those three roads were named, and round 7 walked around them (#654): a name
 * assigned and then unset, `$!` with no background job, an operator that empties
 * $HOME. So the question is turned around, and no road is named. For every word
 * the reader asks whether it can PROVE the word leaves at least one, and a word
 * it cannot prove is read both ways, as it stands and gone, each such word on
 * its own, so two of them are four readings. Proven:
 *   a word with no expansion in it (but a bare `~` once the line assigned HOME);
 *   a word with a quoted stretch, which is one word even when empty (`"$x"`,
 *   `''`, `$x""`), unless all the quotes hold is `"$@"`, `"${a[@]}"` or an
 *   operator, which may hold one (anchored);
 *   an expansion glued to text of the line's own (`$x.txt`, `pre$x`), outside a
 *   brace list;
 *   a name followed to text: every value the line gave it is spelled, an empty
 *   one leaving no word as before, and the first of them was given where
 *   nothing on the line can skip it (markSure: joined by `;` or a newline to
 *   all before it, outside every `if`, `case`, loop, group, function body,
 *   subshell, pipe and substitution), as plain text (remember);
 *   `$?`, `$#`, `$$`, `$0`, a length (`${#x}`), arithmetic and a process
 *   substitution, which the reader leaves as typed, and a default of plain
 *   text that also covers an empty value (`${x:-word}`).
 * Not proven, and so read both ways: a name the line never assigned (as
 * before), one it assigned only where the line may skip it or from something
 * the reader can't read, one it unset (`unset`, with any flag; a `local`,
 * `declare` or `typeset` of the bare name; an `unset` inside an `eval`, a
 * `trap` or a function; behind a command word the reader can't spell or, once
 * the line defines an alias, behind any), a substitution, `$!`, `$-`, `$_`,
 * any other operator on any name ($HOME and $PWD among them) or on a special
 * parameter (`${$//x/}`), a positional left as typed, and an unquoted `${a[@]}`.
 * So is a name whose value something after the assignment may have taken: every
 * name the line holds once it sources a file or text (`.`, `source`); a name
 * read inside a shell the line starts, which is handed only what was exported
 * (inheritedVars, and assignVars' `shell`); a name inside arithmetic, which
 * assigns (`let x=0`, `((x=0))`, `$((x=0))`: unreadable from there); and any
 * value that would split, with every `$*` and `$@`, once the line gives IFS a
 * value, since where it splits is then the line's to say (`x=-n; IFS=n-; git
 * clean -fd $x` hands git no `-n`; `IFS=:; x=reset:--hard; git $x` is the
 * hard reset): as typed, wild.
 * A name whose values may not hold (assigned where the line may skip it, read
 * across a shell the line starts, or before a sourced file) is spelled with
 * nothing as one more value in a command's words: gone where it stands alone,
 * an empty word inside quotes (`git clean -fd "$x"` with no `-n` in it).
 * A name the line unset also holds nothing wherever it is spelled, in a path as
 * in a word (refValue). Past SPELL_CAP readings the reader throws the
 * RangeError above and the line is refused unread: five unproven words in one
 * command are thirty-two readings. Held to bash 3.2.57 and 5.3.20 by
 * guards-vanish.test.ts "(#654)": the survey table (wherever bash hands a
 * program no word, the reader has that reading), "proven words are read one
 * way", and seeded lines judged by the guards' own verdict on the argument
 * list bash really made.
 * Not seen, dated 2026-11-25 (#654; pinned by guards-vanish.test.ts "Not seen
 * (#654)"): $HOME or $PWD unset by a file the line sources, which the reader
 * does not open, by the decision of #291; they are still read as set.
 *
 * The other direction a word goes missing (#664): bash's keyword mode (`set
 * -k`, `set -o keyword`, `bash -k`, tracked across the line like nullglob in
 * the scope's KEYWORD flag) makes a `NAME=value` word ANYWHERE in a simple
 * command an assignment it strips from the argument list, past the command
 * word (kwAssign, the same name rule as a leading assignment, its name and `=`
 * unquoted). While the mode is surely on the word is gone one way; where the
 * reader cannot be sure it is on -- a `set` in a branch or subshell, a `set
 * +k` it cannot place, an `-o` value it cannot spell -- it is read both ways,
 * as it stands and gone, the dangerous reading (a writer's destination promoted
 * past it) the one that refuses. Held to bash 3.2.57 and 5.3.20 by
 * guards-keyword.test.ts (what turns the mode on, the timing, what counts as
 * NAME=value) and the seeded lines in guards-vanish.test.ts. Keyword mode is
 * rare; the price measured there is a short list of lines the reader cannot
 * place the mode on, each named.
 */
export function spellWords(seg, vars, opts = {}) {
  const cap = opts.cap ?? SPELL_CAP;
  const braces = opts.braces ?? true;
  const globs = Boolean(vars?.get(NULLGLOB));
  // #664 -- keyword mode on for this command (KW_SURE/KW_MAYBE), and where its command
  // word stands: the first word that is not itself a NAME=value (past the leading
  // assignments unwrap peels). A NAME=value word after it is one bash strips.
  const kwState = vars?.get(KEYWORD);
  const kwCmd = kwState ? seg.words.findIndex((w, i) => !kwAssign(w, seg.quotes?.[i] ?? null)) : -1;
  const held = argsHeld(vars);
  let usesArgs = false;
  const read = (vanish, argv) => {
    let readings = [{ words: [], wild: new Set(), open: new Set(), made: new Set(), args: new Set() }];
    seg.words.forEach((word, k) => {
      // #642 -- a word cut at a `(` that is no command word: a glob with a qualifier, or an extended glob
      const tail = k > 0 && seg.op === "(" && k === seg.words.length - 1;
      let { alts, wild, open, made, args, usesArgs: uses, may } = spellWord(word, seg.quotes?.[k] ?? null, vars,
        { cap, braces, vanish, kept: Boolean(opts.kept), argv, lostArgs: Boolean(held.lost), globs, tail, body: BODY.get(seg) ?? null });
      usesArgs ||= Boolean(uses);
      // #664 -- under keyword mode a NAME=value word past the command word vanishes from
      // the argument list: gone one way when the mode is surely on, both ways when the
      // reader cannot be sure (the #654 both-ways rule), so a writer's real destination is
      // the operand before it
      if (kwState && kwCmd >= 0 && k > kwCmd && kwAssign(word, seg.quotes?.[k] ?? null)) {
        if (kwState === KW_SURE) alts = [[]];
        else { alts = alts.some((l) => !l.length) ? alts : [...alts, []]; may = true; }
      }
      if (readings.length * alts.length > cap) {
        // #642 -- as typed is the one reading that cannot be kept of a word that may leave none
        if (may) throw new RangeError(VANISH_UNREAD);
        alts = [[word]];
        wild = true;
        made = true;
      }
      if (opts.wild?.has(word)) wild = true;
      const note = (reading, list) => {
        for (const w of list) {
          reading.words.push(w);
          if (wild) reading.wild.add(w);
          if (open && !vanish) reading.open.add(w);
          if (made) reading.made.add(w);
          if (args) reading.args.add(w);
        }
      };
      // a reading copied only where a word really has several values, so a word per
      // copy of everything before it stays off a long line (#522); the cap bounds the rest
      if (alts.length === 1) {
        for (const r of readings) note(r, alts[0]);
        return;
      }
      readings = readings.flatMap((r) => alts.map((list) => {
        const out = { words: [...r.words], wild: new Set(r.wild), open: new Set(r.open), made: new Set(r.made), args: new Set(r.args) };
        note(out, list);
        return out;
      }));
    });
    return readings;
  };
  // #642 -- the arguments the shell may hold, a pass each: every list the line gave
  // it, or as typed when it gave none (or the guard lost track of them)
  const states = held.lists.length ? held.lists : [null];
  const typed = read(false, states[0]);
  if (usesArgs) for (const s of states.slice(1)) typed.push(...read(false, s));
  // the session's own are none at all in a tool call's shell: read as nothing too
  const emptied = usesArgs && held.bare;
  const gone = emptied ? read(false, []) : [];
  if (typed.some((r) => r.open.size)) {
    for (const s of usesArgs ? states : [states[0]]) gone.push(...read(true, s));
    if (emptied) gone.push(...read(true, []));
  }
  // `gone` marks the readings with a name or an argument gone, for a guard that must tell a word from what the line wrote (#524)
  return gone.length ? [...typed, ...gone.map((r) => ({ ...r, gone: true }))] : typed;
}

/**
 * Commands that only print, search or document their arguments, never run
 * one (#311): the words after one are data, so a guard never re-reads them
 * as a command. A command that can execute an argument (sh, eval, xargs,
 * find, tee, dd ...) must stay off this list -- unless it's one option
 * that runs a program (man -P, gh alias set --shell, rg --pre, #315), which
 * argCommands names, reading its value as a command line.
 */
export const ARG_SAFE = new Set(["echo", "printf", "print", "cat", "head", "tail", "wc", "ls",
  "stat", "file", "du", "df", "basename", "dirname", "realpath", "readlink", "pwd", "date",
  "sort", "uniq", "cut", "tr", "cmp", "diff", "grep", "egrep", "fgrep", "rg", "ag", "ack",
  "ack-grep", "man", "which", "type", "whatis", "apropos", "whereis", "gh", "jq", "true",
  "false", ":"]);

/**
 * The known readers of standard input (#641): programs that take what they
 * are fed as data and run none of it as commands. ARG_SAFE's, which run no
 * argument either, and the plain filters, encoders and pagers below, each
 * measured where it is installed by feeding it a command and seeing none run
 * (guards-fedshell.test.ts "known readers"; a dated claim, 2026-11-23, macOS
 * 27.3). `read`, `mapfile` and `readarray` put it in a variable. `git` reads a
 * message, a patch or an object (`commit -F -`, `apply`, `hash-object
 * --stdin`), and a shell an alias of it starts is read by the run guard as that
 * shell. A program that CAN run what it is fed stays off, whatever it usually
 * does: a shell, an interpreter, awk (`system()`), sed (GNU's `e`), xargs, GNU
 * dc (`!`), an editor, a database client (`.shell`, `\!`). So does one nobody
 * measured: pbcopy would have overwritten the clipboard. A name off this list
 * and off SHELLS is one the guards have never heard of: maybeShell.
 */
export const STDIN_READERS = new Set([...ARG_SAFE, "tee", "git", "less", "more", "column", "fmt", "fold", "nl", "rev", "paste",
  "comm", "join", "expand", "unexpand", "base64", "xxd", "od", "hexdump", "md5", "shasum", "cksum", "gzip", "gunzip", "bzip2",
  "xz", "iconv", "strings", "pr", "read", "mapfile", "readarray"]);

// Command words that are never a program fed a script of its own: the builtins that
// run their words in this shell, which each guard reads as such, and a test.
const NEVER_FED = new Set(["eval", "source", ".", "su", "[", "[[", "test", "cd", "export", "exit", "wait"]);

/**
 * True for a command word that may be a shell the guards have no name for
 * (#641): a program on none of their lists -- no shell (SHELLS), no known
 * reader of standard input (STDIN_READERS), no wrapper that runs a later word
 * (WRAPPERS, peeled before this is asked). Fed text the line spells, it is
 * judged as if it ran that text, since a list of shells has no last name:
 * tcsh and csh were off the first one. `name` is its commandName; a word the
 * line could not spell (`$SHELL`) is such a program too.
 */
export function maybeShell(name) {
  return name !== "" && !SHELLS.has(name) && !STDIN_READERS.has(name) && !WRAPPERS.has(name) && !NEVER_FED.has(name);
}

// The variables whose value a program runs as a command line, one row each:
// the pager man, git, gh and ack hand their output to (#315), and since #586
// the editor git opens, the program it diffs with or reaches a remote and a
// password through, and less's input and close filters. The second field is
// what stands in front of the command in the value, when anything does:
// less marks a filter that writes a pipe with `|`, `||` or `|-`. The next
// such variable is a row here.
const PAGER_VARS = new Map([
  ["PAGER", null], ["MANPAGER", null], ["GIT_PAGER", null], ["GH_PAGER", null], ["ACK_PAGER", null], ["ACK_PAGER_COLOR", null],
  ["GIT_EDITOR", null], ["GIT_SEQUENCE_EDITOR", null], ["VISUAL", null], ["EDITOR", null],
  ["GIT_EXTERNAL_DIFF", null], ["GIT_SSH_COMMAND", null], ["GIT_SSH", null], ["GIT_ASKPASS", null], ["SSH_ASKPASS", null],
  ["GIT_PROXY_COMMAND", null],
  ["LESSOPEN", /^\|\|?-?/], ["LESSCLOSE", null],
  // #630 -- what an interactive bash runs before each prompt: `PROMPT_COMMAND='cmd' bash -i <<< :`
  ["PROMPT_COMMAND", null],
]);

// man's short options that take a value (man-db's and BSD man's), so a P
// inside one's value is never read as -P.
const MAN_VALUE = "CELMPRSemprs";

// gh's own commands and their aliases (gh 2.10x). Any other first word runs
// an extension (gh-NAME) or an alias, a program the guards can't see (#315).
const GH_COMMANDS = new Set(["a11y", "accessibility", "actions", "agent", "agent-task", "agent-tasks", "agents",
  "alias", "api", "at", "attestation", "auth", "browse", "cache", "co", "codespace", "completion", "config",
  "copilot", "credits", "cs", "discussion", "environment", "exit-codes", "ext", "extension", "extensions",
  "formatting", "gist", "gpg-key", "help", "issue", "label", "licenses", "mintty", "org", "pr", "preview",
  "project", "reference", "release", "repo", "rs", "ruleset", "run", "search", "secret", "skill", "skills",
  "ssh-key", "status", "telemetry", "variable", "version", "workflow"]);

// The gh config keys naming a program gh runs (#315).
const GH_PROGRAMS = new Set(["pager", "editor", "browser"]);

/**
 * Every value `args` give one option (#315): `--long=V` or `--long V`, the
 * long name shortened as getopt allows down to `min` characters, and its
 * short letter -- `-P V`, `-PV`, or ending a cluster (`-aP V`). `short`
 * holds each of the program's letters that take a value, so a letter in
 * another option's value is never read as this one. An `optional` value is
 * only ever joined to its option (`-Hfirefox`, `--html=firefox`).
 */
function optionValues(args, { long, min = long.length, letter = "", short = "", optional = false }) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (name.length < min || !long.startsWith(name)) continue;
      if (eq >= 0) out.push(a.slice(eq + 1));
      else if (!optional && i + 1 < args.length) out.push(args[++i]);
      continue;
    }
    if (!/^-[^-]/.test(a)) continue;
    for (let k = 1; k < a.length; k++) {
      const mine = a[k] === letter;
      if (!mine && !short.includes(a[k])) continue; // a plain switch
      const joined = a.slice(k + 1);
      const v = joined || (mine && optional) ? joined : (args[++i] ?? "");
      if (mine && v) out.push(v);
      break;
    }
  }
  return out;
}

// The `gh repo` options that take a value (#317), per action, so a
// destination is never mistaken for one.
const GH_REPO_VALUED = {
  clone: ["-u", "--upstream-remote-name"],
  fork: ["--fork-name", "--org", "--remote-name"],
  create: ["-d", "--description", "-g", "--gitignore", "-h", "--homepage", "-l", "--license", "-p", "--template",
    "-r", "--remote", "-s", "--source", "-t", "--team"],
};

/**
 * The git clone a `gh repo clone REPO [DIR] [-- gitflags]`, `gh repo fork
 * REPO --clone [--fork-name NAME]` or `gh repo create NAME --clone` runs
 * (#317), as the command line `git clone [gitflags] REPO [DIR]`, so a
 * guard reading it sees where the tree lands -- the repo's own name,
 * here, when no folder is given. Nothing for a fork or create that
 * doesn't clone, or any other repo action.
 */
function ghClone(action, after) {
  const valued = GH_REPO_VALUED[action];
  if (!valued) return [];
  const dd = after.indexOf("--");
  const own = dd < 0 ? after : after.slice(0, dd);
  const gitflags = dd < 0 ? [] : after.slice(dd + 1);
  const bare = [];
  let clone = action === "clone";
  let name = null;
  for (let i = 0; i < own.length; i++) {
    const a = own[i];
    const eq = a.startsWith("-") ? a.indexOf("=") : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (valued.includes(flag)) {
      const v = eq > 0 ? a.slice(eq + 1) : own[++i];
      if (flag === "--fork-name" && typeof v === "string") name = v;
    } else if (flag === "--clone") clone = eq < 0 || a.slice(eq + 1) !== "false";
    else if (!a.startsWith("-")) bare.push(a);
  }
  const [repo, dir] = bare;
  if (!clone || repo === undefined) return [];
  const dest = action === "clone" ? dir : name;
  return [["git", "clone", ...gitflags, repo, ...(dest === undefined || dest === null ? [] : [dest])].map(quoteWord).join(" ")];
}

/** What gh runs from its arguments (#315, #317) -- see argCommands. */
function ghCommands(rest) {
  const [sub, ...more] = rest;
  if (!sub || sub.startsWith("-")) return [];
  // an extension or an alias: an unknown program, its later words judged like any runner's
  if (!GH_COMMANDS.has(sub)) return runnerCommands([`gh-${sub}`, ...more]);
  const at = more.findIndex((a) => !a.startsWith("-"));
  if (at < 0) return [];
  const action = more[at];
  const after = more.slice(at + 1);
  if (/^ext(?:ensions?)?$/.test(sub) && action === "exec" && after.length) {
    return runnerCommands([`gh-${after[0]}`, ...after.slice(1)]);
  }
  if (sub === "repo") return ghClone(action, after);
  if (action !== "set" || (sub !== "alias" && sub !== "config")) return [];
  const bare = [];
  let shell = false;
  for (let i = 0; i < after.length; i++) {
    const a = after[i];
    if (a === "--") { bare.push(...after.slice(i + 1)); break; }
    if (sub === "config" && (a === "-h" || a === "--host")) { i++; continue; }
    if (a === "-s" || /^--shell(?:=true)?$/.test(a)) shell = true;
    else if (!a.startsWith("-")) bare.push(a);
  }
  const [key, value] = bare;
  if (typeof value !== "string") return [];
  if (sub === "alias") return shell || value.startsWith("!") ? [value.replace(/^!/, "")] : [];
  return GH_PROGRAMS.has(key) ? [value] : [];
}

/**
 * The command lines a program on ARG_SAFE still runs from its arguments
 * (#315), one option at a time; every other word it's given stays data:
 *   man       -P / --pager, and -H / --html=BROWSER
 *   gh        `alias set` with --shell, or an expansion starting with !;
 *             `config set pager|editor|browser`; an extension --
 *             `extension exec NAME`, or a first word that isn't one of gh's
 *             commands -- an unknown program, its later words read through
 *             runnerCommands; and the `git clone` a `repo clone`, `repo
 *             fork --clone` or `repo create --clone` runs (#317), so the
 *             folder it plants is judged like git's own
 *   rg        --pre, alone and as rg runs it: on each path operand, or here
 *   ag, ack   --pager
 *   sort      --compress-program
 * Empty for every other program, and for these without such an option.
 */
export function argCommands(words) {
  if (!Array.isArray(words) || words.length < 2) return [];
  const name = commandName(words[0]);
  const rest = words.slice(1);
  const held = new Set(); // a Set here and below: a search of `out` per word is quadratic on a long line (#522)
  const out = [];
  const push = (line) => {
    if (typeof line === "string" && line.trim() && !held.has(line)) { held.add(line); out.push(line); }
  };
  if (name === "man") {
    for (const v of optionValues(rest, { long: "--pager", min: 5, letter: "P", short: MAN_VALUE })) push(v);
    for (const v of optionValues(rest, { long: "--html", min: 4, letter: "H", short: MAN_VALUE, optional: true })) push(v);
  } else if (name === "gh") {
    for (const line of ghCommands(rest)) push(line);
  } else if (name === "rg") {
    const operands = rest.filter((a, i) => !a.startsWith("-") && rest[i - 1] !== "--pre");
    for (const v of optionValues(rest, { long: "--pre" })) {
      push(v);
      push([v, ...operands.map(quoteWord), "."].join(" "));
    }
  } else if (name === "ag" || name === "ack" || name === "ack-grep") {
    for (const v of optionValues(rest, { long: "--pager", min: 5 })) push(v);
  } else if (name === "sort") {
    for (const v of optionValues(rest, { long: "--compress-program", min: 4, short: "kSoTt" })) push(v);
  }
  return out;
}

/**
 * The command lines the pager variables set on one command hold (#315):
 * `MANPAGER=CMD man ls`, `GIT_PAGER=CMD git log`, PAGER, GH_PAGER and
 * ack's -- in front of any command, alone on the line, or by export,
 * declare, typeset, readonly or local, since a later man, git or gh runs
 * it. And every other variable on PAGER_VARS (#586): `GIT_EDITOR=CMD git
 * commit`, GIT_EXTERNAL_DIFF, LESSOPEN with its pipe mark taken off.
 * `assigns` and `words` are unwrap's.
 */
export function pagerCommands(assigns, words) {
  const declared = /^(export|declare|typeset|readonly|local)$/.test(words?.[0] ?? "") ? words.slice(1) : [];
  const out = new Set();
  for (const list of [assigns ?? [], declared]) {
    for (const a of list) {
      const eq = a.indexOf("=");
      if (eq <= 0 || !PAGER_VARS.has(a.slice(0, eq))) continue;
      const mark = PAGER_VARS.get(a.slice(0, eq));
      const v = mark ? a.slice(eq + 1).replace(mark, "") : a.slice(eq + 1);
      if (v.trim()) out.add(v);
    }
  }
  return [...out];
}

/** True for a variable PAGER_VARS names: its value is read as a command line, never as a path (#595). */
export function carriesCommand(name) {
  return PAGER_VARS.has(name);
}

// A value git reads as a switch or a descriptor, never as a file: 0 and
// false turn a trace off, 1, 2 and true send it to stderr, a larger number
// is an open descriptor, and trace2 takes a socket as af_unix:PATH.
const TRACE_SWITCH = /^(?:\d+|true|false|yes|no|on|off|af_unix:.*)$/i;

// The variables whose value is the path of a file or folder a program
// writes (#595), one row each, beside the ones whose value is a command
// line: a name, or a pattern for a family of them, and the values that name
// no file. A name is a row here when the program that writes the path is one
// the guards judge by its words alone -- git, a shell, less, curl, sort --
// so the write would otherwise ride past them: git's trace targets (every
// GIT_TRACE_* and GIT_TRACE2_*, appended to), its index, object store and
// config files, the history file a shell or less saves, the TLS key log
// curl appends, and the folders any program puts its temporary files,
// cache and state in. The next such variable is a row here.
const WRITTEN_VARS = [
  [/^GIT_TRACE2?(?:_[A-Z0-9_]+)?$/, TRACE_SWITCH],
  ["GIT_INDEX_FILE", null], ["GIT_OBJECT_DIRECTORY", null],
  ["GIT_CONFIG_GLOBAL", null], ["GIT_CONFIG_SYSTEM", null], ["GIT_CONFIG", null],
  ["HISTFILE", null], ["LESSHISTFILE", /^-$/],
  ["SSLKEYLOGFILE", null], ["GH_CONFIG_DIR", null],
  ["TMPDIR", null], ["TMP", null], ["TEMP", null],
  ["XDG_CACHE_HOME", null], ["XDG_CONFIG_HOME", null], ["XDG_DATA_HOME", null], ["XDG_STATE_HOME", null],
  ["XDG_RUNTIME_DIR", null],
];

/** The WRITTEN_VARS row for one variable's name, if it has one. */
function writtenRow(name) {
  return WRITTEN_VARS.find(([n]) => (typeof n === "string" ? n === name : n.test(name)));
}

/** True for a variable WRITTEN_VARS names: its value is a path some program writes (#595). */
export function isWrittenVar(name) {
  return writtenRow(name) !== undefined;
}

/**
 * The paths the WRITTEN_VARS variables set on one command hold (#595), each
 * { name, value }: `GIT_TRACE=FILE git status`, `HISTFILE=FILE bash -i` -- in
 * front of any command (env's own NAME=value words among them, as unwrap
 * hands them back), alone on the line, or by export, declare, typeset,
 * readonly or local. A value the row calls a switch (`GIT_TRACE=1`) or an
 * empty one names no file and is left out. A tabled name declared with no
 * value (`export GIT_TRACE`) comes back with `value: null`: what it holds is
 * the caller's to look up. `assigns` and `words` are unwrap's.
 */
export function writtenPaths(assigns, words) {
  return setHere(assigns, words, isWrittenVar)
    .filter(({ name, value }) => value === null || (value !== "" && !writtenRow(name)[1]?.test(value)));
}

/**
 * Every { name, value } one command sets for the names `wanted` picks
 * (#595, #596), wherever a command sets one: its prefix (env's own
 * NAME=value words among them), alone on the line, or by export, declare,
 * typeset, readonly or local. A name declared with no value (`export NAME`)
 * comes back with `value: null`. `assigns` and `words` are unwrap's.
 */
export function setHere(assigns, words, wanted) {
  const declared = /^(export|declare|typeset|readonly|local)$/.test(words?.[0] ?? "") ? words.slice(1) : [];
  const out = [];
  for (const list of [assigns ?? [], declared]) {
    for (const a of list) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (!/^[A-Za-z_]\w*$/.test(name) || !wanted(name)) continue;
      if (eq >= 0) out.push({ name, value: a.slice(eq + 1) });
      else if (list === declared) out.push({ name, value: null });
    }
  }
  return out;
}

// An option whose value is a command line a runner hands a shell (strace has
// none; op/sg/runuser and the npm family use these), and the separators past
// which the rest of a runner's words are the command it runs.
const RUNNER_CMD_OPTS = new Set(["-c", "--call", "--command", "--shell-mode", "-e"]);
const RUNNER_SEPS = new Set(["--", "--args", ":::"]);

/**
 * The command lines an unknown program may run among its later words (#311),
 * so neither guard has to learn every runner one table entry at a time: when
 * a segment's first word (after unwrap's peeling) is a program the guards
 * don't otherwise handle, its later words can still be the real command --
 * `op run -- git push`, `bundle exec rm -rf hooks`, `tmux new-session -d
 * 'git reset --hard'`, `uv run pytest`. Returns the inner lines to re-judge:
 * a -c / --call string, whatever follows a `--` / `:::` / `--args`
 * separator, the run of words from the first bare one, each quoted string
 * argument that is itself a command, and osascript's `do shell script
 * "..."`. For a program that only reads its arguments (ARG_SAFE), only the
 * option that runs one (argCommands, #315); empty with nothing
 * command-shaped after it. The caller decides which inner line is
 * dangerous; this only finds the candidates. Words are requoted so a
 * re-read splits them the same way.
 */
export function runnerCommands(words) {
  if (!Array.isArray(words) || words.length < 2) return [];
  const name = commandName(words[0]);
  if (ARG_SAFE.has(name)) return argCommands(words);
  const rest = words.slice(1);
  const held = new Set();
  const out = [];
  const push = (line) => {
    if (typeof line === "string" && line && !held.has(line)) { held.add(line); out.push(line); }
  };

  // osascript's AppleScript runs a shell command inside `do shell script "X"`
  if (name === "osascript") {
    for (const w of rest) {
      for (const m of w.matchAll(/do\s+shell\s+script\s+(?:"([^"]*)"|'([^']*)')/gi)) push(m[1] ?? m[2]);
    }
    return out;
  }

  // a -c / --call / -e string, or its --opt=value form, is a command line
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (RUNNER_CMD_OPTS.has(a)) { push(rest[i + 1]); continue; }
    const eq = a.indexOf("=");
    if (eq > 0 && RUNNER_CMD_OPTS.has(a.slice(0, eq))) push(a.slice(eq + 1));
  }
  // whatever follows a `--`, `--args` or `:::` separator is the command
  const sep = rest.findIndex((a) => RUNNER_SEPS.has(a));
  if (sep >= 0 && sep + 1 < rest.length) push(rest.slice(sep + 1).map(quoteWord).join(" "));
  // the inline run of words from each bare one -- the first is usually the
  // command, but a runner can put operands ahead of it (`bwrap --bind / /
  // git ...`), so every bare start is a candidate (capped, as a runner's own
  // bare word only re-reads as a harmless unknown anyway)
  let starts = 0;
  for (let i = 0; i < rest.length && starts < 8; i++) {
    const a = rest[i];
    if (a.startsWith("-") || RUNNER_SEPS.has(a) || a === "::") continue;
    push(rest.slice(i).map(quoteWord).join(" "));
    starts++;
  }
  // a quoted multi-word argument that is a command line of its own
  for (const a of rest) if (/\s/.test(a)) push(a);
  return out;
}

/**
 * The command string a shell runs with -c, or null when there is none.
 * `args` are the words after the shell's name. Any short cluster carrying
 * `c` counts (-c, -lc, -ec); the string is the first bare word after the
 * options, never a guess at an index (#254).
 */
export function shellCommandString(args) {
  let sawC = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "--" || a === "-") return sawC ? (args[k + 1] ?? null) : null;
    if (SHELL_VALUE_OPTS.has(a)) { k++; continue; }
    if (a.startsWith("--")) continue;
    if (/^[-+][A-Za-z]+$/.test(a)) {
      // (#641: pwsh spells it -Command, in any case)
      if (a[0] === "-" && (a.includes("c") || /^-command$/i.test(a))) sawC = true;
      continue;
    }
    return sawC ? a : null; // first bare word: the -c string, or a script path
  }
  return null;
}

/**
 * The command line `eval` runs (#283): its words joined by one space, the
 * way the shell joins them before it reads the result as a line -- so
 * `eval 'git reset' '--hard'` is the reset and `eval echo git reset
 * --hard` is an echo. Null with no words, or only blank ones. Both guards
 * read eval through this one function, as they share shellCommandString,
 * so neither drifts back to reading its words one at a time.
 */
export function evalCommandString(args) {
  const line = args.join(" ").trim();
  return line || null;
}

// The paths a shell or `source` opens to read its own stdin (#530).
const STDIN_PATHS = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);

// The paths that name a descriptor by its number (#593): `bash /dev/fd/3`.
const FD_PATH = /^\/(?:dev|proc\/self)\/fd\/(\d+)$/;

// How many descriptors copied from each other the reader follows before it calls the feed lost (#593).
const FD_HOPS = 8;

/**
 * The script word of a shell given these args: null when it reads stdin (no
 * -c string and no script path, or an explicit -s), undefined for a -c string.
 */
function scriptArg(args) {
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "--" || a === "-") return k + 1 >= args.length ? null : args[k + 1];
    if (SHELL_VALUE_OPTS.has(a)) { k++; continue; }
    if (a.startsWith("--")) continue;
    if (/^[-+][A-Za-z]+$/.test(a)) {
      if (a[0] === "-" && (a.includes("c") || /^-command$/i.test(a))) return undefined;
      if (a[0] === "-" && a.includes("s")) return null;
      continue;
    }
    return a; // a script path
  }
  return null;
}

/**
 * True when a shell given these args reads its commands from stdin -- no
 * -c string and no script path, or an explicit -s -- so a heredoc or
 * here-string fed to it is a script, not data (#258). A script path that
 * names stdin (`bash /dev/stdin`, `/dev/fd/0`) is stdin too (#530).
 */
export function shellReadsStdin(args) {
  const a = scriptArg(args);
  return a === null || STDIN_PATHS.has(a);
}

/**
 * Where a shell, or `source` and `.`, given these args reads its commands
 * (#530): "stdin" (shellReadsStdin, or `source /dev/stdin`), { body } for a
 * process substitution whose output is the script (`bash <(echo ...)`), the
 * body to read as the line that prints it, or null: a -c string, a script file.
 * For any other program off the guards' lists (maybeShell, #641) it is { guess }:
 * a script it may run, should it be a shell, which scriptLines reads off the
 * line and a guard judges without refusing what it can't read.
 */
export function scriptSource(cmd, args, etcShells = null) {
  // #641 -- `etcShells`, a guard's own reader of the machine's /etc/shells, asked once:
  // the shells it names are shells from then on (machineShells)
  if (etcShells && !MACHINE_ASKED) {
    MACHINE_ASKED = true;
    machineShells(etcShells());
  }
  const name = commandName(cmd ?? "");
  // #641 -- a program off every list may be a shell: { guess }, the bodies of the process
  // substitutions among its words, each a script it may be handed as `bash <(...)` is;
  // what it is fed on stdin is the segment's, which scriptLines reads
  if (maybeShell(name)) return { guess: args.filter((a) => a.startsWith("<(") && a.endsWith(")")).map((a) => a.slice(2, -1)) };
  const a = name === "source" || name === "." ? (args[0] === "--" ? args[1] : args[0])
    : SHELLS.has(name) ? scriptArg(args) : undefined;
  if (a === null || STDIN_PATHS.has(a)) return "stdin";
  if (typeof a === "string" && a.startsWith("<(") && a.endsWith(")")) return { body: a.slice(2, -1) };
  // #593 -- a path that names another descriptor reads what the line opened on it
  const numbered = typeof a === "string" ? FD_PATH.exec(a) : null;
  if (numbered) return Number.parseInt(numbered[1], 10) === 0 ? "stdin" : { fd: fdKey(numbered[1]) };
  return null;
}

// echo's options, and the printf conversions whose text the guard can spell out.
const ECHO_OPTS = /^-[neE]+$/;
const PRINTF_PART = /(%[%sb])/;

// The escapes a POSIX echo or printf knows: no \x, and an unknown one keeps its backslash.
const POSIX_CODES = { "\\": "\\", a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/**
 * The ways a printer may decode a string's backslash escapes, since the shells
 * part over them (asserted against bash, sh, zsh and dash by shell-words.test.ts
 * (#530)): bash's `echo -e` and printf, which know \x; a POSIX sh's and dash's,
 * which don't; and none at all, bash's plain echo.
 */
const DECODINGS = [
  (s) => s,
  (s) => ansiQuoted(s, null).text,
  (s) => s.replace(/\\(0[0-7]{0,3}|[0-7]{1,3}|[\s\S])?/g, (m, e) =>
    e === undefined ? m : /^[0-7]/.test(e) ? String.fromCharCode(parseInt(e, 8) & 255) : POSIX_CODES[e] ?? m),
];

/** What printf prints for these args, each way it may decode them, or null for a conversion the guard can't spell. */
function printfTexts(args) {
  if (args[0] === "--") args = args.slice(1);
  if (args[0] === "-v") return [""]; // into a variable: nothing reaches the pipe
  const [format = "", ...rest] = args;
  const parts = format.split(PRINTF_PART);
  if (parts.some((p, k) => k % 2 === 0 && p.includes("%"))) return null;
  const takes = parts.filter((p, k) => k % 2 === 1 && p !== "%%").length;
  return DECODINGS.slice(1).map((decode) => {
    let text = "";
    let used = 0;
    // the format runs again while words are left, as printf runs it
    do {
      for (let k = 0; k < parts.length; k++) {
        const p = parts[k];
        if (k % 2 === 0) text += decode(p);
        else if (p === "%%") text += "%";
        else text += p === "%b" ? decode(rest[used++] ?? "") : rest[used++] ?? "";
      }
    } while (takes && used < rest.length);
    return text;
  });
}

/**
 * The lines an unquoted here-document hands the shell that reads it (#682). The
 * outer shell processes the body before the fed shell sees it, so a backslash
 * before `\\`, `$` or a backtick is the outer shell's and is gone: `cp evil
 * .git/hooks/pre-commit \$y` reaches the fed shell as `... $y`, and `$y` vanishes.
 * Read both the body as typed and the handed form, as the sed-fed path does
 * (pretooluse-harnessguard.mjs sedFedFrom), so neither reading is missed. A quoted
 * here-document (`<<'E'`) the outer shell passes verbatim, so it is left as typed.
 */
function handedHeredocs(docs) {
  const out = [];
  for (const h of docs) {
    out.push(h.body);
    if (!h.quoted && /\\[\\$`\n]/.test(h.body)) {
      const handed = h.body.replace(/\\\n/g, "").replace(/\\([\\$`])/g, "$1");
      if (handed !== h.body) out.push(handed);
    }
  }
  return out;
}

/**
 * The text a command prints into a pipe, as a shell reading it would run it
 * (#530), or null when the guard can't say. `words` are the command's words,
 * spelled and unwrapped; `seg` is its segment. Read, every way a shell may print
 * it (DECODINGS): echo's words, its options taken or printed (a POSIX sh's echo
 * prints `-n`); printf's format filled with its words, for %s, %b and %%; cat
 * with no file, its own heredocs and here-strings. A word holding a `$` or a
 * backtick the line could not spell, or one in `wild`, is text only the shell
 * knows: null.
 */
export function printedText(words, seg, wild = new Set()) {
  const name = commandName(words[0] ?? "");
  const args = words.slice(1);
  if (args.some((a) => wild.has(a) || /[$`]/.test(a))) return null;
  if (name === "echo") {
    let k = 0;
    while (k < args.length && ECHO_OPTS.test(args[k])) k++;
    const texts = [args.slice(k).join(" "), args.join(" ")];
    return [...new Set(texts.flatMap((t) => DECODINGS.map((decode) => decode(t))))];
  }
  if (name === "printf") {
    const texts = printfTexts(args);
    return texts === null ? null : [...new Set(texts)];
  }
  if (name === "cat" && args.every((a) => a === "-")) {
    const own = [...handedHeredocs(seg.heredocs), ...(seg.herestrings ?? [])];
    return own.length ? own : null;
  }
  return null;
}

/**
 * The lines a shell reading stdin runs (#530): its own heredocs and here-strings,
 * which take its stdin from any pipe; else `fed`, what a guard read the pipe into
 * it to hold -- the lines printedText gave for the command before it, [] when
 * nothing feeds it, or null when a pipe feeds it text the guard can't read (any
 * other command, a group, a pipe further up the line or around a nested one).
 *
 * #593 -- and every other way the line feeds it, read or refused: a process
 * substitution (`bash < <(echo ...)`), whose text `text(body)` spells or can't
 * (null); a descriptor copied onto stdin (`<&3`, `0>&3`), which is what the line
 * opened on it, wherever on the line (`exec 3<<< '...'`, `3<<EOF`, `3< <(...)`,
 * `{fd}<<<` read back as `<&$fd`, a copy of a copy); and the redirect of a group
 * around it (`{ bash; } <<< '...'`). Null, a feed the guard can't read, for a
 * descriptor the line never opened or one only the shell can work out, and for a
 * coprocess, whose stdin is a pipe. A file a descriptor was opened on is not the
 * line's text: it adds nothing, as `bash < file` adds nothing. Its own redirect
 * takes a command's stdin from a group's and from a pipe; which of a group's
 * redirect and a pipe inside it wins depends on where the pipe stands, so both
 * are read. Asserted against real bash by shell-words.test.ts "(#593)".
 */
export function stdinLines(seg, fed = [], text = null) {
  const own = [...handedHeredocs(seg.heredocs), ...(seg.herestrings ?? [])];
  const more = feedLines(seg.feeds ?? [], seg.fds, text);
  if (more === null) return null;
  own.push(...more);
  if (own.length || !seg.around?.length) return own.length ? own : fed;
  const outer = feedLines(seg.around, seg.fds, text);
  return outer === null || fed === null ? null : [...outer, ...fed];
}

/**
 * The lines a list of feeds holds (#593), or null when one can't be read. A feed
 * is { text }, { doc } (a heredoc), { sub } (a process substitution's body),
 * { file }, { from } (the key of a descriptor it copies) or { lost }; `fds` are
 * the descriptors the line opened, each a feed with the `fd` it is open on.
 */
function feedLines(feeds, fds, text, hops = 0) {
  const lines = [];
  for (const f of feeds) {
    if (f.lost) return null;
    if (f.text !== undefined) lines.push(f.text);
    else if (f.doc) lines.push(f.doc.body);
    else if (f.sub !== undefined) {
      const printed = text ? text(f.sub) : null;
      if (printed === null) return null;
      lines.push(...printed);
    } else if (f.from !== undefined) {
      const opened = (fds ?? []).filter((o) => o.fd === f.from);
      const held = opened.length && hops < FD_HOPS ? feedLines(opened, fds, text, hops + 1) : null;
      if (held === null) return null;
      lines.push(...held);
    }
  }
  return lines;
}

/**
 * The lines a shell, `source` or `.` runs from where scriptSource says it reads
 * them (#530, #593), for a guard to judge each as a line: stdinLines for "stdin",
 * a process substitution's printed text for { body }, what the line opened on a
 * descriptor for { fd } (`bash /dev/fd/3 3<<< '...'`), and none for a -c string
 * or a script file. Null when the guard can't read them: the line is refused.
 */
export function scriptLines(from, seg, fed = [], text = null) {
  if (from === "stdin") return stdinLines(seg, fed, text);
  if (!from) return [];
  if (from.guess) return guessedLines(from, seg, fed, text);
  if (from.body !== undefined) return text ? text(from.body) : null;
  return feedLines([{ from: from.fd }], seg.fds, text);
}

// How the guards read a line, for a second look at text that may be no shell at all (#641).
const GUESS_READ = Object.freeze({ redirects: true, subshells: true, substitutions: true, comments: true, continuation: true,
  posixEscapes: true, anyWhitespace: true });

/** True when the reader reads `text` to its end as a shell would: nothing left open, nothing nested past its depth. */
function readsAsShell(text) {
  const budget = readBudget();
  const segs = shellSegments(text, { ...GUESS_READ, budget });
  return !tooDeep(segs) && !budget.open && !budget.parted && !overBudget(budget);
}

/**
 * The lines a guard reads as a script for a program that may be a shell
 * (#641, scriptSource's { guess }): the text the line spells onto its stdin
 * (stdinLines: a pipe from a printer, a here-string, a here-document, a process
 * substitution, a group's redirect) and the text of each process substitution
 * it is handed as a word. Never null: a feed the guard can't read is no
 * finding against a program that is only maybe a shell (`git log | mytool`),
 * where a shell by name is refused unread. Text the reader can't read whole
 * as a shell would (an apostrophe in prose, Python's brackets) is handed on
 * line by line, the lines it can read: a shell runs a script's first lines
 * before it reaches the one it cannot parse (measured 2026-11-23: sh, bash
 * and tcsh run `git ...` on line 1 of a script whose line 2 leaves a quote
 * open, and none runs a line after the one it can't parse, so the lines read
 * past it are over-read).
 */
function guessedLines(from, seg, fed, text) {
  const texts = [...(stdinLines(seg, fed ?? null, text) ?? []), ...from.guess.flatMap((body) => (text ? text(body) : null) ?? [])];
  return texts.flatMap((t) => (readsAsShell(t) ? [t] : t.split("\n").filter((line) => line.trim() !== "" && readsAsShell(line))));
}

/**
 * True when the line gives this command something to read on stdin (#530, #593):
 * a heredoc, a here-string, a process substitution or a copied descriptor of its
 * own, or the redirect of a group on the line. A shell this command starts
 * reads the same, so a guard hands the answer down to the line it nests.
 */
export function fedStdin(seg) {
  return Boolean(seg.heredocs.length || seg.herestrings?.length || seg.feeds?.length || seg.around?.length);
}

/**
 * True when a command re-points the stdin of the shell running the line (#593):
 * an `exec` with no command to run and a feed of its own, so `exec <<< '...';
 * bash` hands the text to the bash after it. `words` and `wrappers` are unwrap's.
 */
export function movesStdin(seg, words, wrappers) {
  return !words.length && wrappers.at(-1)?.name === "exec" && Boolean(seg.heredocs.length || seg.herestrings?.length || seg.feeds?.length);
}

// The fields a tool's input names a shell command in (#310), the ones that
// name its language, and the ones that name the folder it runs in (#311). The
// code languages that are a shell include a /bin/bash path, read by basename.
const COMMAND_FIELDS = ["command", "cmd", "shell_command"];
const LANGUAGE_FIELDS = ["language", "lang", "shell", "interpreter", "runtime"];
const FOLDER_FIELDS = ["cwd", "workdir", "working_directory", "workingDirectory"];
const SHELL_LANGS = new Set(["sh", "bash", "zsh", "dash", "ksh", "shell", "posix"]);

/** A word quoted so shellSegments reads it back as that one word. */
export function quoteWord(s) {
  const str = String(s);
  return /^[\w@%+=:,./-]+$/.test(str) ? str : `'${str.replace(/'/g, "'\\''")}'`;
}

/** True for a non-empty array of only strings. */
const allStrings = (v) => Array.isArray(v) && v.length > 0 && v.every((w) => typeof w === "string");

/**
 * The command line one command field stands for (#310): a string as it is,
 * with an `args` / `arguments` string array beside it appended word for
 * word; an exec-style array of strings, each one word; else null.
 */
function fieldLine(value, args) {
  if (typeof value === "string") return allStrings(args) ? [value, ...args.map(quoteWord)].join(" ") : value;
  return allStrings(value) ? value.map(quoteWord).join(" ") : null;
}

/**
 * The command lines a tool call's input hands a shell (#310, #311), as
 * { lines, dir, concurrent } -- the one reader both guards share, at the
 * breadth the run guard read on its own: a `command` / `cmd` /
 * `shell_command` string (an exec-style array of strings, or a string with
 * an `args` / `arguments` array, counts too), each entry of a `commands`
 * list (strings, or objects carrying one of those fields), a `script`
 * (unless a language field names a non-shell), and `code` whose language is
 * a shell (incl. a `/bin/bash` path). `dir` is the folder the input names
 * (cwd / workdir / working_directory / workingDirectory), or null;
 * `concurrent`, a batch run at once. Out of scope, as both guard headers
 * say: code in another language, and keystrokes to a running process.
 */
export function toolCommandLines(input) {
  if (!input || typeof input !== "object") return { lines: [], dir: null, concurrent: false };
  const language = LANGUAGE_FIELDS.map((f) => input[f]).find((v) => typeof v === "string");
  const shell = language === undefined ? null : SHELL_LANGS.has(commandName(language.trim()));
  const lines = [];
  const take = (obj) => {
    for (const f of COMMAND_FIELDS) {
      const line = fieldLine(obj[f], obj.args ?? obj.arguments);
      if (line !== null) lines.push(line);
    }
  };
  take(input);
  if (typeof input.script === "string" && shell !== false) lines.push(input.script);
  if (typeof input.code === "string" && shell === true) lines.push(input.code);
  for (const c of Array.isArray(input.commands) ? input.commands : []) {
    if (typeof c === "string") lines.push(c);
    else if (c && typeof c === "object") take(c);
  }
  const dir = FOLDER_FIELDS.map((f) => input[f]).find((v) => typeof v === "string" && v !== "") ?? null;
  return { lines, dir, concurrent: Number(input.concurrency) > 1 };
}

// su options that take the next word as their value.
const SU_VALUE_OPTS = "sgGw";

/**
 * The command string `su` runs, or null (#258). Found wherever it sits:
 * `su -c CMD`, `su - user -c CMD`, `su --command=CMD`, `su -lc CMD`, and
 * `su user -c CMD`, where the user's shell gets the -c.
 */
export function suCommandString(args) {
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "-c" || a === "--command" || a === "--session-command") return args[k + 1] ?? null;
    if (a.startsWith("--command=")) return a.slice("--command=".length);
    if (a.startsWith("--session-command=")) return a.slice("--session-command=".length);
    if (/^--(shell|group|supp-group|whitelist-environment)$/.test(a)) { k++; continue; }
    if (!/^-[A-Za-z]+$/.test(a)) continue; // the user name, or words for the shell
    for (let i = 1; i < a.length; i++) {
      if (a[i] === "c") return a.slice(i + 1) || (args[k + 1] ?? null);
      if (SU_VALUE_OPTS.includes(a[i])) { if (i + 1 === a.length) k++; break; }
    }
  }
  return null;
}

// A command word the line itself makes (#539)

// The most alias values one command word is followed through before the line is called unread.
const ALIAS_STEPS = 8;

/**
 * True when a `set` command gives the shell its arguments (#539): `set -- a b`,
 * `set a b`, `set -e -- a`. `words` start at `set`. Its options alone (`set -e`,
 * `set -o pipefail`, `set -euo pipefail`, `set +x`) set none: an `o` that ends a
 * cluster takes the next word as its option's name.
 */
export function setsArgs(words) {
  if (words[0] !== "set") return false;
  for (let k = 1; k < words.length; k++) {
    const a = words[k];
    if (a === "--" || a === "-") return true;
    if (/^[-+][A-Za-z]*o$/.test(a)) { k++; continue; }
    if (!/^[-+]/.test(a)) return true;
  }
  return false;
}

/**
 * What an `alias` command defines (#539), as { defs: [[name, value]], odd }.
 * `words` start at `alias`, spelled. `odd` says an option stood before a
 * definition other than bash's `-p`: zsh's `-g` puts the name anywhere on a
 * line and `-s` on a file's suffix, which no command word shows. A word with
 * no `=` prints an alias and defines none.
 */
export function aliasDefs(words) {
  const defs = [];
  let odd = false;
  let k = 1;
  for (; k < words.length; k++) {
    if (words[k] === "--") { k++; break; }
    if (!/^[-+]/.test(words[k])) break;
    if (words[k] !== "-p") odd = true;
  }
  for (; k < words.length; k++) {
    const eq = words[k].indexOf("=");
    if (eq > 0) defs.push([words[k].slice(0, eq), words[k].slice(eq + 1)]);
  }
  return { defs, odd: odd && defs.length > 0 };
}

/**
 * An alias's value as the one plain command it is, or null (#539): its words,
 * with the redirects and feeds it carries. Null for a value that is more than
 * that -- two commands, a pipe, a reserved word, a substitution's body, or a
 * quote it leaves open, which would turn the text typed after the name inside
 * out (`alias q="echo '"`).
 */
function aliasCommand(value, read) {
  const segs = shellSegments(value, read);
  if (!segs.length) return { words: [], quotes: [], redirects: [], heredocs: [], herestrings: [], inputs: [] };
  const [s] = segs;
  return segs.length === 1 && !tooDeep(segs) && !s.reserved.length && s.op === null ? s : null;
}

/** True when an alias's value can be read as one plain command (aliasCommand). */
export function aliasReadable(value, read = {}) {
  return aliasCommand(value, read) !== null;
}

/**
 * The other ways a segment reads once the line's aliases are counted in (#539):
 * { segs, unread }. A shell swaps an alias for its value where a command word
 * stands, typed bare -- before any expansion, so a quoted or escaped name (`\g`,
 * `'g'`) and one a variable holds are no alias -- and reads the result again:
 * the value's own first word may be an alias, though never the same one twice,
 * and after a value that ends in a blank the next word is looked up too.
 * `aliases` maps a name to every value the line gave it. Each step adds a
 * segment with the value's words in the name's place and its redirects and
 * feeds beside the segment's own; the segment as typed is still the caller's
 * to judge, since a shell with alias expansion off runs that. `unread` names an
 * alias whose value is no plain command, or a chain past ALIAS_STEPS. `word` is
 * the segment's own command word when it is typed bare, where an alias defined
 * later could stand, else null.
 */
export function aliasReadings(seg, aliases, read = {}) {
  const commandAt = (words, from) => {
    let k = from;
    while (k < words.length && ASSIGNMENT.test(words[k])) k++;
    return k;
  };
  const first = commandAt(seg.words, 0);
  const out = { segs: [], unread: null, word: first < seg.words.length && !seg.quotes?.[first] ? seg.words[first] : null };
  if (!aliases.size) return out;
  let steps = 0;
  // Where a segment's words can hold an alias, from `from` on: the command word, and
  // the word after its wrappers. bash looks a word up after `time`; after any wrapper
  // is more than a shell reads (`sudo g` is no alias), and never less.
  const spots = (s, from, used) => {
    const at = commandAt(s.words, from);
    const rest = unwrap(s.words.slice(at), read).words;
    const past = s.words.length - rest.length;
    const list = [{ seg: s, at, used }];
    if (rest.length && past > at && s.words[past] === rest[0]) list.push({ seg: s, at: past, used });
    return list;
  };
  let frontier = spots(seg, 0, new Set());
  while (frontier.length) {
    const next = [];
    for (const { seg: from, at, used } of frontier) {
      const name = from.words[at];
      if (name === undefined || from.quotes?.[at] || !aliases.has(name) || used.has(name)) continue;
      for (const value of aliases.get(name)) {
        const v = ++steps > ALIAS_STEPS ? null : aliasCommand(value, read);
        if (!v) return { ...out, unread: name };
        const quotes = from.quotes ?? from.words.map(() => null);
        const feeds = [...(v.feeds ?? []), ...(from.feeds ?? [])];
        const made = {
          ...from,
          words: [...from.words.slice(0, at), ...v.words, ...from.words.slice(at + 1)],
          quotes: [...quotes.slice(0, at), ...v.quotes, ...quotes.slice(at + 1)],
          redirects: [...v.redirects, ...from.redirects],
          heredocs: [...v.heredocs, ...from.heredocs],
          herestrings: [...(v.herestrings ?? []), ...(from.herestrings ?? [])],
          inputs: [...(v.inputs ?? []), ...(from.inputs ?? [])],
          ...(feeds.length ? { feeds } : {}),
        };
        out.segs.push(made);
        const seen = new Set([...used, name]);
        next.push(...spots(made, at, seen));
        if (/[ \t]$/.test(value)) next.push({ seg: made, at: at + v.words.length, used: seen });
      }
    }
    frontier = next;
  }
  return out;
}
