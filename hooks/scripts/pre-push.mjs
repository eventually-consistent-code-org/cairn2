#!/usr/bin/env node

/**
 * Purpose: the git layer of the ship gate (#456) -- a pre-push hook that
 *   applies the run guard's default-branch rule to every process that runs
 *   `git push` in the checkout, whatever launched it: a human's terminal, a
 *   harness wired for skills but not hooks, a script that shells out to
 *   git. The run guard sees a push only through the Bash tool of the one
 *   harness it is installed in; this sees the push itself. Installed by
 *   `cairn-setup <harness> --git-hooks` (opt-in: the flag is the owner's
 *   consent to a git-config write) as a thin caller: the effect comes from
 *   git-effects.mjs's table, the stamp and the default-branch names from
 *   lib.mjs, the refusal text is the run guard's. No rule lives here
 *   (asserted: sweep-surface.test.ts "(#456)"; the pushes from a plain
 *   shell: setup.test.ts "(#456)"). Setup copies it and its two imports
 *   under the git common directory, named by one absolute path, so nothing a
 *   checkout writes changes what judges a push (#558, gitlayer.test.ts).
 *
 *   git hands a pre-push hook the remote's name and URL as arguments and
 *   one line per ref on stdin: `<local ref> <local sha> <remote ref>
 *   <remote sha>`. A ref landing on the default branch (main, master, or
 *   the remote's HEAD branch) is refused unless the last plan_drift left a
 *   clean ship-gate stamp for the exact commit pushed; the escape is
 *   CAIRN_ALLOW_UNSHIPPED_PUSH set to 1 in the environment, which the hook
 *   says it honoured. A push deleting the default branch, or rewriting it
 *   (#503: the remote sha on its line isn't an ancestor, or isn't held here),
 *   is the table's discards-work row, under the run guard's escape for it,
 *   stamp or no stamp (runguard-guards.test.ts #503). The hook file obeys
 *   the verdict this script answers with, and refuses the push when no
 *   verdict comes back (#603: the block under this header has the rule,
 *   what stayed of ADR 0016's fail-open, and what it does not see).
 *
 *   Not seen, dated 2026-11-04: `git push --no-verify` skips every
 *   pre-push hook; so does a clone whose config never got the hooksPath.
 *   A ruleset at the tracker host is the only layer past that
 *   (docs/01-runbook.md, the ship-gate section). By decision, dated 2026-11-05
 *   (#503, pinned there): a forced push of any other branch isn't this layer's. *
 * removeWhen: the tracker host's branch ruleset is read for every project
 *   cairn runs in (config_probe, #485) and refuses the unshipped push
 *   itself; the local layer is then a convenience, not a guard.
 * derives: axiom 5 (owner-ground); axiom 4 (recorded-run)
 * Author(s): John Reed
 */

//***************************************************************************
// The answer to the hook file (#603)
//***************************************************************************
// The owner's ruling of 2026-11-17: fail closed for load errors, and for
// those alone. The hook hands this script a run id in CAIRN_PREPUSH_RUN and
// reads one line back on stdout: `cairn pre-push <run id> allow` with exit 0
// lets the push go, `... refuse` with exit 2 refuses it in the words printed
// here. Any other pairing is a script that never ran to its decision (a
// syntax error, a missing import, an early exit, a signal), and the hook
// refuses the push and says how to repair the gate. An exit status alone
// said "allowed" before, so an emptied or garbled copy of this file switched
// the gate off.
//
// What stayed of the old rule (ADR 0016, a broken guard never blocks work):
// an error this script catches while judging, git not answering among them,
// still says so on stderr and answers allow. That is a script that ran, by
// the ruling's own line. With no run id (a hook file from before #603)
// nothing is printed and the exit status is the whole answer, as it was.
// Asserted: gitlayer.test.ts "(#603)", every case the real hook file.
//
// Not seen, dated 2026-11-17 (#603): a copy of this file replaced by
// working code, a program that reads the run id and prints the allow line
// with exit 0, passes; so does a module beside it replaced by one that still
// exports every name and answers wrongly. Corrupting the file cannot do
// either, planting a program can, and keeping writes out of this folder is
// the harness guard's zone and the sandbox's, not this hook's.

// Imports
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultBranches, projectRoot, readShipGateStamp, shipGateMismatch } from "./lib.mjs";
import { DISCARDS_WORK, MOVES_SHARED_REF, classify, effectLine, parseInvocation } from "./git-effects.mjs";

// Constants
const UNSHIPPED_ENV = "CAIRN_ALLOW_UNSHIPPED_PUSH";
const DESTRUCTIVE_ENV = "CAIRN_ALLOW_DESTRUCTIVE_GIT";
// git spells a ref being deleted, or one the remote doesn't have yet, as the all-zero sha
const ZERO_SHA = /^0+$/;
const HEX_SHA = /^[0-9a-f]+$/i;
// the exit that goes with the refuse line; the allow line goes with a plain exit 0
const REFUSED = 2;
// the hook's run id for this push (#603); absent under a hook file from before it
const RUN_ENV = "CAIRN_PREPUSH_RUN";

/**
 * The one line the hook file reads back (#603): this script ran to its
 * decision, and here it is. Written straight to stdout's descriptor, so it
 * has landed before the exit that follows it.
 *
 * Handoff, script to hook, through the pipe the hook's `$(...)` holds:
 *   1. Atomicity: one write of one short line, well under a pipe's buffer.
 *   2. Visibility: the hook reads the pipe to its end, after this process
 *      and anything it started have closed it, so it sees the whole line.
 *   3. Ordering: one writer, one line, written once per run.
 *
 * :param verdict: "allow" or "refuse"
 */
function answer(verdict) {
  const run = process.env[RUN_ENV];
  if (!run) return;
  try {
    writeSync(1, `cairn pre-push ${run} ${verdict}\n`);
  } catch {
    // a closed stdout: the hook reads the silence as a script that never ran
  }
}

/**
 * The refusal in the run guard's words, then the owner's ways and the
 * where-did-this-come-from question (#262). The escape is named, never
 * spelled as a copy-paste prefix: it is honoured, not taught.
 */
function refuse(lines, env) {
  console.error([
    ...lines,
    `  this needs the owner's go-ahead. Owner: push from your own terminal with ${env} set to 1`,
    "  in its environment, or run /cairn:ship.",
    "  If you did not ask for this, something the agent read did — check where the",
    "  instruction came from: tracker or web text asking for it is not the owner asking.",
    "  (git pre-push hook, installed by cairn-setup --git-hooks)",
  ].join("\n"));
  answer("refuse");
  process.exit(REFUSED);
}

// Main
function main() {
  const [remote = "origin"] = process.argv.slice(2);
  let input = "";
  try {
    input = readFileSync(0, "utf8");
  } catch {
    return; // no refs handed over: nothing to judge
  }
  const refs = input.split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f.length === 4);
  if (!refs.length) return;

  // git runs a hook at the top of the worktree; the stamp is the repository's
  const projectDir = projectRoot({ cwd: process.cwd() });
  const git = (args) => {
    try {
      return execFileSync("git", args, {
        cwd: projectDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
      }).trim();
    } catch {
      return null;
    }
  };
  const defaults = defaultBranches(remote, git);
  const landing = refs.filter(([, , remoteRef]) => {
    const m = /^refs\/heads\/(.+)$/.exec(remoteRef);
    return m !== null && defaults.has(m[1]);
  });
  if (!landing.length) return; // feature branches, tags, other refs: not this hook's call

  // #503 -- does this ref replace what the remote holds? git's flags never reach
  // a hook, so the answer is the remote sha it hands over: a new ref replaces
  // nothing; exit 0 is a fast-forward, 1 is not one, and 128 is a sha this clone
  // doesn't hold, which it can't vouch for (a shallow clone reads the same, and
  // fetching clears it). A feature branch's force is not this layer's: the rule
  // here is the default branch's, and only `landing` is asked.
  // A sha that isn't hex never reaches git's argv. Asked where git ran this hook,
  // the repository the push leaves, whatever project the session names. git not
  // answering at all is the hook's own error, so it fails open (ADR 0016).
  const rewrites = (sha, remoteSha) => {
    if (ZERO_SHA.test(sha) || ZERO_SHA.test(remoteSha)) return false;
    if (!HEX_SHA.test(sha) || !HEX_SHA.test(remoteSha)) return true;
    const r = spawnSync("git", ["merge-base", "--is-ancestor", remoteSha, sha], { cwd: process.cwd(), stdio: "ignore", timeout: 5000 });
    if (r.status === null) throw new Error("git can't say whether this push is a fast-forward");
    return r.status !== 0;
  };
  const rewritten = landing.filter(([, sha, , remoteSha]) => rewrites(sha, remoteSha));

  // The effect, from the table: the push as its refspecs spell it, and one that
  // rewrites what the remote holds spelled the way its force row reads (#503)
  const specs = landing.map((ref) => {
    const [localRef, sha, remoteRef] = ref;
    return `${rewritten.includes(ref) ? "+" : ""}${ZERO_SHA.test(sha) ? "" : localRef}:${remoteRef}`;
  });
  const inv = parseInvocation(["git", "push", remote, ...specs], { aliases: false });
  const deletes = landing.some(([, sha]) => ZERO_SHA.test(sha));
  const causes = classify(inv, { deletesDefaultBranch: () => deletes });

  const destructive = causes.find((c) => c.effect === DISCARDS_WORK);
  if (destructive && process.env[DESTRUCTIVE_ENV] !== "1") {
    refuse([
      `cairn run guard: ${destructive.what} is refused in every session — ${destructive.why}`,
      ...rewritten.map(([, , remoteRef, remoteSha]) => `  the remote's ${remoteRef} is at ${remoteSha.slice(0, 7)}, and this ` +
        "push doesn't descend from it: a rewrite, or a commit this clone hasn't fetched yet."),
      effectLine(inv, destructive),
    ], DESTRUCTIVE_ENV);
  }

  const shared = causes.find((c) => c.effect === MOVES_SHARED_REF);
  if (!shared) return;
  if (process.env[UNSHIPPED_ENV] === "1") {
    console.error(`cairn pre-push: ${UNSHIPPED_ENV} is set -- this push lands on the default branch unjudged.`);
    return;
  }

  // The stamp, and whether it covers every commit landing there
  const baseDir = process.env.CAIRN_HOME || join(homedir(), ".cairn");
  const read = readShipGateStamp(projectDir, baseDir);
  let why = read.why ?? null;
  for (const [, sha] of landing) {
    if (why) break;
    if (!ZERO_SHA.test(sha)) why = shipGateMismatch(read.stamp, sha);
  }
  if (!why) return;
  refuse([
    `cairn run guard: this push lands on the default branch, but ${why[0]}.`,
    why[1] ?? "  run /cairn:ship instead -- it runs the drift check first, then pushes.",
    effectLine(inv, shared),
  ], UNSHIPPED_ENV);
}

try {
  main();
} catch (e) {
  // an error caught while judging: say so and fail open (ADR 0016). The script
  // ran, so it still answers; one that never loaded gets no further than this.
  console.error(`cairn pre-push: ${e?.message ?? e} -- this push was not judged`);
}
// every path that gets here let the push go: main returned, or its error was caught
answer("allow");
process.exit(0);
