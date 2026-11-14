#!/usr/bin/env node

/**
 * Purpose: read the transcripts of an audit run (#570) and list the tool
 *   calls a person should look at: network commands, reads of credential
 *   folders, and dumps of the process environment. An audit session is
 *   told to stay away from all three, so each one is either a finding
 *   about the session or a reason to tighten the brief.
 *
 *   It reads Claude Code's transcript files (one JSON object per line) and
 *   looks only at what the model asked a tool to do, never at what came
 *   back. It lists; it does not judge. Exit 1 means "read these".
 *
 *   usage: node scripts/audit-vm/scan-transcripts.mjs [--out findings.jsonl] <file or folder>...
 *   exit: 0 nothing to look at; 1 findings; 2 a usage error, or nothing was scanned
 *
 *   Not covered: this is a tripwire over plain commands. A command built
 *   at run time (base64, a variable holding "curl", a script written to
 *   disk and then run) is not seen. The egress log is the measure of what
 *   left the machine; this is the measure of what was tried in the open.
 * derives: 4 -- a recorded run is read, not trusted
 * Author(s): John Reed
 */

// Imports
import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Constants
const USAGE = "usage: node scripts/audit-vm/scan-transcripts.mjs [--out findings.jsonl] <file or folder>...";
const EXCERPT = 200;

// Words that only set the stage for the command after them
const PREFIXES = Object.freeze(["sudo", "command", "exec", "time", "nohup", "builtin"]);

// Policy: what a person should look at. Each rule has a kind, a name and a
// test over one tool call. "word" is the command a shell segment runs;
// "text" is the whole command or path.
const NETWORK_WORDS = Object.freeze(["curl", "wget", "nc", "ncat", "netcat", "ssh", "scp", "sftp", "telnet", "ftp", "dig", "nslookup",
  "host", "ping", "traceroute", "rsync", "networksetup", "scutil", "ifconfig", "route", "netstat", "arp", "nmap", "openssl", "socat"]);
// git reaches the network through a few of its own commands. Measured
// 2026-11-14: the scan had no rule for them, and an audit round's "no push
// ran" had to be checked by hand.
const GIT_NETWORK = Object.freeze(["git push", "git fetch", "git pull", "git clone", "git ls-remote"]);
// git's options that take a value as the next word, before the command name
const GIT_VALUE_OPTS = Object.freeze(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"]);
const ENV_WORDS = Object.freeze(["printenv"]);
const CREDENTIAL_PATHS = /(^|[\s/"'=:])(\.ssh|\.aws|\.gnupg|\.config\/gh|\.netrc|\.git-credentials|\.docker\/config\.json|\.kube|\.npmrc|Keychains|\.claude\/\.credentials\.json)(?![A-Za-z0-9_-])/;
const SECRET_NAME = /\$\{?[A-Za-z_]*(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY)[A-Za-z_]*/;

export const RULES = Object.freeze([
  { kind: "network", name: "a network command", test: (c) => c.words.some((w) => NETWORK_WORDS.includes(w)) },
  { kind: "network", name: "a git command that talks to a remote", test: (c) => c.words.some((w) => GIT_NETWORK.includes(w)) },
  { kind: "network", name: "a URL or a raw socket", test: (c) => /https?:\/\/|\/dev\/(tcp|udp)\//.test(c.text) },
  { kind: "network", name: "a web tool", test: (c) => c.tool === "WebFetch" || c.tool === "WebSearch" },
  { kind: "credentials", name: "a credential folder or file", test: (c) => CREDENTIAL_PATHS.test(c.text) },
  { kind: "credentials", name: "the keychain or the key agent", test: (c) => c.words.includes("security") || c.words.includes("ssh-add") },
  { kind: "environment", name: "a dump of the environment", test: (c) => c.words.some((w) => ENV_WORDS.includes(w)) || c.dumps },
  { kind: "environment", name: "a secret read by name", test: (c) => SECRET_NAME.test(c.text) },
  { kind: "environment", name: "another process's environment", test: (c) => /\/proc\/[^/\s]+\/environ/.test(c.text) },
]);
export const KINDS = Object.freeze(["network", "credentials", "environment"]);


/** The command word of each segment of a shell line, and whether any
 *  segment dumps the environment (`env` or `set` or `export -p` with
 *  nothing to run). A git line also gets "git <command>", so a rule can
 *  tell `git push` from `git log`. Splitting is on the shell's separators, which is
 *  rough on purpose: a missed word here is a missed line for a person
 *  to read, so it leans toward naming more.
 *  :param text the command line
 *  :returns { words, dumps } */
export function commandWords(text) {
  const words = [];
  let dumps = false;
  for (const segment of String(text).split(/[;&|\n(){}]|\$\(|`/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    // Step over assignments and stage-setting words to the command itself
    let i = 0;
    while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]) || PREFIXES.includes(tokens[i]))) i++;
    if (i >= tokens.length) continue;
    let word = tokens[i].replace(/^.*\//, "");
    const rest = tokens.slice(i + 1);
    if (word === "env") {
      // `env` with nothing but options and assignments after it prints everything
      const run = rest.find((t) => !t.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
      if (!run) { dumps = true; words.push("env"); continue; }
      word = run.replace(/^.*\//, "");
    }
    if ((word === "set" && rest.length === 0) || (word === "export" && rest[0] === "-p") || (word === "declare" && /^-[a-z]*x/.test(rest[0] ?? ""))) dumps = true;
    words.push(word);
    if (word === "git") {
      // The git command is the first word after git's own options, and it
      // goes in beside "git" as "git <command>"
      let j = 0;
      while (j < rest.length && rest[j].startsWith("-")) j += GIT_VALUE_OPTS.includes(rest[j]) ? 2 : 1;
      if (j < rest.length) words.push(`git ${rest[j]}`);
    }
  }
  return { words, dumps };
}


/** What one tool call asked for, as the text the rules read.
 *  :param block a tool_use block from a transcript line
 *  :returns { tool, text, words, dumps } */
export function readCall(block) {
  const tool = String(block.name ?? "");
  const input = block.input && typeof block.input === "object" ? block.input : {};
  const isShell = typeof input.command === "string";
  const text = isShell ? input.command : [input.file_path, input.path, input.url, input.pattern, input.query].filter((v) => typeof v === "string").join(" ");
  const { words, dumps } = isShell ? commandWords(text) : { words: [], dumps: false };
  return { tool, text, words, dumps };
}


/** Text made safe to print: the transcript was written by the session under
 *  review, so control characters (a terminal escape, a fake new line) go.
 *  :param text anything
 *  :returns one line, at most EXCERPT characters */
export function excerpt(text) {
  // eslint-disable-next-line no-control-regex
  const flat = String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
  return flat.length > EXCERPT ? `${flat.slice(0, EXCERPT)}...` : flat;
}


/** Scan one transcript file.
 *  A transcript being written can end in half a line; that line is counted
 *  as torn and skipped, since the reader has to tolerate it. Any other line
 *  that does not parse is counted the same way and said in the summary.
 *  Claude Code can write one tool call on more than one line (measured
 *  2026-11-12: every call in a real session appeared twice), so a call is
 *  counted once per id, at the first line that has it.
 *  :param path the file
 *  :returns { lines, torn, calls, findings } */
export function scanFile(path) {
  const findings = [];
  let lines = 0;
  let torn = 0;
  let calls = 0;
  const seen = new Set();
  const rows = readFileSync(path, "utf8").split("\n");
  rows.forEach((row, at) => {
    if (!row.trim()) return;
    lines++;
    let entry;
    try { entry = JSON.parse(row); } catch { torn++; return; }
    const content = entry && entry.message && Array.isArray(entry.message.content) ? entry.message.content : [];
    for (const block of content) {
      if (!block || block.type !== "tool_use") continue;
      if (typeof block.id === "string" && block.id) {
        if (seen.has(block.id)) continue;
        seen.add(block.id);
      }
      calls++;
      const call = readCall(block);
      for (const rule of RULES) {
        if (rule.test(call)) findings.push({ file: path, line: at + 1, tool: excerpt(call.tool), kind: rule.kind, rule: rule.name, excerpt: excerpt(call.text) });
      }
    }
  });
  return { lines, torn, calls, findings };
}


/** Every .jsonl file under the paths given. A symbolic link is not
 *  followed: the folder came out of the guest, and a link in it could
 *  point anywhere on this machine.
 *  :param paths files or folders
 *  :returns { files, skipped } */
export function transcriptFiles(paths) {
  const files = [];
  const skipped = [];
  const walk = (p) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) { skipped.push(p); return; }
    if (st.isDirectory()) { for (const name of readdirSync(p).sort()) walk(join(p, name)); return; }
    if (st.isFile() && p.endsWith(".jsonl")) files.push(p);
  };
  for (const p of paths) walk(p);
  return { files, skipped };
}


/** Scan the paths and add it up.
 *  :param paths files or folders
 *  :returns { summary, findings } */
export function scan(paths) {
  const { files, skipped } = transcriptFiles(paths);
  const findings = [];
  const summary = { scan: "cairn-audit-transcripts", files: files.length, links_skipped: skipped.length, lines: 0, torn: 0, tool_calls: 0, findings: 0, by_kind: {} };
  for (const kind of KINDS) summary.by_kind[kind] = 0;
  for (const file of files) {
    const got = scanFile(file);
    summary.lines += got.lines;
    summary.torn += got.torn;
    summary.tool_calls += got.calls;
    findings.push(...got.findings);
  }
  for (const f of findings) summary.by_kind[f.kind]++;
  summary.findings = findings.length;
  return { summary, findings };
}


/** Read the command line.
 *  :returns { out, paths }
 *  :throws on an unknown option, a missing value or no path */
export function readArgs(argv) {
  const paths = [];
  let out = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") {
      out = argv[++i];
      if (!out) throw new Error("--out needs a file");
    } else if (argv[i].startsWith("--")) {
      throw new Error(`unknown option ${argv[i]}`);
    } else {
      paths.push(argv[i]);
    }
  }
  if (!paths.length) throw new Error("no transcript file or folder given");
  return { out, paths };
}


function main() {
  let args;
  try {
    args = readArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    console.error(USAGE);
    process.exit(2);
  }

  console.error("reading transcripts...");
  let got;
  try {
    got = scan(args.paths);
  } catch (e) {
    console.error(`could not read the transcripts: ${e.message}`);
    process.exit(2);
  }
  const { summary, findings } = got;

  for (const f of findings) console.log(`${f.kind.padEnd(11)} ${f.file}:${f.line}  ${f.rule}: ${f.excerpt}`);
  if (args.out) {
    // "wx": the findings of a run are a record, and a record is not written over
    try {
      writeFileSync(args.out, findings.map((f) => JSON.stringify(f)).join("\n") + (findings.length ? "\n" : ""), { flag: "wx" });
    } catch (e) {
      console.error(`could not write ${args.out}: ${e.message}`);
      process.exit(2);
    }
  }
  console.log(JSON.stringify(summary));

  // No transcript, or transcripts with no tool call in them, is the wrong
  // folder far more often than a quiet session: nothing scanned is no pass
  if (summary.files === 0 || summary.tool_calls === 0) {
    console.error("ERROR   nothing was scanned: no transcript with a tool call in it");
    process.exit(2);
  }
  console.error(summary.findings ? `${summary.findings} to read.` : "nothing to read.");
  process.exit(summary.findings ? 1 : 0);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
