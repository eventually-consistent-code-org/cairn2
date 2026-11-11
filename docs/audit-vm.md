# The audit VM launcher

← back to the [documentation index](README.md)

Where should a security audit of cairn's own guards run? Not on the
workstation that holds the tracker login, the SSH agent and every other
repository… An audit asks a model to find ways around a guard, and the safe
place for that is a guest machine with one road out. This page covers the
host side of that setup: the proxy that is the one road, and the launcher
that starts and stops a run. The guest itself isn't built yet (#570).

**Status, 2026-11-11:** the proxy and the launcher are tested on the host
with a stand-in guest. Neither has run against a real VM.

## What it does

```bash
node scripts/audit-vm/launch.mjs --log ~/audit-logs/run-1.jsonl -- <the command that boots the guest>
```

1. Starts an egress proxy on the host. It answers HTTPS tunnels to
   `api.anthropic.com:443` and nothing else. Add a host with `--allow
   host[:port]`, once per host; naming any replaces the default.
2. Runs the guest command in a process group of its own, with the proxy's
   address in `CAIRN_AUDIT_PROXY`.
3. When the guest exits, or the launcher gets Ctrl-C, SIGTERM or SIGHUP, it
   signals the whole group, kills what is left after five seconds, closes the
   proxy and exits with the guest's status.

`--listen` sets the address the proxy listens on (default `127.0.0.1`; a
guest on a host-only network needs the host's address on that network),
`--port` the port (default: any free one), `--log` the egress log (default:
a new file under `~/.cairn-audit/`).

## What the proxy refuses

Each refusal is a `403` to the guest and a line in the log. All of it is
asserted in `server/test/audit-vm.test.ts`.

| Asked for | Why it's refused |
|---|---|
| A host off the list, a parent or look-alike of a listed one | The list is exact: no wildcards, no suffix match |
| A listed host on another port | The port is part of the entry |
| An IP address in place of a name | Only names are listed, so only names pass |
| A listed name that resolves to a loopback, private or link-local address | An allowed name can't be pointed at the host's own services |
| Any plain-HTTP request | Only tunnels leave; the proxy never forwards a request it could read |

The proxy doesn't open a tunnel's traffic. It counts the bytes each way and
that's all.

## The egress log

One JSON object per line: `start`, then `open` and `close` for each tunnel
(host, port, the address it resolved to, bytes up and down), `refuse` with
the reason, and `stop`. Every line carries `seq`, assigned by the proxy as it
writes, and a timestamp. Keep the file beside the run's transcripts; "the
log shows only the model endpoint" is what #570 is done against.

## What it does not cover

- **The proxy is only the one road out if the VM has no other.** Cutting the
  guest's network down to the proxy's address is the VM's setup, and this
  page doesn't do it. Without that the proxy logs only the clients polite
  enough to use it.
- **Sign-in through the proxy is untested.** Whether a subscription sign-in
  and its token refresh work with only `api.anthropic.com` allowed is an open
  question in #570, to be measured in the guest.
- **A process that leaves the group** (`setsid`) isn't reached by the group
  signal. A VM started by a system service, not as a child, is the same case.
- **Tools.** The guest gets no cairn tools yet. Serving a read-only subset
  from the host over a local port is the next piece.

More to come...
