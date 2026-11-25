#!/usr/bin/env node

/**
 * Purpose: PreToolUse run guard -- classifies every git invocation by what
 *   it does, and refuses by effect. Exit 2 blocks; ANY internal error exits
 *   0 -- a broken guard (or classifier) never blocks work. A guard that gives
 *   no answer blocks nothing either: see Fail-open below.
 *
 * Effects (git-effects.mjs classifies; its EFFECT_TABLE is the data):
 *   discards-work           uncommitted or unpushed work lost with no undo.
 *                           Refused always; owner escape
 *                           CAIRN_ALLOW_DESTRUCTIVE_GIT.
 *   moves-shared-ref        the default branch or any remote ref changes.
 *                           Refused onto the default branch without a clean
 *                           ship-gate stamp (escape CAIRN_ALLOW_UNSHIPPED_PUSH),
 *                           and while a run is live without its push grant.
 *   touches-owner-checkout  the human's working directory changes under
 *                           them. Refused while a run is live, aimed at the
 *                           owner's checkout; one-command escape CAIRN_RUN_OK.
 *   read-only               the default: everything else.
 *   Every refusal names the effect and the flag that caused it.
 *
 * Breaker (#358): every refusal is also handed to breaker.mjs, which
 *   appends its audit row (no raw command, a digest of it) and, while a
 *   batch run is live, counts it toward freezing the run -- only from the
 *   run's own session, the one its manifest names (#431); another session's
 *   refusal counts nothing. A frozen run is refused any push from that
 *   session alone. A run staged with no session takes the first call from a
 *   session working in its checkout (breaker.mjs stampRunSession).
 *
 * Corpus: server/test/runguard-effects.test.ts (one test per effect, three
 *   spellings each, and the everyday git that stays allowed) and
 *   server/test/runguard-guards.test.ts, one describe per issue in History.
 *
 * removeWhen: headless runs execute in platform-provided isolated
 *   checkouts that cannot reach the human's working directory, and a
 *   default-branch push needs the human's hand. Half met
 *   (SURVEY.md 2026-10-13, native-vs-cairn-subsystem-judgement): EnterWorktree
 *   (2.1.222) confines edits and Bash to the native worktree. Still open:
 *   the fallback worktree path, default-branch pushes in auto mode
 *   (allowed by default), the other harnesses.
 * derives: axiom 5 (owner-ground); axiom 4 (recorded-run)
 * Author(s): John Reed
 */

/*
 * The rules, by effect
 *
 * Fail-open: a guard that gives no answer blocks nothing. With onFailure unset in hooks.json
 *   (by design and the owner's to change, ADR 0016), the Claude Code hooks
 *   reference says a hook that "exits with any other code, or fails in some other
 *   way, such as not starting or printing invalid JSON. The action goes ahead", and
 *   "a timed-out `command`, `http`, or `mcp_tool` hook doesn't block the tool
 *   call". The one exception it names is a shell-form hook on Windows without Git
 *   Bash, which "can instead block the tool call". So a heap crash is a pass, and
 *   a line that can crash the guard is a bypass (#528). A dated claim, read
 *   2026-11-06. It corrects this header's "since 2.1.299 the platform fails
 *   closed", dated 2026-10-14 (#371), which the reference does not say. The page
 *   names no signal, so what the harness does with a killed guard is unmeasured.
 *
 *   discards-work, in every session: the rows of EFFECT_TABLE (hard reset;
 *   force, mirror and prune pushes, or one deleting the default branch; a
 *   leading `+` in the `remote.<r>.push` a push follows, on the line, through
 *   --config-env or GIT_CONFIG_*, or saved, is the same force, #502;
 *   forced or whole-tree checkout/restore; a discarding switch; clean; a
 *   forced whole-tree rm, #434; stash clear; a forced worktree remove; a
 *   stash pop, apply, drop or branch while more than one worktree shares
 *   the stash, #363, #438; and the ref and reflog destruction that makes a
 *   deleted branch unrecoverable, #288: reflog expire and delete,
 *   update-ref -d, a prune that isn't a dry run, and gc with an explicit
 *   prune date -- typed, or set inline as gc.pruneExpire. `branch -D`
 *   stays off the table: HEAD's reflog and `git fsck --lost-found` keep its
 *   commits until one of those runs. Not seen, dated 2026-11-04: an
 *   `update-ref --stdin` batch's delete lines, and a gc.pruneExpire set in
 *   the repository's or the user's config),
 *   options shortened as git allows (--har is --hard). A whole-tree
 *   pathspec is `.`, `..`, a spelling that normalizes to them (`src/..`,
 *   `./src/../`, `.//`), a path with no literal character (`*`, `?*`, `*?`,
 *   `[a-z]*`, `:(glob)**`, `:/?*`, #493), `:/`, `:(top)`, a lone `:` or any
 *   magic with nothing after it (#464: git reads `:` as everything), or the
 *   repository root as an absolute path, a glob after it or not (#288, the
 *   repoRoot probe). A pathspec with a glob or a `..` that still shows a
 *   literal character is asked of git: when `git ls-files` lists every
 *   tracked file for the line's words, it is whole-tree too (`*.*`, `:!x*`);
 *   zero tracked files is never a match, and if git can't answer the word's
 *   own spelling stands. Asserted by runguard-guards.test.ts (#493). A
 *   colon-prefixed real path (`:/src`) is that path. Not seen, by decision
 *   (phase 31, 2026-11-04): an exclude-only pathspec (`:!src`,
 *   `:(exclude)src`) stays a path here, though git reads it as everything
 *   but the excluded (measured, git 2.56). Not seen, by decision, dated
 *   2026-11-05 (#493; each pinned by runguard-guards.test.ts (#493) "Not
 *   seen"): a glob like `*.ts` reaching some of the tracked files stays a path,
 *   however many, since refusing it would refuse the everyday restore; and so
 *   do several plain paths that happen to name every file one by one, which
 *   hold no glob or `..` for git to be asked about. Their everyday
 *   neighbours carry no such effect and stay allowed; a stash push with
 *   worktrees sharing the stash proceeds with an advisory (additionalContext,
 *   stdout). Escape:
 *   CAIRN_ALLOW_DESTRUCTIVE_GIT=1 -- for the session, or as the leading
 *   assignment of the one command (honoured, never taught: refusals name
 *   only the owner's ways).
 *
 *   moves-shared-ref, onto the default branch: a push landing on main,
 *   master or the remote's HEAD branch (a glob, `:` or push-everything push
 *   may, as may a short name or the push settings git follows) is refused
 *   unless the last plan_drift left a clean ship-gate stamp for the exact
 *   commit pushed (open issues stay prose). Other branches are untouched; a
 *   missing or unreadable stamp refuses. A refspec built from what the line
 *   assigned is spelled and judged like a typed one (`B=main; git push origin
 *   $B`), and one the reader can't spell -- a substitution, or a variable from
 *   one, `read` or an operator -- refuses as an unreadable push, on any branch,
 *   stamp or no stamp, naming the word (#501, runguard-sidedoors.test.ts).
 *   Escape: CAIRN_ALLOW_UNSHIPPED_PUSH=1, same two shapes.
 *
 *   moves-shared-ref, while a batch run is live: from any worktree, refused
 *   unless the run manifest grants pushAuth and marks one of its phases in
 *   flight, or when the run list can't be read. No override: push
 *   authority is the owner's staging decision (ADR 0007).
 *
 *   touches-owner-checkout, while a batch run is live or the run list
 *   can't be read: every command that rewrites the working files, or
 *   replaces the checked-out commit, of the checkout it runs in --
 *   checkout, switch, merge, pull, rebase, cherry-pick, revert, am, mv,
 *   the stash actions that write the tree (push, save, a bare stash, pop,
 *   apply, branch), reset in its hard, merge and keep forms (#435), and
 *   (#468) apply, bisect start / bad / good / new / old / skip / reset /
 *   replay / run, restore, checkout-index --force, sparse-checkout set /
 *   add / reapply / disable / init, read-tree -u, submodule update and
 *   deinit, rm, and clean -- aimed at the owner's own checkout (see
 *   ownerCheckout) is refused: it changes the human's files underneath
 *   them, mid-edit. A whole-tree restore, a clean, a forced whole-tree rm
 *   and a hard reset are refused there even with discards-work overridden
 *   (#288). A commit adds to their branch and leaves the files as they
 *   left them; add, rm --cached, restore --staged, apply --cached and a
 *   soft or mixed reset touch the index only; a dry run, apply --check or
 *   --stat, checkout-index --temp, bisect log, sparse-checkout list,
 *   submodule status and the reads touch nothing: those pass. The table
 *   (git-effects.mjs EFFECT_TABLE) and this sentence agree row for row;
 *   runguard-effects.test.ts pins the subcommand list (#468).
 *   CAIRN_RUN_OK=1 as the leading assignment overrides that once. A hard
 *   reset there carries both effects; the refusal names both.
 *
 *   An alias is what it runs (#430). A `-c alias.<name>=<value>` on the
 *   line is expanded before the table is read -- `git -c 'alias.hr=reset
 *   --hard' hr` is the hard reset, nested and quoted as git reads them --
 *   and a name git has no builtin for is asked of git once (`git config
 *   --get alias.<name>`, where the command first runs), so the user's own
 *   aliases take the same path. A `!` shell alias is refused in every
 *   session: what follows the `!` goes to the shell as it stands, and the
 *   table can't read it. A builtin wins over an alias of its own name, as
 *   in git. A probe that fails or finds nothing leaves the words as typed:
 *   the guard fails open on its own error, never on git's answer. The
 *   refusal names the alias beside the flag it expanded to. Asserted by
 *   runguard-effects.test.ts and runguard-guards.test.ts (#430).
 *
 *   The other channels a line defines config on are read the same way
 *   (#467), never handed to git: a --config-env's variable, from the
 *   command's own prefix (`HR='reset --hard' git --config-env=alias.hr=HR
 *   hr`), a wrapper's, or the session's; GIT_CONFIG_COUNT with its KEY_n
 *   and VALUE_n on that prefix, read before the -c ones as git reads them
 *   (measured, git 2.56, 2026-11-04); the session's own GIT_CONFIG_*
 *   through the probe, which runs git under it. Both feed the alias walk
 *   and the push-setting rows alike (`remote.<r>.mirror`, push.default --
 *   the #287 residual). Refused outright in every session, like the `!`
 *   alias: an include set on the line (`-c include.path=F`, or the key
 *   through either channel) -- the file's settings are unread at
 *   judgment time -- and a setting this guard reads from a value it
 *   can't (a variable neither the line nor the environment holds, a `$`
 *   expansion, a numbered entry with no key or value, GIT_CONFIG_PARAMETERS
 *   set by hand). A setting the guard never reads is left to git whatever
 *   its value: `--config-env=core.editor=E status` passes. Asserted by
 *   runguard-guards.test.ts (#467). Those variables exported earlier on
 *   the line are read the same way (#494, through the spelling pass). Not
 *   seen, dated 2026-11-04: a user or system config moved by
 *   GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, HOME or XDG_CONFIG_HOME on the
 *   prefix, which the alias probe reads from the session's files, not the
 *   line's (the push gate counts those too).
 *
 *   A line handed to another shell is read as that shell reads it (#270):
 *   `sh -c`, `bash -lc`, a heredoc fed to a shell reading stdin (#322),
 *   and `eval`, whose words are joined by one space and the result read as
 *   a line (#283, through shell-words.mjs evalCommandString, the function
 *   the harness guard reads it with) -- so `eval 'git reset' '--hard'` is
 *   the hard reset and `eval echo git reset --hard` is an echo. Asserted by
 *   runguard-guards.test.ts (#283).
 *
 *   Which program is a shell is no closed list (#641): `echo 'git reset --hard'
 *   | tcsh` ran unseen while the list had five names, and macOS ships tcsh and
 *   csh. The list is longer now -- shell-words.mjs SHELLS, with each name's
 *   login form and whatever this machine's /etc/shells names, read as the
 *   guard starts -- and it is the belt. The rule: a program on none of the
 *   guards' lists (no shell, no wrapper, no known reader of standard input,
 *   shell-words.mjs STDIN_READERS, each measured), fed text the line spells,
 *   is judged as a possible shell. The text -- a pipe from echo, printf or a
 *   cat of its heredoc, a here-string, a heredoc, a process substitution on
 *   its stdin or handed it as a word -- is walked as the script it would run,
 *   so `echo 'git reset --hard' | some-tool` is the hard reset, and harmless
 *   text passes (`echo 'print(1)' | python3`, SQL into psql). Text the guard
 *   can't read whole as a shell would is read line by line, the lines it can.
 *   Text the line does not spell is no finding against such a program (`git
 *   log | some-tool`), where a shell by name is refused unread. The price,
 *   named and measured by guards-fedshell.test.ts "the price": prose that
 *   spells a refused command where a shell would run it, fed to a program off
 *   both lists (pbcopy, mail, sed, awk, another agent's CLI). Asserted,
 *   against bash 3.2 and 5.3 with every shell the machine lists, a stand-in
 *   that runs its stdin, one that only reads it, and seeded lines:
 *   guards-fedshell.test.ts. Not seen, dated 2026-11-23 (#641, pinned there
 *   under "Not seen"): a possible shell further into a group a pipe feeds
 *   (`echo ... | (true; some-tool)`), which only a shell by name is refused
 *   for; and source in another language that runs the command by its own
 *   call (`subprocess.run([...])` fed to python3), as before.
 *
 *   What a shell reads on stdin is its script (#530): a heredoc or here-string
 *   fed to it, `bash /dev/stdin`, `source /dev/stdin` and `. /dev/fd/0`, the
 *   literal text the command before it pipes in -- echo's words, printf's
 *   format filled with its words (%s, %b, %%), a cat of its own heredoc, each
 *   way bash, sh, zsh or dash may print it -- and the same text from a process
 *   substitution (`bash <(echo ...)`). Anything else a pipe or a process
 *   substitution feeds a shell, or `source`, is text the guard can't read and
 *   is refused, in every session, as the write guard refuses it: `curl ... |
 *   bash`, `cat x.sh | sh`, a group (`(echo ...) | sh`), a filter (`sed ... |
 *   sh`), a word the line can't spell, and a shell reading stdin further down a
 *   line a pipe feeds (`x | (true; sh)`, `x | sh -c sh`). Asserted by
 *   runguard-guards.test.ts (#530); printedText is held against the real shells
 *   by shell-words.test.ts (#530). A descriptor number in front of the feed is
 *   no word of the shell (#583): `bash 0<<< '...'`, `0<<EOF` and a pipe into
 *   `bash 0<&0` are read like the bare forms. Asserted by
 *   runguard-guards.test.ts (#583), and against real bash by
 *   shell-words.test.ts (#583).
 *
 *   A redirect is no word of its command (#591). The reader the harness and
 *   write guards read redirects with takes each one off the words here too:
 *   `>` `>>` `<` `<<` `<<<` `>&` `<&` `&>` `&>>` `>|` `<>`, glued to a word or
 *   apart, before the command, between its words or after them, with its
 *   descriptor number. So `git reset --hard>/dev/null` is the hard reset, and a
 *   redirect beside a shell is never its script's path: `bash <<< '...'
 *   2>/dev/null` and `echo ... | bash 2>/dev/null` run what they are fed, and
 *   `bash < <(echo ...)` is fed like the pipe it is. Two spellings shells part
 *   over are read both ways: a `!` right after `>` (zsh's operator, and to bash
 *   a file named `!` with the next word still the command's), and a `{name}`
 *   or `{name[n]}` right before a redirect (the redirect's own to bash 4.1 and
 *   later, a word to bash 3.2): the reader hands on both readings of the line
 *   (#597), to this guard and the other two alike, and the guard keeps no
 *   reading of its own, as it did from #591. So `git stash {fd}>/dev/null
 *   clear` is the `stash clear` a new bash runs, `bash -s {fd}< <(echo ...)`
 *   the shell bash 3.2 feeds, and a `{fd}` with no redirect after it a word
 *   to every bash, read once. Asserted by runguard-guards.test.ts "(#597)",
 *   and against bash 3.2 and 5.3 by shell-words.test.ts "(#597)". A
 *   quoted redirect is text, and a digit glued to a word is that word's
 *   (`--hard2>x` hands git `--hard2`). Asserted by runguard-guards.test.ts
 *   "(#591)", line by line against /bin/bash with a stand-in git, and by the
 *   seeded ordinary lines beside it: every line whose bash run reached the
 *   destructive stand-in was refused, for that seed and count.
 *
 *   A command git is handed to run is a line of its own (#592). The tables in
 *   git-effects.mjs say which option, verb or config key carries one
 *   (COMMAND_OPTS, COMMAND_VERBS, COMMAND_KEYS: `rebase --exec` and `-x`,
 *   `difftool --extcmd`, the filter-branch filters, `bisect run`, `submodule
 *   foreach`, `core.editor` and kin on -c, --config-env or GIT_CONFIG_COUNT, an
 *   `ext::` remote), and carriedCommands reads them off an invocation: the one
 *   function and the one set of rows the harness guard reads, with no copy
 *   here. Each carried line is read like a `sh -c` string, where that git runs
 *   and under its --git-dir, so every rule above reaches inside it: `git rebase
 *   --exec 'git reset --hard' HEAD~1` is the hard reset, a push inside one
 *   meets the push gates, and `--exec 'npm test'` is read and passes. Lines
 *   nest to the reader's depth and are charged to the call's budget like any
 *   other; past either, the line is refused unread. An alias git answers for
 *   (the repository's or the user's config) that carries one is read when git
 *   answers. The variable rows (GIT_EDITOR and kin) arrive as before, through
 *   pagerCommands. Asserted by runguard-effects.test.ts "(#592)", which builds
 *   a line from every row of the three tables, and runguard-guards.test.ts
 *   "(#592)".
 *
 *   Not seen, dated 2026-11-16 (#592, by decision: the guard reads what a line
 *   spells; pinned by runguard-guards.test.ts "(#592)" "Not seen"): a
 *   program-naming key saved in the repository's or the user's config
 *   (`core.editor` set by an earlier call), whose value no word on the line
 *   holds, as with the saved gc.pruneExpire above; and a carried value only
 *   the shell can work out (`--exec "$(cat cmd)"`), which is the
 *   substitution-output line of #494.
 *
 *   And every other way the line feeds a shell its script (#593), each read
 *   when its text is on the line and refused when it is not. Read: a process
 *   substitution on stdin (`bash < <(echo ...)`, `0< <(...)`), by the same
 *   printers a pipe is read by; a descriptor copied onto stdin (`<&3`,
 *   `0<&3`, `<&3-`, `0>&3`) or named as the script (`bash /dev/fd/3`), which
 *   is whatever the line opened on it, in that command or an earlier one --
 *   a here-string, a heredoc, a process substitution, another descriptor
 *   (`exec 3<<< '...'`, `exec 4<&3`), or a `{name}<<<` read back as
 *   `<&$name`; and the redirect of a group or a function call around the
 *   shell (`{ bash; } <<< '...'`, `(bash) < <(...)`, `f() { bash; }; f <<<
 *   '...'`). Refused unread: a descriptor the line never opened or one only
 *   the shell can work out (`bash <&9`, `<&$X`), a process substitution no
 *   word spells, a coprocess, a line that re-points its own stdin (`exec <<<
 *   '...'; bash`, since which later command reads it is the run's to say),
 *   and any of these read by a shell a nested line starts (`bash -c 'bash
 *   <&3'`). Asserted by runguard-guards.test.ts "(#593)", and against real
 *   bash by shell-words.test.ts "(#593)", the last with seeded lines.
 *
 *   The push action by another route (#483): moves-shared-ref is reachable
 *   with no git on the line -- `gh pr merge`; a `gh api` write (-X PUT,
 *   PATCH, POST or DELETE, or -f / -F fields or --input with no method)
 *   to a pull request's /merge, to /git/refs, /merges or /releases, or a
 *   GraphQL mutation that merges or moves a ref (mergePullRequest,
 *   updateRef and kin; a request whose body is a file is refused unread);
 *   `gh release create`; `gh repo delete`; and a curl or wget write (a
 *   method, data, a form, an upload) to the same paths at api.github.com
 *   or an enterprise /api/v3/ path, the host parsed as curl parses it, so a
 *   port, a user, a trailing dot or no scheme hides nothing (#504, asserted
 *   by runguard-sidedoors.test.ts). git-effects.mjs's SIDE_DOOR_TABLE
 *   classifies them, and the two moves-shared-ref gates above apply as to
 *   a push, the refusal naming the route ("a `gh api` pull request merge
 *   is a push"). A route naming a branch (--target, a ref path, a `base`
 *   field) is gated by that branch; one naming none -- a PR's base, a
 *   mutation -- is taken as landing on the default branch, and the ship
 *   gate matches the stamp against the checkout's HEAD: fail closed on
 *   the cheaper read, decided phase 31, 2026-11-04. One deleting the
 *   default branch or the repository never passes the gate. A `gh alias
 *   set` earlier on the same line is expanded (`gh alias set m 'pr merge'
 *   && gh m 1` is the merge); a gh builtin is never an alias. Reads (`gh
 *   pr view`, a GET, a bare curl), `gh pr create`, `gh pr comment` and a
 *   write to any other path pass; the owner's escapes are the push's.
 *   Asserted by runguard-effects.test.ts (one test per row),
 *   runguard-guards.test.ts (#483) and runguard-sidedoors.test.ts (#484,
 *   every route under both gates beside its read twin).
 *
 *   Not seen, dated 2026-11-04 (#483, by decision: the guard reads what a
 *   line spells, and every route below carries the owner's own signed-in
 *   identity, so the control that covers it sits at the service, #485;
 *   each line is pinned by runguard-sidedoors.test.ts "Not seen", so a
 *   deleted line is red):
 *   a browser tool (claude-in-chrome, playwright, chrome-devtools) clicking
 *   the merge button as the signed-in user -- covered by branch protection
 *   that requires a review the agent's session cannot give (#485).
 *   Composio's GitHub tools, or any MCP tool that reaches GitHub with the
 *   owner's token (GITHUB_MERGE_PULL_REQUEST and kin) -- covered by the
 *   token's scope: an agent's token carries no contents or pull-requests
 *   write (#485).
 *   a gh alias or extension configured outside the line (`gh alias set`
 *   in an earlier call, a gh-NAME on PATH) -- covered by the same branch
 *   protection; the guard expands only an alias set on the line it judges.
 *   a token read from the environment and used by a script or an
 *   interpreter (`python -c` with requests, `node -e` with fetch, GH_TOKEN
 *   handed to a program the guard can't read) -- covered by the token's
 *   scope and the service's log, read instead of the agent's claim (#485).
 *
 *   The control those lines rest on is a route too (#505). A write to branch
 *   protection, to a repository's, an organization's or an enterprise's
 *   ruleset, or to the repository's default branch -- `gh api`, curl, wget,
 *   a GraphQL mutation, `gh repo edit --default-branch`, or a body from a file
 *   that may be any of those -- is refused in every session, stamp or no
 *   stamp, under the same escape as `gh repo delete`; a repository DELETE and
 *   a rename of the default branch never pass the gate. Their GETs, a PATCH of
 *   any other field and `gh repo edit --description` pass. What such a write
 *   does at the service is a dated claim, 2026-11-05: the panel left it
 *   PLAUSIBLE, since it can't be reproduced in scratch. Asserted by
 *   runguard-effects.test.ts and runguard-sidedoors.test.ts (#505).
 *
 *   Not seen, dated 2026-11-05 (#505, by decision; pinned by
 *   runguard-sidedoors.test.ts (#505)): the same settings changed by a browser
 *   tool, an MCP tool or a script with the owner's token, the routes the block
 *   above already names. The one layer left for those is the agent's token
 *   carrying no administration scope (#485); ADR 0037 says why the service
 *   can't tell the agent from the owner.
 *
 *   Not seen, dated 2026-11-05 (#501, by decision; a same-line URL or refspec
 *   is spelled and judged, and these two are pinned by
 *   runguard-sidedoors.test.ts (#501)):
 *   a URL from the environment or a substitution (`curl -X PUT "$URL"`,
 *   `U=$(cat url); curl -X PUT "$U"`): that route needs a token and has its
 *   line above, and refusing every `curl -X POST "$URL"` would over-refuse.
 *
 *   Not seen, dated 2026-11-05 (#504, by decision; pinned by
 *   runguard-sidedoors.test.ts (#504)): a request whose host no word on the line
 *   names -- an address with a Host header, a `--connect-to` or `--resolve`
 *   that sends another name to GitHub, a URL in a config or input file (`curl
 *   -K`, `wget -i`). The host is parsed from a URL the line spells, and these
 *   spell none; each needs a token, so the token's line above covers it.
 *
 *   A push either of those gates checks is its own step (#305). The guard
 *   works out what a push sends before the line runs, so anything earlier
 *   on the line that could make a commit or move a ref refuses it: a git
 *   command that isn't read-only (commit, merge, reset, checkout, branch
 *   -f, fetch, another push, an alias git may expand -- see movesRefs),
 *   any program off a short read-only list (npm version commits), or a
 *   redirect into a file. In a loop, a function, a pipe, the background or
 *   a $(...) the order can't be trusted, so such a command anywhere counts.
 *   A push on its own, and whatever runs after it, are judged as before.
 *
 *   Each git command is judged where git would run it (#306): from every
 *   folder a cd or pushd on the line may have left the shell in (a cd can
 *   fail, so all of them, as the harness guard counts them), then its env
 *   -C and -C, under every GIT_DIR, GIT_WORK_TREE and GIT_COMMON_DIR the
 *   session, the line or its own --git-dir / --work-tree give it. A push
 *   from another repository needs that repository's own stamp -- a
 *   plan-less repository (no plan, so no stamp) is refused, not skipped,
 *   because a plan-less clone of the same remote is the hostile twin of
 *   the project (#326, decided phase 31, 2026-11-04; asserted by
 *   runguard-guards.test.ts #306, "a push leaving another repository") --
 *   and a checkout writing the owner's work tree, or moving their HEAD,
 *   is the owner's checkout. A folder or path only the shell can work out (cd
 *   "$X", cd -, GIT_DIR=$(...)) refuses any push -- what it lands can't be
 *   told -- unless the ship gate's escape is set, and mid-run, any
 *   command that touches the owner's checkout (#435).
 *
 *   Commands are read by shell-words.mjs, shared with the harness guard
 *   (#270), so rules see through wrappers and their flag values (sudo -u
 *   root, timeout 5) and the program runners in its table (xcrun, script -c,
 *   strace, runuser, #307, #311). A runner the table doesn't name is backed
 *   up by runnerCommands (#311): when an unknown program's later words form
 *   a command -- `op run -- git push`, `bundle exec git reset --hard`, a
 *   `-c` string, `tmux new-session -d '...'` -- that inner line is judged
 *   too, so the table needn't grow one runner at a time. A program that only
 *   prints or searches its arguments (echo, grep, gh, ...) runs none of
 *   them, so a line that merely mentions git stays clear -- except the one
 *   option that runs a program (#315): man -P / --pager, gh alias set
 *   --shell (or a !expansion), gh config set pager|editor|browser, rg --pre,
 *   ag / ack --pager, sort --compress-program, whose value is read as a
 *   command line; and a gh extension or alias (`gh extension exec X`, a word
 *   that isn't a gh command) is an unknown program, read like any runner.
 *   A pager variable set on the line -- PAGER, MANPAGER, GIT_PAGER,
 *   GH_PAGER, ack's -- holds a command line too, judged right after the
 *   command it rides on (`GIT_PAGER=... git log`). Quoted text never
 *   refuses, but a double-quoted $(...) still runs, so its body is checked
 *   as a command of its own (#257). An unquoted $(...) or backtick is one
 *   word of the command around it (#319): `git reset $(git rev-parse X)
 *   --hard` is a hard reset, its --hard never cut off into a line of its
 *   own. A process substitution's body runs too, and so does a $(...)
 *   inside arithmetic -- or the whole `$((...))`, when a shell can't parse
 *   it as arithmetic and runs it as a subshell -- so `diff <(git reset
 *   --hard) x`, `$(( $(git reset --hard) ))` and `$((git reset --hard))`
 *   are read as the reset they are (#320). So do braces that hold commands
 *   (#594): bash 5.3's `${ cmd; }` and `${| cmd; }` run cmd in the shell
 *   itself, so a `${` followed by a space, a tab, a newline or a `|` is a
 *   command substitution, its body judged like a `$(...)`, quoted or not,
 *   and one left open at the end of the line is refused unread. A `${`
 *   followed by anything else is the parameter expansion it was (`${VAR}`,
 *   `${VAR: -1}`). Asserted by runguard-guards.test.ts "(#594)", and against
 *   bash 5.3.20 by shell-words.test.ts "(#594)", with seeded lines. A claim,
 *   dated 2026-11-16, checked on this machine: bash 3.2 and zsh 5.9 call
 *   the form a bad substitution and run nothing of the line. A heredoc body is data (#322):
 *   its lines are never commands, so a README written through `cat
 *   <<'EOF'` may say never to hard reset -- but the $(...) or backtick an
 *   unquoted body runs is read as a line of its own, and a heredoc fed to
 *   a shell reading stdin (`sh <<EOF`, `cat <<EOF | sh`) is that shell's
 *   script. A command
 *   that only exists in a substitution's output (`$(cat script)` run as a
 *   command) is still not seen.
 *
 *   A line's words are spelled before they are judged (#494), by the pass
 *   the harness guard reads through too (shell-words.mjs spellWords): each
 *   $NAME and ${NAME} the line assigned, as the shell would hand it over, an
 *   unquoted value split and a double-quoted one whole, a single-quoted or
 *   escaped `$` left alone, every value a loop or a branch may have given it
 *   -- so `F=--hard; git reset $F`, `C='git reset --hard'; $C` and `eval "$C"`
 *   are the hard reset, and `B=main; git checkout "$B"` is the plain checkout
 *   it looks like. $PWD and ~ or $HOME are read per folder the command may
 *   stand in: `git rm -rf -- "$PWD"` is `.`, or the repository root. What the
 *   reader can't spell is wild, and stays as typed: a substitution, a
 *   variable the line assigned from one or from `read`, `printf -v`,
 *   `mapfile`, `getopts`, `+=` or an array, a positional the reader can't
 *   fill, and any operator on
 *   a name the line assigned (${N:1}, ${N#x}, ${N/a/b}, ${!N}, ${N[0]},
 *   ${N:-x}). A word bash expands to no word is no word in a reading (#642,
 *   the same pass): an empty brace choice standing alone (`git {,} reset
 *   --hard`), a positional the line never set, read as typed and as the
 *   nothing a tool call's shell holds (`git $1 reset --hard`), and a glob with
 *   nothing to match on a line that turns nullglob on. A positional the line
 *   set with `set --` is filled in like a variable it assigned (`set --
 *   --hard; git reset $1`); past a `shift`, a `set` whose words the reader
 *   can't spell or an operator it won't work out, it stays as typed, wild.
 *   Asserted, against bash 3.2 and 5.3 with a stand-in git:
 *   guards-vanish.test.ts "run guard". Since #654 the reader names no such
 *   road: a word it cannot prove leaves at least one word is read both ways,
 *   there and gone, and a line is refused when either reading is. That is how
 *   a safety flag that goes missing is judged. The effect table spares a row
 *   for a flag it reads in a reading's words (`--dry-run` and `-n`, `--cached`,
 *   `--staged`, `--soft`, `--mixed`, `--check`, `--temp`); the reading with
 *   the word gone has no such flag, so `x=-n; unset x; git clean -fd $x`, `if c; then x=-n;
 *   fi; git clean -fd $x` and `git clean -fd ${x:0:0}` are the real clean,
 *   refused, and `x=-n; git clean -fd $x` is the dry run. Asserted by
 *   guards-vanish.test.ts "(#654)" "a safety flag carried by a word that may
 *   be gone", every sparing flag by every way bash drops the word, the verdict
 *   the guard's own on the argument list a stand-in git was handed. A script
 *   handed to a shell the line starts (`bash -c`, a heredoc fed to `sh`) is
 *   read with the line's names as ones that may hold nothing there, since
 *   only an exported name reaches it (shell-words.mjs inheritedVars): `x=-n;
 *   bash -c 'git clean -fd $x'` is the real clean, refused. Not seen, dated
 *   2026-11-25 (#654, pinned there under "Not seen"): $HOME or $PWD unset by
 *   a file the line sources. In a word a row of the effect table reads, a wild word could
 *   be the one that fires it, so it refuses and names the word, under that
 *   row's effect; a value a flag swallows is not read, and a subcommand with
 *   no such row is untouched (`git commit -m "$MSG"`, `git add "$f"`, `git
 *   log $x`, `git stash push -m "$MSG"`). Asserted by runguard-guards.test.ts
 *   (#494), whose last rows hold the spelling against what bash really runs.
 *
 *   A command word the line itself makes is resolved or refused (#539), never
 *   passed as a program the guard doesn't know. Resolved, and judged as what
 *   it runs: a shell alias. An alias the line defines is read as live, with
 *   `shopt -s expand_aliases` or without, from where it is defined on: a bare
 *   command word of that name is read as the alias's value as well, through
 *   every value the name was given, a second alias, the word after `time` or
 *   another wrapper, and the next word after a value that ends in a blank
 *   (shell-words.mjs aliasReadings), so `alias g=git` over `g reset --hard`
 *   is the hard reset, refused by name. The words as typed are judged too: a
 *   shell with expansion off runs those. And a name the line spelled and
 *   later set from a substitution is read with each value it spelled
 *   (`C='git reset --hard'; false && C=$(true); $C`), and a name a default
 *   that assigns gave a word is read with that word (`: ${D:=git}; $D reset
 *   --hard`). Refused, since the
 *   guard can't say what runs: a command word built from an operator on a
 *   name the line assigned (`${C:-x}`, `${C#x}`, `${!C}`, zsh's `${=C}` and
 *   `$=C`), from a `+=`, an array, a `read`, a `printf -v` or a `mapfile`; a
 *   positional as the command word where the line sets the arguments and the
 *   reader does not fill them in (#642: the arguments a `set --` spells are
 *   filled in, so `set -- git reset --hard; "$@"` is the hard reset, refused
 *   by name, and `set -- npm test; "$@"` is npm; a `set` followed by a
 *   `shift` or holding a word the reader can't spell is not) (`set
 *   -- ...`, the words after a `sh -c` script or a sourced file, a function's call, unless the
 *   command is the arguments and nothing else, `"$@"` or `$1`, which the
 *   runner's guess reads off the call, and the function's name is one a
 *   guess is made for); a made word handed to a function the line defines;
 *   an alias whose value is more than one plain command or leaves a quote
 *   open, one the guard can't read (`alias g=$(...)`, a brace list in the
 *   name, zsh's `-g` and `-s`), a `hash -p`, which gives a name a program as
 *   an alias would, and the shell's alias table written as a
 *   variable any way but `BASH_ALIASES[name]=value`. Asserted by
 *   runguard-guards.test.ts "(#539)", against bash 3.2 and 5.3 with a
 *   stand-in git and with seeded lines, and by shell-words.test.ts "(#539)".
 *   A claim, measured 2026-11-18 on this machine: the Bash tool's own shell
 *   (bash 5.3.20, the line run through `eval`) has expand_aliases on, so an
 *   alias is live on the line after it with no `shopt`; zsh 5.9 `-c` expands
 *   no alias a line of the same script defined. Over-refused, by decision,
 *   dated 2026-11-18 (#539): a command kept in an array and run from it
 *   (`cmd=(npm test); "${cmd[@]}"`), and a variable set from a positional run
 *   as a command (`cmd=$1; $cmd`).
 *
 *   Not seen, dated 2026-11-05 (#494; the guard reads what a line spells, and
 *   each line below is pinned by runguard-guards.test.ts (#494) "Not seen"):
 *   the value of a variable the line never assigns -- the session's
 *   environment, a file it sources, a caller's value -- stays as typed in
 *   every guard, by the decision of #291 (`git reset $F` with F=--hard in the
 *   environment). The name being unset IS read: the line is judged again with
 *   it gone, as the shell runs it (`git $X reset --hard` is `git reset --hard`,
 *   runguard-guards.test.ts #494), and a push holding one refuses as unreadable,
 *   since with no value it is a bare push (runguard-sidedoors.test.ts #501).
 *   a command word only the shell can work out (`C=$(which git); $C reset
 *   --hard`, `$GIT reset --hard`), which is the substitution-output line
 *   above: there is no command to read the row from. That is a command word
 *   that comes from outside the line -- the environment, a substitution's
 *   output (`$(echo $C)` too), a top-level `"$@"` -- and one the line itself
 *   makes is resolved or refused (#539, above). Pinned by
 *   runguard-guards.test.ts "(#539)" "Not seen".
 *   dated 2026-11-05 (#521, pinned by runguard-guards.test.ts "(#521)"): a
 *   command more than three runner guesses in, past eight bare words each
 *   (`foo w1 ... w30 git reset --hard`), since a guess is no nest and refusing
 *   there would refuse every long word list.
 *   a flag on the line that keeps the write off the work tree, taken back by
 *   a wild word after it (`git rm -f --cached . $(echo --no-cached)`): the
 *   typed flag wins, or `git rm --cached "$f"` could never pass. By the same
 *   rule a soft or mixed reset, dated 2026-11-06 (#528): `git reset --soft
 *   "$(echo --hard)"` passes though git takes the last mode it's given, or `git
 *   reset --soft "$(git rev-parse HEAD~1)"` could never pass. A bare `git reset
 *   "$X"` names no mode, and stays refused by decision. Pinned by
 *   runguard-guards.test.ts "a soft or mixed reset".
 *   the words xargs reads from stdin (`echo --hard | xargs git reset`): a
 *   pipe's content, which no word on the line spells.
 *   dated 2026-11-05 (#530, pinned by runguard-guards.test.ts (#530) "Not
 *   seen"): a script a shell or `source` reads from a file (`bash x.sh`,
 *   `source x.sh`), whose text is the file's, not the line's.
 *   Not seen, dated 2026-11-16 (#593, pinned by runguard-guards.test.ts
 *   "(#593)" "Not seen"): a descriptor opened on a file, and a named pipe
 *   the line makes and feeds (`exec 3< x.sh; bash <&3`, `mkfifo p; echo ...
 *   > p & bash < p`), which are a script read from a file, the `bash x.sh`
 *   line above, and close with it (#531). What #583 left open here is read
 *   since #591 and #593: a redirect beside the feed, a process substitution
 *   on stdin, and a descriptor opened earlier on the line.
 *   Not seen, dated 2026-11-17 (#599, by decision, the owner's ruling;
 *   pinned by hooks.test.ts "(#599)"): a variable that makes a program load
 *   code from a file -- BASH_ENV, ENV, NODE_OPTIONS=--require=<file> (and
 *   --import, --loader), PYTHONSTARTUP, PERL5OPT, RUBYOPT, LD_PRELOAD,
 *   DYLD_INSERT_LIBRARIES, GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM naming a
 *   config file (which can carry aliases and program-naming keys), and a
 *   folder put first on PATH (`PATH=/tmp/x:$PATH git foo` runs a git-foo
 *   from it). The guard judges what a line spells and cannot judge code it
 *   never read: this is the `bash x.sh` line above, reached another way,
 *   and each such line passes. The opt-in sandbox recipe (docs/sandbox.md,
 *   #567) is the answer for a write to a protected place by such code; a
 *   reset or a push it runs is work the recipe does not cover either, as
 *   that page says.
 *
 *   Which tools (#310): the Bash tool's command, and the same line from any
 *   other tool -- an MCP server's shell tool -- found by its input's fields:
 *     command, cmd, shell_command  a command line; an exec-style array of
 *                                  strings, or a string with an args /
 *                                  arguments string array, is one too
 *     script                       a command line, unless a language field
 *                                  names something other than a shell
 *     code                         a command line only when a language
 *                                  field names a shell (ctx_execute's shell)
 *     commands                     a list of command lines, or of objects
 *                                  with a command field (ctx_batch_execute);
 *                                  in order, or at once past concurrency 1,
 *                                  each one's cd and GIT_DIR counting for all
 *     cwd, workdir, working_directory, workingDirectory
 *                                  the folder they start in
 *   Language fields: language, lang, shell, interpreter, runtime. Out of
 *   scope, and left to the harness's permission rules: tools that run code
 *   in another language (a code / language pair such as ctx_execute in
 *   python or javascript can call git any way it likes), and text sent to
 *   a process already running (interact_with_process) -- nothing in the
 *   call says a shell reads it. Which tools reach the guard at all is
 *   hooks/hooks.json's matcher.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { defaultBranches, projectKey, readShipGateStamp, shipGateMismatch, worktreeKey } from "./lib.mjs";
import {
  ARG_SAFE, MAX_NEST, RUNNER_HOPS, SHELLS, UNREADABLE, WRAPPERS, aliasDefs, aliasReadings, argCommands, assignVars, commandName, evalCommandString, freshGuess, setsArgs,
  fedStdin, holdsBraceList, leftOpen, lineVars, movesStdin, overBudget, pagerCommands, partedOver, printedText, quoteWord, readBudget, runnerCommands,
  scriptLines, scriptSource, seedVars, shellCommandString, shellSegments, spellWords, tooDeep, toolCommandLines, unreadWhy, unwrap,
} from "./shell-words.mjs";
// #641 -- the shells this machine's own /etc/shells names are shells by name too
import { machineShells } from "./shell-words.mjs";
// #654 -- a shell the line starts holds the line's names only where they were exported
import { inheritedVars } from "./shell-words.mjs";

try {
  machineShells(readFileSync("/etc/shells", "utf8"));
} catch {
  // no such file on this machine: the names shell-words.mjs holds stand
}
import {
  DISCARDS_WORK, EFFECT_TABLE, MOVES_SHARED_REF, PUSH_READ, TOUCHES_OWNER_CHECKOUT, carriedCommands, classify, effectLine,
  envConfig, ghAliasSet, longNames, parseInvocation, pushArgs, pushWild, readArgs, resolveAlias, rootSpelling,
  sideDoor, sideEffectLine, truthy,
} from "./git-effects.mjs";

// #358 -- the breaker loads on its own: a breaker.mjs that is missing or
// broken leaves this guard refusing exactly as before, never crashed
const BREAKER = await import("./breaker.mjs").catch(() => null);

// The per-machine keys are lib.mjs's (#362): run manifests and the
// ship-gate stamp are per repository, keyed by projectKey, with the
// pre-#362 worktree-key name read as a fallback. This guard only reads --
// the one-shot move is the writers' -- and it honours CAIRN_HOME.

// Constants

/**
 * How this guard reads a command line (shell-words.mjs): ( ) and #
 * comments end a command, a $(...) or backtick is one word whose body is
 * a command of its own (#257, #319) -- a <(...), >(...) or $((...)) too
 * (#320) -- and backslash-newline joins lines. Bodies and the lines a shell
 * is handed nest MAX_NEST levels; a line nested deeper is refused unread (#321,
 * #521), and so is one past the call's read budget, which this READ carries (#522).
 * A line that leaves a quote, a `${` or a substitution open at its end is
 * refused unread too (#581, #582, #584), whatever follows: its tail is never
 * taken for one long word. A `$(` or `${` that bash 3.2 closes earlier than a
 * newer bash is read both ways, so what either runs after it is judged.
 * Asserted: runguard-guards.test.ts "(#584)", and against real bash by
 * shell-words.test.ts "(#584)". Over-refused, by decision, dated 2026-11-14: a
 * line only zsh or a POSIX sh reads as closed (`echo "${X:-it's}"`).
 * A heredoc body is data, never command lines (#322): only the
 * substitutions an unquoted body runs are read, each as a line of its
 * own, so a README written through `cat <<'EOF'` can mention a hard
 * reset. Redirects are read, by the reader the harness and write guards read
 * them with (#591): every operator and its target comes off the words, glued to
 * one or apart, with its descriptor number, so `--hard>/dev/null` is `--hard`
 * and the word after `2>` is no script's path. A target is a file the command
 * writes (writesFile); a `< file` is read as a shell's stdin, its text the file's and not the line's.
 * A `<` in front of a process substitution, and a descriptor copied onto stdin
 * (`<&3`, `0>&3`), are kept as what feeds the command (#593, scriptLines).
 * A word breaks at a space or a tab, and under anyWhitespace at every other
 * whitespace character and at a character a locale makes a blank as well; a line
 * holding one of those is read bash's way too, the word whole, and both readings
 * are judged (#533). A `#` opens a comment only where the shell that runs the line
 * opens one: after a carriage return, a vertical tab or a form feed it is text, as
 * bash reads it, and a heredoc's delimiter runs through such a character, so a
 * body pasted with CRLF line ends closes where bash closes it. Refused unread,
 * since the shells part there: a `#` at a word start inside the parentheses of
 * `(( ))`, of a `[[ ]]`, of a pattern or of a case arm, or inside `$[ ]`; a `#`
 * or the end of a heredoc's delimiter right after a character past ASCII that is
 * a blank under some locale; and a line holding a NUL, which bash drops from a
 * script it reads. Asserted: runguard-guards.test.ts "(#533)", and against real
 * bash and zsh by shell-words.test.ts "(#533)", the last with seeded lines.
 * A line a shell rejects is refused unread too (#616): a redirect with no file
 * after it at a newline, an operator or the line's end, whose target is never
 * taken from the next command; and an operator or a parenthesis inside a list
 * assignment (`a=( >`, `a=( x ; y )`, `a=( x(N) )`), where bash reports a syntax
 * error, drops the rest of that line and runs the next one, so `a=( >` over `git
 * reset --hard` ran the reset past every guard. Asserted:
 * runguard-guards.test.ts "(#616)", and against bash 3.2 and 5.3 by
 * shell-words.test.ts "(#616)", the last with seeded lines. Over-refused, by
 * decision, dated 2026-11-18: a parenthesis in a list that zsh reads as a glob
 * qualifier or a bash with extglob on reads as a pattern (`a=( *(N) )`, `a=(
 * !(x) )`), since a bash without the option rejects the line.
 * A command kept as text is judged where a second read would run it (#630). bash
 * reads some strings twice -- arithmetic on a stored value (`x='a[$(cmd)]'; echo
 * $((x))`, `[[ $x -eq 0 ]]`, `let x`), a target's subscript (`read 'a[$(cmd)]'`),
 * a prompt (`PS4='$(cmd)'; set -x`), eval of a value -- and nobody has the whole
 * list, so the reader goes by the text and not the road: a `$(...)`, backtick pair
 * or `${ cmd; }` the line keeps as text (single quotes, a backslash, `$'...'`, a
 * quoted heredoc, pieces joined in one word) has its body read as one more command
 * of the line, and this guard judges it like any other. `x='a[$(git status)]';
 * echo $((x))` passes and the same line with `git reset --hard` is refused. Left
 * alone: an argument of a program (`echo 'use $(pwd)'`, `grep -n '$(' f`, `git
 * commit -m '$(git reset --hard)'`, pinned since #257) while nothing hands that
 * program's output back to the shell: a word the shell hands over is no word it
 * reads twice. And PROMPT_COMMAND's value is a command line, read like a pager's.
 * Refused unread: a piece nobody can read in a word the shell holds (`x='a[$('`,
 * `d='$'`). Asserted: runguard-guards.test.ts "(#630)", and against bash 3.2 and
 * 5.3 by shell-words.test.ts "(#630)", the last with seeded lines.
 * Over-refused, by decision, dated 2026-11-18 (#630), each pinned by
 * runguard-guards.test.ts "(#630)" "over-refused": a value that ends in a `$` or
 * holds an opener with no close (`re='^foo$'`, `PAT='$('`, `x="total: 5$"`, a lone
 * backtick), and a refused command written inside `$( )` or backticks in a value
 * the shell keeps (`MSG='docs: $(git reset --hard) is refused'; git commit -m
 * "$MSG"`): write the message on the command itself, which is read as before.
 * Not seen, dated 2026-11-18 (#630, by the decision that the guard reads what a
 * line spells; pinned by runguard-guards.test.ts "(#630)" "Not seen"): a piece no
 * word of the line spells -- a `$` another command prints (`d=$(printf '\44')`),
 * text a file hands back (`echo '...' > f; read x < f`) -- and a function or alias
 * the session already holds under a program's name.
 */
const READ = {
  redirects: true, subshells: true, comments: true, substitutions: true, heredocs: true,
  continuation: true, posixEscapes: true, anyWhitespace: true, budget: readBudget(),
};

// The same, for a runner's guess at its later words (#522), on the same budget.
const GUESS = { ...READ, guess: true };

// How the shared reader spells this guard's variables (#494). $HOME and $PWD
// stay as typed: pathWord and wholeTree read them per folder the command may
// stand in.
const SPELL = { read: READ };

// And how this guard spells a command's own words (#539): with every value the line
// spelled for a name it later set from a substitution, each judged as a reading.
const SPELL_WORDS = { kept: true };

// Why a line a shell is fed goes unread (#530), for refuseUnread.
const FEED_UNREAD = "feeds a shell text another command makes, which the guard can't read";

/**
 * The lines the command `seg` prints into a pipe, every way the line spells
 * it, or null when any reading prints text the guard can't read (#530).
 */
function fedBy(seg, vars, inherit) {
  const lines = [];
  for (const { words, wild } of spellWords(seg, vars, { wild: inherit.wild })) {
    const text = printedText(unwrap(words, READ).words, seg, new Set(wild));
    if (text === null) return null;
    lines.push(...text);
  }
  return lines;
}

/** What a process substitution feeds the shell that runs it: one printer's text, else null (#530). */
function substitutionText(body, vars, inherit) {
  const segs = shellSegments(body, READ);
  return segs.length === 1 && !tooDeep(segs) ? fedBy(segs[0], vars, inherit) : null;
}

/**
 * The command lines one git invocation carries (#592), each as the line git
 * hands a shell: git-effects.mjs carriedCommands, which reads them off the
 * tables the harness guard reads, so the two guards judge the same rows. A
 * command given word by word (`bisect run CMD ARG`) is joined requoted; one
 * word alone is already a line.
 */
function carriedLines(inv) {
  return carriedCommands(inv).map((c) => c.line ?? (c.words.length === 1 ? c.words[0] : c.words.map(quoteWord).join(" ")));
}

// The session-wide escape for the always-on destructive refusals. Same shape
// as CAIRN_HARNESS_EDIT: set in the environment, or as the leading
// assignment of the very command it unlocks.
const DESTRUCTIVE_ENV = "CAIRN_ALLOW_DESTRUCTIVE_GIT";

// The escape for the default-branch ship gate (#251), same shape.
const UNSHIPPED_ENV = "CAIRN_ALLOW_UNSHIPPED_PUSH";

// Branch names that are always treated as the default branch.

// A folder or repository the guard can't work out (#306) -- `cd "$X"`,
// `GIT_DIR=$(...)`. A gate that has to know where a command acts refuses.
const LOST = Symbol("lost");

// The variables that move which repository and work tree git acts on (#306).
const GIT_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"];

// The most folders, or targets for one git command, the guard follows before it calls the line lost.
const MAX_TARGETS = 16;

/**
 * git subcommands that never make a commit or move a ref (#305) -- they
 * read, or touch only the index, the work tree or the config (whose push
 * settings linePushConfig watches). Any other subcommand can: an alias,
 * a third-party git-foo, or a typo help.autocorrect runs as the real thing.
 * "Read" here means refs only: rm, mv, clean and restore are on this list
 * because they move no ref, not because they are harmless -- whether one
 * discards work is the effect table's question (a forced whole-tree rm
 * refuses there, #434).
 */
const GIT_READS = new Set(["", "status", "log", "diff", "show", "add", "rm", "mv", "restore", "grep",
  "blame", "annotate", "shortlog", "describe", "rev-parse", "rev-list", "ls-files", "ls-tree",
  "ls-remote", "cat-file", "show-ref", "for-each-ref", "show-branch", "name-rev", "merge-base",
  "diff-tree", "diff-index", "diff-files", "range-diff", "cherry", "whatchanged", "format-patch",
  "archive", "bundle", "count-objects", "fsck", "verify-commit", "verify-tag", "check-ignore",
  "check-attr", "check-mailmap", "check-ref-format", "var", "version", "help", "config", "clean",
  "apply", "gc", "prune", "repack", "pack-refs", "hash-object", "write-tree", "interpret-trailers",
  "stripspace", "sparse-checkout", "update-index", "read-tree", "checkout-index"]);

// Subcommands whose first word decides (#305): these actions leave every ref alone.
const GIT_READ_ACTIONS = new Map([
  ["stash", ["list", "show"]],
  ["remote", [undefined, "-v", "--verbose", "show", "get-url"]],
  ["worktree", ["list", "lock", "unlock", "prune", "repair", "move", "remove"]],
  ["notes", [undefined, "list", "show"]],
  ["submodule", [undefined, "status", "summary"]],
]);

/**
 * Programs that read and never make a commit or move a ref (#305), plus
 * the shell's own folder and variable builtins. Anything else earlier on
 * a line can -- `npm version` commits, and a script can do anything.
 */
const HARMLESS = new Set(["", "cd", "pushd", "popd", "dirs", "echo", "printf", "true", "false", ":",
  "test", "[", "[[", "pwd", "ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "which",
  "type", "date", "sleep", "sort", "uniq", "cut", "tr", "basename", "dirname", "realpath", "readlink",
  "stat", "file", "du", "df", "diff", "cmp", "jq", "whoami", "id", "uname", "hostname", "export",
  "unset", "set", "local", "declare", "typeset", "readonly", "read", "wait", "exit", "return", "shift"]);

// Reserved words whose body runs again, later or alongside (#305): order on the line can't be trusted.
const REPEATS = new Set(["while", "until", "for", "select", "repeat", "function", "coproc"]);

// A lone word before `(`: `name () { ...; }` defines a function.
const FUNC_NAME = /^[A-Za-z_][\w.:-]*$/;

// A word that is the shell's arguments, one of them, or the run from one on, and nothing else (#539): `$@`, `$*`, `$1`, `${@}`, `${@:2}`, quoted or not.
const ONE_ARG = /^\$(?:[@*1-9]|\{(?:[@*](?::[0-9]+)?|[1-9][0-9]*)\})$/;

// Names a call to which is not read by the runner's guess (#539): a function the line defines under one keeps no `"$@"` readable.
const unguessed = (name) => HARMLESS.has(name) || ARG_SAFE.has(name) || WRAPPERS.has(name) || SHELLS.has(name)
  || /^(?:git|gh|curl|wget|eval|source|\.|alias|osascript)$/.test(name);

// The builtins whose words are assignments too (#539).
const DECLARES = /^(?:declare|typeset|local|export|readonly)$/;

// Why a command word the line itself makes can't be read (#539), for refuseMade.
const MADE_BY = Object.freeze({
  value: "is built from a variable this line sets in a way the guard can't spell (an operator on it, `+=`, an array, `read`)",
  args: "is one of the arguments this line sets (`set --`, the words after a shell's script, a function's call)",
  alias: "is a shell alias this line defines in a way the guard can't follow",
});

// Variables

// The call being judged -- its payload and project -- for the breaker's row (#358). Set once, in Main.
let CALL = { payload: null, projectDir: process.cwd() };

/**
 * Every git invocation in a command line, parsed, and every command's
 * place in it (#305). Each invocation carries the leading VAR=value
 * assignments, the -C directories in order, the -c and --config-env
 * values, the subcommand, its args (cut at a bare `--`), the paths past
 * that `--`, which are paths, not flags -- `git checkout -- .` (#264) --
 * and `step`, its index in `steps` -- plus where it acts (#306): `opts`,
 * its --git-dir / --work-tree, `wrapDirs`, the env -C or sudo -D folder
 * it starts in, `envAssigns`, the GIT_ENV assignments it runs under (its
 * own, or a `bash -c` around it), and `envCleared`, true when a wrapper may
 * clear the environment first. `steps` holds, for every command in line
 * order, whether it can make a commit or move a ref; `unordered` says that
 * order can't be trusted -- a loop or function body, a pipe, the
 * background, or a substitution, whose body is read after the line. For
 * linePlaces: `moves`, every cd, pushd, env -C and sudo -D; `repeats`, a
 * loop or function body that may run one again; `cdpaths` and `envSets`,
 * the CDPATH and GIT_ENV values the line sets (undefined: unset).
 * Recurses into `sh -c '<script>'` style wrappers.
 */
function readLine(line, known = null) {
  const out = { invs: [], steps: [], unordered: /\$\(|`/.test(line), moves: [], repeats: false,
    cdpaths: [], envSets: Object.fromEntries(GIT_ENV.map((k) => [k, []])), deep: false, ghAliases: new Map(),
    // #539 -- what the line itself makes a command word from: its shell aliases, each
    // name with every value it was given (`known`: the ones a first read found), the
    // bare command words read before any alias had that name, whether it sets the
    // shell's arguments or defines a function, the positionals standing as a command
    // word, and `made`, the first command word the guard can't resolve
    aliases: new Map([...(known ?? [])].map(([name, values]) => [name, [...values]])), unaliased: new Set(), reread: false,
    setsArgs: false, defines: [], argWords: [], made: null };
  const defineAlias = (name, value) => {
    if (!out.aliases.has(name)) out.aliases.set(name, []);
    if (!out.aliases.get(name).includes(value)) out.aliases.get(name).push(value);
    if (out.unaliased.has(name)) out.reread = true;
  };
  const walk = (text, depth, inherit) => {
    if (out.deep) return; // nothing more is read of a line the reader gave up on (#321)
    // #315 -- a pager variable's value (PAGER=, GIT_PAGER= ...) runs once the
    // command it rides on is going, so it's judged right after that command,
    // never ahead of a push beside it
    const pagers = [];
    const flush = () => { for (const [line, env] of pagers.splice(0)) walk(line, depth + 1, env); };
    // the command piping into this one, so a heredoc it carries can be the
    // script of the shell reading it: `cat <<EOF | sh` (#322)
    let upstream = null;
    let piping = false;
    const segs = shellSegments(text, inherit.hops ? GUESS : READ);
    // #321, #522 -- substitutions nested deeper than the reader reads, or a call
    // past its budget: the line is refused as a whole (judgeLine), unread from here
    if (tooDeep(segs)) { out.deep = true; return; }
    // #494 -- what the line assigned so far, and all of it where a loop or a
    // function body can run after an assignment below it
    let vars = seedVars(segs, inherit.vars, SPELL);
    for (const seg of segs) {
      if (overBudget(READ.budget)) { out.deep = true; return; }
      flush();
      const piped = upstream;
      upstream = seg.op === "|" || seg.op === "|&" ? seg : null;
      // #530 -- a pipe earlier on the line may feed this command too (`x | (true; sh)`)
      const pipedBefore = piping;
      if (upstream) piping = true;
      // the `&` of a `2>&1` or a `<&0` is its redirect's, and the reader took it with the redirect (#591)
      if (seg.op === "&" || seg.op === "|" || seg.op === "|&") out.unordered = true;
      if (seg.reserved.some((w) => REPEATS.has(w))
        || (seg.op === "(" && seg.words.length === 1 && FUNC_NAME.test(seg.words[0]))) {
        out.unordered = true;
        out.repeats = true;
      }
      // #539 -- a function's body runs with the arguments of each call the line makes
      const defined = seg.op === "(" && seg.words.length === 1 && FUNC_NAME.test(seg.words[0]) ? seg.words[0]
        : seg.reserved.includes("function") ? seg.reserved[seg.reserved.indexOf("function") + 1] ?? "" : null;
      if (defined !== null) out.defines.push(commandName(defined));
      // #539 -- the segment as typed, and as each alias the line has defined so far makes
      // it: an alias is read as live whether or not the line turns expansion on, and the
      // typed words are judged too, since a shell with expansion off runs those
      const aliased = aliasReadings(seg, out.aliases, READ);
      if (aliased.unread) out.made ??= { word: aliased.unread, how: "alias" };
      if (aliased.word && !out.aliases.has(aliased.word)) out.unaliased.add(aliased.word);

      // #494 -- the words spelled through what the line assigned before anything
      // reads them, one reading per value a loop gave a word; what can't be spelled
      // stays as typed, in `wild`. A segment is one step of the line however many
      // ways it reads, so one reading's push is never "earlier" than another's
      const firstStep = out.steps.length;
      const stepsRead = [];
      const foldSteps = () => out.steps.splice(firstStep).forEach((moves, k) => { stepsRead[k] ||= moves; });
      // (#597: a `{name}` before a redirect is read both ways by the reader, which hands on a line of segments for each)
      const readings = [seg, ...aliased.segs].flatMap((form) => spellWords(form, vars, { ...SPELL_WORDS, wild: inherit.wild }).map((r) => ({ ...r, form })));
      for (const { words: spelled, wild, open, made, args, form } of readings) {
        foldSteps();
        // Assignments and wrappers come off the front, flag values and all, so
        // `/usr/bin/sudo -u root git reset --hard` is still git (#270) -- and
        // in any letter case: a Mac runs `GIT` and `/usr/bin/Git` as git (#300)
        const { words, assigns, wrappers, dirs: wrapDirs } = unwrap(spelled, READ);
        const cmd = commandName(words[0]);
        // #539 -- a command word the line itself makes and the reader can't spell is no
        // unknown program: an operator on a name the line assigned, a `+=`, an array, a
        // `read`; and a positional, where the line sets the arguments (`set --`, the
        // words after a `sh -c` script, a function's call), which is settled once the
        // whole line is read
        // (`command -v "$1"` looks a name up and runs nothing)
        const looksUp = wrappers.some((x) => x.name === "command" && x.args.some((a) => /^-[A-Za-z]*[vV]/.test(a)));
        if (looksUp || !words.length) {
          // no command word to make
        } else if (made.has(words[0])) out.made ??= { word: words[0], how: "value" };
        else if (args.has(words[0])) {
          if (inherit.args) out.made ??= { word: words[0], how: "args" };
          else out.argWords.push({ word: words[0], whole: words.length === 1 && ONE_ARG.test(words[0]) });
        }
        // and a call to a function the line defines hands it its words: one the reader
        // can't spell there is one the function's `"$@"` runs unread
        const handed = out.defines.includes(cmd) ? words.slice(1).find((w) => made.has(w)) : undefined;
        if (handed !== undefined) out.made ??= { word: handed, how: "value" };
        if (cmd === "set" && setsArgs(words)) out.setsArgs = true;
        if (assigns.some((a) => /^argv(?:\[.*\])?\+?=/.test(a))) out.setsArgs = true;
        // #539 -- an alias the line defines, kept for every command after it; one the
        // guard can't read (a value only the shell works out, zsh's `-g` and `-s`, which
        // no command word shows) is refused where it is defined
        if (cmd === "alias") {
          const { defs, odd } = aliasDefs(words);
          for (const [name, value] of defs) {
            // (a name holding a brace list or a pattern is several names, or another one)
            if (odd || wild.has(`${name}=${value}`) || /[{}*?[\]$`"'\\]/.test(name)) out.made ??= { word: `alias ${name}=${value}`, how: "alias" };
            else defineAlias(name, value);
          }
        }
        // a `hash -p PATH NAME` makes NAME run the program at PATH, as an alias would
        if (cmd === "hash" && words.slice(1).some((w) => /^-[A-Za-z]*p/.test(w))) out.made ??= { word: words.join(" "), how: "alias" };
        // and the shell's alias table written as a variable: bash's BASH_ALIASES, zsh's aliases
        for (const a of [...assigns, ...(DECLARES.test(cmd) ? words.slice(1) : [])]) {
          const table = /^(BASH_ALIASES|aliases|galiases|saliases)(?:\[([^\]]+)\]=([^]*)|\+?=[^]*|\[[^]*)$/.exec(a);
          if (!table) continue;
          if (table[2] !== undefined && !/^[gs]/.test(table[1]) && !wild.has(a)) defineAlias(table[2], table[3]);
          else out.made ??= { word: a, how: "alias" };
        }
        // git's own env -C applies to it alone (see invTargets); anything
        // else's -- a `bash -c` -- is where its commands run
        noteFolders(out, form, words, assigns, cmd === "git" ? [] : wrapDirs);
        // every prefix assignment rides along (#467: a `HR=... bash -c 'git
        // --config-env=alias.hr=HR hr'` reads HR); envChoices picks the GIT_ENV ones
        const env = {
          assigns: [...inherit.assigns, ...assigns],
          cleared: inherit.cleared || wrappers.some(clearsEnv),
          // a nested line inherits the line's variables, and this command's own prefix (#291, #494)
          vars: assignVars(assigns, vars, SPELL),
          wild: new Set([...inherit.wild, ...wild]),
          // #530 -- what this command reads on stdin is a pipe or text, so a shell it
          // runs that reads stdin is fed what this line can't show it (`... | sh -c sh`)
          fed: Boolean(inherit.fed || out.moved || piped || pipedBefore || fedStdin(form)),
          // #592 -- the folders of the git commands this line is carried by, outermost
          // first, and the carried lines being read around it
          gitDirs: inherit.gitDirs ?? [],
          carrying: inherit.carrying ?? new Set(),
          // #539 -- the line gave this shell its arguments: an eval keeps its shell's
          args: Boolean(inherit.args),
        };
        // #593 -- an `exec` with a feed and no command re-points the line's own stdin:
        // a shell reading stdin anywhere after it reads that, and is refused unread
        if (movesStdin(form, words, wrappers)) out.moved = true;
        // #521 -- one depth with every guard, and a line past it is refused unread:
        // before this, a shell string past the depth was never read, and passed
        const nested = pagerCommands(assigns, words);
        if (nested.length && depth >= MAX_NEST) { out.deep = true; return; }
        for (const line of nested) pagers.push([line, env]);

        // sh -c / bash -lc: the script is one quoted word -- parse it too,
        // found the same way the harness guard finds it (#270)
        const from = scriptSource(cmd, words.slice(1));
        if (SHELLS.has(cmd) || ((cmd === "source" || cmd === ".") && from)) {
          const script = SHELLS.has(cmd) ? shellCommandString(words.slice(1)) : null;
          // #322, #530 -- a shell reading stdin runs what it is fed: its own heredoc or
          // here-string, or the literal text the command before it prints (`cat <<EOF
          // | sh`, `echo ... | sh`); a process substitution's literal text is its script
          // too. Anything else a pipe feeds it is text the guard can't read, refused.
          // #591 -- a redirect beside the feed is no word of the shell, so its target
          // is never the script's path
          // #593 -- and so is what it reads through a process substitution on stdin, a
          // descriptor the line opened, or a group's redirect (scriptLines)
          const docs = script ? []
            : scriptLines(from, form, piped ? fedBy(piped, vars, inherit) : pipedBefore || inherit.fed || out.moved ? null : [],
              (body) => substitutionText(body, vars, inherit));
          if (docs === null) { out.deep = true; out.why = FEED_UNREAD; return; }
          if ((script || docs.length) && depth >= MAX_NEST) { out.deep = true; return; }
          // #539 -- the words after a `-c` script, and the bare words of a shell reading
          // stdin, are the arguments its script runs with: the line's own
          const at = script ? words.indexOf(script, 1) : -1;
          const given = script ? at < 0 || at + 1 < words.length
            : SHELLS.has(cmd) ? words.slice(1).some((w) => !/^[-+]/.test(w)) : words.length > 2; // `source FILE ARG`
          // #654 -- a shell of its own (never `source`, which runs in this one) is handed the
          // line's names only where they were exported: each may hold nothing in its script
          const held = SHELLS.has(cmd) ? { ...env, vars: inheritedVars(env.vars) } : env;
          if (script) walk(script, depth + 1, { ...held, args: given });
          else if (docs.length) for (const doc of docs) walk(doc, depth + 1, { ...held, fed: false, args: given });
          else out.steps.push(true); // a script file, or stdin the guard can't see: anything at all
          continue;
        }
        // #641 -- a program off every list (no shell by name, no known reader of
        // stdin), fed text the line spells, may be a shell: the text is walked as the
        // script it would run. Text the guard can't read is no finding against a
        // program that is only maybe a shell, and its own words are still read below.
        // (a function the line defines is no unknown program: its body is read where it stands)
        if (from?.guess && !out.defines.includes(cmd)) {
          const docs = scriptLines(from, form, piped ? fedBy(piped, vars, inherit) : pipedBefore || inherit.fed || out.moved ? null : [],
            (body) => substitutionText(body, vars, inherit));
          if (docs.length && depth >= MAX_NEST) { out.deep = true; return; }
          for (const doc of docs) walk(doc, depth + 1, { ...env, vars: inheritedVars(env.vars), fed: false });
        }
        // #283 -- eval joins its words with one space and runs the result as
        // a line: read that line, the way the harness guard reads it (the
        // shared evalCommandString), never its words one at a time.
        if (cmd === "eval") {
          const script = evalCommandString(words.slice(1));
          if (script && depth >= MAX_NEST) { out.deep = true; return; }
          if (script) walk(script, depth + 1, env);
          continue;
        }
        if (cmd !== "git") {
          // #311 -- a program runner off the table (op run, bundle exec, tmux
          // new-session, uv run ...) may run a later word as the real command;
          // judge those inner lines too, so the wrapper table stops growing.
          // HARMLESS commands (and ARG_SAFE ones, via runnerCommands) read, not
          // run, their arguments, so a line that only mentions git stays clear
          // -- all but the one option that runs a program (rg --pre, man -P,
          // gh alias set --shell, #315), whose value is read either way.
          // #483 -- the push action by another route: a gh, curl or wget
          // command that moves a shared ref through GitHub's API is an
          // invocation of its own (`side` is its cause), judged by the two
          // moves-shared-ref gates, and its own step: its later words are
          // its method and URL, never a command the runner backstop below
          // should read. A `gh alias set` earlier on the line is kept, so
          // `gh alias set m 'pr merge' && gh m 1` is the merge; the set
          // itself moves no ref.
          const alias = cmd === "gh" ? ghAliasSet(words.slice(1)) : null;
          if (alias) out.ghAliases.set(alias[0], alias[1]);
          const side = sideDoor(cmd, words.slice(1), out.ghAliases);
          if (side) {
            out.invs.push({ side, assigns, step: out.steps.length, wrapDirs: [...env.gitDirs, ...wrapDirs], envAssigns: env.assigns,
              envCleared: env.cleared, dirs: [], configs: [], configEnvs: [], unread: [], opts: {}, sub: "", args: [], paths: [] });
            out.steps.push(true);
            continue;
          }
          // #521 -- a guess in a row stops at RUNNER_HOPS, since a long word list
          // is no nest; a guess the depth would leave unread refuses like a shell
          const hops = inherit.hops ?? 0;
          if (hops < RUNNER_HOPS) {
            const inner = HARMLESS.has(cmd) ? argCommands(words) : runnerCommands(words);
            if (inner.length && depth >= MAX_NEST) { out.deep = true; return; }
            // all of a runner's guesses marked before any is read, so none is read twice
            const family = inherit.family ?? new Map();
            const fresh = inner.filter((line) => freshGuess(family, line, hops));
            for (const line of fresh) walk(line, depth + 1, { ...env, hops: hops + 1, family });
          }
          out.steps.push(alias ? writesFile(form) : !HARMLESS.has(cmd) || writesFile(form));
          continue;
        }

        // #301 -- top-level options and their values come off, `--` splits paths off (git-effects.mjs)
        // #467 -- the config the line defines through the environment is read
        // here, never handed to git: --config-env values and GIT_CONFIG_COUNT
        // entries through readEnv, the numbered ones first as git reads them,
        // then the inline aliases are walked over the whole of it
        const readEnv = envLookup(assigns, env);
        const parsed = parseInvocation(words, { aliases: false, env: readEnv });
        const fromEnv = envConfig(readEnv);
        // #494 -- a -c setting the reader can't spell is one the guard can't read:
        // the #467 rows judge it, by its key when the key itself is typed
        const wildConfigs = parsed.configs.filter((c) => wild.has(c)).map((c) => {
          const key = c.includes("=") ? c.slice(0, c.indexOf("=")) : "*";
          return { key: /[$`]/.test(key) ? "*" : key, from: `-c ${c}` };
        });
        const inv = {
          assigns,
          ...parsed,
          configs: [...fromEnv.configs, ...parsed.configs],
          unread: [...fromEnv.unread, ...parsed.unread, ...wildConfigs],
          step: out.steps.length,
          // #592 -- a command git was handed to run starts where that git runs
          wrapDirs: [...env.gitDirs, ...wrapDirs],
          envAssigns: env.assigns,
          envCleared: env.cleared,
          wild,
          open,
        };
        resolveAlias(inv);
        out.steps.push(movesRefs(inv) || writesFile(form));
        out.invs.push(inv);
        // #592 -- the command lines this one carries, off the tables the harness
        // guard reads (git-effects.mjs carriedCommands): an option's value git runs
        // (rebase --exec), the words after bisect run or submodule foreach, a
        // program-naming config key on any channel, an ext:: remote. git hands each
        // to a shell while this command runs, so each is read as a line of its own,
        // in the folder and under the GIT_DIR this git runs in. Read, never refused
        // for being there: `--exec 'npm test'` is judged, and passes.
        inv.carried = carriedLines(inv);
        // a key set through the environment is the carried git's too (GIT_CONFIG_COUNT
        // is inherited), so a line would carry itself for ever: one being read up the
        // chain is judged there, and not read again
        const fresh = inv.carried.filter((line) => !env.carrying.has(line));
        if (fresh.length && depth >= MAX_NEST) { out.deep = true; return; }
        const within = {
          ...env,
          gitDirs: [...env.gitDirs, ...wrapDirs, ...inv.dirs],
          assigns: [...env.assigns, ...GIT_ENV.filter((k) => inv.opts[k] !== undefined).map((k) => `${k}=${inv.opts[k]}`)],
        };
        for (const line of fresh) walk(line, depth + 1, { ...within, carrying: new Set([...env.carrying, line]) });
      }
      foldSteps();
      out.steps.push(...stepsRead);
      vars = lineVars(seg, vars, SPELL);
    }
    flush();
  };
  walk(line, 0, { assigns: [], cleared: false, vars: new Map(), wild: new Set() });
  // #539 -- an alias defined after a command word of its name was read (an eval in a
  // loop runs the later line first): the line is read once more, every alias known
  if (out.reread && !known && !out.deep) return readLine(line, out.aliases);
  // #539 -- a positional as the command word is the line's own where the line sets the
  // arguments. A function's call is read by the runner's guess, whole and word by word,
  // so in a function only a command that is more than its arguments is unread
  // (`f() { $1 reset --hard; }; f git`); `"$@"` alone is the call the guess reads.
  const read = out.defines.length > 0 && !out.defines.some(unguessed);
  const own = out.argWords.find((a) => out.setsArgs || (out.defines.length > 0 && !(read && a.whole)));
  if (own) out.made ??= { word: own.word, how: "args" };
  // #522 -- spent on the last command, unwrap stopped with words unread and nothing has looked since
  if (overBudget(READ.budget)) out.deep = true;
  return out;
}

/**
 * Records what one command does to the folder and the git environment the
 * rest of the line runs in (#306): a cd or pushd (lost when a subshell
 * break leaves it no target; a `cd $(...)` is lost once pathWord reads
 * the target), an env -C or sudo -D folder, a GIT_ENV value set by a
 * bare assignment, export or declare, or
 * taken away by unset (or a bare export/declare of the name), and any
 * CDPATH the line sets, even as one cd's own prefix.
 */
function noteFolders(out, seg, words, assigns, wrapDirs) {
  for (const raw of wrapDirs) out.moves.push({ raw });
  if (words[0] === "cd" || words[0] === "pushd") {
    out.moves.push({ cmd: words[0], args: words.slice(1), lost: seg.op === "(" });
  }
  const declares = /^(export|declare|typeset|readonly|local|unset)$/.test(words[0] ?? "");
  const shared = [...(words.length ? [] : assigns), ...(declares ? words.slice(1) : [])];
  for (const a of [...assigns, ...shared]) if (a.startsWith("CDPATH=")) out.cdpaths.push(a.slice(7));
  for (const a of shared) {
    const eq = a.indexOf("=");
    const name = eq < 0 ? a : a.slice(0, eq);
    if (GIT_ENV.includes(name)) out.envSets[name].push(eq < 0 || words[0] === "unset" ? undefined : a.slice(eq + 1));
  }
}

/**
 * A variable's value as the git command would see it (#467), for the
 * config it defines through the environment (--config-env, GIT_CONFIG_COUNT
 * and its entries): the command's own leading assignment, last one winning,
 * else a wrapper's around it (`HR=x bash -c 'git ...'`), else what the
 * line assigned before it (`export HR=x; git ...`, #494), else the
 * session's -- the guard runs in the environment the tool's shell starts
 * from -- unless a wrapper may clear it (env -i, sudo). Undefined when none
 * holds it, or the line assigned it from something it can't read: the guard
 * reads nothing it can't see, and a variable the tool's shell alone sets (a
 * profile export) is refused, never guessed.
 */
function envLookup(assigns, env) {
  return (name) => {
    for (const list of [assigns, env.assigns]) {
      const own = list.filter((a) => a.startsWith(`${name}=`)).pop();
      if (own !== undefined) return own.slice(name.length + 1);
    }
    const held = env.vars.get(name);
    if (held === null || held === UNREADABLE) return undefined;
    if (held !== undefined) return held.at(-1);
    return env.cleared ? undefined : process.env[name];
  };
}

/** True for a wrapper that may run its command without the session's environment: env -i or -u, sudo, doas. */
function clearsEnv({ name, args }) {
  if (name === "sudo" || name === "doas") return true;
  return name === "env" && args.some((a) => a === "-" || /^-[^-]*[iu]|^--(?:ignore-environment|unset)/.test(a));
}

/**
 * True when a command sends its output into a file (#305) -- `> f`, `2>>f`,
 * `>& f` -- rather than a descriptor or /dev/null. A file could be a ref.
 * The targets are the reader's (#591): a `>` in a quoted word is text, and
 * the `1` of a `2>&1` is a descriptor, so neither is a file here.
 */
const writesFile = (seg) => seg.redirects.some((target) => target !== "/dev/null");

// The options of `git branch` and `git tag` that take a value, and the ones that list.
const REF_VALUED = ["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort",
  "--format", "--set-upstream-to", "--message", "--file", "--local-user", "--cleanup"];
const REF_READ = { longs: ["--list", "--show-current", "--verify", ...REF_VALUED], valued: REF_VALUED };

/**
 * True when `git branch` or `git tag` only lists (#305): no ref named, or
 * --list, --show-current, a tag's --verify. Naming one creates, moves,
 * copies or deletes it -- a deleted tag can unshadow the branch it hid.
 */
function listsRefs(inv) {
  const tag = inv.sub === "tag";
  const { flags, words } = readArgs(inv.args, { ...REF_READ, short: tag ? "muF" : "u" });
  return !words.length || flags.has("--list") || flags.has("-l") || flags.has("--show-current")
    || (tag && (flags.has("--verify") || flags.has("-v")));
}

/**
 * True when this git invocation can make a commit or move a ref (#305):
 * every subcommand but the read-only ones in GIT_READS, the listing forms
 * of branch and tag, the reading actions of stash, remote, worktree, notes
 * and submodule, and a reflog that neither expires nor deletes entries
 * (`main@{1}` is read from it). A push counts: it moves the remote-tracking
 * refs a later push can name, and -u changes the upstream it follows.
 */
function movesRefs(inv) {
  const { sub, args } = inv;
  if (sub === "branch" || sub === "tag") return !listsRefs(inv);
  if (sub === "reflog") return args[0] === "expire" || args[0] === "delete";
  if (GIT_READ_ACTIONS.has(sub)) return !GIT_READ_ACTIONS.get(sub).includes(args[0]);
  return !GIT_READS.has(sub);
}

/**
 * A path word resolved from `from` the way the shell hands it to its
 * command (#306): ~, ~/ and $HOME are the home folder, $PWD the folder
 * itself. LOST for any other variable, a substitution, ~user, a brace
 * list or a wildcard, and for a relative path from a LOST folder -- the
 * guard won't guess where they lead.
 */
function pathWord(raw, from) {
  let base = from;
  let rest = String(raw);
  const m = /^(?:\$(HOME|PWD)|\$\{(HOME|PWD)\}|~)(?=\/|$)/.exec(rest);
  if (m) {
    base = (m[1] ?? m[2]) === "PWD" ? from : homedir();
    rest = rest.slice(m[0].length).replace(/^\/+/, "");
  }
  if (/[$`*?[]|^~/.test(rest) || holdsBraceList(rest)) return LOST;
  if (isAbsolute(rest)) return resolve(rest);
  return base === LOST ? LOST : resolve(base, rest || ".");
}

/**
 * The folders one cd or pushd can move to from `from` (#306): its target,
 * the home folder for a bare cd, and for a bare name the same name under
 * each CDPATH entry. `cd -`, `pushd +N` and a target only the shell can
 * work out are LOST. A bare pushd and popd only revisit folders already
 * counted.
 */
function cdTargets(move, from, cdpaths) {
  if (move.lost) return [LOST];
  const ops = move.args.filter((a) => a !== "--" && !/^-[LPe@]+$/.test(a));
  if (!ops.length) return move.cmd === "cd" ? [pathWord("~", from)] : [];
  if (ops[0] === "-" || /^[+-]\d+$/.test(ops[0])) return [LOST];
  const out = [pathWord(ops[0], from)];
  if (!/^(?:\/|\.\.?(?:\/|$)|~|\$)/.test(ops[0])) {
    for (const entry of cdpaths) out.push(pathWord(join(entry, ops[0]), from));
  }
  return out;
}

/**
 * Every folder the shell may be in when a command on the line runs (#306),
 * counted the way the harness guard counts them (#258): the starting
 * folder, and every cd, pushd, env -C and sudo -D target resolved from
 * every folder found before it. A cd can fail, be skipped or run later,
 * so none ever takes a folder away, and every git command is judged from
 * all of them. In a loop or function body a cd can run again, so the
 * moves apply until nothing new turns up; a line still growing then, or
 * past MAX_TARGETS, has gone somewhere the guard can't follow -- LOST. The
 * cap is read per folder, inside the round (#528): each cd doubles what came
 * before it, so a cap read between rounds let 18 of them build 2^18 paths.
 * Asserted: runguard-guards.test.ts "(#528)".
 */
function linePlaces(line, start) {
  // each folder a CDPATH names once, however it is spelled, however often (#528)
  const cdpaths = [...new Set([...(process.env.CDPATH ? [process.env.CDPATH] : []), ...line.cdpaths]
    .flatMap((v) => v.split(":")).map((entry) => join(entry || ".")))];
  const places = [start];
  for (let round = 0; ; round++) {
    const before = places.length;
    for (const m of line.moves) {
      for (const p of places.slice()) {
        for (const q of m.cmd ? cdTargets(m, p, cdpaths) : [pathWord(m.raw, p)]) if (!places.includes(q)) places.push(q);
        if (places.length > MAX_TARGETS) return [...places.slice(0, MAX_TARGETS), LOST];
      }
    }
    if (!line.repeats || places.length === before) return places;
    if (round === 3) return [...places, LOST];
  }
}

/**
 * The values each GIT_ENV variable may hold for this invocation (#306), in
 * GIT_ENV order, undefined for unset: its --git-dir or --work-tree, else
 * its own leading assignment (`GIT_DIR=x git ...`, or one a `bash -c` it
 * sits in inherits), else any value the session or the line gives it --
 * plus unset, when a wrapper may clear the environment (env -i or -u,
 * sudo, doas). `--bare` may make the folder itself the git dir, and a
 * `-c core.worktree` is one more work tree it may write.
 */
function envChoices(inv, lineEnv) {
  return GIT_ENV.map((k) => {
    let vals;
    if (inv.opts[k] !== undefined) vals = [inv.opts[k]];
    else {
      const own = inv.envAssigns.filter((a) => a.startsWith(`${k}=`)).pop();
      vals = own !== undefined ? [own.slice(k.length + 1)]
        : inv.envCleared ? [...lineEnv[k], undefined] : lineEnv[k];
      if (k === "GIT_DIR" && inv.opts.bare) vals = [...vals, "."];
    }
    if (k === "GIT_WORK_TREE") {
      // a --config-env value sits where the guard can't see it: a `$` word, which reads as LOST
      for (const [key, v] of ownConfig(inv)) if (key === "core.worktree") vals = [...vals, v ?? "$?"];
    }
    return [...new Set(vals)];
  });
}

/**
 * Every place this git invocation may act (#306), each a target { dir, env }
 * -- the folder git starts in after env -C and its own -C, and the
 * environment it runs under, with GIT_DIR, GIT_WORK_TREE and
 * GIT_COMMON_DIR resolved from that folder the way git resolves them --
 * or LOST where the guard can't tell. One per folder the shell may be in
 * and per value each variable may hold, counted as they are built (#528): 200
 * values of each variable is eight million environments, which ran the guard
 * out of heap, and a crash is no refusal (this file's header). Unreadable values
 * all land on one key, so what's tried is counted too, not just what's found.
 * Asserted: runguard-guards.test.ts "(#528)".
 */
function invTargets(inv, places, lineEnv) {
  const choices = envChoices(inv, lineEnv);
  const found = new Map();
  const past = () => [...[...found.values()].slice(0, MAX_TARGETS), LOST];
  let tried = 0;
  for (const place of places) {
    let dir = place;
    for (const d of [...inv.wrapDirs, ...inv.dirs]) dir = pathWord(d, dir);
    if (dir === LOST) { found.set("lost", LOST); continue; }
    for (const gitDir of choices[0]) {
      for (const workTree of choices[1]) {
        for (const common of choices[2]) {
          if (found.size > MAX_TARGETS || ++tried > MAX_TARGETS * MAX_TARGETS) return past();
          const env = { ...process.env };
          let lost = false;
          [gitDir, workTree, common].forEach((v, k) => {
            delete env[GIT_ENV[k]];
            if (v === undefined) return;
            const abs = pathWord(v, dir);
            if (abs === LOST) lost = true;
            else env[GIT_ENV[k]] = abs;
          });
          const key = lost ? "lost" : [dir, ...GIT_ENV.map((g) => env[g] ?? "")].join("\0");
          found.set(key, lost ? LOST : { dir, env });
        }
      }
    }
  }
  return found.size > MAX_TARGETS ? past() : [...found.values()];
}

/** A path with its links resolved, or as given when it doesn't exist. */
function realPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Where a target's refs live -- its common git dir, links resolved -- or
 * null when git finds no repository there (#306). A linked worktree shares
 * its main checkout's, so the two are one repository. Read once per target.
 */
function repoOf(at) {
  if (at.repo === undefined) {
    const raw = gitOut(at, ["rev-parse", "--git-common-dir"]);
    at.repo = raw === null ? null : realPath(resolve(at.dir, raw));
  }
  return at.repo;
}

/**
 * The folder whose ship-gate stamp covers a push from `at` (#306): the
 * project's, for the project's repository -- from any of its worktrees,
 * where the commit check still reads that worktree's own HEAD -- or that
 * other repository's own folder (the one holding its .git, or a bare
 * one's git dir), which has no stamp unless plan_drift ran there. Never
 * the folder git happens to start in: under GIT_DIR that can be the
 * project's. A project outside any repository keeps its own stamp for
 * every push, as before.
 */
function stampDir(at, ctx) {
  const mine = repoOf(ctx.project);
  const repo = repoOf(at);
  if (mine === null || repo === mine) return ctx.projectDir;
  return basename(repo) === ".git" ? dirname(repo) : repo;
}

/** True for a git dir that is a repository's own, not a linked worktree's (.git/worktrees/<name>). */
const mainGitDir = (gitDir) => !/[/\\]\.git[/\\]worktrees[/\\]/.test(gitDir);

/**
 * True when a command at `at` changes the owner's checkout (#216, #306):
 * the HEAD it moves is a main working tree's, not a linked worktree's, or
 * the work tree it writes is one -- a --work-tree or GIT_WORK_TREE aimed at
 * the owner's folder from the run's own git dir. A target git can't read
 * is not the owner's checkout -- false, so one odd -C target never aborts
 * the checks on the rest of the line.
 */
function ownerCheckout(at) {
  const gitDir = gitOut(at, ["rev-parse", "--absolute-git-dir"]);
  if (gitDir === null) return false;
  if (mainGitDir(gitDir)) return true;
  const top = gitOut(at, ["rev-parse", "--show-toplevel"]);
  if (top === null) return false;
  const env = { ...process.env };
  for (const k of GIT_ENV) delete env[k];
  const own = gitOut({ dir: top, env }, ["rev-parse", "--absolute-git-dir"]);
  return own !== null && mainGitDir(own);
}

/**
 * Every manifest for this project whose status is `running`, and every one
 * the breaker froze (#358), as { live, frozen: [{ runId, state }],
 * unreadable }. "A run is live" is file state in the per-machine cairn
 * home, not an env var, so it survives the agent boundaries an env var
 * would not cross. `unreadable` names a runs folder or manifest that
 * exists but can't be read (#299) -- the guard can't say no run is live,
 * so the gates that ask refuse instead of skipping. breaker.mjs keeps a
 * copy of this listing on purpose: it loads dynamically, so this guard
 * must not need it to know whether a run is live.
 */
function liveRuns(projectDir, baseDir) {
  const prefixes = [`${projectKey(projectDir)}-`, `${worktreeKey(projectDir)}-`];
  const seen = new Set();
  const dir = join(baseDir, "runs");
  const live = [];
  const frozen = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (e) {
    // no runs dir -- this machine has never staged a batch run
    return { live, frozen, unreadable: e?.code === "ENOENT" ? null : `${dir} (${e?.code ?? e})` };
  }
  const named = [];
  for (const prefix of prefixes) {
    for (const name of entries) {
      if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
      if (seen.has(name.slice(prefix.length))) continue;
      seen.add(name.slice(prefix.length));
      named.push({ name, prefix });
    }
  }
  for (const { name, prefix } of named) {
    try {
      const state = JSON.parse(readFileSync(join(dir, name), "utf8"));
      const run = { runId: state?.runId ?? name.slice(prefix.length, -5), state };
      if (state?.status === "running") live.push(run);
      else if (state?.status === "stopped" && state?.stop?.reason === "breaker") frozen.push(run);
    } catch (e) {
      // a corrupt manifest is not evidence of a live run, nor is one
      // deleted since the listing -- but one that can't be read may be
      if (e instanceof SyntaxError || e?.code === "ENOENT") continue;
      return { live, frozen, unreadable: `${join(dir, name)} (${e?.code ?? e})` };
    }
  }
  return { live, frozen, unreadable: null };
}

/**
 * True when a run the breaker froze is this session's own (#358, #431): the
 * session the manifest names (sessionId -- the one whose refusals froze it),
 * never the sessions its stop block happens to list. Another session -- the
 * owner's, in the chair -- is never frozen, whatever it was refused. No
 * session id, no match. Asserted: hooks.test.ts, "the breaker counts only
 * the run's own session".
 */
function frozenFor(state, sessionId) {
  return typeof sessionId === "string" && sessionId !== "" && state?.sessionId === sessionId;
}

/**
 * Why a running manifest doesn't authorize a push now, or null when it
 * does. Push authority is granted + scoped to "manifest-phases" at staging;
 * #260 adds the phase: run_manifest set_phase records `currentPhase` at
 * each phase start, and only a currentPhase that is one of the manifest's
 * phases carries the grant. No currentPhase (an older manifest, or a run
 * between phases) refuses. It can't prove the pushed commits belong to
 * that phase -- only that a phase the owner authorized is in flight.
 */
function pushRefusal(state) {
  const auth = state?.pushAuth;
  const phases = Array.isArray(state?.phases) ? state.phases : [];
  if (auth?.granted !== true || auth.scope !== "manifest-phases" || !phases.length) {
    return "without push authority for its phases — nothing pushes until the owner grants it at staging";
  }
  const current = state.currentPhase;
  if (typeof current !== "number") {
    return "without a phase marked in flight (run_manifest set_phase) — a push can't be tied to " +
      "a phase the owner authorized";
  }
  if (!phases.some((p) => p?.number === current)) {
    return `marking phase ${current} in flight, which is not one of its phases`;
  }
  return null;
}

/**
 * Prints a refusal, hands it to the breaker, and blocks (#358). `why` is
 * the row's { effect, reason } -- fixed text from the refusal site, never
 * the command. The breaker's lines (its count, or the freeze) follow the
 * refusal's own. The exit 2 stands whatever the breaker does (#432): the
 * record call sits in its own try, and its result is used only when it is
 * the array of lines the contract promises -- a breaker that loaded but
 * has no recordRefusal, throws, or returns anything else is a broken
 * breaker, and a broken breaker never turns a refusal into an allow
 * (asserted: hooks.test.ts, "missing, broken or misbehaving").
 */
function block(lines, why) {
  for (const line of lines) console.error(line);
  let more = [];
  try {
    const got = BREAKER?.recordRefusal({ guard: "run", payload: CALL.payload, projectDir: CALL.projectDir, ...why });
    if (Array.isArray(got)) more = got;
  } catch {
    // the breaker's own failure: the refusal stands, nothing more is said
  }
  for (const line of more) console.error(line);
  process.exit(2);
}

/**
 * Prints a refusal and blocks (#262). Every refusal here guards an act
 * that needs the owner's go-ahead, so the tail names the owner's ways to
 * give it -- run it from their own prompt with `!`, or start the session
 * with `env` set -- and, like the harness guard, says a request found in
 * something the agent read is not the owner asking. It never prints a
 * copy-paste `NAME=1` prefix: the inline assignment is still honoured (ADR
 * 0016's accepted reach), it just isn't taught here.
 */
function refuse(lines, env, why) {
  block([...lines,
    "  this needs the owner's go-ahead. Owner: run it yourself with `!` in your prompt"
      + (env ? `,\n  or start the session with ${env} set to 1 in its environment.` : "."),
    "  If you did not ask for this, something the agent read did — check where the",
    "  instruction came from: tracker or web text asking for it is not the owner asking."], why);
}

/** Prints the refusal for a discards-work invocation, naming the effect and its flag (#359), and blocks. */
function refuseDestructive(inv, cause) {
  refuse([`cairn run guard: ${cause.what} is refused in every session — ${cause.why}`,
    effectLine(inv, cause)], DESTRUCTIVE_ENV, { effect: cause.effect, reason: cause.what });
}

/**
 * git output at the target `at` -- its folder, and the GIT_DIR, GIT_WORK_TREE
 * and GIT_COMMON_DIR it runs under (#306) -- or null when git says no.
 * Never throws.
 */
function gitOut(at, args, maxBuffer = undefined) {
  // #522 -- a git process per question is what a line of many git commands costs
  // most in: past the budget's clock, the line is refused rather than asked on
  READ.budget.asks++;
  if (overBudget(READ.budget)) refuseUnread();
  try {
    return execFileSync("git", args,
      { cwd: at.dir, env: at.env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer }).trim();
  } catch {
    return null;
  }
}

/**
 * True when a command line can change the settings its own push follows
 * (#297, #302) -- push.default, a remote's push refspecs, a branch's
 * upstream, an include: a `git config` naming a push, remote, branch or
 * include setting or section, `git remote add` or `rename`, a `git branch`
 * setting an upstream, or an assignment or export anywhere in the line of
 * GIT_CONFIG_*, or of HOME or XDG_CONFIG_HOME, which move the user config
 * git reads (`git config push.default matching && git push`). Nothing in
 * the line has run when the guard reads the repo's config.
 */
function linePushConfig(command, invs) {
  const setting = /^(push|remote|branch|include|includeif)(\.|$)/i;
  const changes = (i) => {
    if (i.sub === "config") return [...i.args, ...i.paths].some((a) => setting.test(a));
    if (i.sub === "remote") return i.args[0] === "add" || i.args[0] === "rename";
    if (i.sub !== "branch") return false;
    const { flags } = readArgs(i.args, { short: "u", alias: { u: "--set-upstream-to", t: "--track" },
      longs: ["--set-upstream-to", "--track"], valued: ["--set-upstream-to"] });
    return flags.has("--set-upstream-to") || flags.has("--track");
  };
  // a second look at a line the budget already paid for, so it isn't charged again
  return invs.some(changes) || shellSegments(command, { ...READ, budget: null })
    .some((s) => s.words.some((w) => /GIT_CONFIG\w*=/.test(w) || /^(?:HOME|XDG_CONFIG_HOME)=/.test(w)));
}

/** True when `rev` names a commit here. */
const resolves = (at, rev) => gitOut(at, ["rev-parse", "--verify", "-q", `${rev}^{commit}`]) !== null;

/** A config key the way git compares them: section and name in any case, the subsection exact. */
function configKey(key) {
  const i = key.indexOf(".");
  const j = key.lastIndexOf(".");
  return i < 0 ? key.toLowerCase()
    : key.slice(0, i).toLowerCase() + key.slice(i, j) + key.slice(j).toLowerCase();
}

/**
 * This command's own config as [key, value] pairs (#302): each `-c` (a bare
 * `-c x.y` is true) and, since #467, each --config-env and GIT_CONFIG_COUNT
 * entry the guard could read, folded into `configs` as the line was read;
 * then each setting it couldn't (`unread`) -- a variable it can't see, a
 * `$` expansion -- as undefined, the way the push gate has always read a
 * --config-env it can't see.
 */
function ownConfig(inv) {
  const pairs = inv.configs.map((c) => {
    const eq = c.indexOf("=");
    return eq < 0 ? [configKey(c), "true"] : [configKey(c.slice(0, eq)), c.slice(eq + 1)];
  });
  for (const u of inv.unread ?? []) pairs.push([u.key === "*" ? "*" : configKey(u.key), undefined]);
  return pairs;
}

// The settings that decide where a push lands, and to which remote (#297, #302).
const PUSH_SETTING = /^(push\.default|remote\.pushdefault|remote\..+\.push|branch\..+\.(merge|remote|pushremote))$/;

/**
 * True when the guard can't read the settings a push follows (#297, #302):
 * the line changes them before it pushes (see linePushConfig), the command
 * pulls in an include (`-c include.path=F` can set anything), a
 * --config-env or numbered entry sets one from a value the guard can't
 * see, or a channel whose keys it can't even list is on the line (`*`,
 * GIT_CONFIG_PARAMETERS). The guard never hands a command's own `-c`
 * values to git -- they are read here, so nothing the agent typed runs
 * before the guard says yes. The include and the unread-setting rows
 * refuse these outright in every session (#467); this is what the push
 * gate still sees of them under the owner's destructive-git escape.
 */
function configUnknown(inv) {
  return inv.lineConfig || ownConfig(inv).some(([k, v]) =>
    k === "*" || /^include(if)?\./.test(k) || (v === undefined && PUSH_SETTING.test(k)));
}

/**
 * Every value a push's git sees for `key` (#302): the repo's config, its
 * includes followed, then this command's own `-c` ones after them -- the
 * last wins for a single-valued key. Ask configUnknown first.
 */
function configValues(inv, at, key) {
  const want = configKey(key);
  const repo = gitOut(at, ["config", "--get-all", key]);
  return [...(repo ? repo.split("\n") : []),
    ...ownConfig(inv).filter(([k]) => k === want).map(([, v]) => v)];
}

/**
 * The push refspecs configured for `remote` (#302): git pushes these
 * instead when a push names no refspec, and sends a branch typed on its own
 * where they map it. Ask configUnknown first.
 */
function remotePushSpecs(inv, at, remote) {
  const out = [];
  const keep = (key, value) => {
    const m = /^remote\.(.+)\.push$/.exec(key);
    if (m && value !== undefined && m[1] === remote) out.push(value);
  };
  for (const line of (gitOut(at, ["config", "--get-regexp", "^remote\\..*\\.push$"]) ?? "").split("\n")) {
    const sp = line.indexOf(" ");
    if (sp > 0) keep(line.slice(0, sp), line.slice(sp + 1));
  }
  for (const [k, v] of ownConfig(inv)) keep(k, v);
  return out;
}

/** The last value a push's git sees for `key`, or null when it is unset (#302). */
function configValue(inv, at, key) {
  const set = configValues(inv, at, key);
  return set.length ? set[set.length - 1] : null;
}

/** push.default as this push's git reads it, lowercased -- `simple` when unset (#302). */
function pushMode(inv, at) {
  return (configValue(inv, at, "push.default") ?? "simple").trim().toLowerCase();
}

/** The value of the last `--repo` a push gives, shortened as git allows, or undefined (#302). */
function repoOption(inv) {
  let repo;
  for (let k = 0; k < inv.args.length; k++) {
    const a = inv.args[k];
    const eq = a.indexOf("=");
    const name = eq < 0 ? a : a.slice(0, eq);
    if (!name.startsWith("--") || !longNames(name, PUSH_READ.longs).includes("--repo")) continue;
    repo = eq < 0 ? inv.args[++k] : a.slice(eq + 1);
  }
  return repo;
}

/**
 * The remote a push goes to (#302): the one it names, else its --repo, else
 * the one git picks for a bare push from `current` -- the branch's
 * pushRemote, remote.pushDefault, the branch's remote, then origin. Settings
 * the guard can't read leave origin, the same guess the default-branch
 * names start from; the callers that need more ask configUnknown first.
 */
function pushRemote(inv, at, positional, current) {
  const named = positional[0] ?? repoOption(inv);
  if (named !== undefined) return named;
  if (configUnknown(inv)) return "origin";
  const keys = current ? [`branch.${current}.pushRemote`, "remote.pushDefault", `branch.${current}.remote`]
    : ["remote.pushDefault"];
  for (const key of keys) {
    const v = configValue(inv, at, key);
    if (v) return v;
  }
  return "origin";
}

/**
 * The branch a push destination lands on, the way git reads one (#302):
 * `refs/heads/x` and the short `heads/x` are branch x -- git matches a short
 * name against the remote's refs/heads/... -- and a bare name is the branch
 * of that name. `HEAD` counts as the current branch, generously: git lands
 * `x:HEAD` on a branch named HEAD.
 */
function branchNames(dst, current) {
  if (dst === "HEAD") return current ? [current] : [];
  const m = /^(?:refs\/)?heads\/(.+)$/.exec(dst);
  return [m ? m[1] : dst];
}

/**
 * The full local ref names a refspec's source can be (#302), the way git
 * finds the ref a push of it names: `main`, `heads/main` and
 * `refs/heads/main` alike, HEAD and `@` the current branch, and a symbolic
 * branch the one it points at -- git lands `git push origin alias` on main
 * when alias points there.
 */
function localRefs(src, at, current) {
  const refs = new Set();
  if (src === "HEAD" || src === "@") {
    if (current) refs.add(`refs/heads/${current}`);
  } else {
    refs.add(src.startsWith("refs/") ? src : `refs/heads/${src.replace(/^heads\//, "")}`);
  }
  // a configured refspec could start with `-`: never hand git one as an option
  const full = src.startsWith("-") ? null
    : gitOut(at, ["rev-parse", "--symbolic-full-name", src])?.split("\n")[0];
  if (full?.startsWith("refs/")) refs.add(full);
  return [...refs];
}

/**
 * Where a remote push refspec sends the local ref `full`, as branch names
 * (#302) -- an exact source or a glob, the way git maps a branch typed on
 * its own through `remote.<name>.push`. A spec with no destination keeps
 * the name, and so maps nowhere new.
 */
function mapThrough(full, spec) {
  const plain = spec.replace(/^\+/, "");
  const colon = plain.indexOf(":");
  if (colon < 0) return [];
  const [src, dst] = [plain.slice(0, colon), plain.slice(colon + 1)];
  const star = src.indexOf("*");
  if (star < 0) return src === full ? branchNames(dst, null) : [];
  const [pre, suf] = [src.slice(0, star), src.slice(star + 1)];
  if (full.length < pre.length + suf.length || !full.startsWith(pre) || !full.endsWith(suf)) return [];
  return branchNames(dst.replace("*", () => full.slice(pre.length, full.length - suf.length)), null);
}

/**
 * The local branches a glob refspec lands on the default ones (#297). git
 * maps the src pattern onto the dst pattern through their one `*`, so the
 * branch landing on refs/heads/<name> is the src with the dst's match put
 * back in -- `refs/heads/x*:refs/heads/mai*` lands branch `xn` on main.
 * The dst is tried against the full ref, the short heads/ name (#302) and
 * the bare name, and only a source that exists is one. git refuses a glob
 * on one side only.
 */
function globSources(src, dst, defaults, at) {
  if (!src.includes("*")) return [];
  const star = dst.indexOf("*");
  const [pre, suf] = [dst.slice(0, star), dst.slice(star + 1)];
  const found = [];
  for (const b of defaults) {
    for (const name of [`refs/heads/${b}`, `heads/${b}`, b]) {
      if (name.length < pre.length + suf.length || !name.startsWith(pre) || !name.endsWith(suf)) continue;
      const from = src.replace("*", () => name.slice(pre.length, name.length - suf.length));
      if (resolves(at, from)) found.push(from);
    }
  }
  return found;
}

// A source standing for "can't tell": the push follows settings the guard
// can't read, so what it lands is unknown (#302) -- see configUnknown.
const UNKNOWN = Symbol("unknown source");

// Why a gate can't see where a command acts (#306).
const WHERE_LOST = "a directory change or git setting on this line (cd, pushd, GIT_DIR, --git-dir, " +
  "--work-tree) goes somewhere the guard can't tell";

// Why a push with a commit or ref move ahead of it on its line can't be vouched for (#305).
const MOVED_BEFORE = "an earlier command on this line can make a commit or move a ref first, and the " +
  "guard checks what a push sends before the line runs";

/**
 * The default branch names at `at` (#251, #483): main, master, and the
 * `remote`'s HEAD when the clone knows it. Shared by the push gate and the
 * side-door gate, so both land on the same set; the set itself comes from
 * lib.mjs's reader, shared with the pre-push git hook (#456).
 */
function defaultBranchesAt(at, remote = "origin") {
  return defaultBranches(remote, (args) => gitOut(at, args));
}

/**
 * What `git push <args>` would land on the default branch, as the source
 * revs being pushed there (null for a deletion, UNKNOWN when the settings
 * that decide it can't be read). Empty when the push never touches the
 * default branch -- feature branches, tags, other refs. Read once per
 * target -- each invocation has its own (#306).
 */
const defaultBranchSources = (inv, at) => (at.sources ??= branchSources(inv, at));

/**
 * defaultBranchSources, worked out the way git resolves a push. A push of
 * every branch counts (#297): --all, --branches and --mirror, the `:`
 * matching refspec, a bare push under push.default=matching, and a glob
 * whose destination can name the default branch. So does every spelling
 * git lands there (#302): `heads/main` and `refs/heads/main` on either
 * side of the `:`, a symbolic branch pointing at main, a bare push or a
 * branch typed on its own that push.default=upstream (or tracking) sends to
 * its upstream, and a remote's own push refspecs (`remote.<name>.push`),
 * which a bare push pushes and a typed branch is mapped through.
 */
function branchSources(inv, at) {
  const { flags, words: positional } = pushArgs(inv);
  const all = flags.has("--all") || flags.has("--mirror") || flags.has("--branches");
  const del = flags.has("--delete");
  const tags = flags.has("--tags");

  // Default branch names: main, master, and the remote's HEAD when known --
  // lib.mjs's reader, shared with the pre-push git hook (#456)
  const current = gitOut(at, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const remote = pushRemote(inv, at, positional, current);
  const defaults = defaultBranchesAt(at, remote);
  const lands = (names) => names.some((n) => defaults.has(n));

  // Every local default branch, as the full ref -- a tag spelled the same
  // can't stand in for the branch that actually lands
  const everyBranch = () => [...defaults].map((b) => `refs/heads/${b}`).filter((r) => resolves(at, r));

  // --all / --mirror push every local branch, the default one included
  if (all) return everyBranch();

  // What one refspec lands there. `typed`: it came from the command line,
  // so git may send a branch named on its own on through the settings
  const landing = (spec, typed) => {
    const plain = spec.replace(/^\+/, "");
    // `:` pushes every branch both sides have, the default one included
    if (plain === ":") return everyBranch();
    const colon = plain.indexOf(":");
    const src = colon < 0 ? plain : plain.slice(0, colon);
    const dst = colon < 0 ? plain : plain.slice(colon + 1);
    if (dst.includes("*")) return globSources(src, dst, defaults, at);
    let names;
    if (colon >= 0 || del) {
      names = branchNames(dst, current);
    } else {
      // a branch on its own lands under git's full name for it
      const refs = localRefs(src, at, current);
      names = refs.filter((r) => r.startsWith("refs/heads/")).map((r) => r.slice(11));
      // ...unless the settings send it elsewhere -- git maps a ref it finds
      // by name, never HEAD
      if (typed && src !== "HEAD" && src !== "@") {
        if (configUnknown(inv)) return [UNKNOWN];
        const specs = remotePushSpecs(inv, at, remote);
        const upstream = /^(upstream|tracking)$/.test(pushMode(inv, at));
        for (const r of refs) {
          for (const s of specs) names.push(...mapThrough(r, s));
          if (!upstream || !r.startsWith("refs/heads/")) continue;
          for (const m of configValues(inv, at, `branch.${r.slice(11)}.merge`)) {
            names.push(...branchNames(m, null));
          }
        }
      }
    }
    if (!lands(names)) return [];
    return [del || src === "" ? null : src];
  };

  const refspecs = positional.slice(1);
  if (refspecs.length) return refspecs.flatMap((s) => landing(s, true));

  // bare `git push` / `git push origin`: nothing but tags under --tags
  if (tags) return [];
  if (configUnknown(inv)) return [UNKNOWN];
  // a remote's own push refspecs are what git pushes, when it has any
  const configured = remotePushSpecs(inv, at, remote);
  if (configured.length) return configured.flatMap((s) => landing(s, false));
  // otherwise push.default: every matching branch; the current branch to
  // its upstream (tracking is upstream's old name); or to itself
  const mode = pushMode(inv, at);
  if (mode === "matching") return everyBranch();
  if (mode === "nothing" || !current) return [];
  const to = mode === "upstream" || mode === "tracking"
    ? configValues(inv, at, `branch.${current}.merge`).flatMap((m) => branchNames(m, null)) : [current];
  return lands(to) ? ["HEAD"] : [];
}

/**
 * True when a remote this push goes to has a `+` push refspec (#502): git
 * applies it as a force, so a plain `git push origin main` rewrites the remote.
 * Reads the saved settings, includes followed, and the session's GIT_CONFIG_*
 * through git, plus this command's own: the same list a push's landing is read
 * from. The table's pushSetting row asks only where git would follow it.
 */
function forcePushConfigured(inv, at) {
  const current = gitOut(at, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const remote = pushRemote(inv, at, pushArgs(inv).words, current);
  return remotePushSpecs(inv, at, remote).some((s) => s.startsWith("+"));
}

/**
 * True when a push's remote is configured to mirror already (`git remote
 * add --mirror=push`, `git config remote.<r>.mirror true`), which turns a
 * plain `git push <r>` into one that force-updates and deletes every
 * remote ref. The `--mirror` flag and a `-c remote.<r>.mirror` are read by
 * the classifier; this is the repository's half.
 */
function mirrorConfigured(inv, at) {
  const set = gitOut(at, ["config", "--get-regexp", "^remote\\..*\\.mirror$"]);
  if (!set) return false;
  const remote = pushArgs(inv).words[0];
  return set.split("\n").some((line) => {
    const m = /^remote\.(.+)\.mirror\s*(.*)$/i.exec(line.trim());
    return m && truthy(m[2] || "true") && (remote === undefined || remote === m[1]);
  });
}

/**
 * True when the repository at `at` has more than one worktree (#363) --
 * `git worktree list --porcelain` reports more than one entry -- so its one
 * stash is shared between them. Read once per target and kept on it; a
 * target git can't read is false, like the other probes: the guard fails
 * open on what it can't see.
 */
function linkedWorktrees(at) {
  if (at.worktrees === undefined) {
    const list = gitOut(at, ["worktree", "list", "--porcelain"]);
    at.worktrees = list === null ? 0 : list.split("\n").filter((l) => l.startsWith("worktree ")).length;
  }
  return at.worktrees > 1;
}

/**
 * The repository root at `at`, when `word` is its absolute path (#288, the
 * whole-tree rows' repoRoot probe): `git rev-parse --show-toplevel`, links
 * resolved, read once per target. The answer is the word's own spelling
 * normalized by git-effects.mjs rootSpelling (#493) -- `/tmp/repo` for a root
 * git reports as `/private/tmp/repo`, and for `/tmp/repo/src/..` or
 * `/tmp/repo/?*` -- so the classifier's string compare meets it. A relative
 * word, a path under the root, another repository's root (git refuses a path
 * outside the work tree itself), or a target git can't read is undefined: a
 * path, like the other probes' no. ~ and $HOME are spelled the way the shell
 * does (#494). Asserted by runguard-guards.test.ts (#464, #493, #494, the #288
 * rows).
 */
function repoRoot(at, word) {
  const typed = rootSpelling(word) || "/";
  const bare = /^(?:\$|~)/.test(typed) ? pathWord(typed, at.dir) : typed;
  if (bare === LOST || !isAbsolute(bare)) return undefined;
  if (at.top === undefined) {
    const top = gitOut(at, ["rev-parse", "--show-toplevel"]);
    at.top = top ? realPath(top) : null;
  }
  if (at.top === null) return undefined;
  return realPath(bare) === at.top ? typed : undefined;
}

// A tracked-file listing can be long, so it gets more room than the 1 MB gitOut's default holds.
const LS_FILES_BUFFER = 256 * 1024 * 1024;

/**
 * How many tracked files `git ls-files` lists at `at` for `specs` (#493), or
 * null when git says no: not a repository, a pathspec it refuses, a listing
 * too long to hold. The listing is run where the command runs, so a nested
 * folder's `*` is that folder's, and paths are compared by count because every
 * pathspec's set is part of the one whole set.
 */
function trackedCount(at, specs) {
  const out = gitOut(at, ["ls-files", "-z", "--full-name", "--", ...specs], LS_FILES_BUFFER);
  return out === null ? null : out.split("\0").filter(Boolean).length;
}

/**
 * True when `specs` reach every tracked file at `at` (#493, the whole-tree
 * rows' second leg): `git ls-files` lists as many for them as for `:/`, the
 * whole tracked set. Zero tracked files is never a match, and a target or a
 * pathspec git won't answer for is false: the word's own spelling stands.
 * Asked only for a word with a glob or a `..` (git-effects.mjs pathspecAsks).
 * Asserted by runguard-guards.test.ts (#493).
 */
function reachesEveryFile(at, specs) {
  const whole = trackedCount(at, [":/"]);
  if (!whole) return false;
  return trackedCount(at, specs) === whole;
}

/**
 * The repository's answers the classifier asks for at the target `at`
 * (#359): a remote that mirrors, a push that deletes the default branch --
 * defaultBranchSources reads which branches that is -- a second worktree
 * sharing the stash (#363), whether an absolute path is this repository's
 * root (#288), and whether a pathspec reaches every tracked file (#493).
 */
const repoProbe = (at) => ({
  mirrorConfigured: (inv) => mirrorConfigured(inv, at),
  forcePushConfigured: (inv) => forcePushConfigured(inv, at),
  deletesDefaultBranch: (inv) => defaultBranchSources(inv, at).includes(null),
  linkedWorktrees: () => linkedWorktrees(at),
  repoRoot: (word) => repoRoot(at, word),
  reachesEveryFile: (specs) => reachesEveryFile(at, specs),
});

// The subcommands the effect table knows: builtins, never aliases (#430).
const TABLED = new Set(EFFECT_TABLE.map((row) => row.sub));

// git's own list of its builtins (#430), read once per guard run and only
// when a subcommand off the table and off GIT_READS turns up. null until
// then; an empty set when git can't say, and the probe below runs anyway
// -- a `git config --get` that finds nothing changes nothing.
let BUILTINS = null;

/**
 * True when `sub` is a command git itself runs (#430), so no alias can
 * stand in for it: a table row, a GIT_READS or GIT_READ_ACTIONS entry, or
 * a name on `git --list-cmds=builtins` (a dated claim about git, 2.18 and
 * later, 2026-11). A probe is spent on nothing else.
 */
function gitBuiltin(sub) {
  if (TABLED.has(sub) || GIT_READS.has(sub) || GIT_READ_ACTIONS.has(sub)) return true;
  BUILTINS ??= new Set((gitOut({ dir: process.cwd() }, ["--list-cmds=builtins"]) ?? "").split("\n"));
  return BUILTINS.has(sub);
}

/**
 * Resolves a subcommand git knows no builtin for through the aliases
 * configured at the target `at` (#430): `git config --get alias.<name>` --
 * the repository's config, the user's and the system's, never this
 * command's own -c values, which were expanded as the line was read. Asked
 * once per name, at the first place the command may run; a probe that
 * fails or finds nothing leaves the words as typed, so an unknown
 * subcommand stays what it was (fail open on the guard's own error, ADR
 * 0016). The line's own --config-env and GIT_CONFIG_COUNT aliases were
 * folded in and walked as the line was read (#467, readLine); an include
 * on the line never reaches here -- its row refused the command first.
 * Asserted by runguard-guards.test.ts (#430, #467).
 */
function configAlias(inv, at) {
  resolveAlias(inv, (name) => (gitBuiltin(name) ? undefined
    : gitOut(at, ["config", "--get", `alias.${name}`]) || undefined));
}

/**
 * True for the stash's parking half (#363): a bare `git stash`, `stash
 * push`, `stash save`, or options with no action (`git stash -u`). It has
 * no discards-work row -- stashing is recoverable -- so the run guard only
 * advises on it, and only when worktrees share the stash. (Its
 * touches-owner-checkout row, #435, is the mid-run rule, judged below.)
 */
const parksStash = (inv) => inv.sub === "stash"
  && (inv.args[0] === undefined || ["push", "save"].includes(inv.args[0]) || inv.args[0].startsWith("-"));

// The advisory a stash push gets while linked worktrees share the stash (#363)
const STASH_ADVICE = "cairn run guard: this repository has more than one worktree, and the stash is " +
  "shared by every worktree of it -- an entry pushed here shows in the others' `git stash list`, and " +
  "their pop can take it. Prefer a WIP commit on your own branch (squash it before the close); a " +
  "stash pop, apply, drop or branch is refused while the worktrees share the stash.";

/**
 * Why this push may not land on the default branch yet, as [why, what to
 * do instead?, how sure the guard is?] -- or null when the ship gate is
 * satisfied or doesn't apply (#251). The stamp is plan_drift's record of
 * its last run: { head, clean, at }. A missing stamp is a refusal, and so
 * is one that exists but can't be read (#299): a gate that can't see its
 * stamp refuses, never skips. So is a push whose settings can't be read
 * (#302) -- the guard can't say what it lands, so no stamp covers it --
 * and one with a commit or a ref move ahead of it on the line (#305): the
 * commit the guard checks now is not the one the push will send. Everything
 * is read at the target the push leaves from (#306), and the stamp is the
 * one stampDir names for that repository.
 */
function shipGateRefusal(inv, at, ctx) {
  try {
    if (repoOf(at) === null) return null; // no repository there -- git refuses the push itself
    // #501 -- a word the reader can't spell may be any refspec or flag: an
    // unreadable push, like one the settings decide, and no stamp covers it
    const wild = pushWild(inv);
    if (wild !== undefined) {
      return [`it holds a word the guard can't spell (\`${wild}\`), so what it lands can't be told`,
        "  name the branch plainly, or set it on the line (`B=name`) -- or run /cairn:ship.",
        "this push may land on the default branch"];
    }
    const sources = defaultBranchSources(inv, at);
    if (!sources.length) return null;
    if (sources.includes(UNKNOWN)) {
      return ["git's push settings decide where, and the guard can't read them first -- the line " +
        "changes them before it pushes, or takes them from --config-env or an include",
      "  run the config change as a command of its own, then push -- or run /cairn:ship.",
      "this push may land on the default branch"];
    }
    if (inv.movedBefore) return [MOVED_BEFORE, "  push as its own step, once the drift check has seen " +
      "the commit -- or run /cairn:ship."];

    // the stamp and its words come from lib.mjs, shared with the pre-push git hook (#456)
    const got = readStamp(at, ctx);
    if (got.why) return got.why;
    const { stamp } = got;

    for (const src of sources) {
      if (src === null) return ["it deletes the default branch"];
      const sha = gitOut(at, ["rev-parse", "--verify", "-q", `${src}^{commit}`]);
      if (sha === null) return null; // git can't resolve it -- the push will fail on its own
      const why = shipGateMismatch(stamp, sha);
      if (why) return why;
    }
    return null;
  } catch {
    return null; // fail open for this check only -- the rest of the line still gets checked
  }
}

/**
 * The ship-gate stamp covering a push from `at` (#251, #299, #306), as
 * { stamp }, or { why } -- the refusal's lines -- when there is none the
 * gate can use: missing (for this project, or for the other repository
 * the push leaves from), unparsable, or unreadable. Shared by the push
 * gate and the side-door gate (#483), so a route reads the one record.
 */
function readStamp(at, ctx) {
  // the stamp, its clean check and its words come from lib.mjs, shared with
  // the pre-push git hook (#456); { why } already covers a stamp that is not clean
  const from = stampDir(at, ctx);
  return readShipGateStamp(from, ctx.baseDir, { elsewhere: from !== ctx.projectDir });
}

/**
 * Why a side-door route (#483, `inv.side`) may not land on the default
 * branch yet, as [why, what to do instead?] like shipGateRefusal, or null
 * when the ship gate is satisfied or doesn't apply. The route's branch,
 * when it names one, is checked against the default names; none named
 * (a PR's base, a mutation) is taken as the default branch, fail closed.
 * A route that deletes the default branch or the repository never
 * passes. The stamp is read at `at` as a push's is, and the commit it
 * must match is the checkout's HEAD -- the commit the agent's work is at,
 * the cheaper read (decided phase 31, 2026-11-04): a PR's own head is only
 * known to the API. No commit to read refuses, never skips.
 */
function sideGateRefusal(inv, at, ctx) {
  try {
    const cause = inv.side;
    if (cause.branch !== undefined && !defaultBranchesAt(at).has(cause.branch)) return null;
    if (cause.deletes) return [`it deletes ${cause.deletes}`];
    if (inv.movedBefore) return [MOVED_BEFORE, "  run it as its own step, once the drift check has seen " +
      "the commit -- or run /cairn:ship."];
    const got = readStamp(at, ctx);
    if (got.why) return got.why;
    const sha = gitOut(at, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    if (sha === null) return ["no commit can be read here to match the drift check against"];
    if (sha !== got.stamp.head) {
      return [`the last drift check was for ${String(got.stamp.head).slice(0, 7)}, ` +
        `not the commit this checkout is at (${sha.slice(0, 7)})`];
    }
    return null;
  } catch {
    return null; // fail open for this check only -- the live-run gate still runs
  }
}

/**
 * The live-run gate on a moves-shared-ref invocation (#252, #260, #358):
 * refused while the run list can't be read, from a session the breaker
 * froze, while a run is live without push authority for a phase in
 * flight, and behind a commit or ref move earlier on the line. `tail` is
 * the effect line the refusal ends with; `what`, a side-door route's name
 * (#483), opens the refusal so the route is named on its first line, as
 * the ship gate names it. Shared by a push and a side-door route: the
 * authority a manifest grants covers the action, not the program that
 * reaches it.
 */
function liveRunGate(inv, tail, ctx, what) {
  const { live, frozen, unreadable } = ctx.currentRuns();
  const lead = (text) => (what === undefined ? `cairn run guard: ${text}` : `cairn run guard: ${what} is a push, and ${text}`);
  // a run list that can't be read can't vouch that no run is live
  if (unreadable) {
    refuse([
      `cairn run guard: can't read the batch-run list at ${unreadable}, so this push ` +
      "can't be checked against a live run's push authority.",
      "  the owner should restore read access to it; nothing pushes until the guard can read it.",
      tail,
    ], undefined, { effect: MOVES_SHARED_REF, reason: "a push while the run list can't be read" });
  }
  // #358 -- a run the breaker froze reads `stopped`, which would lift
  // the rule below; its own sessions stay refused, whatever authority
  // it was granted. Any other session -- the owner's -- is untouched.
  for (const run of frozen) {
    if (!frozenFor(run.state, ctx.sessionId)) continue;
    block([
      lead(`batch run ${run.runId} was frozen by the circuit breaker ` +
      `(${run.state.stop?.count ?? "repeated"} guard refusals), and this session is the run's — nothing it does pushes now.`),
      "  the phase ends verified-not-pushed; the owner pushes it from their own terminal, or",
      "  re-stages what's left with /cairn:auto --batch.",
      tail,
    ], { effect: MOVES_SHARED_REF, reason: "a push from a run the breaker froze" });
  }
  for (const run of live) {
    const why = pushRefusal(run.state);
    if (!why) continue;
    block([
      lead(`a batch run (${run.runId}) is in flight ${why}.`),
      "  the phase ends verified-not-pushed; push it yourself from your own",
      "  terminal once the run is done.",
      tail,
    ], { effect: MOVES_SHARED_REF, reason: "a push mid-run without push authority for a phase in flight" });
  }
  // authority covers a push the guard can see, not one a commit
  // earlier on the line changes after the guard has looked
  if (live.length && inv.movedBefore) {
    refuse([
      lead(`a batch run (${live[0].runId}) is in flight, and ${MOVED_BEFORE}.`),
      "  push as its own step, so what it sends is what was checked.",
      tail,
    ], undefined, { effect: MOVES_SHARED_REF, reason: "a push mid-run behind an earlier ref move" });
  }
}

/**
 * Judges one side-door invocation (#483): the same two moves-shared-ref
 * gates a push meets, the refusal naming the route. The stamp and HEAD
 * are read in the repository the tool runs in when it is one, else the
 * project's -- a `gh pr merge -R o/r` from outside any checkout still
 * answers to the project's drift check.
 */
function judgeSideDoor(inv, prefixed, ctx) {
  const cause = inv.side;
  const tail = sideEffectLine(cause);
  const here = { dir: ctx.cwd };
  const at = repoOf(here) === null ? ctx.project : here;
  if (process.env[UNSHIPPED_ENV] !== "1" && !prefixed(UNSHIPPED_ENV)) {
    // #505 -- a write to the control the Not seen block rests on: no stamp covers it
    if (cause.control) {
      refuse([
        `cairn run guard: ${cause.what} is refused in every session -- ${cause.why}`,
        `  ${cause.control} is the owner's to change, at the service or from their own terminal.`,
        tail,
      ], UNSHIPPED_ENV, { effect: MOVES_SHARED_REF, reason: "a write to the control a push answers to" });
    }
    const why = sideGateRefusal(inv, at, ctx);
    if (why) {
      const target = cause.branch === undefined ? "The guard takes its target as the default branch"
        : "It lands on the default branch";
      refuse([
        `cairn run guard: ${cause.what} is a push -- ${cause.why} ${target}, but ${why[0]}.`,
        why[1] ?? "  run /cairn:ship instead -- it runs the drift check first, then pushes; merging shipped work is the owner's call.",
        tail,
      ], UNSHIPPED_ENV, { effect: MOVES_SHARED_REF, reason: "a default-branch push by another route the drift check hasn't cleared" });
    }
  }
  liveRunGate(inv, tail, ctx, cause.what);
}

/**
 * The command lines a tool call runs, as { lines, dir, concurrent } (#310):
 * the Bash tool's command, or -- for any other tool, an MCP server's shell
 * tool -- what toolCommandLines reads from its input, the one MCP-field
 * reader both guards share (#311). `dir` is the folder the tool names for
 * them, if it names one; `concurrent`, a batch that runs them at once.
 */
function toolLines(payload) {
  const input = payload?.tool_input;
  if (payload?.tool_name === "Bash") return { lines: [String(input?.command ?? "")], concurrent: false };
  return toolCommandLines(input);
}

/**
 * The refusal for a line the guard did not read to its end: past the reader's depth or the call's budget (#321, #522),
 * or a shell fed text the guard can't read (#530), `why`, or a quote, brace or substitution the line never closes
 * (#581, #582, #584), whose tail is no harmless word.
 */
function refuseUnread(why) {
  if (why) {
    refuse([
      `cairn run guard: this line ${why}, so what runs inside it can't be judged.`,
      "  run the commands on the line itself, or in a heredoc, and the guard can judge them.",
    ], undefined, { effect: "unread", reason: "a shell fed text the guard can't read" });
  }
  // #533 -- a `#`, a heredoc's delimiter or a NUL that one shell reads one way and another shell another
  if (partedOver(READ.budget)) {
    refuse([
      `cairn run guard: this line ${unreadWhy(READ.budget)}, so what runs inside it can't be judged.`,
      "  write it so every shell reads it one way -- quote the text, or put a plain space or a newline there -- and the guard can judge the line.",
    ], undefined, { effect: "unread", reason: "a line its shells read differently" });
  }
  if (leftOpen(READ.budget)) {
    refuse([
      `cairn run guard: this line ${unreadWhy(READ.budget)}, so what runs inside it can't be judged.`,
      "  close it, and the guard can judge the line.",
    ], undefined, { effect: "unread", reason: "a line left open at its end" });
  }
  refuse([
    `cairn run guard: this line ${unreadWhy(READ.budget)}, so what runs inside it can't be judged.`,
    "  flatten the line -- run the inner commands as steps of their own -- and the guard can judge it.",
  ], undefined, { effect: "unread", reason: READ.budget.over ? "a line past the read budget" : "a line nested past the reader's depth" });
}

/**
 * The refusal for a command word the line itself makes and the guard can't
 * resolve (#539): `made` is readLine's, the word and how it came to be. No
 * session escape: the guard never learned what the word runs.
 */
function refuseMade({ word, how }) {
  const shown = word.length > 80 ? `${word.slice(0, 77)}...` : word;
  refuse([
    `cairn run guard: the command \`${shown}\` ${MADE_BY[how]}, so what it runs can't be judged.`,
    "  write the command out where it runs, and the guard can judge it.",
  ], undefined, { effect: "unread", reason: "a command word the line itself makes" });
}

/**
 * Judges one command line (a readLine result) that starts in the folder
 * `start`, and exits 2 on the first refusal: every git invocation in it,
 * at every place it may act (#306), against each rule in turn. `ctx`
 * carries the project, the cairn home, the run list, whether any line of
 * the tool call changes the push settings, `priorMoves` -- another line
 * of the same tool call, run before this one or alongside it, can make a
 * commit or move a ref (#305, #310) -- and `where`, the folder moves and
 * GIT_ENV settings of every line in the call, since a tool may run them
 * all in one shell.
 */
function judgeLine(line, start, ctx) {
  const { currentRuns, where } = ctx;
  // #321, #522 -- a line past what the reader reads holds commands the guard
  // never saw; fail closed rather than let the unread part run
  if (line.deep) refuseUnread(line.why);
  // #539 -- a command word the line made and the guard could not resolve is no unknown program
  if (line.made) refuseMade(line.made);
  // #306 -- where each git command may run: every folder the line can cd
  // to, and every GIT_DIR / GIT_WORK_TREE / GIT_COMMON_DIR it can set
  const places = line.invs.length ? linePlaces(where, start) : [];
  const lineEnv = Object.fromEntries(GIT_ENV.map((k) => [k, [process.env[k], ...where.envSets[k]]]));
  for (const inv of line.invs) {
    inv.lineConfig = ctx.lineConfig;
    // #305 -- something before it on the line can make a commit or move a
    // ref; in a line whose order can't be trusted, anywhere but itself
    inv.movedBefore = ctx.priorMoves
      || line.steps.some((moves, k) => moves && (k < inv.step || (line.unordered && k !== inv.step)));
    // Overrides only count as the leading assignment of THIS command, so a
    // quoted mention elsewhere can't bypass the guard
    const prefixed = (name) => inv.assigns.includes(`${name}=1`);
    // #483 -- a route to the push action that never runs git: the two
    // moves-shared-ref gates, nothing else on this loop applies to it
    if (inv.side) {
      judgeSideDoor(inv, prefixed, ctx);
      continue;
    }
    const targets = invTargets(inv, places, lineEnv);
    const known = targets.filter((t) => t !== LOST);
    const lost = known.length < targets.length;
    // #430 -- an alias is what it runs: the -c ones on the line were
    // expanded as it was read (parseInvocation); a name git has no builtin
    // for may be an alias from the repository's or the user's config, asked
    // of git once, where the command first runs
    if (inv.sub && !gitBuiltin(inv.sub)) configAlias(inv, known[0] ?? { dir: ctx.cwd });
    // #592 -- an alias git answered for may carry a command line the line never
    // spelled (`alias.tidy = rebase --exec '...'`): read now, each as a line of its
    // own from where this line starts, after a command that may have moved a ref.
    // An alias whose carried line runs the alias again stops at the reader's depth.
    for (const carried of carriedLines(inv).filter((c) => !inv.carried?.includes(c))) {
      const nest = (ctx.carried ?? 0) + 1;
      if (nest > MAX_NEST) refuseUnread();
      const inner = readLine(carried);
      judgeLine({ command: carried, ...inner }, start, { ...ctx, where: inner, carried: nest, priorMoves: true });
    }
    // #359 -- what it does, read off the effect table; the rows only the
    // repository can answer wait for a target, below
    const [shared] = classify(inv, {}, { only: MOVES_SHARED_REF, first: true });
    const [touch] = classify(inv, {}, { only: TOUCHES_OWNER_CHECKOUT, first: true });

    // discards-work, every session. Most rows don't depend on where; a
    // push's mirror and deletion rows are read at every target the guard
    // can see.
    if (!ctx.allowDestructive && !prefixed(DESTRUCTIVE_ENV)) {
      for (const at of known.length ? known : [{ dir: ctx.cwd }]) {
        const [hit] = classify(inv, repoProbe(at), { only: DISCARDS_WORK, first: true });
        if (hit) refuseDestructive(inv, hit);
      }
    }

    // #363 -- the stash's parking half proceeds; while worktrees share the
    // stash it carries an advisory, never a refusal. One worktree: silent.
    if (parksStash(inv) && (known.length ? known : [{ dir: ctx.cwd }]).some((at) => linkedWorktrees(at))) {
      ctx.advice.add(STASH_ADVICE);
    }

    // moves-shared-ref onto the default branch: it only takes what a clean
    // drift check saw, judged at every repository the push may leave from
    if (shared && process.env[UNSHIPPED_ENV] !== "1" && !prefixed(UNSHIPPED_ENV)) {
      if (lost) {
        refuse([
          `cairn run guard: ${WHERE_LOST}, so it can't tell which repository this push leaves from ` +
          "or what it lands.",
          "  name the folder plainly (cd <path>, git -C <path>) and the guard can judge it -- or run /cairn:ship.",
          effectLine(inv, shared),
        ], UNSHIPPED_ENV, { effect: MOVES_SHARED_REF, reason: "a default-branch push from a place the guard can't tell" });
      }
      for (const at of known) {
        const why = shipGateRefusal(inv, at, ctx);
        if (why) {
          refuse([
            `cairn run guard: ${why[2] ?? "this push lands on the default branch"}, but ${why[0]}.`,
            why[1] ?? "  run /cairn:ship instead -- it runs the drift check first, then pushes.",
            effectLine(inv, shared),
          ], UNSHIPPED_ENV, { effect: MOVES_SHARED_REF, reason: "a default-branch push the drift check hasn't cleared" });
        }
      }
    }

    // moves-shared-ref mid-run: it needs the authority granted at the
    // staging gate and a manifest phase in flight. From ANY worktree --
    // the run's own is exactly where it pushes.
    if (shared) {
      liveRunGate(inv, effectLine(inv, shared), ctx);
      continue;
    }

    // touches-owner-checkout mid-run: aimed at the owner's checkout, refused
    if (!touch) continue;
    if (prefixed("CAIRN_RUN_OK")) continue;
    const { live, unreadable } = currentRuns();
    if (!live.length && !unreadable) continue; // no unattended run in flight -- ordinary work
    // every place it may act; only the run's own worktree is left alone
    const owner = known.some(ownerCheckout);
    if (!lost && !owner) continue;

    // the row's own name for it: `git reset --keep`, `git stash pop` (#435)
    const name = touch.what.replace(/`/g, "");
    if (unreadable) {
      refuse([
        `cairn run guard: can't read the batch-run list at ${unreadable}, so this \`${name}\` of ` +
        "the checkout you work in can't be checked against a live run.",
        "  the owner should restore read access to it, or run the command inside a run's own worktree.",
        effectLine(inv, touch),
      ], undefined, { effect: TOUCHES_OWNER_CHECKOUT, reason: "an owner-checkout change while the run list can't be read" });
    }
    if (!owner) {
      refuse([
        `cairn run guard: a batch run (${live[0].runId}) is in flight, and ${WHERE_LOST}, so this ` +
        `\`${name}\` may target the checkout you work in.`,
        "  name the folder plainly (cd <path>, git -C <path>), or run the command inside the run's own worktree.",
        effectLine(inv, touch),
      ], undefined, { effect: TOUCHES_OWNER_CHECKOUT, reason: "an owner-checkout change from a place the guard can't tell" });
    }
    refuse([
      `cairn run guard: a batch run (${live[0].runId}) is in flight, and this \`${name}\` targets ` +
      "the checkout you work in — it would change your files underneath you.",
      "  run the command inside the run's own worktree, or wait for the run to finish.",
      effectLine(inv, touch),
    ], undefined, { effect: TOUCHES_OWNER_CHECKOUT, reason: "an owner-checkout change mid-run" });
  }
}

// Main

try {
  const payload = JSON.parse(readFileSync(0, "utf8"));
  const projectDir = process.env.CLAUDE_PROJECT_DIR || payload?.cwd || process.cwd();
  CALL = { payload, projectDir };

  // #431 -- a run staged with no session id takes the first session seen
  // working in its own checkout, whatever the call: before any line is
  // judged, so an allowed call stamps it too. In its own try, so a broken
  // breaker stamps nothing and changes no judgement here.
  try {
    if (typeof BREAKER?.stampRunSession === "function") BREAKER.stampRunSession({ payload, projectDir });
  } catch {
    // the breaker's own failure: nothing stamped, the guard judges as before
  }

  const tool = toolLines(payload);
  if (!tool.lines.length) process.exit(0);

  const baseDir = process.env.CAIRN_HOME || join(homedir(), ".cairn");
  const cwd = resolve(payload?.cwd || projectDir);
  const allowDestructive = process.env[DESTRUCTIVE_ENV] === "1";

  // Read the run manifests at most once, and only if a command needs them
  let runs;
  const currentRuns = () => (runs ??= liveRuns(projectDir, baseDir));

  // #310 -- a tool call can carry several lines, run in order or at once:
  // a commit in one moves what a later push sends, and so do the push
  // settings any of them changes
  const lines = tool.lines.map((command) => ({ command, ...readLine(command) }));
  const moves = lines.map((l) => l.steps.some(Boolean));
  const start = tool.dir == null ? cwd : pathWord(tool.dir, cwd);
  const where = lines.length === 1 ? lines[0] : {
    moves: lines.flatMap((l) => l.moves),
    repeats: lines.some((l) => l.repeats),
    cdpaths: lines.flatMap((l) => l.cdpaths),
    envSets: Object.fromEntries(GIT_ENV.map((k) => [k, lines.flatMap((l) => l.envSets[k])])),
  };
  const ctx = {
    projectDir, baseDir, cwd, project: { dir: projectDir }, allowDestructive, currentRuns, where,
    lineConfig: lines.some((l) => !l.deep && linePushConfig(l.command, l.invs)),
    sessionId: typeof payload?.session_id === "string" ? payload.session_id : null,
    advice: new Set(),
  };
  lines.forEach((line, n) => {
    ctx.priorMoves = moves.some((m, k) => m && (tool.concurrent ? k !== n : k < n));
    judgeLine(line, start, ctx);
  });
  // #363 -- nothing refused; advisories ride the allow as context for the
  // agent (PreToolUse additionalContext, per the hooks reference as of
  // 2026-10). No permissionDecision: the normal permission flow still runs.
  // A pipe write can be asynchronous (macOS), so exit once it has flushed.
  if (!ctx.advice.size) process.exit(0);
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: [...ctx.advice].join("\n") },
  }), () => process.exit(0));
} catch (e) {
  // #522 -- out of stack or past a string's length: the line did that, not a bug
  // here, and failing open on it was a bypass any long enough line could reach
  if (e instanceof RangeError) {
    READ.budget.over = true;
    refuseUnread();
  }
  process.exit(0); // guard must never block work because IT broke
}

/*
 * ## History
 *
 * Each issue below has its own describe block in
 * server/test/runguard-guards.test.ts (or hooks.test.ts for #216), named
 * after it -- the corpus index. The effect rewrite (#359) kept every one
 * green unchanged.
 *
 *   #216  unattended runs stay out of the owner's checkout
 *   #249  hard reset refused in every session
 *   #250  force push refused in every session
 *   #251  default-branch push needs a clean drift stamp
 *   #252  mid-run push needs manifest push authority
 *   #257  a $(...) inside double quotes is a command
 *   #260  push authority needs the phase in flight
 *   #262  refusals name the owner's ways, never the override prefix
 *   #264  the work-destroying equivalents of hard reset; whole-tree pathspecs
 *   #270  one shell reader shared with the harness guard; wrappers peeled
 *   #296  a shortened long option is the option git reads it as
 *   #297  glob, matching and push-everything pushes meet the ship gate
 *   #299  an unreadable stamp or run list refuses
 *   #300  a capitalised command name is the program a Mac runs
 *   #301  a top-level option's separate value is not the subcommand
 *   #302  short destinations and the push settings meet the ship gate
 *   #305  a commit or ref move earlier on the line can't slip past the gate
 *   #306  each git command is judged in the repository it acts on
 *   #307  program runners don't hide git
 *   #310  MCP tools that run command lines meet the guard
 *   #311  off-table runners are backstopped
 *   #315  a reading program's one program-running option is a command
 *   #319  an unquoted $(...) is one word of its command
 *   #320  process substitution and arithmetic bodies run
 *   #321  a line nested past the reader's depth is refused unread
 *   #522  one read budget in the reader, a line past it refused unread, and a
 *         reader that runs out of stack refuses too. What's asserted is each
 *         shape runguard-guards.test.ts "(#522)" and "(#528)" time against the
 *         budget, not that every path through the guard is linear (#528).
 *   #521  one depth for a shell, an eval, a heredoc fed to a shell, a pager and
 *         a runner's line, the write guard's; past it, refused unread. A runner's
 *         guesses in a row stop at RUNNER_HOPS, since a word list is no nest.
 *   #322  a heredoc body is data; the substitutions it runs are commands
 *   #359  classified by effect; refusals derived from the effects
 *   #414  forced worktree remove refused in every session
 *   #434  a forced whole-tree rm discards work (git refuses a modified file
 *         itself unless forced); --cached, a dry run and a single path stay
 *         the everyday neighbours
 *   #358  every refusal recorded and counted; a frozen run's sessions push nothing
 *         (hooks.test.ts, "circuit breaker")
 *   #432  a breaker that loads but misbehaves (no export, throws, returns a
 *         non-array) never turns a refusal into an allow: the record call is
 *         in its own try and its result type-checked, in all three guards
 *   #431  the breaker counts only the run's own session: the manifest names
 *         it (sessionId -- from the verb, else the first call from the run's
 *         checkout stamps it), frozenFor compares against that id alone, and
 *         a manifest with no id counts nothing (hooks.test.ts, "the breaker
 *         counts only the run's own session")
 *   #363  no stash across linked worktrees: stash pop, apply and drop are
 *         discards-work rows under the linkedWorktrees probe (`git worktree
 *         list --porcelain`, more than one entry), no fourth effect; one
 *         worktree is unchanged. stash push / save / bare stash have no row
 *         (the table refuses, it doesn't advise) -- the advisory stays a run
 *         guard emit, STASH_ADVICE. The issue asked #359 to carry this as an
 *         effect; #359 landed first, so it ships as rows in its table.
 *         #435 adds touches-owner-checkout rows for the stash actions that
 *         write the tree, beside these -- one effect per row, as the hard
 *         reset has had since #359.
 *   #438  `stash branch` is pop plus a checkout: one more row under the same
 *         linkedWorktrees probe and the same shared-stash reason
 *   #435  the owner-checkout effect covers every command its definition
 *         names: merge, pull, rebase, cherry-pick, revert, am, mv, the stash
 *         push / save / pop / apply / branch actions and reset --merge /
 *         --keep join checkout, switch and reset --hard. The definition line
 *         is in the rules above and on the table.
 *   #430  a git alias is judged by what it runs: an inline -c alias is
 *         expanded as the line is read (git-effects.mjs, resolveAlias), a
 *         configured one is asked of git once through gitOut, and a `!`
 *         shell alias is a discards-work row of its own. The gap predates
 *         #359; the rewrite's claim brought it in scope.
 *   #464  a lone colon is the whole tree: git reads `:`, `::`, `:/:` and
 *         any magic with no path after it as everything, so wholeTree
 *         (git-effects.mjs) matches them and the rm, checkout and restore
 *         rows inherit it; a colon-prefixed real path stays a path. The
 *         repository root as an absolute path is the whole tree too (the
 *         #288 spelling), through the repoRoot probe, links resolved.
 *   #468  the owner-checkout table meets its own definition: rows for
 *         apply, bisect (the actions that move HEAD), restore,
 *         checkout-index --force, sparse-checkout set and kin, read-tree
 *         -u, submodule update / deinit and rm, each with its index-only,
 *         dry-run or read twin; `sparesTree` applies to every row kind,
 *         `unlessOn` takes a list. clean joins them as the #288 fold: with
 *         discards-work overridden, a whole-tree restore, a clean or a
 *         forced whole-tree rm of the owner's checkout is still refused
 *         mid-run.
 *   #288  the destructive-git table gaps after #264: ref and reflog
 *         destruction joins discards-work (update-ref -d, reflog delete,
 *         prune, gc with an explicit prune date or an inline gc.pruneExpire;
 *         reflog expire was a #264 row already), `branch -D` stays off as
 *         recoverable with the header saying why. The absolute-root
 *         checkout spelling landed with #464; the mid-run restore, clean
 *         and forced rm of the owner's checkout with #468.
 *   #467  an alias is resolved from every channel the command line can
 *         define it on: --config-env (its variable read from the prefix,
 *         a wrapper's or the session's) and GIT_CONFIG_COUNT / KEY_n /
 *         VALUE_n on the prefix are folded into the invocation's configs
 *         in git's order (git-effects.mjs parseInvocation `env`,
 *         envConfig) and walked by resolveAlias like a -c alias; the push
 *         rows read the same fold (the #287 residual, closed with it). An
 *         include on the line, and a setting the table reads from a value
 *         the guard can't (GIT_CONFIG_PARAMETERS among them), are
 *         discards-work rows with no `sub`: refused in every session.
 *   #326  a push leaving another repository is judged by that repository's
 *         stamp (the wrong-stamp half, fixed by #306); the "no plan, no
 *         guard" half is refused on purpose -- a plan-less clone of the
 *         same remote is the hostile twin. Closed as decided (phase 31),
 *         one sentence in the rules above; the #306 test is the proof.
 *   #483  the push action by another route: gh pr merge, gh api and curl
 *         or wget writes to the merge, ref, merges and releases paths, a
 *         ref-moving GraphQL mutation, gh release create and gh repo
 *         delete are moves-shared-ref rows of a second, non-git table
 *         (git-effects.mjs SIDE_DOOR_TABLE, sideDoor), judged by the same
 *         two gates as a push through readStamp and liveRunGate, both
 *         factored out of the push path for it. The routes the guard can't
 *         read are the Not seen block in the rules above, each with its
 *         service-side control; runguard-sidedoors.test.ts (#484) pins the
 *         block line by line.
 *   #494  a same-line variable in a flag, path or whole command: the #291
 *         expansion moved into the shared reader, so both guards read one
 *         spelling pass; what it can't spell is wild, and refuses where a
 *         row reads words. It also reads what the reader skipped at the same
 *         stage: $'...', ${X:-word} on an unset name, {a,b}, $IFS, and a
 *         loop or function body running after an assignment below it.
 *   #501  a refspec or API URL built from a variable: spelled by the #494 pass
 *         and judged by the two push gates like a typed one; a word the
 *         reader can't spell in a push refuses as an unreadable push
 *         (git-effects.mjs pushWild, the ship gate), and the rest of the
 *         table's rows leave a push to it.
 *   #283  eval is read as the shell runs it: its words joined by one space,
 *         the result read as a line, through the shell-words.mjs function
 *         the harness guard shares (evalCommandString) -- the runner
 *         backstop (#311) read each word alone, so a reset split across
 *         eval's words passed and an echo through eval was refused. The
 *         harness guard's reader turns its `#` comment switch on in the
 *         same change; the heredoc and substitution gaps the issue named
 *         closed earlier (#322, #319-#321).
 *   #493  a pathspec is normalized before it is judged (`src/..`, `.//`), one
 *         with no literal character is everything (`?*`, `[a-z]*`, `:/?*`, the
 *         root plus a glob), and one with a glob or `..` is asked of git, so a
 *         word that shows a literal character and still lists every tracked
 *         file (`*.*`) is whole-tree too.
 *   #502  a leading + in a remote's push setting is the force row, on every
 *         channel the guard reads; with no + it is judged for where it lands.
 *   #504  the API host is parsed rather than matched: a port, a user, a trailing
 *         dot, escapes or no scheme at all still reach GitHub's table, and the
 *         path is walked first; the same merge path at another host passes.
 *   #505  writes to branch protection, rulesets and the default branch are table
 *         rows, refused in every session under gh repo delete's escape, so the
 *         control the Not seen block cites can't be removed by a route it reads.
 *   #591  the guard reads redirects, with the reader's `redirects` mode the
 *         harness and write guards already read through: before, a redirect was
 *         word text, so one glued to a flag hid the flag and one beside a shell
 *         passed for its script's path. writesFile reads the reader's targets,
 *         the `2>&1` workaround in the line walk is gone, and a seeded
 *         differential on ordinary lines holds the guard to /bin/bash.
 *   #592  a command line git carries is judged as a line: the guard calls
 *         git-effects.mjs carriedCommands, the reading of #586's tables the
 *         harness guard uses, where it used to read the variable rows alone.
 */
