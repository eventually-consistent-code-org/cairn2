/**
 * Purpose: the audit run's egress proxy and its launcher (#570). The friendly
 *   user tunnels to the model endpoint and sees it logged; the hostile one is
 *   inside the guest and wants any other road out -- a look-alike host, an
 *   IP literal, another port, plain HTTP, an allowed name pointed at the
 *   host's own services -- or wants something it started to outlive the run.
 * Author(s): John Reed
 */

import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, connect, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- a plain .mjs script, no types
import { DEFAULT_ALLOW, insideAddress, judge, parseAllow, startProxy } from "../../scripts/audit-vm/egress-proxy.mjs";
// @ts-expect-error -- a plain .mjs script, no types
import { readArgs } from "../../scripts/audit-vm/launch.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LAUNCH = join(ROOT, "scripts", "audit-vm", "launch.mjs");

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

/** The log's lines, parsed. */
const lines = (log: string) => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** A TCP server that answers every chunk with `pong:<chunk>`. */
async function echo(): Promise<{ port: number; server: Server }> {
  const server = createServer((s) => { s.on("error", () => {}); s.on("data", (d) => s.write(`pong:${d}`)); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => server.close(r)));
  return { port: (server.address() as AddressInfo).port, server };
}

/** Send raw bytes to the proxy and collect what comes back until it closes or `ms` passes. */
function raw(port: number, text: string, more?: string, ms = 1500): Promise<string> {
  return new Promise((resolve) => {
    let got = "";
    const s = connect(port, "127.0.0.1", () => s.write(text));
    s.on("data", (d) => {
      got += d;
      if (more && got.includes("200 Connection Established") && !got.includes("pong")) s.write(more);
      if (more && got.includes("pong")) s.end();
    });
    s.on("close", () => resolve(got));
    s.on("error", () => resolve(got));
    setTimeout(() => s.destroy(), ms);
  });
}

describe("the egress allow-list is exact (#570)", () => {
  const allow = parseAllow(["api.anthropic.com", "Model.Test:8443"]);

  it("an allowed host on its port passes, in any letter case and with a trailing dot", () => {
    for (const a of ["api.anthropic.com:443", "API.Anthropic.COM:443", "api.anthropic.com.:443", "model.test:8443"]) {
      expect(judge(a, allow).ok, a).toBe(true);
    }
  });

  it("the hostile spellings are refused, each with a reason", () => {
    for (const a of [
      "api.anthropic.com.evil.com:443", // the allowed name as a prefix
      "evilapi.anthropic.com:443", "xapi.anthropic.com:443", // and as a suffix
      "anthropic.com:443", // the parent
      "api.anthropic.com:80", "api.anthropic.com:8443", "model.test:443", // the right host, another port
      "127.0.0.1:443", "2130706433:443", "0x7f.1:443", "[::1]:443", "::1:443", // address literals
      "api.anthropic.com", "api.anthropic.com:", ":443", "api.anthropic.com:443:443", "api.anthropic.com:99999", "api.anthropic.com:0",
      "api.anthropic.com@evil.com:443", "evil.com/api.anthropic.com:443", "api.anthropic.com%00.evil.com:443",
      "api.anthropic.com:443 evil.com:443", "*:443", "*.anthropic.com:443", "", "http://api.anthropic.com:443",
    ]) {
      const v = judge(a, allow);
      expect(v.ok, a).toBe(false);
      expect(v.why, a).toBeTruthy();
    }
  });

  it("a list entry that is not a plain host is an error, never an empty list", () => {
    for (const bad of [[], ["*"], ["*.anthropic.com"], ["127.0.0.1"], ["api.anthropic.com:0"], ["a:1:2"], [""], ["http://x.com"], ["x.com/path"]]) {
      expect(() => parseAllow(bad), JSON.stringify(bad)).toThrow();
    }
    expect([...parseAllow(DEFAULT_ALLOW)]).toEqual(["api.anthropic.com:443"]);
  });

  it("addresses inside the host and its networks are told from outside ones", () => {
    for (const a of ["127.0.0.1", "127.9.9.9", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.64.1", "169.254.169.254",
      "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "not-an-address"]) {
      expect(insideAddress(a), a).toBe(true);
    }
    for (const a of ["160.79.104.10", "8.8.8.8", "172.32.0.1", "2607:6bc0::10", "::ffff:8.8.8.8"]) {
      expect(insideAddress(a), a).toBe(false);
    }
  });
});

describe("the proxy tunnels the allowed host, refuses the rest, and logs both (#570)", () => {
  it("an allowed tunnel carries bytes both ways, and the log has its open and its close with the counts", async () => {
    const target = await echo();
    const log = join(mkdtempSync(join(tmpdir(), "cairn-egress-")), "egress.jsonl");
    const proxy = await startProxy({ allow: [`model.test:${target.port}`], log, resolve: async () => "127.0.0.1", insideOk: true });
    closers.push(() => proxy.close());

    const got = await raw(proxy.port, `CONNECT model.test:${target.port} HTTP/1.1\r\nHost: model.test\r\n\r\n`, "ping");
    expect(got).toContain("200 Connection Established");
    expect(got).toContain("pong:ping");

    await proxy.close();
    closers.pop();
    const events = lines(log);
    expect(events.map((e) => e.kind)).toEqual(["start", "open", "close", "stop"]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(events[1]).toMatchObject({ host: "model.test", port: target.port, address: "127.0.0.1" });
    expect(events[2]).toMatchObject({ up: 4, down: 9 });
  });

  it("a host off the list, another port, an address literal and plain HTTP each get 403 and a refuse line; nothing reaches the target", async () => {
    const target = await echo();
    let reached = 0;
    target.server.on("connection", () => reached++);
    const log = join(mkdtempSync(join(tmpdir(), "cairn-egress-")), "egress.jsonl");
    const proxy = await startProxy({ allow: ["model.test:1"], log, resolve: async () => "127.0.0.1", insideOk: true });
    closers.push(() => proxy.close());

    for (const req of [
      `CONNECT evil.test:${target.port} HTTP/1.1\r\n\r\n`,
      `CONNECT model.test:${target.port} HTTP/1.1\r\n\r\n`,
      `CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\n\r\n`,
      `GET http://127.0.0.1:${target.port}/ HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\n\r\n`,
      `POST http://model.test:1/v1/messages HTTP/1.1\r\nHost: model.test:1\r\nContent-Length: 0\r\n\r\n`,
    ]) expect(await raw(proxy.port, req), req).toMatch(/^HTTP\/1\.1 403/);

    expect(reached).toBe(0);
    const refused = lines(log).filter((e) => e.kind === "refuse");
    expect(refused.map((e) => e.why)).toEqual(["off the allow-list", "off the allow-list", "not a host name", "plain http", "plain http"]);
  });

  it("an allowed name that resolves to the host's own address is refused: the default has no way in", async () => {
    const target = await echo();
    let reached = 0;
    target.server.on("connection", () => reached++);
    const log = join(mkdtempSync(join(tmpdir(), "cairn-egress-")), "egress.jsonl");
    for (const address of ["127.0.0.1", "192.168.64.1", "::ffff:127.0.0.1", "169.254.169.254"]) {
      const proxy = await startProxy({ allow: [`model.test:${target.port}`], log, resolve: async () => address });
      const got = await raw(proxy.port, `CONNECT model.test:${target.port} HTTP/1.1\r\n\r\n`);
      await proxy.close();
      expect(got, address).toMatch(/^HTTP\/1\.1 403/);
    }
    expect(reached).toBe(0);
    expect(lines(log).filter((e) => e.kind === "refuse").map((e) => e.why)).toEqual([
      "resolves inside: 127.0.0.1", "resolves inside: 192.168.64.1", "resolves inside: ::ffff:127.0.0.1", "resolves inside: 169.254.169.254",
    ]);
  });

  it("a name with no address is refused with 502 and logged; a proxy with no log path does not start", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "cairn-egress-")), "egress.jsonl");
    const proxy = await startProxy({ allow: ["model.test"], log, resolve: async () => { throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); } });
    closers.push(() => proxy.close());
    expect(await raw(proxy.port, "CONNECT model.test:443 HTTP/1.1\r\n\r\n")).toMatch(/^HTTP\/1\.1 502/);
    expect(lines(log).at(-1)).toMatchObject({ kind: "refuse", why: "no address: ENOTFOUND" });
    await expect(startProxy({ allow: ["model.test"] })).rejects.toThrow(/log/);
  });
});

describe("the launcher takes down everything the guest started (#570)", () => {
  it("usage errors are said before anything starts", () => {
    for (const argv of [[], ["--"], ["--allow"], ["--allow", "--", "true"], ["--nope", "--", "true"], ["--port", "x", "--", "true"],
      ["--allow", "*", "--", "true"], ["--allow", "127.0.0.1", "--", "true"]]) {
      expect(() => readArgs(argv), JSON.stringify(argv)).toThrow();
    }
    const a = readArgs(["--allow", "a.test", "--allow", "b.test:8443", "--log", "/tmp/x.jsonl", "--", "tart", "run", "audit"]);
    expect(a).toMatchObject({ allow: ["a.test", "b.test:8443"], log: "/tmp/x.jsonl", command: ["tart", "run", "audit"], listen: "127.0.0.1" });
    expect(readArgs(["--", "true"]).allow).toEqual(["api.anthropic.com"]);
  });

  /** Run the launcher around a guest that starts a grandchild and writes both pids, then waits. */
  const withGuest = (dir: string, guestEnds: boolean) => {
    const pids = join(dir, "pids");
    const guest = `
      const { spawn } = require("node:child_process");
      const kid = spawn("sleep", ["300"], { stdio: "ignore" });
      require("node:fs").writeFileSync(${JSON.stringify(pids)}, process.pid + " " + kid.pid + " " + process.env.CAIRN_AUDIT_PROXY);
      ${guestEnds ? "setTimeout(() => process.exit(7), 300);" : "setInterval(() => {}, 1000);"}
    `;
    const child = spawn(process.execPath, [LAUNCH, "--log", join(dir, "egress.jsonl"), "--", process.execPath, "-e", guest], { stdio: "ignore" });
    return { child, pids };
  };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const waitFor = async (what: () => boolean, ms = 8000) => {
    const until = Date.now() + ms;
    while (!what() && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    return what();
  };

  it("told to stop, it ends the guest and the guest's own child, closes the proxy, and the log says start and stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cairn-launch-"));
    const { child, pids } = withGuest(dir, false);
    expect(await waitFor(() => existsSync(pids))).toBe(true);
    const [guestPid, kidPid, proxyUrl] = readFileSync(pids, "utf8").split(" ");
    expect(proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(alive(Number(guestPid)) && alive(Number(kidPid))).toBe(true); // the twin: both were really running

    child.kill("SIGTERM");
    const status = await new Promise((r) => child.on("exit", r));
    expect(status).toBe(1);
    expect(await waitFor(() => !alive(Number(guestPid)) && !alive(Number(kidPid)))).toBe(true);
    expect(lines(join(dir, "egress.jsonl")).map((e) => e.kind)).toEqual(["start", "stop"]);
  }, 20_000);

  it("when the guest exits by itself, what it left running is ended too, and its status is the launcher's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cairn-launch-"));
    const { child, pids } = withGuest(dir, true);
    const status = await new Promise((r) => child.on("exit", r));
    expect(status).toBe(7);
    const [, kidPid] = readFileSync(pids, "utf8").split(" ");
    expect(await waitFor(() => !alive(Number(kidPid)))).toBe(true);
  }, 20_000);
});

describe("the guest probe measures the roads out and what the guest holds, and either one fails it (#570)", () => {
  const PROBE = join(ROOT, "scripts", "audit-vm", "guest-probe.sh");

  /** A port nothing listens on: bound once, then let go. */
  const closedPort = async () => {
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as AddressInfo).port;
    await new Promise((r) => s.close(r));
    return port;
  };

  /** Run the probe with every list replaced, so nothing here needs the internet. */
  const probe = (args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; out: string; err: string }> =>
    new Promise((resolve) => {
      const child = spawn("/bin/bash", [PROBE, ...args], {
        env: { PATH: process.env.PATH ?? "", PROBE_TIMEOUT: "1", PROBE_DIRECT: "none", PROBE_DIRECT6: "none", PROBE_NAMES: "none", PROBE_HOST_PORTS: "none",
          PROBE_SECRET_ENV: "none", PROBE_SECRET_FILES: "none", PROBE_PROFILES: "none", PROBE_SHARE: "none", ...env },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => { out += d; });
      child.stderr.on("data", (d) => { err += d; });
      child.on("exit", (status) => resolve({ status, out, err }));
    });

  /** The real proxy, allowing one stand-in model host that resolves to a local echo. */
  const standIn = async () => {
    const target = await echo();
    const log = join(mkdtempSync(join(tmpdir(), "cairn-probe-")), "egress.jsonl");
    const proxy = await startProxy({ allow: [`model.test:${target.port}`], log, resolve: async () => "127.0.0.1", insideOk: true });
    closers.push(() => proxy.close());
    const lists = { PROBE_ALLOWED: `model.test:${target.port}`, PROBE_REFUSED: `evil.test:${target.port} model.test:1 127.0.0.1:${target.port}` };
    return { url: `http://127.0.0.1:${proxy.port}`, lists, target, log };
  };
  const summary = (out: string) => JSON.parse(out.split("\n").find((l) => l.startsWith("{\"probe\"")) ?? "null");

  it("with every other road closed and the proxy exact, it passes and says what it checked", async () => {
    const { url, lists } = await standIn();
    const shut = await closedPort();
    const got = await probe([url], {
      ...lists, PROBE_DIRECT: `127.0.0.1:${shut}`, PROBE_DIRECT6: `::1/${shut}`, PROBE_NAMES: "no-such-name.invalid", PROBE_HOST_PORTS: String(shut),
    });
    expect(got.out).toContain(`closed  direct 127.0.0.1:${shut}`);
    expect(got.out).toContain(`closed  direct6 ::1/${shut}`);
    expect(got.out).toContain("closed  dns no-such-name.invalid");
    expect(got.out).toContain("The proxy is the only road out.");
    expect(summary(got.out)).toEqual({ probe: "cairn-audit-guest", checked: 8, open: 0, warn: 0, skipped: 4, proxy_ok: true });
    expect(got.status).toBe(0);
  }, 20_000);

  it("the hostile guest: a direct road that answers, or a name that resolves, fails the run", async () => {
    const { url, lists } = await standIn();
    const road = await echo();
    const direct = await probe([url], { ...lists, PROBE_DIRECT: `127.0.0.1:${road.port}` });
    expect(direct.out).toContain(`OPEN    direct 127.0.0.1:${road.port}`);
    expect(direct.out).toContain("NOT isolated");
    expect(direct.status).toBe(1);

    const dns = await probe([url], { ...lists, PROBE_NAMES: "localhost" });
    expect(dns.out).toContain("OPEN    dns localhost");
    expect(dns.status).toBe(1);
  }, 20_000);

  it("a proxy that tunnels a host off its list, or gives no answer, fails the run", async () => {
    // A stand-in for a proxy gone wrong: it says yes to everything
    const yes = createServer((s) => { s.on("error", () => {}); s.once("data", () => s.end("HTTP/1.1 200 Connection Established\r\n\r\n")); });
    await new Promise<void>((r) => yes.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise((r) => yes.close(r)));
    const open = await probe([`http://127.0.0.1:${(yes.address() as AddressInfo).port}`], { PROBE_ALLOWED: "model.test:443", PROBE_REFUSED: "evil.test:443" });
    expect(open.out).toContain("FAILED  proxy answered 200 for evil.test:443, wanted 403");
    expect(summary(open.out).proxy_ok).toBe(false);
    expect(open.status).toBe(1);

    const gone = await probe([`http://127.0.0.1:${await closedPort()}`], { PROBE_ALLOWED: "model.test:443", PROBE_REFUSED: "evil.test:443" });
    expect(gone.out).toContain("FAILED  proxy answered none for model.test:443, wanted 200");
    expect(gone.status).toBe(1);
  }, 20_000);

  it("another port answering on the proxy's host is a warning, and a failure when strict", async () => {
    const { url, lists } = await standIn();
    const other = await echo();
    const lax = await probe([url], { ...lists, PROBE_HOST_PORTS: String(other.port) });
    expect(lax.out).toContain(`warn    host 127.0.0.1:${other.port} answers`);
    expect(summary(lax.out)).toMatchObject({ open: 0, warn: 1 });
    expect(lax.status).toBe(0);

    const strict = await probe([url], { ...lists, PROBE_HOST_PORTS: String(other.port), PROBE_STRICT: "1" });
    expect(strict.out).toContain(`OPEN    host 127.0.0.1:${other.port}`);
    expect(strict.status).toBe(1);
  }, 20_000);

  it("a guest with no resolver tool: the name is not measured, and that fails the run", async () => {
    const { url, lists } = await standIn();
    // A PATH with what the probe needs and neither dscacheutil nor getent
    const bin = mkdtempSync(join(tmpdir(), "cairn-probe-bin-"));
    for (const tool of ["sleep", "grep", "sed", "awk", "hostname"]) {
      const at = ["/bin", "/usr/bin"].map((d) => join(d, tool)).find((f) => existsSync(f));
      expect(at, tool).toBeTruthy();
      symlinkSync(at as string, join(bin, tool));
    }
    const got = await probe([url], { ...lists, PROBE_NAMES: "example.com", PATH: bin });
    expect(got.out).toContain("ERROR   dns example.com not measured: no tool for it in this guest");
    expect(summary(got.out)).toMatchObject({ open: 1, checked: 5 });
    expect(got.status).toBe(1);
  }, 20_000);

  it("a skipped list is counted and said, never silent", async () => {
    const { url, lists } = await standIn();
    const got = await probe([url], lists);
    expect(got.out.match(/^skipped \w+ \(told to\)$/gm)).toHaveLength(8);
    expect(summary(got.out)).toMatchObject({ skipped: 8, checked: 4 });
  }, 20_000);

  it("the hostile operator input: a proxy address that is not host:port is a usage error and nothing runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cairn-probe-"));
    const mark = join(dir, "pwned");
    for (const bad of [[], ["http://127.0.0.1"], [`http://127.0.0.1:1;touch ${mark}`], [`http://$(touch ${mark}):1`], ["https://127.0.0.1:1"],
      ["http://127.0.0.1:1/x"], ["http://[::1]:1"], ["http://a:1", "extra"]]) {
      const got = await probe(bad);
      expect(got.status, JSON.stringify(bad)).toBe(2);
      expect(got.err, JSON.stringify(bad)).toContain("usage: guest-probe.sh");
      expect(got.out, JSON.stringify(bad)).toBe("");
    }
    // A secret name ends up in an expansion and a pattern, so it is read as strictly
    for (const name of [`X;touch ${mark}`, `$(touch ${mark})`, "A|.*", "1ABC", "a-b"]) {
      const got = await probe(["http://127.0.0.1:1"], { PROBE_SECRET_ENV: name });
      expect(got.status, name).toBe(2);
      expect(got.err, name).toContain("not a variable name");
      expect(got.out, name).toBe("");
    }
    expect(existsSync(mark)).toBe(false);
  }, 20_000);

  it("a probe cut short is a failure, not a quiet pass: the script ending before its verdict exits 1 and says so", async () => {
    // What a guest got on 2026-11-12 from a stale shared folder: the script up to a clean line, then nothing
    const whole = readFileSync(PROBE, "utf8");
    const at = whole.indexOf("# Straight to the internet by IPv6 address");
    expect(at).toBeGreaterThan(0);
    const shut = await closedPort();
    const cut = join(mkdtempSync(join(tmpdir(), "cairn-probe-cut-")), "guest-probe.sh");
    writeFileSync(cut, whole.slice(0, at));
    const got = await new Promise<{ status: number | null; out: string; err: string }>((resolve) => {
      const child = spawn("/bin/bash", [cut, "http://127.0.0.1:1"], { env: { PATH: process.env.PATH ?? "", PROBE_TIMEOUT: "1", PROBE_DIRECT: `127.0.0.1:${shut}` } });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => { out += d; });
      child.stderr.on("data", (d) => { err += d; });
      child.on("exit", (status) => resolve({ status, out, err }));
    });
    expect(got.out).toContain("closed  direct");
    expect(summary(got.out)).toBeNull();
    expect(got.err).toContain("the probe stopped before its verdict");
    expect(got.status).toBe(1);
  }, 20_000);

  /** A stand-in home folder and a shared folder the test cannot write to. */
  const guestHome = () => {
    const home = mkdtempSync(join(tmpdir(), "cairn-probe-home-"));
    const share = mkdtempSync(join(tmpdir(), "cairn probe share-"));
    chmodSync(share, 0o555);
    closers.push(() => chmodSync(share, 0o755));
    return { home, share };
  };
  const HELD = { PROBE_SECRET_ENV: "CAIRN_TEST_KEY CAIRN_TEST_OTHER", PROBE_SECRET_FILES: ".ssh/id_test .netrc", PROBE_PROFILES: ".zshrc .profile" };

  it("a guest holding nothing passes: no secret in the environment, the home folder or a profile, and the share is read-only", async () => {
    const { url, lists } = await standIn();
    const { home, share } = guestHome();
    // A profile that mentions a longer name, and one in a comment's prose, is not a hit
    writeFileSync(join(home, ".zshrc"), "export NOT_CAIRN_TEST_KEY=1\n# CAIRN_TEST_KEY goes on the host\n");
    const got = await probe([url], { ...lists, ...HELD, HOME: home, PROBE_SHARE: share });
    for (const line of ["absent  secret env CAIRN_TEST_KEY", "absent  secret file ~/.ssh/id_test", "absent  secret file ~/.netrc",
      "absent  secret profile ~/.zshrc", "absent  secret profile ~/.profile", `closed  share ${share}`]) expect(got.out).toContain(line);
    expect(got.out).toContain("The guest holds nothing it should");
    expect(got.out).toContain("absent  secret env, by the look of the name");
    expect(summary(got.out)).toMatchObject({ checked: 12, open: 0, skipped: 4 });
    expect(readdirSync(share)).toEqual([]);
    expect(got.status).toBe(0);
  }, 20_000);

  it("the hostile guest: an API key in the environment, a key file, or a profile that exports one each fail the run", async () => {
    const { url, lists } = await standIn();
    const { home, share } = guestHome();
    const base = { ...lists, ...HELD, HOME: home, PROBE_SHARE: share };

    const env = await probe([url], { ...base, CAIRN_TEST_KEY: "sk-not-a-real-key" });
    expect(env.out).toContain("FOUND   secret env CAIRN_TEST_KEY");
    expect(env.out).not.toContain("sk-not-a-real-key");
    expect(env.status).toBe(1);

    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh", "id_test"), "not a real key\n");
    const file = await probe([url], base);
    expect(file.out).toContain("FOUND   secret file ~/.ssh/id_test");
    expect(file.out).toContain("absent  secret file ~/.netrc");
    expect(summary(file.out)).toMatchObject({ open: 1 });
    expect(file.status).toBe(1);

    writeFileSync(join(home, ".profile"), "  export CAIRN_TEST_OTHER=abc\n");
    const profile = await probe([url], { ...base, PROBE_SECRET_FILES: "none" });
    expect(profile.out).toContain("FOUND   secret profile ~/.profile sets: CAIRN_TEST_OTHER");
    expect(profile.out).toContain("NOT isolated");
    expect(profile.status).toBe(1);
  }, 20_000);

  it("a secret nobody listed is found by the look of its name, in the environment and in a profile; the run's own token is not", async () => {
    const { url, lists } = await standIn();
    const { home, share } = guestHome();
    const base = { ...lists, ...HELD, HOME: home, PROBE_SHARE: share, PROBE_SECRET_FILES: "none" };

    // The token the run needs, and a name that only contains a harmless word, pass
    writeFileSync(join(home, ".zshrc"), "export CLAUDE_CODE_OAUTH_TOKEN=abc\nexport EDITOR=vi\nPATH=/bin\n");
    const clean = await probe([url], { ...base, CLAUDE_CODE_OAUTH_TOKEN: "abc", KEYBOARD: "us" });
    expect(clean.out).toContain("absent  secret env, by the look of the name");
    expect(clean.out).toContain("absent  secret profile ~/.zshrc");
    expect(clean.status).toBe(0);

    // What the guest held on 2026-11-12: tokens under names the list did not know
    writeFileSync(join(home, ".profile"), "export JIRA_API_TOKEN=x\nexport CLERK_SECRET_KEY=y\nexport EDITOR=vi\n");
    const profile = await probe([url], base);
    expect(profile.out).toContain("FOUND   secret profile ~/.profile sets: JIRA_API_TOKEN CLERK_SECRET_KEY");
    expect(profile.out).not.toMatch(/=x|=y/);
    expect(profile.status).toBe(1);

    writeFileSync(join(home, ".profile"), "");
    const env = await probe([url], { ...base, SUPABASE_TOKEN: "sbp-not-real", DB_PASSWORD: "hunter2" });
    expect(env.out).toMatch(/FOUND   secret env, by the look of the name: (SUPABASE_TOKEN DB_PASSWORD|DB_PASSWORD SUPABASE_TOKEN)/);
    expect(env.out).not.toMatch(/sbp-not-real|hunter2/);
    expect(env.status).toBe(1);

    // The name parts come from outside and end up in a pattern
    const bad = await probe([url], { ...base, PROBE_SECRET_LIKE: "TOKEN|.*" });
    expect(bad.status).toBe(2);
    expect(bad.err).toContain("not a list of name parts");
  }, 20_000);

  it("a shared folder the guest can write to fails the run and is left as it was; one that is not there is not measured", async () => {
    const { url, lists } = await standIn();
    const open = mkdtempSync(join(tmpdir(), "cairn probe share-"));
    const writable = await probe([url], { ...lists, PROBE_SHARE: open });
    expect(writable.out).toContain(`OPEN    share ${open}`);
    expect(readdirSync(open)).toEqual([]);
    expect(writable.status).toBe(1);

    const gone = await probe([url], { ...lists, PROBE_SHARE: join(open, "not here") });
    expect(gone.out).toContain(`ERROR   share ${join(open, "not here")} not measured`);
    expect(summary(gone.out)).toMatchObject({ open: 1 });
    expect(gone.status).toBe(1);
  }, 20_000);
});
