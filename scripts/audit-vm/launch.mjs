#!/usr/bin/env node

/**
 * Purpose: the host-side launcher for an isolated audit run (#570). Starts
 *   the egress proxy, runs the guest command in a process group of its own,
 *   and when either ends -- the guest exits, or this launcher is told to
 *   stop -- takes the whole group down and closes the proxy, so nothing the
 *   run started outlives it.
 *
 *   The guest command is whatever boots the VM; this file assumes none. It
 *   is handed the proxy's address as CAIRN_AUDIT_PROXY. Pointing the guest at
 *   that address and cutting every other road out is the VM's setup.
 *
 *   usage: node scripts/audit-vm/launch.mjs [--allow host[:port]]...
 *            [--listen addr] [--port n] [--log file] -- <guest command...>
 *   exit: the guest command's status; 2 on a usage error; 1 if it could not start
 *
 *   Not covered: a descendant that leaves the process group (setsid) is not
 *   reached by the group signal. As of 2026-11-11, untested against a real VM.
 * derives: 5 — the run is confined so the owner's machine stays the owner's
 * Author(s): John Reed
 */

// Imports
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_ALLOW, parseAllow, startProxy } from "./egress-proxy.mjs";

// Constants
const USAGE = "usage: node scripts/audit-vm/launch.mjs [--allow host[:port]]... [--listen addr] [--port n] [--log file] -- <guest command...>";
const GRACE_MS = 5000;
const POLL_MS = 50;


/** Read the command line.
 *  :returns { allow, listen, port, log, command }
 *  :throws on an unknown option, a missing value or no guest command */
export function readArgs(argv) {
  const out = { allow: [], listen: "127.0.0.1", port: 0, log: null, command: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { out.command = argv.slice(i + 1); break; }
    const value = () => {
      if (i + 1 >= argv.length || argv[i + 1] === "--") throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--allow") out.allow.push(value());
    else if (a === "--listen") out.listen = value();
    else if (a === "--log") out.log = value();
    else if (a === "--port") {
      out.port = Number(value());
      if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) throw new Error("--port needs a number from 0 to 65535");
    } else throw new Error(`unknown option: ${a}`);
  }
  if (!out.command.length) throw new Error("no guest command after --");
  if (!out.allow.length) out.allow = [...DEFAULT_ALLOW];
  parseAllow(out.allow); // a bad entry is a usage error, said before anything starts
  if (!out.log) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    out.log = join(homedir(), ".cairn-audit", `egress-${stamp}-${process.pid}.jsonl`);
  }
  return out;
}

// Main
async function main() {
  let args;
  try {
    args = readArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    process.exit(2);
  }

  console.error("starting the egress proxy...");
  let proxy;
  try {
    proxy = await startProxy({ allow: args.allow, log: args.log, listen: args.listen, port: args.port });
  } catch (e) {
    console.error(`the egress proxy did not start: ${e.message}`);
    process.exit(1);
  }
  const url = `http://${proxy.address}:${proxy.port}`;
  console.error(`proxy listening at ${url}`);
  console.error(`allowed: ${args.allow.join(", ")}`);
  console.error(`egress log: ${args.log}`);

  // The guest runs in its own process group, so one signal reaches all of it
  console.error("starting the guest...");
  const guest = spawn(args.command[0], args.command.slice(1), {
    stdio: "inherit", detached: true, env: { ...process.env, CAIRN_AUDIT_PROXY: url },
  });

  let ending = false;
  // True while any process is left in the guest's group
  const signalGroup = (sig) => {
    try { process.kill(-guest.pid, sig); return true; } catch { return false; }
  };
  const finish = async (status) => {
    if (ending) return;
    ending = true;
    // Whatever the guest left behind in its group goes with it: asked first,
    // then killed if it is still there when the grace runs out
    signalGroup("SIGTERM");
    const until = Date.now() + GRACE_MS;
    while (signalGroup(0) && Date.now() < until) await new Promise((r) => setTimeout(r, POLL_MS));
    signalGroup("SIGKILL");
    await proxy.close();
    console.error("guest stopped, proxy closed.");
    process.exit(status);
  };

  guest.on("error", (e) => {
    console.error(`the guest command did not start: ${e.message}`);
    finish(1);
  });
  guest.on("exit", (code, signal) => finish(signal ? 1 : code ?? 1));
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => finish(1));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
