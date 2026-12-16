// Run instead of the daemon or the portable desktop. The supervisor is never
// replaced by a release. Only a healthy child advances the installed pointer.
import { spawn } from "node:child_process";
import { createPublicKey, randomBytes, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  renameSync,
  existsSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { provider } from "./provider.mjs";
import { atomic, authenticate, download, read, unpack } from "./feed.mjs";

if (process.argv[2] === "keygen") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  writeFileSync("release.key", privateKey.export({ format: "pem", type: "pkcs8" }), {
    mode: 0o600,
    flag: "wx",
  });
  writeFileSync("release.pub", publicKey.export({ format: "pem", type: "spki" }), { flag: "wx" });
  process.exit(0);
}

process.umask(0o077);
const config = read(process.argv[2]);
const { channel, feed, repository, bootstrap } = config;
const desktop = config.kind === "desktop";
const target = (desktop ? "" : "server-") + process.platform + "-" + process.arch;
if (
  !/^[a-z][a-z0-9-]{0,31}$/.test(channel) ||
  !["server", "desktop"].includes(config.kind) ||
  (repository && (desktop || feed || !bootstrap || !config.branch || !config.signingKey)) ||
  (!feed && !repository) ||
  (feed && !feed.endsWith("/"))
)
  throw Error("Invalid release configuration");
const root = resolve(config.root);
mkdirSync(root, { recursive: true });
const publicKey = createPublicKey(readFileSync(config.publicKey));
if (publicKey.asymmetricKeyType !== "ed25519") throw Error("Expected Ed25519 release public key");
const installedFile = join(root, "installed.json");
let installed = read(installedFile, { id: 0, failed: 0 });
let update = "Checking for updates";
let child,
  web,
  pending,
  healthy = false,
  restarting = false,
  stopping = false,
  lastBeat = 0,
  requestExit = false;
const token = randomBytes(32).toString("hex");
const builder = repository ? provider(config, root, target) : null;
const controller = createServer(async (req, res) => {
  function reply(code, body) {
    res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }
  if (req.headers.authorization !== "Bearer " + token) return reply(403);
  try {
    let raw = "";
    for await (const part of req) {
      raw += part;
      if (raw.length > 1024) return reply(413);
    }
    if (desktop && req.url === "/heartbeat" && req.method === "POST") {
      const beat = JSON.parse(raw);
      if (beat.pid !== child?.pid) return reply(403);
      lastBeat = Date.now();
      requestExit = !!(healthy && pending && beat.idle === true);
      return reply(requestExit ? 202 : 200);
    }
    if (desktop || req.url !== "/releases") return reply(404);
    if (req.method === "POST") {
      if (!builder || !healthy || restarting || !builder.start(JSON.parse(raw))) return reply(409);
    } else if (req.method !== "GET") return reply(405);
    reply(200, {
      channel,
      installed: String(installed.id || "Bootstrap"),
      update,
      provider: builder?.state ?? null,
    });
  } catch {
    reply(400);
  }
});
controller.listen(0, "127.0.0.1");
await once(controller, "listening");
const prefix = desktop ? "TENDRIL_DESKTOP_" : "TENDRIL_RELEASE_";
const env = {
  ...process.env,
  [prefix + "TOKEN"]: token,
  [prefix + "PORT"]: String(controller.address().port),
};
const master = join(process.env.TENDRIL_HOME || join(homedir(), ".tendril"), ".master");
const port = Number(process.env.TENDRIL_PORT || 5010);

async function probe(idle) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return false;
  if (desktop) return lastBeat > 0;
  try {
    const info = read(master);
    if (info.pid !== child.pid || info.port !== port) return false;
    const headers = { Authorization: "Bearer " + info.secret };
    if (process.env.TENDRIL_API_KEY) headers["X-Api-Key"] = process.env.TENDRIL_API_KEY;
    const response = await fetch("http://127.0.0.1:" + port + "/api/releases/idle", {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result.pid === child.pid && (!idle || result.idle === true);
  } catch {
    return false;
  }
}

function startChild(file, args, options) {
  const proc = spawn(file, args, { stdio: "inherit", ...options });
  proc.on("error", (error) => console.error(error));
  return proc;
}
async function stop(proc) {
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode) return;
  const exited = once(proc, "exit");
  proc.kill("SIGTERM");
  await Promise.race([exited, delay(15000, null, { ref: false })]);
  if (proc.exitCode === null && !proc.signalCode) throw Error("Process did not stop");
}
async function shutdown(code) {
  stopping = true;
  await Promise.all([stop(child), stop(web)]);
  process.exit(code);
}
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => void shutdown(0));

async function launch(id) {
  healthy = false;
  lastBeat = 0;
  requestExit = false;
  const dir = id ? join(root, String(id)) : bootstrap;
  if (!dir || stopping) return false;
  const executable = desktop
    ? {
        darwin: "Forge.app/Contents/MacOS/tendril-app",
        win32: "tendril-app.exe",
        linux: "Forge.AppImage",
      }[process.platform]
    : "tendril";
  child = startChild(
    join(dir, executable),
    desktop ? [] : ["run", "--host", config.host || "127.0.0.1", "--port", String(port)],
    { env },
  );
  for (let attempt = 0; attempt < 60; attempt++) {
    await delay(1000);
    if (!child.pid || child.exitCode !== null || child.signalCode || stopping) return false;
    if (await probe(false)) {
      if (config.web) {
        web = startChild(process.execPath, [config.web], {
          env: { ...process.env, TENDRIL_WEB_DIST: join(dir, "dist") },
        });
        await delay(1500);
        if (!web.pid || web.exitCode !== null || web.signalCode) return false;
      }
      if (!(await probe(false))) return false;
      healthy = true;
      return true;
    }
  }
  return false;
}

async function check() {
  const temp = mkdtempSync(join(root, "incoming-"));
  try {
    const pointer = channel + ".json";
    if (feed) await download(feed, pointer, join(temp, pointer));
    const envelope = read(join(feed ? temp : join(root, "feed"), pointer));
    if (!envelope) {
      update = "Waiting for first release";
      return;
    }
    const next = authenticate(envelope, publicKey, channel, target, installed.id);
    if (!next) {
      update = "Up to date";
      return;
    }
    if (next.id === installed.failed) {
      update = "Rolled back failed build " + next.id;
      return;
    }
    if (builder && Date.now() - next.published < 120000) {
      update = "Allowing subscribers to update first";
      return;
    }
    const dest = join(root, String(next.id));
    update = "Downloading build " + next.id;
    const name = next.hash + ".tgz";
    if (feed) await download(feed, name, join(temp, name));
    const dir = join(temp, "bundle");
    mkdirSync(dir);
    await unpack(join(feed ? temp : join(root, "feed"), name), dir, next.hash);
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
    renameSync(dir, dest);
    pending = next.id;
    update = "Waiting for idle to install " + next.id;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function activate() {
  restarting = true;
  healthy = false;
  await Promise.all([stop(web), stop(child)]);
  if (await launch(pending)) {
    const previous = installed.previous;
    installed = { id: pending, previous: installed.id };
    atomic(installedFile, installed);
    update = "Up to date";
    if (Number.isSafeInteger(previous) && previous > 0 && previous !== installed.id)
      rmSync(join(root, String(previous)), { recursive: true, force: true });
  } else {
    await Promise.all([stop(web), stop(child)]);
    installed.failed = pending;
    atomic(installedFile, installed);
    update = "Rolled back failed build " + pending;
    if (!(await launch(installed.id))) await shutdown(1);
  }
  pending = null;
  restarting = false;
}

if (installed.id || bootstrap) {
  if (!(await launch(installed.id))) await shutdown(1);
}
let checking = false,
  nextCheck = 0;
while (!stopping) {
  if (!checking && !pending && Date.now() >= nextCheck) {
    checking = true;
    void check()
      .catch((error) => {
        console.error(error);
        update = "Update check failed. Will retry.";
      })
      .finally(() => {
        checking = false;
        nextCheck = Date.now() + (desktop ? 300000 : 60000);
      });
  }
  const exited = child && (child.exitCode !== null || child.signalCode);
  // Remote connection changes ask the supervisor to relaunch the same app.
  if (desktop && exited && child.exitCode === 75) {
    if (pending) await activate();
    else if (!(await launch(installed.id))) await shutdown(1);
    continue;
  }
  if (exited && !(desktop && requestExit && pending)) await shutdown(desktop ? 0 : 1);
  if (web && (web.exitCode !== null || web.signalCode)) await shutdown(1);
  if (pending && (!child || (desktop ? exited : await probe(true))) && !builder?.state.busy)
    await activate();
  await delay(1000);
}
