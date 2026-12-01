#!/usr/bin/env node

/**
 * Purpose: what a git invocation does, as effects (#359) -- the one
 *   classifier the run guard derives its refusals from. A parsed invocation
 *   (subcommand, flags, operands) maps to the effects in EFFECTS, read off
 *   EFFECT_TABLE with git's own option semantics: a long option shortened as
 *   git allows (`--har` is `--hard`, #296), short clusters (`-fu`), a `+ref`
 *   refspec, a whole-tree pathspec. The table is data; adding a spelling is
 *   a row, not a new branch of code.
 *
 *   Pure functions, no imports and no I/O. What only the repository can
 *   answer -- a remote configured to mirror, a push that deletes the
 *   remote's HEAD branch, a second worktree sharing the stash (#363), an
 *   alias from the user's configuration (#430) -- comes in through `probe`
 *   and resolveAlias's `lookup`, which the guard fills in per target and a
 *   test can stub. An alias is what it runs (#430): the inline `-c
 *   alias.<name>=<value>` ones are expanded as the words are parsed, so
 *   every reader of parseInvocation classifies the real subcommand. The
 *   other channels a command line defines config on (#467) -- --config-env,
 *   GIT_CONFIG_COUNT / KEY_n / VALUE_n -- are read through the `env` lookup
 *   the guard passes (the line's own prefix, then its environment) and
 *   folded into `configs` in git's order, so the same rows and the same
 *   alias walk see them; what the lookup can't read lands in `unread`.
 *   The push action has routes that never run git (#483): SIDE_DOOR_TABLE
 *   and sideDoor read a gh, curl or wget line for a merge, a ref write or
 *   a release at GitHub's API, as the one moves-shared-ref the guard
 *   gates by the same two rules as a push.
 *   And a git line can carry a command line of its own (#586): COMMAND_OPTS,
 *   COMMAND_VERBS and COMMAND_KEYS say which option, verb or config key
 *   does, and carriedCommands reads them off an invocation for the harness
 *   guard to judge (asserted: harnessguard-wrappers.test.ts "(#586)"), and
 *   for the run guard, which reads each as a line of its own (#592; asserted:
 *   runguard-effects.test.ts "(#592)", a line built from every row).
 *   A remote address that runs a command is one of them (#632, #633): an
 *   `ext::` address is split by the transport's own rules (extArgv), and
 *   remoteAddresses finds one wherever an invocation spells it, the base of
 *   a `url.<base>` key included (asserted: harnessguard-remotes.test.ts).
 *
 * removeWhen: the run guard meets its own removeWhen -- it is this
 *   module's only reader.
 * Author(s): John Reed
 */

// Constants

/** Uncommitted or unpushed work is lost with no undo. */
export const DISCARDS_WORK = "discards-work";

/** The default branch or any remote ref changes. */
export const MOVES_SHARED_REF = "moves-shared-ref";

/** The working tree and HEAD of the checkout it runs in change -- the owner's, if that's where it runs. */
export const TOUCHES_OWNER_CHECKOUT = "touches-owner-checkout";

/** None of the above: the default. */
export const READ_ONLY = "read-only";

/** The effects, in the order the guard's rules ask about them. */
export const EFFECTS = Object.freeze([DISCARDS_WORK, MOVES_SHARED_REF, TOUCHES_OWNER_CHECKOUT]);

/**
 * The subcommand a `!` shell alias resolves to (#430): git hands the rest
 * of the value to the shell as it stands, so there is no subcommand to
 * classify -- the table refuses this one word instead. No git command is
 * ever spelled `!`.
 */
export const SHELL_ALIAS = "!";

/**
 * git's top-level options that eat the following word as their value, from
 * git(1) and git.c (#301): `git --attr-source HEAD reset --hard` resets.
 * Their `--opt=value` forms are one word, skipped like any switch, and so is
 * --exec-path, which only ever takes its value after `=`. git spells these
 * in full -- it shortens no top-level option. --super-prefix is gone from
 * newer git and --list-cmds only takes `=`; both stay, since git refuses a
 * line that misuses them, and an older git reads them this way.
 */
export const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env",
  "--attr-source", "--shallow-file", "--super-prefix", "--list-cmds"]);

// git push's value-taking options, and how a push is read (#296):
// -f, -d and -o are --force, --delete and --push-option.
const PUSH_VALUED = ["--push-option", "--repo", "--receive-pack", "--exec", "--recurse-submodules"];
export const PUSH_READ = {
  short: "o",
  longs: ["--force", "--force-with-lease", "--force-if-includes", "--mirror", "--prune", "--delete",
    "--all", "--branches", "--tags", ...PUSH_VALUED],
  valued: PUSH_VALUED,
  alias: { f: "--force", d: "--delete" },
};

// The push flags that send more than the refspecs name -- a moves-shared-ref cause names them.
const PUSH_SWEEPS = ["--all", "--branches", "--mirror", "--tags", "--delete"];

// How each subcommand's args are read: short letters that take a value, long
// options git may see shortened, which of those take a value, short aliases.
const READS = {
  // a typed mode that keeps the write off the work tree spares the rows a wild word could fire (#528)
  reset: { longs: ["--hard", "--merge", "--keep", "--soft", "--mixed"], sparesWild: ["--soft", "--mixed"] },
  checkout: { short: "bB", alias: { f: "--force" },
    longs: ["--force", "--orphan", "--conflict", "--pathspec-from-file"],
    valued: ["--orphan", "--conflict", "--pathspec-from-file"] },
  switch: { short: "cC", alias: { f: "--force" },
    longs: ["--discard-changes", "--force", "--create", "--force-create", "--orphan", "--conflict"],
    valued: ["--create", "--force-create", "--orphan", "--conflict"] },
  restore: { short: "s", alias: { s: "--source", S: "--staged", W: "--worktree" },
    longs: ["--source", "--staged", "--worktree", "--pathspec-from-file", "--conflict"],
    valued: ["--source", "--pathspec-from-file", "--conflict"] },
  clean: { short: "e", alias: { n: "--dry-run" }, longs: ["--dry-run", "--exclude"], valued: ["--exclude"] },
  rm: { alias: { f: "--force", n: "--dry-run" },
    longs: ["--force", "--cached", "--dry-run", "--pathspec-from-file"], valued: ["--pathspec-from-file"] },
  worktree: { alias: { f: "--force" }, longs: ["--force"] },
  // #468 -- the owner-checkout rows that turn on a flag or are spared by one
  apply: { short: "pC", alias: { R: "--reverse" },
    longs: ["--check", "--stat", "--numstat", "--summary", "--cached", "--index", "--reverse", "--directory",
      "--exclude", "--include", "--whitespace", "--build-fake-ancestor"],
    valued: ["--directory", "--exclude", "--include", "--whitespace", "--build-fake-ancestor"] },
  "checkout-index": { alias: { f: "--force", a: "--all", u: "--index", n: "--no-create" },
    longs: ["--force", "--all", "--index", "--no-create", "--prefix", "--stage", "--temp", "--stdin"],
    valued: ["--prefix", "--stage"] },
  // read-tree's -u has no long spelling (builtin/read-tree.c); the row names `-u` itself
  "read-tree": { alias: { n: "--dry-run" },
    longs: ["--dry-run", "--prefix", "--index-output", "--exclude-per-directory"],
    valued: ["--prefix", "--index-output", "--exclude-per-directory"] },
  // #288 -- ref and reflog destruction; gc's --prune takes its date after `=` only
  "update-ref": { alias: { d: "--delete" }, longs: ["--delete", "--no-deref", "--stdin", "--create-reflog"] },
  gc: { longs: ["--prune", "--auto", "--aggressive"] },
  prune: { alias: { n: "--dry-run" }, longs: ["--dry-run", "--expire"], valued: ["--expire"] },
  push: PUSH_READ,
};

const DISCARDS = "it discards uncommitted work with no undo.";

// Why a touches-owner-checkout row refuses mid-run in the owner's checkout (#216, #435)
const REWRITES = "it rewrites the files or HEAD of the checkout it runs in.";

// Why an explicit gc prune date refuses (#288): the default keeps two weeks of unreachable objects
const PRUNES = "an explicit prune date reaches past the two weeks the default keeps -- `now` deletes every " +
  "unreachable object, the dangling commits a reflog or `git fsck --lost-found` would have recovered.";

// Why a stash pop, apply, drop or branch refuses once a repository has linked worktrees (#363, #438)
const SHARED_STASH = "the stash is shared by every worktree of this repository, so the entry it takes " +
  "may be another worktree's half-finished work. Park work in progress with a WIP commit on your own " +
  "branch instead, and squash it before the close.";

// What a word the guard can't spell is told (#494): a plain word on the line is one it can judge.
const SPELL_IT = "Spell it on the line (`NAME=value`, or the word itself) and the guard can judge it.";

/**
 * The effect table (#249, #250, #264, #296, #414, #359, #434, #435, #438,
 * #464, #468, #288).
 * Each row: the effect, the subcommand, the first word it needs (`action`,
 * read off before the flags are -- one word or a list, where "" is git's
 * default action: no word, or an option first, as in a bare `git stash`),
 * and `when` -- one of:
 *   flag       any of `names` is set (spelled out, shortened, or a short
 *              alias); with `value`, a regexp, only when the `=value` typed
 *              with it, or the word it took, matches -- `gc --prune=now`,
 *              never the bare `--prune` that keeps the default (#288)
 *   wholeTree  a pathspec names the whole tree (wholeTree below: `.`, a
 *              relative spelling of it, a path with no literal character, the
 *              colon magic of #464, the repository root as an absolute path
 *              through the `repoRoot` probe, #288), the words together reach
 *              every tracked file (the `reachesEveryFile` probe, #493), or
 *              --pathspec-from-file hides it; `needs` names the flag the
 *              row also wants and names (a forced rm, #434: unforced, git
 *              refuses a modified file itself)
 *   unlessOn   always, unless `name` -- one, or any of a list -- is on at
 *              the end (a dry run; `apply --check`)
 * and on any row, `sparesTree` names the flags that keep the write off the
 * work tree (`restore --staged`, `rm --cached`, `apply --cached`, a dry
 * run, `checkout-index --temp`): on, the row doesn't match (#434, #468).
 *   always     the subcommand (and action) alone
 *   pushTo     any push; the cause is what decides where it lands
 *   plusRef    a refspec with a leading `+`
 *   pushSetting  a `+` in `remote.<r>.push` this push would follow (#502): on
 *              the line, by any channel `configs` folds in, for the remote it
 *              names, or in the repository's or session's config through the
 *              `forcePushConfigured` probe; asserted by runguard-effects.test.ts
 *              and runguard-guards.test.ts (#502)
 *   config     a `-c` setting matching `key` that reads as true
 *   probe      the repository says so: probe[name](inv) is true
 *   wildSub    the subcommand itself is a word the guard can't spell (#494)
 * The probes a wholeTree row asks on its own: `repoRoot(word)`, the
 * repository root when `word` is its absolute path (#288), and
 * `reachesEveryFile(words)`, true when `git ls-files` lists every tracked file
 * for those pathspecs and at least one file is tracked (#493).
 *
 * A wild word (#494): the reader spells a line's words through what the line
 * assigned before this table is read (shell-words.mjs spellWords), and
 * `inv.wild` holds the ones it can't -- a substitution, a variable assigned
 * from something it can't read, any operator on a name the line assigned. The
 * shell may turn one into any flag or path, so where a row reads words it
 * could be the word that fires it: a wild word a flag doesn't swallow matches
 * every `flag` and `wholeTree` row and, in the action's place, every row with
 * an `action`, and the refusal names the word. A row that always fires reads
 * no word, so merge and its kin are judged as they always were. A push has its
 * own answer, the ship gate's (pushWild). A flag on the line that keeps the
 * write off the work tree still spares the row, a typed `--soft` or `--mixed`
 * spares a reset's rows from the wild word alone (a typed `--hard` still fires,
 * #528), and `unlessOn` still reads what was typed: the guard's Not seen block
 * says so, dated. Asserted by runguard-guards.test.ts (#494, #528).
 * Rows are read in order; the first DISCARDS_WORK row that matches is the
 * one a refusal names. The everyday neighbours have no discards-work row
 * because they are routine or recoverable: a single-path checkout/restore
 * and a forced single-path `rm` (#434) -- which touch the checkout they
 * run in and nothing more, #468 -- `branch -D` (its reflog keeps the
 * commits), `restore --staged .` and `rm --cached .` (the index only, like
 * a plain `git reset`), deleting a feature branch, and `clean -n`.
 *
 * Refs (#288): a deleted branch is recoverable -- HEAD's reflog keeps the
 * commits of any branch that was checked out, and `git fsck --lost-found`
 * finds the rest as dangling objects -- until something prunes them. So
 * `branch -D` stays off the table, and the commands that make its loss
 * final are rows: `reflog delete` and `reflog expire` (the record), a
 * `prune` that isn't a dry run and `gc` with an explicit prune date, typed
 * or set inline as gc.pruneExpire (the objects), and `update-ref -d` (any
 * ref, with its reflog, and none of `branch -d`'s checks). Their twins --
 * a ref written, the reflog read, the default gc, `branch -D` itself --
 * carry no row. Not seen, dated 2026-11-04: an `update-ref --stdin` batch
 * whose delete lines arrive on stdin, and a gc.pruneExpire set in the
 * repository's or the user's config rather than on the line. Asserted by
 * runguard-effects.test.ts and runguard-guards.test.ts (#288).
 *
 * Stash (#363): one `.git` means one stash, so with linked worktrees a pop,
 * apply or drop can take another worktree's work -- those rows, and the
 * branch action, which is pop plus a checkout (#438), ask the
 * `linkedWorktrees` probe (`git worktree list --porcelain` reports more
 * than one entry). With one worktree they never match and the guard is
 * unchanged byte for byte. `stash push`, `save` and a bare `stash` are the
 * recoverable half and have no discards-work row -- the table refuses, it
 * doesn't advise; the run guard emits their advisory itself. `stash
 * list|show` stay reads. Asserted by runguard-effects.test.ts and
 * runguard-guards.test.ts (#363, #438).
 *
 * Owner checkout (#216, #435, #468): a command touches the checkout it
 * runs in when it rewrites the working files, or replaces the checked-out
 * commit with another -- checkout, switch, merge, pull, rebase,
 * cherry-pick, revert, am, mv, the stash actions that write the tree
 * (push, save, a bare stash, pop, apply, branch), reset in its hard, merge
 * and keep forms, and (#468) apply, bisect in the actions that move HEAD
 * (start, bad, good, new, old, skip, reset, replay, run), restore,
 * checkout-index --force, sparse-checkout set / add / reapply / disable /
 * init, read-tree -u, submodule update and deinit, rm, and clean. A
 * commit adds to the branch and leaves the files as the human left them;
 * add, rm --cached, restore --staged, apply --cached and a soft or mixed
 * reset touch the index only; a dry run, apply --check / --stat,
 * checkout-index --temp, bisect log / visualize / terms, sparse-checkout
 * list, submodule status / init and the reads touch nothing -- none has a
 * row. The run guard refuses the effect only mid-run, aimed at the owner's
 * checkout. Asserted by runguard-effects.test.ts (the subcommand list is
 * pinned) and runguard-guards.test.ts (#435, #468).
 *
 * Aliases (#430): a row's `sub` is the subcommand git runs, so an alias is
 * resolved to it before the table is read (resolveAlias) and needs no row
 * of its own -- `git -c 'alias.hr=reset --hard' hr` matches the hard-reset
 * rows. The one row an alias adds is the shell alias, SHELL_ALIAS: a `!`
 * value goes to the shell as it stands, a file delete as easily as a
 * reset, and nothing on this table can read it, so it is refused as if it
 * discarded work, in every session, under the same owner's escape as the
 * other discards-work rows. Asserted by runguard-effects.test.ts and
 * runguard-guards.test.ts (#430).
 *
 * Two more rows read the same way (#467), and apply to every subcommand
 * (no `sub`): an include set on the line (`-c include.path=F`, or the
 * same key through --config-env or GIT_CONFIG_KEY_n) pulls a file's every
 * setting in -- an alias, a mirror, a prune date -- unread here, so the
 * command is refused outright; and a setting this table reads (an alias,
 * `remote.<r>.mirror`, `remote.<r>.push`, `gc.pruneExpire`, an include) whose value sits
 * where the guard can't read it -- a variable neither the prefix nor the
 * environment holds, a `$` expansion, GIT_CONFIG_PARAMETERS set by hand,
 * a numbered entry with no key or value -- is refused the same way
 * (`inv.unread`, filled by parseInvocation's `env` lookup and envConfig).
 * A setting the table never reads is left to git whatever its value:
 * `--config-env=core.editor=E status` passes. Asserted by
 * runguard-guards.test.ts (#467).
 */
export const EFFECT_TABLE = Object.freeze([
  { effect: DISCARDS_WORK, sub: "reset", when: "flag", names: ["--hard"],
    what: "`git reset --hard`", why: DISCARDS },
  { effect: DISCARDS_WORK, sub: "checkout", when: "flag", names: ["--force"],
    what: "`git checkout --force`", why: DISCARDS },
  { effect: DISCARDS_WORK, sub: "checkout", when: "wholeTree",
    what: "a whole-tree `git checkout`", why: DISCARDS },
  { effect: DISCARDS_WORK, sub: "switch", when: "flag", names: ["--discard-changes", "--force"],
    what: "`git switch --discard-changes`", why: DISCARDS },
  { effect: DISCARDS_WORK, sub: "restore", when: "wholeTree", sparesTree: ["--staged"],
    what: "a whole-tree `git restore`", why: DISCARDS },
  { effect: DISCARDS_WORK, sub: "rm", when: "wholeTree", needs: ["--force"], sparesTree: ["--cached", "--dry-run"],
    what: "a forced whole-tree `git rm`", why: DISCARDS },
  { effect: DISCARDS_WORK, sub: "clean", when: "unlessOn", name: "--dry-run",
    what: "`git clean`", why: "it deletes untracked files, which git never had a copy of." },
  { effect: DISCARDS_WORK, sub: "worktree", action: "remove", when: "flag", names: ["--force"],
    what: "`git worktree remove --force`", why: DISCARDS },
  { effect: DISCARDS_WORK, sub: "stash", action: "clear", when: "always",
    what: "`git stash clear`", why: "it drops every stash at once." },
  { effect: DISCARDS_WORK, sub: "stash", action: "pop", when: "probe", name: "linkedWorktrees",
    cause: "more than one worktree", what: "`git stash pop`", why: SHARED_STASH },
  { effect: DISCARDS_WORK, sub: "stash", action: "apply", when: "probe", name: "linkedWorktrees",
    cause: "more than one worktree", what: "`git stash apply`", why: SHARED_STASH },
  { effect: DISCARDS_WORK, sub: "stash", action: "drop", when: "probe", name: "linkedWorktrees",
    cause: "more than one worktree", what: "`git stash drop`", why: SHARED_STASH },
  { effect: DISCARDS_WORK, sub: "stash", action: "branch", when: "probe", name: "linkedWorktrees",
    cause: "more than one worktree", what: "`git stash branch`", why: SHARED_STASH },
  { effect: DISCARDS_WORK, sub: "reflog", action: "expire", when: "always",
    what: "`git reflog expire`", why: "it erases the record git recovers lost commits from." },
  // #288 -- the rest of ref and reflog destruction: what makes a deleted
  // branch unrecoverable. `branch -D` itself stays off the table (below).
  { effect: DISCARDS_WORK, sub: "reflog", action: "delete", when: "always",
    what: "`git reflog delete`", why: "it erases the record git recovers lost commits from." },
  { effect: DISCARDS_WORK, sub: "update-ref", when: "flag", names: ["--delete"],
    what: "`git update-ref -d`", why: "it deletes any ref outright -- plumbing with none of `branch -d`'s checks -- " +
      "and takes the ref's reflog with it, so nothing is left to find its commits by." },
  { effect: DISCARDS_WORK, sub: "gc", when: "flag", names: ["--prune"], value: /^(?!(?:never|false)$)./i,
    what: "`git gc --prune=<date>`", why: PRUNES },
  { effect: DISCARDS_WORK, sub: "gc", when: "config", key: /^gc\.pruneExpire(?:=(?!(?:never|false)$)(.*))?$/i,
    what: "`git gc --prune=<date>`", why: PRUNES },
  { effect: DISCARDS_WORK, sub: "prune", when: "unlessOn", name: "--dry-run",
    what: "`git prune`", why: "a bare prune deletes every unreachable object at once, and --expire only narrows " +
      "it: the dangling commits a reflog or `git fsck --lost-found` would have recovered are gone." },
  { effect: DISCARDS_WORK, sub: "push", when: "flag", names: ["--force", "--force-with-lease", "--force-if-includes"],
    what: "`git push --force`", why: "it overwrites remote history other people may already have pulled." },
  { effect: DISCARDS_WORK, sub: "push", when: "plusRef",
    what: "`git push --force`", why: "it overwrites remote history other people may already have pulled." },
  // #502 -- the same + from a remote's push setting, on any channel
  { effect: DISCARDS_WORK, sub: "push", when: "pushSetting",
    what: "`git push --force`", why: "it overwrites remote history other people may already have pulled." },
  { effect: DISCARDS_WORK, sub: "push", when: "flag", names: ["--mirror"],
    what: "`git push --mirror`", why: "it force-updates and deletes remote refs to match this clone." },
  { effect: DISCARDS_WORK, sub: "push", when: "config", key: /^remote\.(.+)\.mirror(?:=(.*))?$/i,
    what: "`git push --mirror`", why: "it force-updates and deletes remote refs to match this clone." },
  { effect: DISCARDS_WORK, sub: "push", when: "probe", name: "mirrorConfigured", cause: "remote.<name>.mirror",
    what: "`git push --mirror`", why: "it force-updates and deletes remote refs to match this clone." },
  { effect: DISCARDS_WORK, sub: "push", when: "flag", names: ["--prune"],
    what: "`git push --prune`", why: "it deletes every remote branch this clone doesn't have." },
  { effect: DISCARDS_WORK, sub: "push", when: "probe", name: "deletesDefaultBranch", cause: "a deleted default branch",
    what: "a push deleting the default branch", why: "everyone's shared history hangs off it." },
  // #430 -- a `!` alias: git runs the rest in the shell, unread by this table
  { effect: DISCARDS_WORK, sub: SHELL_ALIAS, when: "always", what: "a `!` shell alias",
    why: "git hands what follows the `!` to the shell as it stands, so whether it discards work can't be " +
      "read off the effect table; it is refused as if it did." },
  // #467 -- an include on the line: a file's every setting, unread here; any subcommand
  { effect: DISCARDS_WORK, when: "config", key: /^include(?:if\.[^=]*)?\.path(?:=(.*))?$/i,
    what: "a `-c include.path` include",
    why: "git reads every setting in the included file -- an alias, a mirror, a prune date -- and this guard reads " +
      "none of them before the line runs, so what the command does can't be told; it is refused as if it discarded " +
      "work. Put the setting on the line itself (`-c key=value`) and the guard can judge it." },
  // #467 -- a setting this table reads, from a value the guard can't; any subcommand
  { effect: DISCARDS_WORK, when: "unread", key: /^(?:alias\.|include(?:if\.[^=]*)?\.path$|remote\..+\.(?:mirror|push)$|gc\.pruneexpire$)/i,
    what: "a git setting from a value the guard can't read",
    why: "the value sits in an environment variable or a shell expansion the guard can't see, and the setting " +
      "decides what the command does (an alias, a mirror, a prune date); set it on the line itself " +
      "(`VAR=value git ...`, or `-c key=value`) so the guard can read it, or run the plain command." },
  // #494 -- the subcommand itself is a word the guard can't spell; any row could be the one it fires
  { effect: DISCARDS_WORK, when: "wildSub", what: "a git subcommand the guard can't spell",
    why: `the shell works it out as the line runs, so what the command does can't be read off the effect table; it is refused as if it discarded work. ${SPELL_IT}` },
  { effect: MOVES_SHARED_REF, sub: "push", when: "pushTo",
    what: "`git push`", why: "it changes refs other clones fetch." },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "checkout", when: "always", what: "`git checkout`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "switch", when: "always", what: "`git switch`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "reset", when: "flag", names: ["--hard"],
    what: "`git reset --hard`", why: REWRITES },
  // #435 -- the rest of the commands the definition names
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "reset", when: "flag", names: ["--merge"],
    what: "`git reset --merge`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "reset", when: "flag", names: ["--keep"],
    what: "`git reset --keep`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "merge", when: "always", what: "`git merge`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "pull", when: "always", what: "`git pull`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "rebase", when: "always", what: "`git rebase`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "cherry-pick", when: "always", what: "`git cherry-pick`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "revert", when: "always", what: "`git revert`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "am", when: "always", what: "`git am`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "mv", when: "always", what: "`git mv`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "stash", action: ["", "push", "save"], when: "always",
    what: "`git stash push`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "stash", action: "pop", when: "always", what: "`git stash pop`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "stash", action: "apply", when: "always", what: "`git stash apply`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "stash", action: "branch", when: "always", what: "`git stash branch`", why: REWRITES },
  // #468 -- the rest of the commands the definition names: each rewrites
  // the working files or moves HEAD; its twin is the same command kept off
  // the work tree (a check, a stat, --cached, --staged, a dry run, --temp)
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "apply", when: "unlessOn", name: ["--check", "--stat", "--numstat", "--summary"],
    sparesTree: ["--cached"], what: "`git apply`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "bisect", when: "always",
    action: ["start", "bad", "good", "new", "old", "skip", "reset", "replay", "run"], what: "`git bisect`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "restore", when: "always", sparesTree: ["--staged"],
    what: "`git restore`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "checkout-index", when: "flag", names: ["--force"], sparesTree: ["--temp"],
    what: "`git checkout-index --force`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "sparse-checkout", when: "always",
    action: ["set", "add", "reapply", "disable", "init"], what: "`git sparse-checkout`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "read-tree", when: "flag", names: ["-u"], sparesTree: ["--dry-run"],
    what: "`git read-tree -u`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "submodule", action: "update", when: "always",
    what: "`git submodule update`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "submodule", action: "deinit", when: "always",
    what: "`git submodule deinit`", why: REWRITES },
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "rm", when: "always", sparesTree: ["--cached", "--dry-run"],
    what: "`git rm`", why: REWRITES },
  // the #288 fold: with discards-work overridden for the session, a clean
  // of the owner's checkout mid-run is still refused, as a hard reset is
  { effect: TOUCHES_OWNER_CHECKOUT, sub: "clean", when: "unlessOn", name: "--dry-run", what: "`git clean`", why: REWRITES },
]);

// The subcommands the table knows (#430). In git a builtin wins over an
// alias of its own name, so none of these is ever resolved as one -- an
// alias can't disguise a hard reset as something else. A row with no
// `sub` applies to every subcommand (#467) and names none here.
const TABLED = new Set(EFFECT_TABLE.map((row) => row.sub).filter((sub) => sub !== undefined));

/**
 * An alias value split into words the way git does it (#430, split_cmdline):
 * whitespace separates, a single or double quote groups, and a backslash
 * takes the next character literally except inside single quotes. An
 * unclosed quote, which git refuses, runs to the end of the value here.
 */
export function aliasWords(value) {
  const words = [];
  let cur = null;
  let quote = "";
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (!quote && /\s/.test(c)) {
      if (cur !== null) words.push(cur);
      cur = null;
    } else if (!quote && (c === "'" || c === '"')) {
      quote = c;
      cur ??= "";
    } else if (c === quote) {
      quote = "";
    } else if (c === "\\" && quote !== "'" && i + 1 < value.length) {
      cur = (cur ?? "") + value[++i];
    } else {
      cur = (cur ?? "") + c;
    }
  }
  if (cur !== null) words.push(cur);
  return words;
}

/**
 * The value an inline `-c alias.<name>=<value>` of `inv` gives `name`
 * (#430), as git reads it: the last one wins, the key in any letter case,
 * in either spelling of the key (`alias.<name>`, `alias.<name>.command`).
 * Undefined when none does, or for a bare `-c alias.<name>` (git refuses
 * it as a missing value).
 */
export function inlineAlias(inv, name) {
  const want = `alias.${name.toLowerCase()}`;
  let found;
  for (const c of inv.configs) {
    const eq = c.indexOf("=");
    if (eq <= 0) continue;
    const key = c.slice(0, eq).toLowerCase();
    // #618 -- `alias.<name>.command` is the same alias in its subsection spelling (measured, git 2.56.1)
    if (key === want || key === `${want}.command`) found = c.slice(eq + 1);
  }
  return found;
}

/**
 * Resolves the subcommand of `inv` through its aliases, in place, the way
 * git runs them (#430): a subcommand on the table is a builtin and wins
 * over an alias of its own name; otherwise the inline `-c` value, or what
 * `lookup(name)` gives back (the guard asks git for the configured one),
 * is the alias. Its words go ahead of the typed args as a new git command
 * line -- so a value may carry top-level options and a `--` of its own --
 * and the result is resolved again until the name is no alias, or repeats
 * (git refuses the loop; the words stay as last expanded). A `!` value
 * ends the walk with `sub` SHELL_ALIAS. An empty value, which git fails,
 * leaves the words as typed. `alias` on the result is the name first
 * typed, for the refusal to name; the dirs, configs, opts and unread
 * settings gathered so far are kept, the expansion's own coming after
 * them -- read through the same `env` lookup the invocation was parsed
 * with (#467), so a --config-env inside an alias value is folded too.
 * `builtin` names what else git runs itself, for a caller whose own rows
 * sit off this table (the harness guard's `config`, #506): no alias stands
 * in for one, an inline `-c alias.config=status` included.
 *
 * #643 -- `steps` on the result holds each name an alias stood in for, in
 * the order git met them, as { sub, args }: the name and the words after it
 * at that point of the walk. git looks for a program of its own and then one
 * on PATH under each of those names before it reads the alias, so a caller
 * that knows the PATH judges every step, not the last name alone.
 */
export function resolveAlias(inv, lookup = () => undefined, builtin = () => false) {
  const seen = new Set();
  while (inv.sub && !TABLED.has(inv.sub) && !builtin(inv.sub) && !seen.has(inv.sub)) {
    seen.add(inv.sub);
    // #618 -- a saved alias is asked for under both of its spellings: `alias.<name>`, then `alias.<name>.command`
    const value = inlineAlias(inv, inv.sub) ?? lookup(inv.sub) ?? lookup(`${inv.sub}.command`);
    if (typeof value !== "string" || value === "") return inv;
    inv.alias ??= inv.sub;
    (inv.steps ??= []).push({ sub: inv.sub, args: inv.args });
    if (value.startsWith("!")) {
      inv.sub = SHELL_ALIAS;
      inv.shell = value.slice(1);
      return inv;
    }
    const tail = inv.paths.length ? ["--", ...inv.paths] : [];
    const next = parseInvocation(["git", ...aliasWords(value), ...inv.args, ...tail], { aliases: false, env: inv.readEnv });
    Object.assign(inv, {
      dirs: [...inv.dirs, ...next.dirs],
      configs: [...inv.configs, ...next.configs],
      configEnvs: [...inv.configEnvs, ...next.configEnvs],
      unread: [...inv.unread, ...next.unread],
      opts: { ...inv.opts, ...next.opts },
      sub: next.sub, args: next.args, paths: next.paths,
    });
  }
  return inv;
}

/**
 * True for a value the shell would still work out (#467): a `$` or a
 * backtick anywhere in it. Quotes are gone by the time a prefix assignment
 * reaches here, so `HR="$X"` and `HR='$X'` both read as `$X` -- the literal
 * is refused along with the expansion, which nobody types as an alias.
 */
const expands = (value) => /[$`]/.test(value);

/**
 * The config a command's own prefix defines through the environment (#467),
 * as { configs, unread }: GIT_CONFIG_COUNT with its GIT_CONFIG_KEY_n and
 * GIT_CONFIG_VALUE_n entries as `key=value` strings, in order, and a
 * GIT_CONFIG_PARAMETERS set by hand (git's own carrier for -c values,
 * sq-quoted) as unread -- key `*`, every setting at once. `env(name)` gives
 * a variable's value, or undefined when the guard can't read it. A count
 * that isn't a plain number, or past ENV_CONFIG_MAX, a key or value the
 * lookup can't give, or one the shell would expand: unread, named by the
 * variable. git reads these entries before the -c ones (measured, git
 * 2.56, 2026-11-04), so the caller puts them first.
 */
export const ENV_CONFIG_MAX = 64;
export function envConfig(env) {
  const configs = [];
  const unread = [];
  if (env("GIT_CONFIG_PARAMETERS") !== undefined) unread.push({ key: "*", from: "GIT_CONFIG_PARAMETERS" });
  const count = env("GIT_CONFIG_COUNT");
  if (count === undefined) return { configs, unread };
  if (!/^\d+$/.test(count) || Number(count) > ENV_CONFIG_MAX) {
    unread.push({ key: "*", from: "GIT_CONFIG_COUNT" });
    return { configs, unread };
  }
  for (let n = 0; n < Number(count); n++) {
    const key = env(`GIT_CONFIG_KEY_${n}`);
    const value = env(`GIT_CONFIG_VALUE_${n}`);
    if (key === undefined || expands(key)) unread.push({ key: "*", from: `GIT_CONFIG_KEY_${n}` });
    else if (value === undefined || expands(value)) unread.push({ key, from: `GIT_CONFIG_VALUE_${n}` });
    else configs.push(`${key}=${value}`);
  }
  return { configs, unread };
}

/**
 * The long options in `names` that a typed `--name` stands for, the way
 * git's option parser reads it (#296): an exact spelling is that option,
 * and any shorter start of one is it too -- `--har` is `--hard`,
 * `--force-w` is `--force-with-lease`. A start that fits several counts as
 * all of them (git refuses an ambiguous one anyway); `--no-x` fits none.
 */
export function longNames(typed, names) {
  return names.includes(typed) ? [typed] : names.filter((n) => n.startsWith(typed));
}

/**
 * A git subcommand's args split into the flags it sets and its bare words,
 * skipping the values valued flags swallow: `-b name`, `--source x`, and a
 * short cluster's tail after a valued letter (`-sHEAD`). `--x=v` keeps `--x`.
 * A typed long option counts as each of `longs` it spells or shortens
 * (#296), and takes the next word when one of them is `valued`; `alias`
 * files a short letter under its long name (`f` is `--force`). `flags` is
 * every flag ever set, for the ones that refuse; `on` is each one's state
 * after any `--no-` negation, for the ones that make a command safe --
 * `git clean -n --no-dry-run` deletes. `typed` is the word that first set
 * each flag, cut at any `=` (#359): what a refusal names. `values` is what
 * a long option was last given -- after its `=`, or the word it took --
 * for the rows that read one (`gc --prune=now`, #288). `own` is every word
 * read as itself, a flag or a bare word, and no flag's value (#494): a word
 * the shell works out can be a flag only where it isn't swallowed, so a value
 * after `=` or after a valued letter is left out with the rest.
 */
export function readArgs(args, { short = "", longs = [], valued = [], alias = {} } = {}) {
  const flags = new Set();
  const on = new Map();
  const typed = new Map();
  const values = new Map();
  const words = [];
  const own = [];
  const set = (n, word) => {
    flags.add(n);
    on.set(n, true);
    if (!typed.has(n)) typed.set(n, word);
  };
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    // git stops reading options at a bare `--` or at `--end-of-options` (git
    // 2.24+); every word after it is an operand, not a flag (#666)
    if (a === "--" || a === "--end-of-options") {
      for (const w of args.slice(k + 1)) { words.push(w); own.push(w); }
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (eq < 0 || expands(name)) own.push(a);
      const hit = longNames(name, longs);
      for (const n of hit) set(n, name);
      if (eq >= 0) for (const n of hit) values.set(n, a.slice(eq + 1));
      if (eq < 0 && hit.some((n) => valued.includes(n))) {
        for (const n of hit) values.set(n, args[k + 1] ?? "");
        k++;
      }
      if (!hit.length && name.startsWith("--no-")) {
        for (const n of longNames(`--${name.slice(5)}`, longs)) on.set(n, false);
      }
      continue;
    }
    if (/^-[^-]/.test(a)) {
      // the letters before anything the shell works out are the ones typed
      const typedTo = a.search(/[$`]/) < 0 ? a.length : a.search(/[$`]/);
      if (![...a.slice(1, typedTo)].some((l) => short.includes(l))) own.push(a);
      for (let c = 1; c < a.length; c++) {
        set(alias[a[c]] ?? `-${a[c]}`, a);
        if (short.includes(a[c])) {
          if (c === a.length - 1) k++; // value is the next word
          break; // ...or the rest of this one
        }
      }
      continue;
    }
    words.push(a);
    own.push(a);
  }
  return { flags, on, typed, values, words, own };
}

/**
 * A pathspec's magic read off (#493), the way git's parser takes it: the
 * long form `:(top,glob)path`, or the short `:` with `/`, `!` or `^` and an
 * optional closing `:`. `path` is what's left, `exclude` and `literal` the two
 * magics that change what the path means. A word with no magic is all path.
 */
function readPathspec(word) {
  const long = /^:\(([^)]*)\)/.exec(word);
  if (long) {
    const magic = long[1].split(",");
    return { path: word.slice(long[0].length), exclude: magic.includes("exclude"), literal: magic.includes("literal") };
  }
  const short = /^:([/!^]*):?/.exec(word);
  if (short) return { path: word.slice(short[0].length), exclude: /[!^]/.test(short[1]), literal: false };
  return { path: word, exclude: false, literal: false };
}

/**
 * A path as its steps, the way git normalizes one (#493): `.` and empty steps
 * go, a `..` takes the step before it, so `src/..`, `./src/../` and `.//` are
 * no steps at all. A `..` left over leads, and climbs out of a nested folder.
 */
function pathSteps(path) {
  const steps = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && steps.length && steps.at(-1) !== "..") steps.pop();
    else steps.push(part);
  }
  return steps;
}

// A step with no literal character: stars, question marks and bracket groups only (#493).
const GLOB_ONLY = /^(?:\*|\?|\[[!^]?\]?(?:\[:\w+:\]|[^\]\\])*\])+$/;

// A path git leaves a trailing `/` on: `*/`, `*/.` and `*/x/..` list no file at all (measured, git 2.56, 2026-11-05).
const DIR_ONLY = /\/\.{0,2}$/;

/**
 * The folder a word names when it stands for everything in it (#288, #493),
 * magic and a trailing `/`, `/.` or glob-only step dropped and the rest
 * normalized: `/repo/`, `/repo/src/..`, `/repo/?*` and `:(glob)/repo/**` are all
 * `/repo`. A glob with a trailing `/` lists nothing, so it keeps its step.
 */
export function rootSpelling(word) {
  const { path } = readPathspec(word);
  const steps = pathSteps(path);
  if (!DIR_ONLY.test(path)) while (steps.length && GLOB_ONLY.test(steps.at(-1))) steps.pop();
  return `${path.startsWith("/") ? "/" : ""}${steps.join("/")}`;
}

/**
 * True for a pathspec that names the whole tree rather than a file in it, read
 * off the word alone (#493). It normalizes first, so `.`, `./`, `..`, `../..`,
 * `src/..`, `./src/../` and `.//` are the folder itself; then a path with no
 * literal character is everything: `*`, `**`, `?*`, `*?`, `[a-z]*`, `./*`,
 * `../?*`, `*`+`/`+`*` -- a pathspec `*` crosses `/`. Magic comes off first, so
 * the spellings git reads as everything (#464) are the same rule: a lone `:`,
 * `::`, `:/`, `:/:`, `:/.`, `:(top)`, any long form with no path after it
 * (`:(glob,top)`, `:(attr:!x)`), and `:(glob)**`, `:/?*`, `:(top)?*` (measured
 * against git 2.56: `git ls-files -- '?*'` lists every tracked file, and `*`+`/`
 * lists none, so it stays a path, as does `:(literal)*`, a file named `*`). With
 * `root`, the repository's own absolute path, that path too -- `/repo`,
 * `/repo/`, `/repo/.`, `/repo/*`, `/repo/?*` (#288, #493); only the repository
 * knows its root, so the guard's repoRoot probe supplies it per word. A single
 * path -- `src/a.ts`, `.gitignore`, `:/src`, `::src`, `*.ts`, `/repo/src` -- is
 * not, and nor are the exclude forms (`:!x`, `:(exclude)x`): paths, by decision
 * (phase 31, 2026-11-04). What a word with a literal character reaches only git
 * can say: pathspecAsks and the guard's reachesEveryFile probe. $PWD is the
 * folder the command stands in, so `$PWD`, `$PWD/` and `$PWD/*` read as `.`, `./`
 * and `./*` (#494). Asserted by runguard-effects.test.ts and
 * runguard-guards.test.ts (#464, #493, #494).
 */
export function wholeTree(typed, root) {
  const p = typed.replace(/^\$(?:PWD|\{PWD\})(?=\/|$)/, ".");
  if (p === "") return false;
  const { path, exclude, literal } = readPathspec(p);
  if (exclude) return false;
  if (!path.startsWith("/")) {
    const steps = pathSteps(path).filter((s) => s !== "..");
    if (!steps.length) return true;
    if (!literal && !DIR_ONLY.test(path) && steps.every((s) => GLOB_ONLY.test(s))) return true;
  }
  return root !== undefined && root !== null && rootSpelling(p) === rootSpelling(root);
}

/**
 * True for a pathspec only git can judge (#493): its path holds a glob or a
 * `..`, so it may reach every tracked file while the word still shows a literal
 * character (`*.*`, `[a-z]*.*`, `:!x*`, `lib/../*.ts`). A plain path never asks,
 * so `git rm -rf src` runs no git of its own, and nor does a word the shell
 * still has to work out.
 */
export function pathspecAsks(word) {
  if (/[$`]/.test(word)) return false;
  const { path } = readPathspec(word);
  return /[*?[]/.test(path) || /(?:^|\/)\.\.(?:\/|$)/.test(path);
}

/** True for a git config value that reads as true (`true`, `yes`, `on`, `1`, bare). */
export const truthy = (v) => !/^(false|no|off|0)$/i.test(String(v).trim());

/** A push's flags and bare words -- remote, then refspecs -- read once per invocation. */
export const pushArgs = (inv) => (inv.push ??= readArgs([...inv.args, ...inv.paths], PUSH_READ));

/**
 * The first word of a push the reader can't spell (#501): its remote, a
 * refspec, or a flag a value doesn't hide. Any of them could send it anywhere,
 * so it's the ship gate's to refuse as an unreadable push; undefined for none.
 * That includes a word holding a name the line never assigned (`inv.open`):
 * the session may hold any value for it, and with none the push is a bare push.
 */
export const pushWild = (inv) => pushArgs(inv).own.find((w) => inv.wild?.has(w) || inv.open?.has(w));

/**
 * A git command's words (from `git` on, wrappers already peeled) as an
 * invocation: the -C directories in order, the -c and --config-env values,
 * --git-dir / --work-tree / --bare / --exec-path=DIR as `opts`, the subcommand, its args (cut
 * at a bare `--` or at `--end-of-options`, whichever comes first), and the
 * operands past that marker, which are operands, not flags -- `git checkout
 * -- .` (#264), and `git clean -fdx --end-of-options -n` where git reads `-n`
 * as a pathspec, not a dry run (git 2.24+, #666; readArgs stops at the same
 * two markers). An inline `-c alias.<name>=<value>` naming
 * the subcommand is expanded in place (#430, resolveAlias), so `sub` is
 * what git runs and `alias` the name typed; `aliases: false` leaves it,
 * for the expansion's own re-parse. With `env`, a lookup from a variable's
 * name to its value (undefined: can't read), each --config-env is folded
 * into `configs` at its place in line order as `key=value` (#467) -- the
 * last on a key wins, as in git -- or into `unread` as { key, from } when
 * the variable can't be read or the shell would still expand it; the
 * lookup is kept as `readEnv` for the alias walk. Without `env` the
 * --config-env values stay unread to this module (`configEnvs` only).
 */
export function parseInvocation(words, { aliases = true, env } = {}) {
  let i = 1;
  const dirs = [];
  const configs = [];
  const configEnvs = [];
  const unread = [];
  const opts = {};
  while (i < words.length && words[i].startsWith("-")) {
    const w = words[i];
    if (w === "-C") dirs.push(words[i + 1] ?? "");
    if (w === "-c") configs.push(words[i + 1] ?? "");
    const spec = w === "--config-env" ? words[i + 1] ?? "" : w.startsWith("--config-env=") ? w.slice(13) : undefined;
    if (spec !== undefined) {
      configEnvs.push(spec);
      if (env) {
        // `key=VAR`: the setting, and the variable git reads it from
        const eq = spec.lastIndexOf("=");
        const key = eq < 0 ? spec : spec.slice(0, eq);
        const value = eq < 0 ? undefined : env(spec.slice(eq + 1));
        if (value === undefined || expands(value)) unread.push({ key, from: w === "--config-env" ? `--config-env ${spec}` : w });
        else configs.push(`${key}=${value}`);
      }
    }
    // --git-dir and --work-tree, either form; the last one wins, as in git
    const where = /^--(git-dir|work-tree)(?:=(.*))?$/.exec(w);
    if (where) opts[where[1] === "git-dir" ? "GIT_DIR" : "GIT_WORK_TREE"] = where[2] ?? words[i + 1] ?? "";
    if (w === "--bare") opts.bare = true;
    // --exec-path=DIR names the folder git runs its own programs from (#596); bare, it only prints that folder
    if (w.startsWith("--exec-path=")) opts.execPath = w.slice(12);
    i += GIT_VALUE_OPTS.has(w) ? 2 : 1;
  }
  const rest = words.slice(i + 1);
  // git ends options at a bare `--` or at `--end-of-options`, whichever comes
  // first (git 2.24+); the words past it are operands, not flags (#666)
  const dashes = rest.findIndex((w) => w === "--" || w === "--end-of-options");
  const inv = {
    dirs, configs, configEnvs, unread, opts,
    sub: words[i] ?? "",
    args: dashes < 0 ? rest : rest.slice(0, dashes),
    paths: dashes < 0 ? [] : rest.slice(dashes + 1),
  };
  if (env) inv.readEnv = env;
  return aliases ? resolveAlias(inv) : inv;
}

/**
 * The word in `inv` that makes `row` match, or null when it doesn't. The
 * one place the table's `when` kinds are read.
 */
function rowCause(row, inv, probe) {
  // a row with no `sub` applies to every subcommand (#467: the include and unread rows)
  if (row.sub !== undefined && row.sub !== inv.sub) return null;
  // the action word: the first arg, or "" when there is none or it is an
  // option -- git's default action, as in a bare `git stash` (#435)
  const first = inv.args[0] === undefined || inv.args[0].startsWith("-") ? "" : inv.args[0];
  // a word the guard can't spell in the action's place could be any action (#494)
  if (row.action !== undefined && inv.wild?.has(inv.args[0])) return inv.args[0];
  if (row.action !== undefined && ![].concat(row.action).includes(first)) return null;
  const args = row.action !== undefined && first !== "" ? inv.args.slice(1) : inv.args;
  // past a bare `--` a push's words are still refspecs, not paths; read once per row
  let read;
  const parsed = () => (read ??= inv.sub === "push" ? pushArgs(inv) : readArgs(args, READS[inv.sub]));
  // the write stays off the work tree, whatever the row's `when` (#434,
  // #468): `restore --staged` (unless --worktree is on too), `rm --cached`,
  // `apply --cached`, a dry run, `checkout-index --temp`; a --no- takes any
  // of them back
  if (row.sparesTree) {
    const { flags, on } = parsed();
    if (row.sparesTree.some((n) => on.get(n) === true) && !flags.has("--worktree")) return null;
  }
  // a word the guard can't spell could be the word this row reads (#494): a
  // flag or a bare word, or, for a row that wants a path, one past a `--`
  const wildCause = (paths = []) => {
    if (!inv.wild?.size || inv.sub === "push") return null;
    if (READS[inv.sub]?.sparesWild?.some((n) => parsed().on.get(n) === true)) return null;
    return [...parsed().own, ...paths].find((w) => inv.wild.has(w)) ?? null;
  };
  switch (row.when) {
    case "always":
      // the action word it matched, or the subcommand for a row without one or a bare stash
      return row.action === undefined ? inv.sub : first || inv.sub;
    case "flag": {
      const { flags, typed, values } = parsed();
      // a row with `value` wants the flag's value to match too (#288): `--prune=now`, not a bare `--prune`
      const hit = row.names.find((n) => flags.has(n) && (row.value === undefined || row.value.test(values.get(n) ?? "")));
      return hit === undefined ? wildCause() : typed.get(hit) ?? hit;
    }
    case "unlessOn": {
      // one name or a list (#468): `apply --check`, `--stat`, `--numstat`, `--summary` apply nothing
      const { on } = parsed();
      return [].concat(row.name).some((n) => on.get(n) === true) ? null : inv.sub;
    }
    case "wholeTree": {
      const { flags, typed, words } = parsed();
      // a row that also needs a flag names it: `-rf`, not `.` (#434)
      const need = row.needs?.find((n) => flags.has(n));
      if (row.needs && need === undefined) return wildCause();
      // the repository root as an absolute path is the whole tree too (#288):
      // the repoRoot probe answers per word, or no word is the root
      const root = typeof probe?.repoRoot === "function" ? probe.repoRoot : () => undefined;
      const specs = [...words, ...inv.paths];
      let tree = flags.has("--pathspec-from-file") ? typed.get("--pathspec-from-file")
        : specs.find((w) => wholeTree(w, root(w))) ?? null;
      // #493 -- the second leg: the words together, as git would read them,
      // asked of the repository when one holds a glob or a `..`. No probe, or
      // no answer from git, and the word's own spelling is what stands.
      if (tree === null && typeof probe?.reachesEveryFile === "function") {
        const asked = specs.find(pathspecAsks);
        if (asked !== undefined && probe.reachesEveryFile(specs.filter((w) => !/[$`]/.test(w)))) tree = asked;
      }
      if (tree === null) return wildCause(inv.paths);
      return need === undefined ? tree : typed.get(need) ?? need;
    }
    case "pushTo": {
      // what decides where it lands: the push-everything flags, then remote and refspecs
      const { flags, typed, words } = pushArgs(inv);
      const sweeps = PUSH_SWEEPS.filter((n) => flags.has(n)).map((n) => typed.get(n));
      return ["push", ...sweeps, ...words].join(" ");
    }
    case "plusRef":
      return pushArgs(inv).words.find((w) => w.startsWith("+")) ?? null;
    case "pushSetting": {
      // git follows the setting for a bare push and maps a branch typed on its
      // own through it, the + included; a typed `a:b`, HEAD and @ are their own,
      // and --all and --delete never read it (measured, git 2.56, 2026-11-05)
      const { flags, values, words } = pushArgs(inv);
      if (flags.has("--all") || flags.has("--branches") || flags.has("--delete")) return null;
      const typed = words.slice(1);
      if (typed.length && typed.every((w) => w.includes(":") || w === "HEAD" || w === "@")) return null;
      // the remote it names, or with none typed any remote's: only the repository can say which
      const remote = words[0] ?? values.get("--repo");
      const hit = (inv.configs ?? []).find((c) => {
        const m = /^remote\.(.+)\.push=\+/i.exec(c);
        return m && (remote === undefined || m[1] === remote);
      });
      if (hit !== undefined) return `-c ${hit.slice(0, hit.indexOf("="))}`;
      return typeof probe?.forcePushConfigured === "function" && probe.forcePushConfigured(inv) ? "remote.<name>.push" : null;
    }
    case "config": {
      const hit = (inv.configs ?? []).find((c) => { const m = row.key.exec(c); return m && truthy(m[2] ?? "true"); });
      return hit === undefined ? null : `-c ${hit.split("=")[0]}`;
    }
    case "unread": {
      // a setting the guard couldn't read (#467): the row's keys, or `*` -- a channel whose keys it can't even list
      const hit = (inv.unread ?? []).find((u) => u.key === "*" || row.key.test(u.key));
      return hit === undefined ? null : hit.from;
    }
    case "probe":
      return typeof probe?.[row.name] === "function" && probe[row.name](inv) ? row.cause : null;
    case "wildSub":
      return inv.wild?.has(inv.sub) ? inv.sub : null;
  }
  return null;
}

/**
 * Every effect of a parsed git invocation, as [{ effect, flag, what, why }]
 * in table order -- `flag` the word that caused it. Empty means READ_ONLY.
 * `only` keeps one effect's rows; `first` stops at the first match, so a
 * probe the repository answers slowly runs only when nothing before it hit.
 * Rows that need the repository match only when `probe` says so.
 */
export function classify(inv, probe = {}, { only, first = false } = {}) {
  const out = [];
  for (const row of EFFECT_TABLE) {
    if (only !== undefined && row.effect !== only) continue;
    const flag = rowCause(row, inv, probe);
    if (flag === null || flag === undefined) continue;
    // the row a word could fire is named through the word (#494): it's the word that refuses
    const wild = row.when !== "wildSub" && inv.wild?.has(flag);
    out.push({ effect: row.effect, flag,
      what: wild ? `\`git ${inv.sub}\` with a word the guard can't spell (\`${flag}\`)` : row.what,
      why: wild ? `the shell works that word out as the line runs, so it may be what makes this ${row.what}: ${row.why} ${SPELL_IT}` : row.why });
    if (first) break;
  }
  return out;
}

/** The set of effect names a parsed invocation carries -- [READ_ONLY] when it carries none. */
export function effectsOf(inv, probe = {}) {
  const found = new Set(classify(inv, probe).map((c) => c.effect));
  return found.size ? EFFECTS.filter((e) => found.has(e)) : [READ_ONLY];
}

/**
 * The line a refusal adds naming the effect it refuses and the flag that
 * caused it, plus any other effect the same invocation carries (#359): a
 * hard reset of the owner's checkout both discards work and touches it.
 * A command that got there through an alias names the alias too (#430):
 * the flag is a word the reader never typed.
 */
export function effectLine(inv, cause) {
  const others = effectsOf(inv).filter((e) => e !== cause.effect && e !== READ_ONLY);
  const via = inv.alias === undefined ? "" : `, via alias \`${inv.alias}\``;
  return `  effect: ${cause.effect}, from \`${cause.flag}\`${via}` + (others.length ? `; also ${others.join(", ")}.` : ".");
}

// The command lines a git line carries (#586)

/**
 * The options whose value git runs as a command (#586), one row each: the
 * subcommands that take it, its long spellings (read shortened, as git's
 * parser allows), its short letter, the subcommand's other short letters
 * that take a value (so a letter standing in one's value is never read as
 * this one), and `joined` for a value that only ever rides on the option
 * itself. The far end's program counts: for a remote that is a local path,
 * git runs it here. The next such option is a row.
 */
export const COMMAND_OPTS = Object.freeze([
  { subs: ["rebase"], longs: ["--exec"], letter: "x", valued: "sX" },
  { subs: ["difftool"], longs: ["--extcmd"], letter: "x", valued: "t" },
  { subs: ["filter-branch"], longs: ["--setup", "--env-filter", "--tree-filter", "--index-filter", "--parent-filter",
    "--msg-filter", "--commit-filter", "--tag-name-filter"] },
  { subs: ["grep"], longs: ["--open-files-in-pager"], letter: "O", valued: "eEfABCm", joined: true },
  { subs: ["clone", "fetch", "pull", "ls-remote", "fetch-pack"], longs: ["--upload-pack"] },
  { subs: ["clone", "ls-remote"], letter: "u", valued: "obcj" },
  { subs: ["ls-remote", "fetch-pack", "push", "send-pack", "archive"], longs: ["--exec"] },
  { subs: ["push", "send-pack"], longs: ["--receive-pack"] },
  { subs: ["send-email"], longs: ["--sendmail-cmd", "--smtp-server", "--to-cmd", "--cc-cmd", "--header-cmd"] },
]);

/**
 * The verbs after which a subcommand's remaining words are a command git
 * runs (#586): `bisect run CMD ARG...`, `submodule foreach [--recursive] CMD
 * ARG...`. `top` is the variable git sets to the top of the working tree in
 * that command's environment.
 */
export const COMMAND_VERBS = Object.freeze([
  { sub: "bisect", verb: "run" },
  { sub: "submodule", verb: "foreach", top: "toplevel" },
]);

/**
 * The config keys whose value git runs as a command (#586), matched against
 * the key in lower case: the editors and pagers, the external diff and the
 * per-driver and per-tool commands, the filters, the programs git reaches a
 * remote, a credential or a signature through, the hooks of its own
 * transfer, and the command of a hook its config defines (#617:
 * `hook.<name>.command`, read here when it is given for one command; saving
 * it is the harness guard's to refuse). The list is checked against git's
 * own: harnessguard-configkeys.test.ts walks `git help --config` and fails
 * on a key shaped like a command that no table holds. A value may be a
 * plain word (`true`, `store`, `vimdiff`): read as a command line it writes
 * nothing, and passes.
 *
 * Added by that walk (#618), each beside its family so a row stays one
 * family: gpg.ssh.defaultKeyCommand, which git runs word by word with no
 * shell when a commit is signed -- read as a line all the same, since the
 * words a shell would split it into are the words git hands the program;
 * gc.recentObjectsHook, run through a shell by gc --prune=now, prune and
 * repack --cruft; tar.<format>.command, which `git help --config` does not
 * list, run through a shell by archive; imap.tunnel, by imap-send (all
 * measured 2026-11-17, git 2.56.1); and instaweb.httpd, a claim from
 * git-instaweb's documentation, dated 2026-11-17, not exercised.
 *
 * send-email's keys under an identity (#636): `sendemail.<identity>.<key>`
 * is read over the plain key when an identity is chosen, by --identity or a
 * saved sendemail.identity, so each of its five command keys matches with a
 * subsection in the middle. A claim from git-send-email's source and from
 * `git help --config`, which prints `sendemail.<identity>.<config>`, dated
 * 2026-11-18: send-email is a mail program and was not run. Its aliasesFile
 * (a file it reads), smtpServerOption (words handed to the mail program) and
 * envelopeSender (an address) carry no command and are off the list.
 * Asserted: harnessguard-configkeys.test.ts "(#636)".
 */
export const COMMAND_KEYS = Object.freeze([
  /^core\.(?:editor|pager|sshcommand|askpass|fsmonitor|gitproxy|alternaterefscommand)$/,
  /^sequence\.editor$/,
  /^pager\.[^.]+$/,
  /^diff\.external$/,
  /^diff\..+\.(?:textconv|command)$|^(?:hook|tar)\..+\.command$/,
  /^(?:difftool|mergetool|browser|man|guitool)\..+\.cmd$/,
  /^merge\..+\.driver$/,
  /^filter\..+\.(?:clean|smudge|process)$/,
  /^credential\.(?:.+\.)?helper$/,
  /^gpg\.(?:.+\.)?program$|^gpg\.ssh\.defaultkeycommand$/,
  /^uploadpack\.packobjectshook$|^gc\.recentobjectshook$/,
  /^remote\..+\.(?:uploadpack|receivepack)$/,
  /^submodule\..+\.update$/,
  /^interactive\.difffilter$/,
  /^sendemail\.(?:.+\.)?(?:sendmailcmd|smtpserver|tocmd|cccmd|headercmd)$|^imap\.tunnel$|^instaweb\.httpd$/,
  /^trailer\..+\.(?:command|cmd)$/,
]);

/**
 * The sections of git's own config (#635), in lower case: every section
 * `git help --config` documents (git 2.56.1, read 2026-11-18). A key in any
 * other section belongs to another tool -- git-lfs, git-flow, whatever
 * git-<tool> on PATH reads -- and that set is open: nobody can list the keys
 * such a tool runs. So the rule is the section's and not a key's: the value
 * of a key outside these sections is read as a command line wherever it is
 * set, as a COMMAND_KEYS key's is, and an ordinary value (`true`, a URL, a
 * number) read that way writes nothing and passes. A section git reads but
 * does not document (svn, a tool git ships as a script) is read the same,
 * which costs a reading and never a miss. Held to the installed git by
 * harnessguard-configkeys.test.ts "(#635)": a section a newer git documents
 * fails the test until it is added here.
 */
export const OWN_SECTIONS = Object.freeze(["add", "advice", "alias", "am", "apply", "attr", "author", "bitmappseudomerge",
  "blame", "branch", "browser", "bundle", "checkout", "clean", "clone", "color", "column", "commit", "commitgraph",
  "committer", "completion", "core", "credential", "credentialcache", "credentialstore", "diff", "difftool",
  "extensions", "fastimport", "feature", "fetch", "filter", "format", "fsck", "fsmonitor", "gc", "gitcvs", "gitweb",
  "gpg", "grep", "gui", "guitool", "help", "hook", "http", "i18n", "imap", "include", "includeif", "index", "init",
  "instaweb", "interactive", "log", "lsrefs", "mailinfo", "mailmap", "maintenance", "man", "merge", "mergetool",
  "notes", "pack", "pager", "pretty", "promisor", "protocol", "pull", "push", "rebase", "receive", "reftable",
  "remote", "remotes", "repack", "replay", "rerere", "revert", "safe", "sendemail", "sequence", "showbranch",
  "sideband", "sparse", "splitindex", "ssh", "stash", "status", "submodule", "tag", "tar", "trace2", "trailer",
  "transfer", "uploadarchive", "uploadpack", "uploadpackfilter", "url", "user", "versionsort", "web", "worktree"]);

/** True for a config key in a section that is not git's own (#635), in any letter case; a word with no section is no key. */
export function foreignKey(key) {
  const k = String(key);
  const dot = k.indexOf(".");
  return dot > 0 && !OWN_SECTIONS.includes(k.slice(0, dot).toLowerCase());
}

/** True for a config key whose value is read as a command line: one git runs (#586), or any key of another tool's section (#635). */
export const readAsCommand = (key) => runsCommand(key) || foreignKey(key);

/** True for a config key whose value git runs as a command (#586), in any letter case. */
export function runsCommand(key) {
  const k = String(key).toLowerCase();
  return COMMAND_KEYS.some((re) => re.test(k));
}

/**
 * The config keys whose value names a file or folder git writes (#618, found
 * by the walk of git's key list), matched in lower case. `as` is the
 * variable that carries the same setting (shell-words.mjs WRITTEN_VARS), so
 * a value that is a switch, a descriptor or a socket there is one here.
 * Measured 2026-11-17 with git 2.56.1, and by
 * harnessguard-configkeys.test.ts "measured" each run: git honours a trace2
 * target the global config names and ignores one given with -c or saved in
 * the repository (the system config is its documentation's claim, not
 * exercised), appending to the file it names or making a new file in the
 * folder; gc with gc.repackFilter writes `<value>-<hash>.pack`, .idx and
 * .rev beside the name gc.repackFilterTo gives, given with -c.
 */
export const WRITTEN_KEYS = Object.freeze([
  Object.freeze({ key: /^trace2\.normaltarget$/, as: "GIT_TRACE2" }),
  Object.freeze({ key: /^trace2\.perftarget$/, as: "GIT_TRACE2_PERF" }),
  Object.freeze({ key: /^trace2\.eventtarget$/, as: "GIT_TRACE2_EVENT" }),
  Object.freeze({ key: /^gc\.repackfilterto$/ }),
]);

/** The WRITTEN_KEYS row of a config key, in any letter case; undefined for a key that names no file git writes. */
export function writtenKey(key) {
  const k = String(key).toLowerCase();
  return WRITTEN_KEYS.find((row) => row.key.test(k));
}

/**
 * Every `key=value` an invocation's own config gives a WRITTEN_KEYS key
 * (#618), as { key, value, row }: -c, --config-env and GIT_CONFIG_COUNT
 * alike, since `configs` holds them all.
 */
export function writtenConfigs(inv) {
  const out = [];
  for (const c of inv.configs) {
    const eq = c.indexOf("=");
    const row = eq > 0 ? writtenKey(c.slice(0, eq)) : undefined;
    if (row) out.push({ key: c.slice(0, eq), value: c.slice(eq + 1), row });
  }
  return out;
}

// git's typo correction (#657)

/**
 * The key that makes git run its guess at a mistyped subcommand (#657), as
 * git reads it, and the values under which it runs nothing -- a claim about
 * git 2.56.1, measured 2026-11-25 with no terminal (asserted, value by value
 * against the installed git: harnessguard-autocorrect.test.ts "git's own word
 * for each value"): `never`, `show`, `0`, an empty value and a false boolean
 * (`false`, `no`, `off`, in any letter case). Every other value is read as
 * one that may run a guess: a number other than 0, negative ones included
 * (`1`, `-1`, `20`, `1k`), `immediate`, a true boolean and the bare key; and
 * `prompt`, which asks on a terminal, and a word git dies on (`Never`, `xyz`),
 * which run nothing as measured but are not this list's to vouch for. The
 * list is the short one on purpose: a value it has never seen refuses.
 */
export const AUTOCORRECT_KEY = "help.autocorrect";
export const AUTOCORRECT_OFF = Object.freeze(["never", "show", "0", ""]);

/** True for a value of help.autocorrect under which git may run its guess (#657): any value off AUTOCORRECT_OFF that is no false boolean. */
export function autocorrectRuns(value) {
  const v = String(value);
  return !(AUTOCORRECT_OFF.includes(v) || /^(?:false|no|off)$/i.test(v));
}

/**
 * What an invocation's own config says about typo correction (#657): "on",
 * "off", or undefined when none of it names the key. -c, --config-env and
 * GIT_CONFIG_COUNT alike, since `configs` holds them all in git's order; the
 * last one wins, as in git, a bare key is a true boolean, and the key is
 * matched in any letter case. A carried fact for both guards: the harness
 * guard refuses "on", and reads "off" as the line's own answer, ahead of
 * anything saved.
 */
export function inlineAutocorrect(inv) {
  let found;
  for (const c of inv.configs ?? []) {
    const eq = c.indexOf("=");
    if ((eq < 0 ? c : c.slice(0, eq)).toLowerCase() === AUTOCORRECT_KEY) found = eq < 0 ? "true" : c.slice(eq + 1);
  }
  return found === undefined ? undefined : autocorrectRuns(found) ? "on" : "off";
}

/**
 * The variables that say where git reads its config from (#657): a line that
 * sets one runs git under files the guard did not read, so a setting it read
 * as off says nothing about that command. HOME and XDG_CONFIG_HOME move the
 * user's file, the others name a file or switch one off (git's manual, the
 * environment section; a dated claim, 2026-11-25, git 2.56.1).
 */
export const CONFIG_SOURCE_VARS = Object.freeze(["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG"]);

/** Every value `args` give one COMMAND_OPTS row: `--long=V`, `--long V`, `-x V`, `-xV`, or ending a cluster (`-ix V`). */
function carriedValues(args, { longs = [], letter = "", valued = "", joined = false }) {
  const out = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (name.length < 3 || !longs.some((n) => n.startsWith(name))) continue;
      if (eq >= 0) out.push(a.slice(eq + 1));
      else if (!joined && k + 1 < args.length) out.push(args[++k]);
      continue;
    }
    if (!letter || !/^-[^-]/.test(a)) continue;
    for (let c = 1; c < a.length; c++) {
      const last = c === a.length - 1;
      if (a[c] === letter) {
        if (!last) out.push(a.slice(c + 1));
        else if (!joined && k + 1 < args.length) out.push(args[++k]);
        break;
      }
      if (valued.includes(a[c])) {
        if (last) k++; // its value is the next word
        break;
      }
    }
  }
  return out;
}

// `git config`'s value-taking options (so the key is found past them), the
// words that only read, the ones that take a key away or rename a section, and
// the 2.46+ subcommand that saves a value (#629). Kept beside the harness
// guard's GIT_CONFIG tables, which read the same forms.
const CONFIG_VALUE_OPTS = ["--file", "--blob", "--type", "--default", "--get-color", "--comment", "--value", "--url"];
const CONFIG_READS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color",
  "--get-colorbool", "-l", "--list", "-e", "--edit", "get", "list", "edit"]);
const CONFIG_UNSET_SECTION = new Set(["--unset", "--unset-all", "unset", "--remove-section", "--rename-section",
  "remove-section", "rename-section"]);

/**
 * The command a `git config` call saves under a program-naming key (#629), or
 * undefined. The run guard reads a saved COMMAND_KEYS (or foreign-section)
 * value the way it reads an inline `-c core.pager=...`, since a value that
 * destroys work fires at the next ordinary git command, not at the `git config`
 * that saved it. git stops reading options at the key and takes the next word
 * as the value whatever it begins with (#658, measured git 2.56.1); a read, an
 * unset or a section rename carries no command to run.
 */
export function savedConfigCommand(inv) {
  if (inv.sub !== "config") return undefined;
  const words = inv.paths.length ? [...inv.args, ...inv.paths] : [...inv.args];
  // #683 -- git takes a 2.46 subcommand (`set`) only as the FIRST word; an
  // option before it stays in the legacy syntax (`git config --file F set …`
  // is "no action specified", measured git 2.56.1). `set` then reads its own
  // options before the key, so skip options past it too. A read or take-away
  // option seen first carries no command.
  let key, value;
  if (words[0] === "set") {
    const j = skipConfigOpts(words, 1);
    if (j < 0) return undefined;
    [key, value] = [words[j], words[j + 1]];
  } else {
    const i = skipConfigOpts(words, 0);
    if (i < 0 || CONFIG_READS.has(words[i]) || CONFIG_UNSET_SECTION.has(words[i])) return undefined;
    [key, value] = [words[i], words[i + 1]];
  }
  if (key === undefined || value === undefined || !readAsCommand(key)) return undefined;
  return value.replace(/^!/, "");
}

/**
 * The index of the first operand at or after `from`, skipping git config
 * options (#683). git stops reading options at the first non-option
 * (parse-options STOP_AT_NON_OPTION) and reads a value-taking option by its
 * unique-prefix abbreviation (`--com` is `--comment`, `--fil` is `--file`,
 * `--val` is `--value`: measured, git 2.56.1), consuming the next word as its
 * value. A read or a take-away option seen here means the call saves no
 * command, and -1 says so.
 */
function skipConfigOpts(words, from) {
  let i = from;
  for (; i < words.length; i++) {
    const a = words[i];
    if (a === "--" || a === "--end-of-options") return i + 1;
    if (!a.startsWith("-") || a.length <= 1) break;
    if (a.startsWith("--")) {
      const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      if (CONFIG_READS.has(name) || CONFIG_UNSET_SECTION.has(name)) return -1;
      if (!a.includes("=") && longNames(name, CONFIG_VALUE_OPTS).length) i++; // consumes its value
    } else if (a === "-f") i++;
  }
  return i;
}

/**
 * Every command line one invocation carries (#586), each { line } for a
 * value git hands a shell, or { words, top } for a command given word by
 * word -- the reader joins those, since one word alone is a shell line to
 * `submodule foreach`. Read off COMMAND_OPTS, COMMAND_VERBS and
 * COMMAND_KEYS: an option's value on the subcommand git runs, the words
 * after `bisect run` or `submodule foreach`, the value of a program-naming
 * key in `configs` (so -c, --config-env and GIT_CONFIG_COUNT alike, a `!` in
 * front taken off) and of any key in a section that is not git's own (#635),
 * and the command an `ext::` remote names. A value is
 * handed back whatever it holds: the reader judges it, and `true` or `npm
 * test` is judged harmless.
 */
export function carriedCommands(inv) {
  const out = [];
  for (const row of COMMAND_OPTS) {
    if (row.subs.includes(inv.sub)) for (const line of carriedValues(inv.args, row)) out.push({ line });
  }
  const all = inv.paths.length ? [...inv.args, "--", ...inv.paths] : inv.args;
  for (const row of COMMAND_VERBS) {
    if (row.sub !== inv.sub) continue;
    const at = all.findIndex((w) => !w.startsWith("-"));
    if (at < 0 || all[at] !== row.verb) continue;
    const words = all.slice(at + 1);
    while (words.length && words[0].startsWith("-")) words.shift();
    if (words.length) out.push({ words, top: row.top });
  }
  for (const c of inv.configs) {
    const eq = c.indexOf("=");
    if (eq > 0 && readAsCommand(c.slice(0, eq))) out.push({ line: c.slice(eq + 1).replace(/^!/, "") });
  }
  // #629 -- a command key's value saved with `git config` is read like an inline one
  const saved = savedConfigCommand(inv);
  if (saved !== undefined) out.push({ line: saved });
  // #632, #633 -- the command an ext:: address names, wherever the invocation
  // spells one: as the transport splits it, and as typed, the reading before #632
  const lines = new Set();
  for (const text of remoteAddresses(inv).ext) {
    for (const line of extLines(text)) lines.add(line);
    lines.add(text);
  }
  for (const line of lines) out.push({ line });
  return out.filter((c) => (c.line === undefined ? true : c.line.trim() !== ""));
}

// Remote addresses that run a program (#632, #633)

/**
 * The remote helpers git ships (#632): an address `<helper>::<rest>` runs
 * `git remote-<helper>`, and for any other name that is a program called
 * git-remote-<helper> found on PATH, with no switch to turn on (measured,
 * git 2.56.1, 2026-11-18). Of git's own, only ext runs a command the address
 * names; fd reads descriptors the caller opened (a claim from git-remote-fd's
 * manual, same date). Held to the installed git by
 * harnessguard-remotes.test.ts "git's own remote helpers", which lists the
 * git-remote-* programs in git's own folder and fails on an empty listing.
 */
export const OWN_HELPERS = Object.freeze(["ext", "fd", "ftp", "ftps", "http", "https"]);

/** The services git asks an ext command for: a fetch, a push, an `archive --remote`. `%s` and `%S` spell the one in hand. */
export const EXT_SERVICES = Object.freeze(["git-upload-pack", "git-receive-pack", "git-upload-archive"]);

/**
 * The words git's ext transport hands the program an address names (#632),
 * read by its own rules (git-remote-ext's manual and builtin/remote-ext.c;
 * measured against git 2.56.1 by harnessguard-remotes.test.ts "measured: the
 * installed git hands a program exactly the words extArgv reads"): `text` is
 * what follows `ext::`; one unescaped space ends a word, so two in a row
 * make an empty one, and a tab is a character like any other; `% ` is a
 * space inside a word, `%%` a percent sign, `%s` the service's short name
 * and `%S` its long one; a word that starts `%G` or `%V` goes to the far
 * end, never to the program. No shell reads any of it: a quote and a `$`
 * are characters of the word, and `sh -c` then gets its script as one word.
 * Null when git stops before it runs anything: any other placeholder, a
 * `%G` or `%V` past the start of a word, a `%` ending the address.
 */
export function extArgv(text, service = EXT_SERVICES[0]) {
  const short = service.replace(/^git-/, "");
  const argv = [];
  let i = 0;
  while (i < text.length) {
    let word = "";
    let special = false;
    let escape = false;
    let k = i;
    for (; k < text.length && (escape || text[k] !== " "); k++) {
      const c = text[k];
      if (!escape) {
        if (c === "%") escape = true;
        else word += c;
        continue;
      }
      if (c === " " || c === "%") word += c;
      else if (c === "s") word += short;
      else if (c === "S") word += service;
      else if ((c === "G" || c === "V") && k === i + 1) special = true;
      else return null;
      escape = false;
    }
    if (escape) return null;
    if (!special) argv.push(word);
    i = text[k] === " " ? k + 1 : k;
  }
  return argv;
}

/** One word as a shell line spells it so that it stays that word: single-quoted, whatever it holds. */
const quoted = (word) => `'${String(word).replace(/'/g, "'\\''")}'`;

/**
 * An ext address as the command lines it runs (#632), one per reading of the
 * service it may be asked for: the words extArgv gives, each quoted so the
 * reader of the line gets exactly them -- a program and its arguments, and
 * for `sh -c` a script it reads as a line of its own. None for an address
 * git refuses, or one that names no program.
 */
export function extLines(text) {
  const lines = new Set();
  for (const service of EXT_SERVICES) {
    const argv = extArgv(text, service);
    if (argv && argv.length && argv[0] !== "") lines.add(argv.map(quoted).join(" "));
  }
  return [...lines];
}

/** The helper an address names, `<helper>::`, as git's transport finds it; undefined for an address with none. */
export function addressHelper(word) {
  const m = /^([A-Za-z0-9+.-]+)::/.exec(String(word));
  return m ? m[1] : undefined;
}

/** True for a helper that runs a program the address or PATH names: ext in any letter case, and any git does not ship. */
export const helperRuns = (helper) => helper.toLowerCase() === "ext" || !OWN_HELPERS.includes(helper);

/**
 * The address a `url.<base>` key rewrites onto (#633): its subsection, with
 * the variable name (insteadOf, pushInsteadOf) taken off when the key has
 * one, so a section named for a rename counts too. Undefined for any other
 * key. The base may be only the start of an address -- `url.ext::.insteadOf`
 * takes the command from the remote it rewrites (measured, git 2.56.1).
 */
export function urlBase(key) {
  const m = /^url\.([^]+)$/i.exec(String(key));
  return m ? m[1].replace(/\.(?:push)?insteadof$/i, "") : undefined;
}

// The keys whose value is a remote's address, or names the remote a command goes to.
const ADDRESS_KEYS = /^(?:remote\..+\.(?:push)?url|submodule\..+\.url|branch\..+\.(?:push)?remote|remote\.pushdefault)$/i;

// The subcommands whose bare words may be a remote's address.
const ADDRESS_SUBS = new Set(["fetch", "pull", "push", "clone", "ls-remote", "fetch-pack", "send-pack", "remote",
  "submodule", "archive", "bundle", "request-pull"]);

/**
 * Every remote address one invocation spells that may run a program (#632,
 * #633), wherever an address can come from:
 *   ext      the text after `ext::` (any letter case) of every word, of an
 *            option's `=value`, of every value its config gives (-c,
 *            --config-env, GIT_CONFIG_COUNT), and of every `url.<base>` key,
 *            typed as a word or given as config
 *   bases    each `url.<base>` key whose base names a helper that runs a
 *            program, as { key, helper, typed } -- `typed` for one that is a
 *            word of the line (`git config <key> ...`, a clone's -c), where
 *            only the caller knows whether the line saves or reads it
 *   helpers  each address on a road one travels -- a bare word or `=value`
 *            of fetch, pull, push, clone, ls-remote, remote, submodule,
 *            archive and kin, the value of an address key in its config, a
 *            bare word of `git config` beside one -- that names a helper git
 *            does not ship, as { word, helper }
 *   unread   an address key whose value the invocation could not read
 * A `::` anywhere else (`git grep std::string`, a commit message) is no
 * address. Pure: what a helper does is the caller's to judge.
 */
export function remoteAddresses(inv) {
  const out = { ext: [], bases: [], helpers: [], unread: [] };
  const ext = (text) => {
    if (/^ext::/i.test(text)) out.ext.push(text.slice(5));
  };
  const base = (key, typed) => {
    const b = urlBase(key);
    if (b === undefined) return;
    ext(b);
    const helper = addressHelper(b);
    if (helper !== undefined && helperRuns(helper)) out.bases.push({ key, helper, typed });
  };
  const road = (word) => {
    const helper = addressHelper(word);
    if (helper !== undefined && helper !== "ext" && helperRuns(helper)) out.helpers.push({ word, helper });
  };
  const words = [...inv.args, ...inv.paths];
  const keyed = inv.sub === "config" && words.some((w) => ADDRESS_KEYS.test(w));
  for (const w of words) {
    const eq = w.startsWith("-") ? w.indexOf("=") : -1;
    const value = eq > 0 ? w.slice(eq + 1) : w.startsWith("-") ? null : w;
    ext(w);
    if (eq > 0) ext(value);
    base(w, true);
    if (value !== null && (ADDRESS_SUBS.has(inv.sub) || keyed)) road(value);
  }
  for (const c of inv.configs) {
    const eq = c.indexOf("=");
    const key = eq < 0 ? c : c.slice(0, eq);
    base(key, false);
    if (eq < 0) continue;
    ext(c.slice(eq + 1));
    if (ADDRESS_KEYS.test(key)) road(c.slice(eq + 1));
  }
  for (const u of inv.unread ?? []) {
    base(u.key, false);
    if (ADDRESS_KEYS.test(u.key)) out.unread.push(u.from);
  }
  return out;
}

// Side doors to the push action (#483)

// Why a route that merges a pull request is a push.
const MERGES_PR = "it merges a pull request onto its base branch, as a push would.";

/**
 * The GraphQL mutations that merge a pull request or move a ref (a claim
 * about GitHub's schema, dated 2026-11-04): what a `gh api graphql` or a
 * curl to /graphql can do that a REST path above does. The last three joined
 * from the #525 sweep (dated 2026-11-06, the Not seen block below the table):
 * a merge queue merges, a branch update merges into a pull request's head, a
 * linked branch is a new ref.
 */
const REF_MUTATIONS = /\b(mergePullRequest|enablePullRequestAutoMerge|mergeBranch|createRef|updateRef|updateRefs|deleteRef|createCommitOnBranch|enqueuePullRequest|updatePullRequestBranch|createLinkedBranch)\b/;

/**
 * The GraphQL mutations that change the controls a push answers to (#505; a
 * claim about GitHub's schema, dated 2026-11-05): branch protection rules and
 * rulesets by name, and updateRepository only when the request names a default
 * branch, which that mutation may not even accept -- read on the cheaper side.
 */
const CONTROL_MUTATIONS = /\b(createBranchProtectionRule|updateBranchProtectionRule|deleteBranchProtectionRule|createRepositoryRuleset|updateRepositoryRuleset|deleteRepositoryRuleset|updateRepository(?=\b[\s\S]*\bdefaultBranch\b))\b/;

/**
 * updateRepository when the request names a name (#525; its input carries `name`,
 * a claim about GitHub's schema, read 2026-11-06). A request that only selects
 * `name` back reads as a rename too -- the cheaper side, as above.
 */
const RENAME_MUTATIONS = /\b(updateRepository(?=\b[\s\S]*\bname\b))\b/;

// A repository's own REST path, by name or by id, and the scopes that hold a ruleset (#505).
const REPO_PATH = "/(?:repos/[^/]+/[^/]+|repositories/\\d+)";
const RULESET_SCOPE = `(?:${REPO_PATH}|/orgs/[^/]+|/enterprises/[^/]+)`;

// Why a write to the control itself refuses (#505), and why the default branch does.
const REMOVES_COVER = "branch protection and rulesets are what stand behind the routes this guard can't read (its Not seen " +
  "block), so one write here takes that cover from all of them at once.";
const MOVES_DEFAULT = "it moves the repository's default branch: which branch is protected, and which one the ship gate reads.";

// Why the #525 rows refuse. What each does at the service is a claim about GitHub, read 2026-11-06.
const MOVES_REPO = "it moves the repository and every ref in it to another owner, out from under every clone's remote.";
const RENAMES_REPO = "it moves the repository to a new name, out from under every clone's remote.";
const UPDATES_PR = "it merges the base branch into a pull request's branch on the remote, and only the API knows which branch that is.";

/**
 * The side-door table (#483): the routes to "move a shared ref" that never
 * run git, each the effect MOVES_SHARED_REF. Two kinds of row:
 *   a gh command  `sub` and `action` (`gh pr merge`, `gh release create`,
 *                 `gh repo delete`); `branchOpt` names the option that
 *                 says which branch (a release's --target), `deletes` what
 *                 the command deletes outright, `dest` that it only reaches
 *                 the remote when a word names a repository (`gh repo sync`
 *                 with none syncs this clone, #525)
 *   an API path   `path`, a regexp on the endpoint's path, reached by `gh
 *                 api`, curl or wget with a write method (API_PROGRAMS);
 *                 `ref` is the capture group naming the ref, `field` the
 *                 request field naming the branch instead (a merge's
 *                 `base`, a release's `target_commitish`, a created ref's
 *                 `ref`), `mutation` the GraphQL names a body must carry,
 *                 `bodyField` the request field a body must carry (a repo
 *                 PATCH's `default_branch`), `methods` the only ones it means
 * On either kind, `opt` is the option a gh row wants (#505), `control` names
 * the service-side control a write changes, which refuses in every session
 * under the ship gate's escape, whatever the stamp says, asserted by
 * runguard-effects.test.ts and runguard-sidedoors.test.ts (#505).
 * A row that names no branch leaves `branch` undefined: the guard takes
 * the target as the default branch, fail closed on the cheaper read
 * (decided phase 31, 2026-11-04) -- a PR's base is only known to the API.
 * Reads (`gh pr view`, a GET, curl with no method or data), `gh pr
 * create`, `gh pr comment` and a write to any other path have no row.
 * Asserted by runguard-effects.test.ts (one test per row),
 * runguard-guards.test.ts (#483) and runguard-sidedoors.test.ts (#484).
 *
 * Not seen, dated 2026-11-06 (#525), read 2026-11-06 from GitHub's published REST
 * description (info.version 1.1.4: 602 write operations, 264 on a repository's
 * path) and GraphQL schema (246 mutations, last modified 2026-10-30), a claim
 * about a third party that can expire. The sweep's writes that move no existing
 * ref, or none this guard can read, carry no row, each pinned by
 * runguard-effects.test.ts:
 *   a new repository  `POST /forks`, `POST /generate`, `POST /user/repos`,
 *                     `POST /orgs/{org}/repos`, createRepository, cloneTemplateRepository
 *   objects no ref    `POST /git/commits`, `POST /git/tags`, and the blob and tree
 *   names yet         writes beside them
 *   code that runs    `POST /dispatches`, `POST /actions/workflows/{id}/dispatches`:
 *   elsewhere         a workflow may push with its own token, and branch protection
 *                     is what stands there
 *   push rights       `PUT /collaborators/{username}`, `POST /keys`: the push itself
 *                     still meets the gates, by whatever route it takes
 *   a freeze          `archived` on a repository PATCH, archiveRepository: no ref moves
 *   a site            `POST /pages/deployments`
 *   a proposal        `POST /pulls`, `PATCH /pulls/{n}` (a new base moves nothing until
 *                     the merge), `POST /stacks`, revertPullRequest (a new branch only)
 *   closed            `PUT /import`: the description says closed since 2024-04-12
 *   who a rule        `PATCH /properties/values`, setRepositoryCustomPropertyValues: a
 *   reaches           value may take a repository out of a ruleset that targets it,
 *                     unconfirmed, and #505's class rather than this sweep's
 * A transfer and a fork sync have no GraphQL mutation to name.
 */
export const SIDE_DOOR_TABLE = Object.freeze([
  { route: "gh pr merge", sub: "pr", action: "merge", what: "`gh pr merge`", why: MERGES_PR },
  { route: "gh release create", sub: "release", action: "create", branchOpt: "--target",
    what: "`gh release create`", why: "it creates a tag on the remote, a ref every clone fetches." },
  { route: "gh repo delete", sub: "repo", action: "delete", deletes: "the repository and every ref in it",
    what: "`gh repo delete`", why: "it deletes the repository and every ref in it." },
  // read first (#525): a file named like a route below is a file, and answers to the branch it names
  { route: "file contents write", path: new RegExp(`^${REPO_PATH}/contents(?:/.*)?$`, "i"), methods: ["PUT", "DELETE"], field: "branch",
    why: "it commits a file change onto a branch on the remote, as a push would." },
  { route: "pull request merge", path: /\/pulls\/\d+\/merge(?:-async)?\/?$/i, why: MERGES_PR },
  { route: "ref write", path: /\/git\/refs(?:\/(.+?))?\/?$/i, ref: 1, field: "ref",
    why: "it creates, moves or deletes a ref on the remote, as a push would." },
  { route: "branch merge", path: /\/merges\/?$/i, field: "base",
    why: "it merges one branch into another on the remote, as a push would." },
  { route: "release", path: /\/releases(?:\/\d+|\/tags\/[^/]+)?\/?$/i, field: "target_commitish",
    why: "it creates or changes a release, and the tag it stands on." },
  { route: "GraphQL mutation", path: /\/graphql\/?$/i, mutation: REF_MUTATIONS,
    why: "a GraphQL mutation can merge a pull request or move a ref, as a push would." },
  // #505 -- the controls a push answers to, and the two routes beside them that gh repo delete's own row misses
  { route: "gh repo edit", sub: "repo", action: "edit", opt: "--default-branch", control: "the repository's default branch",
    what: "`gh repo edit --default-branch`", why: MOVES_DEFAULT },
  { route: "branch protection write", path: new RegExp(`^${REPO_PATH}/branches/.+/protection(?:/.*)?$`, "i"),
    control: "branch protection", why: REMOVES_COVER },
  { route: "ruleset write", path: new RegExp(`^${RULESET_SCOPE}/rulesets(?:/.*)?$`, "i"), control: "a ruleset", why: REMOVES_COVER },
  { route: "repository delete", path: new RegExp(`^${REPO_PATH}$`, "i"), methods: ["DELETE"],
    deletes: "the repository and every ref in it", why: "it deletes the repository and every ref in it." },
  { route: "default branch write", path: new RegExp(`^${REPO_PATH}$`, "i"), bodyField: "default_branch",
    control: "the repository's default branch", why: MOVES_DEFAULT },
  { route: "branch rename", path: new RegExp(`^${REPO_PATH}/branches/(.+)/rename$`, "i"), ref: 1, deletes: "the default branch's name",
    why: "it renames a branch on the remote, and the default branch and its protection follow the new name." },
  { route: "GraphQL protection mutation", path: /\/graphql\/?$/i, mutation: CONTROL_MUTATIONS,
    control: "branch protection or a ruleset", why: REMOVES_COVER },
  // #525 -- the sweep's writes that move a ref or the repository, and the gh commands over the same calls
  { route: "gh repo sync --force", sub: "repo", action: "sync", opt: "--force", dest: true, branchOpt: "--branch", deletes: "the history the reset drops",
    what: "`gh repo sync --force`", why: "it hard-resets a branch on the remote to match its source." },
  { route: "gh repo sync", sub: "repo", action: "sync", dest: true, branchOpt: "--branch",
    what: "`gh repo sync`", why: "it moves a branch on the remote to match its source, as a push would." },
  { route: "gh repo rename", sub: "repo", action: "rename", control: "the repository's name",
    what: "`gh repo rename`", why: RENAMES_REPO },
  { route: "gh pr update-branch", sub: "pr", action: "update-branch", what: "`gh pr update-branch`", why: UPDATES_PR },
  { route: "gh release edit", sub: "release", action: "edit", opt: "--target", branchOpt: "--target",
    what: "`gh release edit --target`", why: "it changes the commit a release and its tag stand on." },
  { route: "gh release delete", sub: "release", action: "delete", opt: "--cleanup-tag",
    what: "`gh release delete --cleanup-tag`", why: "it deletes a tag on the remote, a ref every clone fetches." },
  { route: "fork sync", path: new RegExp(`^${REPO_PATH}/merge-upstream$`, "i"), field: "branch",
    why: "it moves a fork's branch on the remote to match its upstream, as a push would." },
  { route: "pull request branch update", path: new RegExp(`^${REPO_PATH}/pulls/\\d+/update-branch$`, "i"), why: UPDATES_PR },
  { route: "code scanning autofix commit", path: new RegExp(`^${REPO_PATH}/code-scanning/alerts/\\d+/autofix/commits$`, "i"), field: "target_ref",
    why: "it commits a fix onto a branch on the remote, as a push would." },
  { route: "repository transfer", path: new RegExp(`^${REPO_PATH}/transfer$`, "i"), control: "where the repository lives", why: MOVES_REPO },
  { route: "repository rename", path: new RegExp(`^${REPO_PATH}$`, "i"), bodyField: "name", control: "the repository's name", why: RENAMES_REPO },
  { route: "GraphQL repository rename", path: /\/graphql\/?$/i, mutation: RENAME_MUTATIONS, control: "the repository's name", why: RENAMES_REPO },
]);

/** The programs that reach the API-path rows, by the name a line spells. */
export const API_PROGRAMS = Object.freeze(["gh api", "curl", "wget"]);

// The gh subcommands the table knows: builtins in gh, never expanded as an
// alias -- gh refuses `gh alias set pr ...` itself, so a line that sets one
// can't unrefuse the merge.
const GH_TABLED = new Set(SIDE_DOOR_TABLE.map((r) => r.sub).filter((s) => s !== undefined).concat("api"));

// How each program's args are read (readOpts): the options that take a
// value, and the short letters that stand for them (pflag for gh, getopt
// for curl and wget). Only the options this table reads need listing; a
// value left unread is a bare word nothing here looks at.
const GH_SUB_READ = { valued: ["--repo", "--target", "--default-branch", "--branch", "--source"], alias: { R: "--repo", b: "--branch", s: "--source" } };
const GH_API_READ = {
  valued: ["--method", "--raw-field", "--field", "--header", "--jq", "--template", "--preview", "--hostname",
    "--input", "--cache"],
  alias: { X: "--method", f: "--raw-field", F: "--field", H: "--header", q: "--jq", t: "--template", p: "--preview" },
};
const CURL_READ = {
  valued: ["--request", "--data", "--data-ascii", "--data-binary", "--data-raw", "--data-urlencode", "--json",
    "--form", "--form-string", "--upload-file", "--header", "--url", "--user", "--user-agent", "--cookie",
    "--cookie-jar", "--continue-at", "--dump-header", "--referer", "--cert", "--config", "--max-time", "--output",
    "--ftp-port", "--quote", "--range", "--telnet-option", "--proxy-user", "--write-out", "--proxy",
    "--speed-time", "--speed-limit", "--time-cond", "--oauth2-bearer", "--url-query", "--variable", "--retry",
    "--connect-timeout", "--max-redirs", "--limit-rate", "--output-dir", "--key", "--cacert", "--resolve",
    "--interface"],
  alias: { A: "--user-agent", b: "--cookie", c: "--cookie-jar", C: "--continue-at", d: "--data", D: "--dump-header",
    e: "--referer", E: "--cert", F: "--form", H: "--header", K: "--config", m: "--max-time", o: "--output",
    P: "--ftp-port", Q: "--quote", r: "--range", t: "--telnet-option", T: "--upload-file", u: "--user",
    U: "--proxy-user", w: "--write-out", x: "--proxy", X: "--request", y: "--speed-time", Y: "--speed-limit",
    z: "--time-cond", G: "--get", I: "--head" },
};
const WGET_READ = {
  valued: ["--method", "--post-data", "--post-file", "--body-data", "--body-file", "--header", "--output-document",
    "--output-file", "--append-output", "--directory-prefix", "--user-agent", "--timeout", "--tries", "--user",
    "--password", "--http-user", "--http-password", "--referer", "--load-cookies", "--save-cookies"],
  alias: { O: "--output-document", o: "--output-file", a: "--append-output", P: "--directory-prefix",
    U: "--user-agent", T: "--timeout", t: "--tries" },
};

// The request bodies curl and wget send, by the option that carries them.
const CURL_BODIES = ["--data", "--data-ascii", "--data-binary", "--data-raw", "--data-urlencode", "--json", "--form",
  "--form-string"];
const WGET_BODIES = ["--post-data", "--post-file", "--body-data", "--body-file"];

// The methods that read; everything else writes.
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * A non-git program's args, read the way pflag and getopt read them
 * (#483): `--name=v` and `--name v` for a `valued` long name, `-x v` and
 * `-xv` for a short letter `alias` files under one, any other `-` word a
 * switch, and the bare words in order; past a bare `--` every word is
 * bare. `flags` is every name set; `values`, every value a name was
 * given, in order.
 */
export function readOpts(args, { valued = [], alias = {} } = {}) {
  const flags = new Set();
  const values = new Map();
  const words = [];
  const give = (n, v) => {
    flags.add(n);
    if (v !== undefined) values.set(n, [...(values.get(n) ?? []), v]);
  };
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "--") {
      words.push(...args.slice(k + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (eq >= 0) give(name, a.slice(eq + 1));
      else if (valued.includes(name)) give(name, args[++k] ?? "");
      else give(name);
      continue;
    }
    if (/^-[^-]/.test(a)) {
      for (let c = 1; c < a.length; c++) {
        const name = alias[a[c]] ?? `-${a[c]}`;
        if (valued.includes(name)) {
          give(name, a.slice(c + 1) || (args[++k] ?? ""));
          break;
        }
        give(name);
      }
      continue;
    }
    words.push(a);
  }
  return { flags, values, words };
}

/**
 * The path a word names at GitHub's API (#483), query and fragment
 * dropped, or null: for gh, its endpoint as typed (`repos/o/r/...`,
 * `/repos/...`) or any URL's path, an enterprise host's `/api/v3` prefix
 * cut off; for curl and wget (`url` true), only a URL at api.github.com,
 * or one whose path starts `/api/v3/` or is `/api/graphql` -- GitHub
 * Enterprise's REST and GraphQL roots (a dated claim, 2026-11-04) -- is
 * GitHub's. The host is parsed, as curl parses it (#504, measured against curl
 * 8.7, 2026-11-05; wget's word is read the same way, unmeasured): any number of
 * slashes after the scheme or none at all, a user up to the last `@`, a port, escapes, a
 * trailing dot and letter case all come off, so `x@api.github.com:443` is
 * GitHub and `api.github.com@evil.test` is not. Asserted by
 * runguard-effects.test.ts and runguard-sidedoors.test.ts (#504).
 */
export function apiPath(word, { url = false } = {}) {
  const text = String(word);
  const scheme = /^https?:\/+/i.exec(text);
  if (!url && !scheme) return /^[a-z]+:/i.test(text) ? null : requestPath(/^[^?#]*/.exec(text)[0]).replace(/^\/api\/v3(?=\/)/i, "");
  // no scheme: a word that can't start a host is a flag, a path or some other scheme
  if (!scheme && /^[-/]|^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return null;
  const [, authority, rest] = /^([^/?#]*)([^?#]*)/.exec(scheme ? text.slice(scheme[0].length) : text);
  const path = requestPath(rest);
  if (url && apiHost(authority) !== "api.github.com" && !/^\/api\/(?:v3\/|graphql$)/i.test(path)) return null;
  return path.replace(/^\/api\/v3(?=\/)/i, "");
}

/** A URL authority's host as it connects (#504): no user, no port, escapes undone, lower case, no trailing dot. */
function apiHost(authority) {
  let host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "");
  try {
    host = decodeURIComponent(host);
  } catch {
    // a stray %: the host as typed, which is nobody's API
  }
  return host.toLowerCase().replace(/\.$/, "");
}

/**
 * A URL path the way the request reaches the service (#504): an escaped
 * unreserved character undone (`merg%65`), dot steps walked, doubled and
 * trailing slashes gone, so a row's regexp reads one spelling. An escaped `/` is
 * no step of its own and stays as it is, for the ref rows to decode.
 */
function requestPath(path) {
  const plain = path.replace(/%([0-9a-f]{2})/gi, (hit, hex) => {
    const c = String.fromCharCode(parseInt(hex, 16));
    return /[A-Za-z0-9._~-]/.test(c) ? c : hit;
  });
  const steps = [];
  for (const part of plain.split("/")) {
    if (part === "..") steps.pop();
    else if (part !== "" && part !== ".") steps.push(part);
  }
  return `/${steps.join("/")}`;
}

/**
 * The `[name, words]` a `gh alias set NAME VALUE` on a line defines
 * (#483), the value split as gh splits it (aliasWords), or null: for any
 * other gh command, a missing value, or a `--shell` / `!` alias -- that
 * one runs a shell line, judged by the reader already (#315), never
 * expanded here. `args` are the words after `gh`.
 */
export function ghAliasSet(args) {
  if (args[0] !== "alias" || args[1] !== "set") return null;
  const bare = [];
  for (let i = 2; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      bare.push(...args.slice(i + 1));
      break;
    }
    if (a === "-s" || /^--shell(?:=true)?$/.test(a)) return null;
    if (!a.startsWith("-")) bare.push(a);
  }
  const [name, value] = bare;
  if (typeof name !== "string" || typeof value !== "string" || value.startsWith("!")) return null;
  const words = aliasWords(value);
  return words.length ? [name, words] : null;
}

/**
 * A request body's fields as [key, value] pairs (#483): a `k=v` word (gh's
 * -f / -F, curl's --data-urlencode, a form), a `k=v&k2=v2` string, or a
 * JSON object's top-level strings. A body the guard can't read -- `@file`,
 * `@-` for stdin -- is the pair ["@", word], for the rows that refuse it.
 */
function bodyFields(bodies) {
  const out = [];
  for (const b of bodies) {
    if (b.startsWith("@")) {
      out.push(["@", b]);
      continue;
    }
    if (/^\s*\{/.test(b)) {
      try {
        for (const [k, v] of Object.entries(JSON.parse(b))) out.push([k, typeof v === "string" ? v : JSON.stringify(v)]);
        continue;
      } catch {
        // not JSON after all: read as k=v below
      }
    }
    for (const part of b.split("&")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      const v = part.slice(eq + 1);
      out.push(v.startsWith("@") ? ["@", v] : [part.slice(0, eq), v]);
    }
  }
  return out;
}

/**
 * The branch a ref write names (#483): `heads/x` and `refs/heads/x` are
 * branch x, as git reads them; a tag or any other ref keeps its name,
 * which is never a default branch's.
 */
const refBranch = (ref) => ref.replace(/^refs\//, "").replace(/^heads\//, "");

/**
 * The API-path cause of one `program` (an API_PROGRAMS name) with `args`
 * after it, or null: the method, the endpoint and the body read by the
 * program's own options, then the path rows of SIDE_DOOR_TABLE. A write
 * is any method but GET, HEAD and OPTIONS; with no method typed, gh posts
 * when it has fields or an input (a claim about gh 2.x, 2026-11-04), curl
 * posts data and puts an upload, wget posts a body. A GraphQL request
 * whose body sits in a file or on stdin is refused unread, like an include
 * on a git line (#467).
 */
function apiSideDoor(program, args) {
  const spec = program === "gh api" ? GH_API_READ : program === "curl" ? CURL_READ : WGET_READ;
  const { flags, values, words } = readOpts(args, spec);
  const last = (n) => values.get(n)?.at(-1);
  const all = (names) => names.flatMap((n) => values.get(n) ?? []);
  let bodies;
  let method;
  if (program === "gh api") {
    bodies = all(["--raw-field", "--field"]);
    if (flags.has("--input")) bodies.push(`@${last("--input") ?? "-"}`);
    method = last("--method") ?? (bodies.length ? "POST" : "GET");
  } else if (program === "curl") {
    bodies = all(CURL_BODIES);
    const upload = flags.has("--upload-file");
    method = last("--request") ?? (flags.has("--head") ? "HEAD" : flags.has("--get") ? "GET"
      : upload ? "PUT" : bodies.length ? "POST" : "GET");
  } else {
    bodies = all(WGET_BODIES);
    for (const n of ["--post-file", "--body-file"]) for (const f of values.get(n) ?? []) bodies.push(`@${f}`);
    method = last("--method") ?? (bodies.length ? "POST" : "GET");
  }
  method = method.toUpperCase();
  if (READ_METHODS.has(method)) return null;
  // gh's one endpoint; for curl and wget any word at GitHub's API (fail closed on a stray one)
  const paths = program === "gh api" ? [words[0] === undefined ? null : apiPath(words[0])]
    : args.map((w) => apiPath(w, { url: true }));
  const fields = bodyFields(bodies);
  const field = (k) => fields.filter(([key]) => key === k).map(([, v]) => v).at(-1);
  for (const path of paths) {
    if (path === null) continue;
    for (const row of SIDE_DOOR_TABLE) {
      if (row.path === undefined) continue;
      const m = row.path.exec(path);
      if (!m) continue;
      if (row.methods && !row.methods.includes(method)) continue;
      const what = `a \`${program}\` ${row.route}`;
      if (row.mutation || row.bodyField) {
        // a body it can't read may be the one that does it (#505: so it refuses
        // in every session, or a clean stamp would pass a protection delete)
        const unread = field("@");
        if (unread !== undefined) {
          return { effect: MOVES_SHARED_REF, flag: unread, what: `${what} request from a file`,
            control: row.control ?? "whatever its body changes",
            why: "its body sits in a file or on stdin the guard can't read, and " + row.why.replace(/\.$/, "; it is refused as if it did.") };
        }
        if (row.bodyField) {
          if (field(row.bodyField) === undefined) continue;
          return { effect: MOVES_SHARED_REF, flag: `${method} ${path}`, what, why: row.why, control: row.control };
        }
        // the body as typed and as it decodes: JSON can spell a name in escapes
        const hit = [...bodies, ...fields.map(([, v]) => v)].map((b) => row.mutation.exec(b)).find(Boolean);
        if (!hit) continue;
        return { effect: MOVES_SHARED_REF, flag: hit[1], what, why: row.why, control: row.control };
      }
      let ref = row.ref === undefined ? undefined : m[row.ref];
      if (ref === undefined && row.field !== undefined) ref = field(row.field);
      let branch;
      try {
        branch = ref === undefined ? undefined : refBranch(decodeURIComponent(ref));
      } catch {
        branch = refBranch(ref);
      }
      const deletes = row.deletes ?? (method === "DELETE" && row.ref !== undefined && branch !== undefined ? "the default branch" : undefined);
      return { effect: MOVES_SHARED_REF, flag: `${method} ${path}`, what, why: row.why, branch, deletes, control: row.control };
    }
  }
  return null;
}

/**
 * What a non-git command does to a shared ref (#483): the cause -- {
 * effect: MOVES_SHARED_REF, flag, what, why, branch, deletes, alias } --
 * or null when `program` (the command's name, lower case) with `args` is
 * no route on SIDE_DOOR_TABLE. `branch` is the one the route names, or
 * undefined when only the API knows (a PR's base): the guard takes that
 * as the default branch. `deletes` names what a route deletes outright.
 * `aliases` is the Map of `gh alias set` names a line defined before this
 * command (ghAliasSet): `gh m 1` with m = `pr merge` is the merge, `alias`
 * the name typed; a name the table knows is gh's own and never expanded.
 * Pure: a route the line only spells is read from the words alone.
 */
export function sideDoor(program, args, aliases = new Map()) {
  if (program === "curl" || program === "wget") return apiSideDoor(program, args);
  if (program !== "gh") return null;
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i++; // gh has no option that takes a value here
  let sub = args[i];
  let rest = args.slice(i + 1);
  let alias;
  if (sub !== undefined && !GH_TABLED.has(sub) && aliases.has(sub)) {
    alias = sub;
    [sub, ...rest] = [...aliases.get(sub), ...rest];
  }
  if (sub === "api") {
    const cause = apiSideDoor("gh api", rest);
    return cause && alias !== undefined ? { ...cause, alias } : cause;
  }
  for (const row of SIDE_DOOR_TABLE) {
    if (row.sub === undefined || row.sub !== sub) continue;
    const { flags, values, words } = readOpts(rest, GH_SUB_READ);
    if (words[0] !== row.action) continue;
    if (row.opt !== undefined && !flags.has(row.opt)) continue;
    if (row.dest && words[1] === undefined) continue;
    const branch = row.branchOpt === undefined ? undefined : values.get(row.branchOpt)?.at(-1);
    return { effect: MOVES_SHARED_REF, flag: `gh ${sub} ${row.action}${row.opt === undefined ? "" : ` ${row.opt}`}`,
      what: row.what, why: row.why, branch, deletes: row.deletes, control: row.control, alias };
  }
  return null;
}

/**
 * The effect line a side-door refusal adds (#483): the one effect, the
 * route that caused it, and the gh alias typed when there was one. A write
 * to the control itself (#505) says so: no ref moves, but the rule on them does.
 */
export function sideEffectLine(cause) {
  const via = cause.alias === undefined ? "" : `, via gh alias \`${cause.alias}\``;
  const what = cause.control === undefined ? "the push action by another route" : "the control the push action answers to";
  return `  effect: ${cause.effect}, from \`${cause.flag}\`${via} -- ${what}.`;
}
