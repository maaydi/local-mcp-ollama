import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Read when the limits are loaded, so the imports that use them come afterwards.
Object.assign(process.env, {
  CODER_CONTAINER_MEMORY_MB: "128", CODER_CONTAINER_PIDS: "40", AGENT_TOOL_OUTPUT_BYTES: "4096",
  DISPATCHER_TOKEN: "synthetic-private-marker",
});
const { collectOutput, createContainers } = await import("../dist/agent/container.js");
const { recordFiles, saveChanges } = await import("../dist/agent/changes.js");
const { createCoderTools } = await import("../dist/agent/tools/edit.js");
const { createCopies } = await import("../dist/agent/workspace.js");

const image = process.env.TEST_CONTAINER_IMAGE ?? "node:22-bookworm";
const containers = createContainers();
/** Tests that need a real container are skipped, with the reason, where there is none. */
const options = { skip: (await containers.unavailable(image)) ?? false, timeout: 60_000 };
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
const ownContainers = () => docker("ps", "--all", "--quiet", `--filter=label=local-mcp-ollama.pid=${process.pid}`);

function folder(t) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-container-")));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}
const run = (root, command, more = {}) =>
  containers.run({ root, image, command, timeoutMs: 30_000, signal: new AbortController().signal, ...more });

test("long output keeps its start and end, without terminal codes", () => {
  const short = collectOutput(100);
  short.add(Buffer.from("\u001b[31mred\u001b[0m\r\n10%\r50%\rdone\n"));
  assert.equal(short.text(), "red\ndone");

  const long = collectOutput(4096);
  for (let n = 1; n <= 20_000; n++) long.add(Buffer.from(`line ${n} é\n`));
  const lines = long.text().split("\n");
  assert.equal(lines[0], "line 1 é");
  assert.equal(lines.at(-1), "line 20000 é");
  assert.equal(lines.filter((line) => /left out/.test(line)).length, 1);
  assert.ok(lines.every((line) => /^line \d+ é$|left out/.test(line)));
  assert.ok(Buffer.byteLength(long.text()) <= 4096 + 100);

  const single = collectOutput(4096);
  single.add(Buffer.from("x".repeat(1_000_000)));
  assert.ok(single.text().length < 5000);
});

test("a missing image or a missing Docker is explained", async () => {
  assert.match(await createContainers("no-such-docker-program").unavailable(image), /not installed/);
  if (options.skip) return;
  assert.match(await containers.unavailable("example.invalid/none:1"), /not on this computer.*docker pull/);
});

test("a command sees its copy and nothing else", options, async (t) => {
  const directory = folder(t);
  // A comma must not end the mount option early.
  const root = join(directory, "copy, one");
  mkdirSync(root);
  writeFileSync(join(directory, "secret.txt"), "SECRET");
  writeFileSync(join(root, "probe.cjs"), `
    const fs = require("fs"), net = require("net"), os = require("os");
    const attempt = (f) => { try { return f(); } catch (e) { return e.code; } };
    const connect = (host, port) => new Promise((done) => net.connect({ host, port, timeout: 3000 })
      .on("connect", () => done("CONNECTED")).on("timeout", () => done("TIMEOUT")).on("error", (e) => done(e.code)));
    (async () => {
      const status = fs.readFileSync("/proc/self/status", "utf8");
      fs.writeFileSync("made.txt", "made");
      console.log(JSON.stringify({
        uid: process.getuid(), caps: /CapEff:\\s*(\\w+)/.exec(status)[1], noNewPrivs: /NoNewPrivs:\\s*(\\d)/.exec(status)[1],
        interfaces: Object.keys(os.networkInterfaces()), internet: await connect("1.1.1.1", 443),
        host: await connect("host.docker.internal", 8765),
        above: fs.readdirSync("/").includes("secret.txt") || attempt(() => fs.readFileSync("../secret.txt", "utf8")),
        rootDisk: attempt(() => fs.writeFileSync("/etc/x", "")), socket: fs.existsSync("/var/run/docker.sock"),
        env: Object.entries(process.env).filter(([k, v]) => /TOKEN|marker/i.test(k + v)).length, ci: process.env.CI,
        memory: fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim(), pids: fs.readFileSync("/sys/fs/cgroup/pids.max", "utf8").trim(),
      }));
    })();`);
  const { exit_code, output } = await run(root, ["node", "probe.cjs"]);
  assert.equal(exit_code, 0, output);
  const { host, ...seen } = JSON.parse(output);
  assert.deepEqual(seen, {
    uid: process.getuid?.() || 1000, caps: "0000000000000000", noNewPrivs: "1", interfaces: ["lo"], internet: "ENETUNREACH",
    above: "ENOENT", rootDisk: "EROFS", socket: false, env: 0, ci: "true", memory: String(128 * 1024 * 1024), pids: "40",
  });
  assert.doesNotMatch(host, /CONNECTED|TIMEOUT|REFUSED/);
  assert.equal(readFileSync(join(root, "made.txt"), "utf8"), "made");
  assert.equal(ownContainers(), "");
});

test("a command cannot reach a server on the host, although setup can", options, async (t) => {
  const root = folder(t);
  let connections = 0;
  // Docker Desktop also passes on connections to the host's loopback address.
  const server = createServer((socket) => { connections++; socket.destroy(); }).listen(0, process.platform === "linux" ? "0.0.0.0" : "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  writeFileSync(join(root, "connect.cjs"), `
    const fs = require("fs"), net = require("net"), dns = require("dns/promises");
    const connect = (host) => new Promise((done) => net.connect({ host, port: ${server.address().port}, timeout: 3000 })
      .on("connect", () => done("CONNECTED")).on("timeout", () => done("TIMEOUT")).on("error", (e) => done(e.code)));
    (async () => {
      let hosts = process.argv.slice(2);
      if (hosts.length === 0) {
        const route = fs.readFileSync("/proc/net/route", "utf8").split("\\n").map((line) => line.split("\\t")).find(([, to]) => to === "00000000");
        const named = await dns.lookup("host.docker.internal", { family: 4 }).catch(() => undefined);
        hosts = [Buffer.from(route[2], "hex").reverse().join("."), ...(named ? [named.address] : [])];
      }
      console.log(JSON.stringify(await Promise.all(hosts.map(async (host) => [host, await connect(host)]))));
    })();`);
  // Shows that the server can be reached at these addresses, so that the next result means something.
  const open = await run(root, ["node", "connect.cjs"], { network: true });
  const reached = JSON.parse(open.output).filter(([, result]) => result === "CONNECTED").map(([host]) => host);
  assert.ok(reached.length > 0, open.output);
  const before = connections;
  assert.ok(before > 0);

  // By address, because without a network a name fails for another reason.
  const closed = await run(root, ["node", "connect.cjs", ...reached]);
  assert.deepEqual(JSON.parse(closed.output), reached.map((host) => [host, "ENETUNREACH"]));
  assert.equal(connections, before);
});

test("how a command ended comes from Docker", options, async (t) => {
  const root = folder(t);
  const [failed, missing, noImage, hungry] = await Promise.all([
    run(root, ["sh", "-c", "echo out; echo err >&2; exit 7"]),
    run(root, ["no-such-program"]),
    run(root, ["true"], { image: "example.invalid/none:1" }),
    run(root, ["node", "-e", "const a = []; for (;;) a.push(Buffer.alloc(1e7, 1));"]),
  ]);
  assert.equal(failed.exit_code, 7);
  assert.equal("problem" in failed, false);
  assert.deepEqual(failed.output.split("\n").sort(), ["err", "out"]);
  assert.equal(missing.exit_code, 127);
  assert.match(missing.output, /no-such-program/);
  assert.deepEqual([noImage.exit_code, noImage.problem], [null, "not_run"]);
  assert.equal(hungry.problem, "out_of_memory");
  assert.notEqual(hungry.exit_code, 0);
  assert.equal(ownContainers(), "");
});

test("a timeout or a cancelled job kills the container", options, async (t) => {
  const root = folder(t);
  // Ignores polite signals, and would leave a file behind if it kept running.
  const stubborn = (name) => ["sh", "-c", `trap '' TERM INT; echo started; sleep 6; touch ${name}`];
  const controller = new AbortController();
  const reason = new Error("cancelled");
  setTimeout(() => controller.abort(reason), 2500);
  const early = AbortSignal.abort(reason);
  const [late, cancelled, never] = await Promise.allSettled([
    run(root, stubborn("late"), { timeoutMs: 2500 }),
    run(root, stubborn("cancelled"), { signal: controller.signal }),
    run(root, stubborn("never"), { signal: early }),
  ]);
  assert.deepEqual([late.value.exit_code, late.value.problem, late.value.output], [null, "timed_out", "started"]);
  assert.equal(cancelled.reason, reason);
  assert.equal(never.reason, reason);
  assert.equal(ownContainers(), "");
  await new Promise((resolve) => setTimeout(resolve, 5000));
  for (const name of ["late", "cancelled", "never"]) assert.equal(existsSync(join(root, name)), false, name);
});

test("the next start removes only containers whose dispatcher has stopped", options, async (t) => {
  const label = "local-mcp-ollama.pid";
  const start = (...labels) => docker("run", "--detach", "--init", "--network=none", ...labels.map((l) => `--label=${l}`), image, "sleep", "60");
  const dead = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }));
  const [stale, live, other] = [start(`${label}=${dead}`), start(`${label}=${process.pid}`), start("unrelated=1")];
  t.after(() => docker("rm", "--force", live, other));
  assert.ok((await containers.removeStale()) >= 1);
  const left = docker("ps", "--quiet", "--no-trunc").split("\n");
  assert.deepEqual([stale, live, other].map((id) => left.includes(id)), [false, true, true]);
});

/** A repository and an isolated copy of it, as a job has them. */
async function job(t) {
  const directory = folder(t);
  const repo = join(directory, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" });
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const copies = await createCopies(join(directory, "data"), [repo]);
  const id = randomUUID();
  const copy = await copies.create(id, repo);
  const start = await recordFiles(repo, copy);
  return {
    directory, copy,
    save: () => saveChanges(repo, copy, start, join(directory, "job.patch")),
    remove: () => copies.remove(id, repo),
  };
}

test("a link made by a command leads nowhere, is not saved, and does not block cleanup", options, async (t) => {
  const { directory, copy, save, remove } = await job(t);
  const outside = join(directory, "data", "copies", "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "SECRET");
  const made = await run(copy.root, ["sh", "-c", "ln -s ../outside out && ln -s /etc/passwd passwd && ln -s ../outside/new.txt new"]);
  assert.equal(made.exit_code, 0, made.output);

  const tools = createCoderTools();
  const tool = (name, args) => tools.find((entry) => entry.name === name).run(copy.root, args);
  await assert.rejects(tool("read_file", { path: "out/keep.txt" }), /No such file|outside/);
  await assert.rejects(tool("read_file", { path: "passwd" }), /No such file|outside/);
  await assert.rejects(tool("write_file", { path: "out/new.txt", content: "x" }), /cannot be accessed|outside/);
  await assert.rejects(tool("write_file", { path: "new", content: "x" }), /cannot be accessed|No such file|outside/);
  assert.doesNotMatch(await tool("search", { query: "SECRET" }), /keep/);
  await assert.rejects(save(), { code: /^CHANGES_(?:UNSUPPORTED|UNAVAILABLE)$/ });
  assert.equal(existsSync(join(directory, "job.patch")), false);

  await remove();
  assert.equal(existsSync(copy.root), false);
  assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "SECRET");
  assert.equal(existsSync(join(outside, "new.txt")), false);
});

test("a repository made by a command cannot run anything on the host", options, async (t) => {
  const { directory, copy, save } = await job(t);
  const ran = join(directory, "ran").replaceAll("\\", "/");
  const script = `
    printf 'gitdir: nested/.git\\n' > .git
    git init -q nested && cd nested
    printf '#!/bin/sh\\ntouch "${ran}"\\n' > run.sh && chmod +x run.sh
    git config user.name T && git config user.email t@example.invalid
    git add . && git commit -qm x
    git config core.fsmonitor 'touch "${ran}"; false'
    git config filter.f.clean 'touch "${ran}"; cat'
    git config core.sshCommand 'touch "${ran}"'
    echo '* filter=f' > .gitattributes
    for hook in pre-commit post-index-change post-checkout reference-transaction; do cp run.sh .git/hooks/$hook; done`;
  const made = await run(copy.root, ["sh", "-c", script]);
  assert.equal(made.exit_code, 0, made.output);
  await assert.rejects(save(), { code: "CHANGES_UNSUPPORTED" });
  assert.equal(existsSync(ran), false);
});
