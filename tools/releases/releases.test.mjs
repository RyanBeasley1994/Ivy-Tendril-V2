import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  atomic,
  authenticate,
  digest,
  download,
  read,
  run,
  serveFeed,
  RELEASE_KEY,
  signed,
  unpack,
} from "./feed.mjs";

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

// Route only the production update origin to the fixture. Never make a live feed request.
function launcherArgs(root, feed, cfg) {
  const preload = join(root, "fixture-fetch.mjs");
  writeFileSync(
    preload,
    `
    const original = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      const url = new URL(input);
      if (url.origin === "https://forge.beasley.dev") return original(${JSON.stringify(feed)} + url.pathname.slice(1), options);
      if (url.pathname === "/api/releases/idle") return Response.json({idle:false});
      if (url.hostname !== "127.0.0.1") throw Error("Unexpected feed");
      return original(input, options);
    };
  `,
  );
  return ["--import", preload, resolve("tools/releases/launcher.mjs"), cfg];
}

test("all downloads use the fixed HTTPS origin and reject redirects and path overrides", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "download-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mock = t.mock.method(globalThis, "fetch", async () => new Response("fixture"));
  for (const name of ["nightly.json", hash + ".tgz"]) {
    await download(name, join(root, name));
    const [url, options] = mock.mock.calls.at(-1).arguments;
    assert.equal(url, "https://forge.beasley.dev:443/" + name);
    assert.equal(options.redirect, "error");
  }
  await assert.rejects(
    download("//other.example/file", join(root, "bad")),
    /Invalid update filename/,
  );
  assert.equal(mock.mock.callCount(), 2);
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
    atomic(cfg, { root, channel, kind: "server", publicKey: key, feed: "https://legacy.invalid/" });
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
      proc = spawn(process.execPath, launcherArgs(root, feed, cfg), {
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
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(signingKey, privateKey.export({ type: "pkcs8", format: "pem" }));
  const vendor = join(repository, "tools/releases");
  mkdirSync(vendor, { recursive: true });
  writeFileSync(
    join(vendor, "build-server.sh"),
    'mkdir -p "$1/dist" && git rev-parse HEAD > "$1/tendril" && touch "$1/dist/index.html"',
  );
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
  const target = "darwin-arm64";
  async function deliver() {
    const request = join(root, "mac-build/request.json");
    await waitFor(() => existsSync(request));
    const job = read(request);
    assert.equal(job.revision, revision);
    const dir = join(root, "mac-build", String(job.id));
    const mac = join(dir, "Forge.app/Contents/MacOS");
    mkdirSync(mac, { recursive: true });
    for (const name of ["tendril-app", "tendril", "opencode"])
      writeFileSync(join(mac, name), revision);
    await run(dir, "tar", "-czf", "Forge.tgz", "Forge.app");
  }
  writeFileSync(join(root, "pub"), publicKey.export({ type: "spki", format: "pem" }));
  const service = provider(
    { repository, branch, signingKey, channel, publicKey: join(root, "pub") },
    root,
  );
  t.after(() => service.close());
  await waitFor(() => service.state.revision === revision);
  assert.deepEqual(service.state.targets, [target, "local server + web"]);
  const pointer = join(root, "feed/nightly.json");
  assert.equal(service.start({ revision: "b".repeat(40), publish: true }), false);
  assert.equal(service.start({ revision, publish: false }), true);
  assert.equal(service.start({ revision, publish: true }), false);
  await deliver();
  await waitFor(() => !service.state.busy);
  assert.equal(service.state.history[0].stage, "Test passed");
  assert.equal(existsSync(pointer), false);
  assert.equal(service.start({ revision, publish: true }), true);
  await deliver();
  await waitFor(() => !service.state.busy);
  assert.equal(service.state.history[0].stage, "Published");
  const bundle = authenticate(read(pointer), publicKey, channel, target, 0);
  assert.deepEqual(Object.keys(JSON.parse(read(pointer).payload).files), [target]);
  const runtime = join(root, String(bundle.id));
  assert.equal(readFileSync(join(runtime, "tendril"), "utf8").trim(), revision);
  assert.equal(read(join(runtime, "revision.json")).revision, revision);
  assert.ok(existsSync(join(runtime, "dist/index.html")));
  await unpack(join(root, "feed", bundle.hash + ".tgz"), root, bundle.hash);
  assert.equal(
    readFileSync(join(root, "Forge.app/Contents/MacOS/tendril"), "utf8").trim(),
    revision,
  );
});

test(
  "desktop supervisor restarts a focused app that ignores the exit request",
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
async function beat(){
  const response=await fetch("http://127.0.0.1:"+process.env.TENDRIL_DESKTOP_PORT+"/heartbeat",{
    method:"POST", headers:{authorization:"Bearer "+process.env.TENDRIL_DESKTOP_TOKEN},
    body:JSON.stringify({pid:process.pid,idle:false})
  });
  if(response.status===202) require("node:fs").writeFileSync("requested","yes");
  setTimeout(beat,200);
}
beat();
`,
      { mode: 0o755 },
    );
    atomic(cfg, { root, channel, kind: "desktop", publicKey: key, bootstrap });
    const archive = join(root, "app.tgz");
    await run(root, "tar", "-czf", archive, "-C", bootstrap, ".");
    const hash = await digest(archive);
    writeFileSync(join(root, hash + ".tgz"), readFileSync(archive));
    atomic(
      join(root, "nightly.json"),
      signed({ channel, id: 11, files: { [desktopTarget]: hash } }, privateKey),
    );
    const proc = spawn(process.execPath, launcherArgs(root, feed, cfg), {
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
    await waitFor(() => read(state)?.id === 11);
    assert.ok(existsSync(join(root, "requested")));
  },
);

test("enrollment needs neither URL nor key and preserves existing configuration", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "enrollment-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const key = join(home, "release.pub");
  writeFileSync(key, publicKey.export({ type: "spki", format: "pem" }));
  async function enroll(...args) {
    const child = spawn(process.execPath, [resolve("tools/releases/setup.mjs"), ...args], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: "ignore",
    });
    return (await once(child, "exit"))[0];
  }
  assert.notEqual(await enroll("desktop", "https://other.example.net", key), 0);
  assert.equal(await enroll("desktop"), 0);
  const file = join(home, ".config/tendril-release/desktop-nightly.json");
  const config = read(file);
  assert.equal(config.feed, undefined);
  assert.equal(await enroll("server"), 0);
  assert.equal(read(join(home, ".config/tendril-release/server-nightly.json")).feed, undefined);
  assert.equal(config.publicKey, undefined);
  assert.equal(RELEASE_KEY.asymmetricKeyType, "ed25519");
  assert.equal(
    RELEASE_KEY.export({ type: "spki", format: "der" }).toString("base64"),
    "MCowBQYDK2VwAyEAXHSHGJy9OXCyjtBH0+7tS0b+lYr2RbmFa92BtBWZ9k0=",
  );
  assert.throws(() => authenticate(envelope, RELEASE_KEY, channel, target, 0), /Untrusted/);
  assert.notEqual(await enroll("desktop"), 0);
  assert.deepEqual(read(file), config);
});

test("automatic CLI refuses a release signed by another provider without any config", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "auto-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const mock = join(home, "fetch.mjs");
  writeFileSync(
    mock,
    `globalThis.fetch=async input=>{
    if(String(input)!=="https://forge.beasley.dev:443/nightly.json") throw Error("Wrong URL");
    return Response.json(${JSON.stringify(envelope)});
  };`,
  );
  const proc = spawn(
    process.execPath,
    ["--import", mock, resolve("tools/releases/launcher.mjs"), "--auto", "cli"],
    {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    },
  );
  let stderr = "";
  proc.stderr.on("data", (data) => (stderr += data));
  assert.notEqual((await once(proc, "close"))[0], 0);
  assert.match(stderr, /Untrusted update/);
  assert.equal(existsSync(join(home, ".local/share/tendril-cli-nightly/installed.json")), false);
});

test(
  "release CLI starts its embedded checker without a config and stays online if the feed is down",
  { skip: !process.env.TEST_RELEASE },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "auto-server-"));
    const listener = serveFeed(home, channel, 0);
    await once(listener, "listening");
    const port = listener.address().port;
    listener.close();
    const mock = join(home, "offline.mjs");
    writeFileSync(
      mock,
      `
    import { writeFileSync } from "node:fs";
    const original = globalThis.fetch;
    globalThis.fetch=(input,opts)=>{
      const url=new URL(input);
      if(url.hostname==="127.0.0.1") return original(input,opts);
      writeFileSync("attempt.txt",String(input));
      throw Error("Offline fixture");
    };
  `,
    );
    const proc = spawn(
      resolve(process.env.TEST_RELEASE, "tendril"),
      ["run", "--port", String(port)],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          TENDRIL_HOME: home,
          NODE_OPTIONS: "--import=" + mock,
        },
        stdio: "ignore",
      },
    );
    t.after(async () => {
      if (proc.exitCode === null && !proc.signalCode) {
        const done = once(proc, "exit");
        proc.kill("SIGTERM");
        await done;
      }
      rmSync(home, { recursive: true, force: true });
    });
    const attempt = join(home, "attempt.txt");
    await waitFor(() => existsSync(attempt));
    assert.equal(readFileSync(attempt, "utf8"), "https://forge.beasley.dev:443/nightly.json");
    const info = read(join(home, ".master"));
    assert.equal(info.port, port);
    const res = await fetch("http://127.0.0.1:" + port + "/api/releases", {
      headers: { authorization: "Bearer " + info.secret },
    });
    const status = await res.json();
    assert.equal(status.channel, channel);
    assert.equal(status.provider, null);
    assert.match(status.update, /retry/);
  },
);

test(
  "Mac updates preserve the Dock bookmark and restore the prior app on rollback",
  {
    skip: process.platform !== "darwin",
  },
  async (t) => {
    const { swapMacBundle } = await import("./mac-bundle.mjs");
    const { statSync, copyFileSync } = await import("node:fs");
    const root = mkdtempSync(join(tmpdir(), "forge-dock-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    async function bundle(name, id = "com.spacecorps.tendril.app") {
      const app = join(root, name + ".app");
      mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
      copyFileSync("/usr/bin/true", join(app, "Contents/MacOS/tendril-app"));
      writeFileSync(
        join(app, "Contents/Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleExecutable</key><string>tendril-app</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>${name}</string></dict></plist>`,
      );
      await run(root, "/usr/bin/codesign", "--force", "--sign", "-", app);
      return app;
    }
    const app = await bundle("Forge");
    const next = await bundle("Next");
    const inode = statSync(app).ino;
    function check(name) {
      assert.equal(statSync(app).ino, inode);
      assert.ok(
        readFileSync(join(app, "Contents/Info.plist"), "utf8").includes(
          "<string>" + name + "</string>",
        ),
      );
    }
    const candidate = swapMacBundle(app, next);
    check("Next");
    candidate.rollback();
    check("Forge");
    const wrong = await bundle("Wrong", "com.example.other");
    assert.throws(() => swapMacBundle(app, wrong), /Unexpected application/);
    check("Forge");
    swapMacBundle(app, next).commit();
    check("Next");
  },
);
