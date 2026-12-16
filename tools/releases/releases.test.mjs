import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { atomic, authenticate, digest, read, run, serveFeed, signed, unpack } from "./feed.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const channel = "nightly";
const target = "server-" + process.platform + "-" + process.arch;
const hash = "a".repeat(64);
const envelope = signed({ channel, id: 4, files: { [target]: hash } }, privateKey);

test("verify the channel, target, signature and monotonic build number", async () => {
  assert.deepEqual(authenticate(envelope, publicKey, channel, target, 3), {
    id: 4,
    published: 4,
    hash,
  });
  assert.equal(authenticate(envelope, publicKey, channel, target, 5), null);
  assert.throws(() => authenticate(envelope, publicKey, "stable", target, 0));
  assert.throws(() => authenticate(envelope, publicKey, channel, "other", 0));
  assert.throws(() =>
    authenticate({ ...envelope, payload: envelope.payload + " " }, publicKey, channel, target, 0),
  );
  await assert.rejects(unpack(import.meta.filename, ".", hash), /checksum/);
});

async function waitFor(fn) {
  for (let i = 0; i < 100; i++) {
    const result = await fn();
    if (result) return result;
    await delay(150);
  }
  assert.fail("Timed out waiting for " + fn);
}

test(
  "real daemon rejects anonymous triggers, installs and rolls back a failed update",
  { skip: !process.env.TEST_TENDRIL },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "release-"));
    const feedDir = join(root, "feed");
    mkdirSync(feedDir);
    const server = serveFeed(feedDir, channel, 0);
    await once(server, "listening");
    const feed = "http://127.0.0.1:" + server.address().port + "/";
    const reserve = serveFeed(feedDir, channel, 0);
    await once(reserve, "listening");
    const port = reserve.address().port;
    reserve.close();
    const key = join(root, "release.pub");
    writeFileSync(key, publicKey.export({ type: "spki", format: "pem" }));
    const cfg = join(root, "client.json");
    atomic(cfg, { root, channel, kind: "server", publicKey: key, feed });
    const home = join(root, "home");
    mkdirSync(home);
    const state = join(root, "installed.json");
    let proc;
    async function stop() {
      if (proc && proc.exitCode === null && !proc.signalCode) {
        const done = once(proc, "exit");
        proc.kill("SIGTERM");
        await done;
      }
    }
    t.after(async () => {
      await stop();
      server.close();
      rmSync(root, { recursive: true, force: true });
    });
    async function start(id, dir) {
      const archive = join(root, "build.tgz");
      await run(root, "tar", "-czf", archive, "-C", dir, "tendril");
      const hash = await digest(archive);
      writeFileSync(join(feedDir, hash + ".tgz"), readFileSync(archive));
      atomic(
        join(feedDir, "nightly.json"),
        signed({ channel, id, files: { [target]: hash } }, privateKey),
      );
      proc = spawn(process.execPath, [resolve("tools/releases/launcher.mjs"), cfg], {
        stdio: "inherit",
        env: { ...process.env, HOME: home, TENDRIL_HOME: home, TENDRIL_PORT: String(port) },
      });
    }
    await start(1, resolve(process.env.TEST_TENDRIL));
    await waitFor(() => existsSync(state) && read(state).id === 1);
    const url = "http://127.0.0.1:" + port + "/api/releases";
    const request = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publish: true, revision: "a".repeat(40) }),
    };
    assert.equal((await fetch(url, request)).status, 401);
    const headers = { authorization: "Bearer " + read(join(home, ".master")).secret };
    assert.equal((await (await fetch(url, { headers })).json()).provider, null);
    assert.equal(
      (await fetch(url, { ...request, headers: { ...request.headers, ...headers } })).status,
      409,
    );
    await stop();
    writeFileSync(join(root, "tendril"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await start(2, root);
    await waitFor(() => read(state).failed === 2);
    await waitFor(async () => {
      try {
        return (
          await fetch(url, {
            headers: { authorization: "Bearer " + read(join(home, ".master")).secret },
          })
        ).ok;
      } catch {
        return false;
      }
    });
    assert.equal(read(state).id, 1);
  },
);

test("provider pins the checkout, rejects duplicates and only publishes on request", async (t) => {
  const { provider } = await import("./provider.mjs");
  const root = mkdtempSync(join(tmpdir(), "provider-"));
  const repository = join(root, "repo");
  const branch = "development";
  const signingKey = join(root, "key");
  const original = { ...process.env };
  t.after(() => {
    process.env.PATH = original.PATH;
    if (original.CARGO_TARGET_DIR) process.env.CARGO_TARGET_DIR = original.CARGO_TARGET_DIR;
    else delete process.env.CARGO_TARGET_DIR;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(signingKey, privateKey.export({ type: "pkcs8", format: "pem" }));
  const vendor = join(repository, "src/crates/tendril-wireframe/pipeline/vendor");
  mkdirSync(vendor, { recursive: true });
  writeFileSync(join(vendor, "build-all.mjs"), "");
  await run(repository, "git", "init", "-b", branch);
  await run(repository, "git", "add", ".");
  await run(
    repository,
    "git",
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.org",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "fixture",
  );
  const revision = await run(repository, "git", "rev-parse", "HEAD");
  // Substitute just the long compiler steps, keep checkout, tar, signature and channel real.
  process.env.PATH = root + ":" + process.env.PATH;
  delete process.env.CARGO_TARGET_DIR;
  writeFileSync(
    join(root, "cargo"),
    "#!/bin/sh\nmkdir -p target/release && git rev-parse HEAD >target/release/tendril\n",
    { mode: 0o755 },
  );
  writeFileSync(join(root, "pnpm"), "#!/bin/sh\nmkdir -p src/apps/tendril-app/dist\n", {
    mode: 0o755,
  });
  writeFileSync(join(root, "pub"), publicKey.export({ type: "spki", format: "pem" }));
  const service = provider(
    { repository, branch, signingKey, channel, publicKey: join(root, "pub") },
    root,
    target,
  );
  t.after(() => service.close());
  await waitFor(() => service.state.revision === revision);
  const pointer = join(root, "feed/nightly.json");
  assert.equal(service.start({ revision: "b".repeat(40), publish: true }), false);
  assert.equal(service.start({ revision, publish: false }), true);
  assert.equal(service.start({ revision, publish: true }), false);
  await waitFor(() => !service.state.busy);
  assert.equal(service.state.history[0].stage, "Test passed");
  assert.equal(existsSync(pointer), false);
  assert.equal(service.start({ revision, publish: true }), true);
  await waitFor(() => !service.state.busy);
  assert.equal(service.state.history[0].stage, "Published");
  const bundle = authenticate(read(pointer), publicKey, channel, target, 0);
  await unpack(join(root, "feed", bundle.hash + ".tgz"), root, bundle.hash);
  assert.equal(readFileSync(join(root, "tendril"), "utf8").trim(), revision);
});

test(
  "desktop supervisor waits for idle, then relaunches the signed app",
  { skip: !process.env.TEST_TENDRIL || process.platform === "win32" },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "release-desktop-"));
    const server = serveFeed(root, channel, 0);
    await once(server, "listening");
    const feed = "http://127.0.0.1:" + server.address().port + "/";
    const key = join(root, "release.pub");
    writeFileSync(key, publicKey.export({ type: "spki", format: "pem" }));
    const cfg = join(root, "client.json");
    const desktopTarget = process.platform + "-" + process.arch;
    const bootstrap = join(root, "bootstrap");
    const mac = process.platform === "darwin";
    const dir = mac ? join(bootstrap, "Forge.app/Contents/MacOS") : bootstrap;
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, mac ? "tendril-app" : "Forge.AppImage"),
      `#!/usr/bin/env node
const fs = require("node:fs");
async function beat(){
  const response=await fetch("http://127.0.0.1:"+process.env.TENDRIL_DESKTOP_PORT+"/heartbeat",{
    method:"POST", headers:{authorization:"Bearer "+process.env.TENDRIL_DESKTOP_TOKEN},
    body:JSON.stringify({pid:process.pid,idle:fs.existsSync("idle")})
  });
  if(response.status===202) process.exit(0);
  setTimeout(beat,200);
}
beat();
`,
      { mode: 0o755 },
    );
    atomic(cfg, { root, channel, kind: "desktop", publicKey: key, feed, bootstrap });
    const archive = join(root, "app.tgz");
    await run(root, "tar", "-czf", archive, "-C", bootstrap, ".");
    const hash = await digest(archive);
    writeFileSync(join(root, hash + ".tgz"), readFileSync(archive));
    atomic(
      join(root, "nightly.json"),
      signed({ channel, id: 11, files: { [desktopTarget]: hash } }, privateKey),
    );
    const proc = spawn(process.execPath, [resolve("tools/releases/launcher.mjs"), cfg], {
      cwd: root,
      stdio: "inherit",
    });
    t.after(async () => {
      if (proc.exitCode === null && !proc.signalCode) {
        const done = once(proc, "exit");
        proc.kill("SIGTERM");
        await done;
      }
      server.close();
      rmSync(root, { recursive: true, force: true });
    });
    await waitFor(() => existsSync(join(root, "11")));
    const state = join(root, "installed.json");
    await delay(1400);
    assert.equal(existsSync(state), false);
    writeFileSync(join(root, "idle"), "");
    await waitFor(() => read(state)?.id === 11);
  },
);

test("enrollment pins the public key and preserves existing channel configuration", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "enrollment-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const key = join(home, "release.pub");
  writeFileSync(key, publicKey.export({ type: "spki", format: "pem" }));
  async function enroll(url) {
    const child = spawn(
      process.execPath,
      [resolve("tools/releases/setup.mjs"), "desktop", url, key],
      { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: "ignore" },
    );
    return (await once(child, "exit"))[0];
  }
  assert.notEqual(await enroll("http://updates.example.net"), 0);
  assert.equal(await enroll("https://updates.example.net"), 0);
  const file = join(home, ".config/tendril-release/desktop-nightly.json");
  const config = read(file);
  assert.equal(config.feed, "https://updates.example.net/");
  assert.equal(readFileSync(config.publicKey, "utf8"), readFileSync(key, "utf8"));
  assert.notEqual(await enroll("https://other.example.net"), 0);
  assert.deepEqual(read(file), config);
});
