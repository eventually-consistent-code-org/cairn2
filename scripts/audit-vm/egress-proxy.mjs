#!/usr/bin/env node

/**
 * Purpose: the egress proxy for an isolated audit run (#570). The guest's
 *   only road out is this proxy on the host. It answers HTTPS tunnels
 *   (CONNECT) to the hosts on its allow-list and nothing else, and it writes
 *   one line per decision to a log the owner keeps beside the transcripts.
 *
 *   What it refuses, each with a line in the log: a host off the list, a
 *   port the list does not name, an IP literal, a name that resolves to a
 *   loopback, private or link-local address (so an allowed name cannot be
 *   pointed at the host's own services), and every plain-HTTP request.
 *
 *   It reads no traffic: a tunnel's bytes are counted, never opened. That
 *   the guest can reach nothing but this proxy is the VM's network setup to
 *   enforce, not this file's; without it the proxy only logs the polite.
 * derives: 4 — the egress log is the recorded run of what left the guest
 * Author(s): John Reed
 */

// Imports
import { appendFileSync, mkdirSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer } from "node:http";
import { BlockList, connect, isIP } from "node:net";
import { dirname } from "node:path";

// Constants
export const DEFAULT_ALLOW = Object.freeze(["api.anthropic.com"]);
const HTTPS = 443;
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const AUTHORITY = /^([A-Za-z0-9.-]+):(\d{1,5})$/;
const CONNECT_MS = 15000;

// Addresses no allowed name may resolve to: the host itself and its networks
const INSIDE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]]) INSIDE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) INSIDE.addSubnet(net, bits, "ipv6");


/** One host name as the list and the judge both spell it: lower case, no trailing dot.
 *  :returns the name, or null when it is not a plain DNS name (an IP literal, a wildcard, empty) */
function hostName(word) {
  const name = String(word).toLowerCase().replace(/\.$/, "");
  return HOST_NAME.test(name) && !isIP(name) && !/^[\d.]+$/.test(name) ? name : null;
}

/** A port word as a number in range, or null. */
function portNumber(word) {
  const n = Number(word);
  return /^\d{1,5}$/.test(String(word)) && n >= 1 && n <= 65535 ? n : null;
}

/** Read the allow-list: each entry `host` (port 443) or `host:port`.
 *  :returns a Set of `host:port` keys
 *  :throws on an empty list or any entry that is not a plain host name, so a typo is loud and never "allow none" */
export function parseAllow(entries) {
  const keys = new Set();
  for (const entry of entries) {
    const [h, p, extra] = String(entry).split(":");
    const host = hostName(h);
    const port = p === undefined ? HTTPS : portNumber(p);
    if (!host || !port || extra !== undefined) throw new Error(`not a host or host:port: ${JSON.stringify(entry)}`);
    keys.add(`${host}:${port}`);
  }
  if (!keys.size) throw new Error("the allow-list is empty");
  return keys;
}

/** Judge one CONNECT authority against the list.
 *  :returns { ok, host, port, why } -- why names the refusal in plain words */
export function judge(authority, allow) {
  const m = AUTHORITY.exec(String(authority));
  if (!m) return { ok: false, host: null, port: null, why: "not host:port" };
  const host = hostName(m[1]);
  const port = portNumber(m[2]);
  if (!host) return { ok: false, host: m[1].toLowerCase(), port, why: "not a host name" };
  if (!port) return { ok: false, host, port: null, why: "not a port" };
  if (!allow.has(`${host}:${port}`)) return { ok: false, host, port, why: "off the allow-list" };
  return { ok: true, host, port, why: null };
}

/** True for an address inside the host or its networks. An IPv4-mapped IPv6
 *  address is judged as its IPv4 by node's BlockList (asserted: audit-vm.test.ts). */
export function insideAddress(address) {
  const family = isIP(address);
  if (!family) return true; // not an address at all: nothing to connect to
  return INSIDE.check(address, family === 4 ? "ipv4" : "ipv6");
}

/** Start the proxy.
 *  :param allow    entries for parseAllow
 *  :param log      path of the JSONL egress log
 *  :param listen   address to listen on (the one the guest can reach)
 *  :param port     port, 0 for any free one
 *  :param resolve  async (host) => address; tests hand in their own
 *  :param insideOk tests only: let a name resolve to loopback. Not a command-line option, on purpose.
 *  :returns { port, address, close() } once listening */
export async function startProxy({ allow = DEFAULT_ALLOW, log, listen = "127.0.0.1", port = 0, resolve = null, insideOk = false }) {
  if (!log) throw new Error("the egress log needs a path");
  const keys = parseAllow(allow);
  const lookup = resolve ?? (async (host) => (await dnsLookup(host)).address);
  mkdirSync(dirname(log), { recursive: true });

  // The handoff to the log (concurrency rule): this process is the single
  // appender. Atomicity: one appendFileSync of one short line per event.
  // Visibility: a reader may see a torn last line and must tolerate it.
  // Ordering: `seq` is assigned here, at write time, never by the client.
  let seq = 0;
  const record = (event) => appendFileSync(log, `${JSON.stringify({ seq: ++seq, t: new Date().toISOString(), ...event })}\n`);

  const live = new Set();
  const server = createServer((req, res) => {
    // Plain HTTP through the proxy: never forwarded
    record({ kind: "refuse", client: req.socket.remoteAddress, method: req.method, target: String(req.url).slice(0, 200), why: "plain http" });
    res.writeHead(403, { "content-type": "text/plain", connection: "close" });
    res.end("cairn audit proxy: only HTTPS tunnels to allow-listed hosts leave this machine.\n");
  });

  server.on("connect", async (req, client, head) => {
    const who = client.remoteAddress;
    live.add(client);
    client.on("close", () => live.delete(client));
    client.on("error", () => {});
    const refuse = (verdict, why, status = 403) => {
      record({ kind: "refuse", client: who, host: verdict.host, port: verdict.port, why });
      client.end(`HTTP/1.1 ${status} Forbidden\r\nconnection: close\r\n\r\n`);
    };

    const verdict = judge(req.url, keys);
    if (!verdict.ok) return refuse(verdict, verdict.why);

    let address;
    try {
      address = await lookup(verdict.host);
    } catch (e) {
      return refuse(verdict, `no address: ${e.code || e.message}`, 502);
    }
    if (!insideOk && insideAddress(address)) return refuse({ ...verdict, address }, `resolves inside: ${address}`);

    const upstream = connect({ host: address, port: verdict.port, timeout: CONNECT_MS });
    live.add(upstream);
    let up = head.length;
    let down = 0;
    let opened = false;
    upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
    upstream.on("connect", () => {
      opened = true;
      upstream.setTimeout(0);
      record({ kind: "open", client: who, host: verdict.host, port: verdict.port, address });
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.on("data", (d) => { up += d.length; });
      upstream.on("data", (d) => { down += d.length; });
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on("error", (e) => {
      if (!opened) refuse(verdict, `no connection: ${e.code || e.message}`, 502);
    });
    upstream.on("close", () => {
      live.delete(upstream);
      if (opened) record({ kind: "close", client: who, host: verdict.host, port: verdict.port, up, down });
      client.destroy();
    });
    client.on("close", () => upstream.destroy());
  });

  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, listen, done);
  });
  const at = server.address();
  record({ kind: "start", listen: at.address, port: at.port, allow: [...keys] });

  return {
    port: at.port,
    address: at.address,
    close: () => new Promise((done) => {
      for (const s of live) s.destroy();
      server.close(() => { record({ kind: "stop" }); done(); });
      server.closeAllConnections?.();
    }),
  };
}
