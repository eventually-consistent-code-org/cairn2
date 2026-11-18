# 0041 — The git layer is opt-in and carries no rule of its own

Date: 2026-11-04. Status: accepted.

removeWhen: the harness runs its hooks for every process that pushes from the checkout, or the service's ruleset can name the agent (ADR 0037), at which point a local pre-push hook adds nothing.
derives: axiom 5 (owner-ground); axiom 1 (tracker-truth)

## Context

The run guard sees a push only when it goes through the shell tool of a
harness that runs hooks. A human's own terminal, a harness wired for
skills but not hooks, and a script that shells out to git all push past
it, and the ship gate's stamp — the record that drift was checked before
the default branch moved — is never consulted. The phase 25.7 and 30
audits named this reach as a stated gap; the November reads asked for
the git layer as the backstop.

## Decision

`cairn-setup <harness> --git-hooks` installs a `pre-push` hook that
refuses an unshipped push to the default branch from any process in the
checkout. It is opt-in and never the default, because it writes
`core.hooksPath` into the repository's configuration, which is the
owner's ground, so the flag is the consent. The hook is a thin caller:
the effect comes from the shared effect table, the stamp and the
default-branch names from the shared hook library, the refusal text is
the run guard's own, and the same escape is honoured and said aloud on
stderr. A hooks path in the repository's own config is respected, one at
global or system scope refuses the install (#497), live hooks that would go
silent refuse the install in one line, a project's own pre-push survives
below the cairn markers, and the check flag reports whether git still
reaches the hook. The drift report measures the layer as a field, never
a flag, so it cannot dirty the ship gate (#456, range 6d12931..b66705a).
A remote ruleset is the only layer that survives a push made with hooks
disabled, and the runbook says so, dated.

## Consequences

Pushes from plain shells and hook-less harnesses meet the stamp rule for
the first time, at the cost of a git configuration write the owner must
ask for. Because the hook carries no rule of its own, a change to the
effect table reaches it with no second edit. The closing audit found the
shape of the cost: the script folder the hook runs from is not in the
harness guard's zones, so an agent edit there runs under the owner at
their next push; the install is a command an agent may run; a shared
hooks folder receives the hook for every repository on the machine; and
a force push onto a stamped commit passes, since the hook applies the
stamp rule and not the force rule (#492, #497, #503, #508). All four
were closed in phase 31.5 (the third hardening).

## Amendment 2026-11-09 — the gate lives in the git common directory (#558)

The decision stands; this moves where the hook and its script live. A
gate in the working tree could be swapped by a checkout, a merge or a
contributor's branch, and the hook preferred the checked-out copy. Both
now live under the git common directory, which git never writes from a
commit and every linked worktree shares, and the hook names its script
by one absolute path (asserted: `server/test/gitlayer.test.ts`). A re-run
moves an older install off `.cairn/githooks` and deletes nothing.

## Amendment 2026-11-17 — a gate script that never ran refuses the push (#603)

The decision stands; this changes what the hook does when its script is
broken. The hook refused on exit 2 and passed everything else, after ADR
0016's "a broken guard never blocks work". Measured on 2026-11-17: a
script overwritten with garbage made node throw, the hook exit 0 and the
push go through, so a write that merely broke the file switched the gate
off. The owner ruled the same day: fail closed for load errors, and for
those alone. The hook hands the script a run id and reads one line back;
allow under that id with exit 0 passes, refuse with exit 2 refuses, and
any other pairing (no node, no file, an error loading it, an early exit,
a signal) refuses the push with the repair and git's `--no-verify` as
the owner's way past. What stayed of ADR 0016: an error the script
catches while judging still lets the push through and says so, because
that script ran. The four PreToolUse guards are untouched and still fail
open (#568). The limit, named: a script replaced by working code that
answers the hook passes; that is the harness guard's zone to stop, not
the hook's. Setup installs the script before the hook, moves an
installed fail-open hook on a re-run, and `--check` says which text is
installed (asserted: `server/test/gitlayer.test.ts` "(#603)").
