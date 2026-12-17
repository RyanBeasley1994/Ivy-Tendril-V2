// Run instead of the daemon or the portable desktop. The supervisor is never
// replaced by a release. Only a healthy child advances the installed pointer.
import { spawn, spawnSync } from "node:child_process";
import { createPublicKey, randomBytes } from "node:crypto";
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
import { swapMacBundle } from "./mac-bundle.mjs";
import { provider } from "./provider.mjs";
import { atomic, authenticate, download, read, unpack, RELEASE_KEY } from "./feed.mjs";

process.umask(0o077);
const automatic = process.argv[2] === "--auto";
const kind = process.argv[3];
const config = automatic
  ? {
      kind,
      channel: "nightly",
      root: join(homedir(), ".local", "share", "tendril-" + kind + "-nightly"),
    }
  : read(process.argv[2]);
// Ignore legacy subscriber feed URLs.
const { channel, repository, bootstrap } = config;
const desktop = config.kind === "desktop";
// Use the original installation for every managed launch, including relaunches.
const macApp =
  automatic &&
  desktop &&
  process.platform === "darwin" &&
  process.argv[4] === "/Applications/Forge.app/Contents/MacOS/tendril-app"
    ? "/Applications/Forge.app"
    : null;
const cliOnly = automatic && kind === "cli";
// Mac and Windows archives include the native CLI beside the desktop executable.
const bundledCli =
  !repository && !config.publicKey && !desktop && ["darwin", "win32"].includes(process.platform);
const target = (desktop || bundledCli ? "" : "server-") + process.platform + "-" + process.arch;
if (
  !/^[a-z][a-z0-9-]{0,31}$/.test(channel) ||
  (!cliOnly && !["server", "desktop"].includes(config.kind)) ||
  (repository && (desktop || config.feed || !bootstrap || !config.branch || !config.signingKey))
)
  throw Error("Invalid release configuration");
const root = resolve(config.root);
mkdirSync(root, { recursive: true });
// Never have two checkers rotate the same installed directories.
const lock = join(root, "supervisor.pid");
function claim() {
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const pid = Number(readFileSync(lock, "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) throw Error("Invalid supervisor lock");
    try {
      // A restarted container can reuse its previous PID.
      if (pid === process.pid) throw Object.assign(new Error("Restarted"), { code: "ESRCH" });
      process.kill(pid, 0);
      return false;
    } catch (err) {
      if (err.code !== "ESRCH") throw err;
    }
    rmSync(lock);
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  }
  process.on("exit", () => {
    if (existsSync(lock) && readFileSync(lock, "utf8") === String(process.pid)) rmSync(lock);
  });
  return true;
}
if (!claim()) {
  console.error("Another Forge updater is already running for this installation.");
  process.exit(cliOnly ? 1 : 0);
}
const publicKey = config.publicKey ? createPublicKey(readFileSync(config.publicKey)) : RELEASE_KEY;
if (repository && !publicKey.equals(RELEASE_KEY))
  throw Error("Provider key does not match the Forge client signing key");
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
  exitDeadline = 0;
const token = randomBytes(32).toString("hex");
const builder = repository ? provider(config, root) : null;
const cliFile = bundledCli
  ? process.platform === "darwin"
    ? "Forge.app/Contents/MacOS/tendril"
    : "tendril.exe"
  : "tendril";
if (cliOnly) {
  await check();
  if (pending) {
    const child = spawnSync(join(root, String(pending), cliFile), ["--version"], {
      timeout: 15000,
      env: { ...process.env, TENDRIL_DISABLE_AUTO_UPDATE: "1" },
    });
    if (child.status !== 0) throw Error("CLI startup failed");
    recordHealthy();
  }
  console.log(update, "· CLI build", installed.id || "local");
  process.exit(0);
}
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
      return reply(healthy && pending ? 202 : 200);
    }
    if (desktop || req.url !== "/releases") return reply(404);
    if (req.method === "POST") {
      if (!builder || !healthy || restarting || pending || !builder.start(JSON.parse(raw)))
        return reply(409);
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

async function probe() {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return false;
  if (desktop) return lastBeat > 0;
  try {
    const info = read(master);
    if (info.pid !== child.pid || info.port !== port) return false;
    const response = await fetch("http://127.0.0.1:" + port + "/api/health", {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    return response.ok && (await response.json()).pid === child.pid;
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
  exitDeadline = 0;
  const dir = id ? join(root, String(id)) : bootstrap;
  if ((!dir && !automatic) || stopping) return false;
  const executable = desktop
    ? {
        darwin: "Forge.app/Contents/MacOS/tendril-app",
        win32: "tendril-app.exe",
        linux: "Forge.AppImage",
      }[process.platform]
    : cliFile;
  child = startChild(
    dir && !macApp ? join(dir, executable) : process.argv[4],
    automatic
      ? process.argv.slice(5)
      : desktop
        ? []
        : ["run", "--host", config.host || "127.0.0.1", "--port", String(port)],
    { env },
  );
  for (let attempt = 0; attempt < 60; attempt++) {
    await delay(1000);
    if (!child.pid || child.exitCode !== null || child.signalCode || stopping) return false;
    if (await probe()) {
      if (config.web) {
        web = startChild(process.execPath, [config.web], {
          env: { ...process.env, TENDRIL_WEB_DIST: join(dir, "dist") },
        });
        await delay(1500);
        if (!web.pid || web.exitCode !== null || web.signalCode) return false;
      }
      if (!(await probe())) return false;
      healthy = true;
      return true;
    }
  }
  return false;
}

async function check() {
  if (builder) {
    if (builder.state.busy) return;
    const envelope = read(join(root, "feed", channel + ".json"));
    if (!envelope) {
      update = "Waiting for first release";
      return;
    }
    const next = authenticate(envelope, publicKey, channel, "darwin-arm64", installed.id);
    if (!next) {
      update = "Up to date";
      return;
    }
    if (next.id === installed.failed) {
      update = "Rolled back failed build " + next.id;
      return;
    }
    const runtime = read(join(root, String(next.id), "revision.json"));
    if (!runtime || runtime.revision !== JSON.parse(envelope.payload).revision) {
      update = "Waiting for first server build";
      return;
    }
    pending = next.id;
    update = "Restarting server for build " + pending;
    return;
  }
  const temp = mkdtempSync(join(root, "incoming-"));
  try {
    const pointer = channel + ".json";
    await download(pointer, join(temp, pointer));
    const envelope = read(join(temp, pointer));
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
    if (cliOnly && process.argv[4] === "--check") {
      update = "Available build " + next.id;
      return;
    }
    const dest = join(root, String(next.id));
    update = "Downloading build " + next.id;
    const name = next.hash + ".tgz";
    await download(name, join(temp, name));
    const dir = join(temp, "bundle");
    mkdirSync(dir);
    await unpack(join(temp, name), dir, next.hash);
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
    renameSync(dir, dest);
    pending = next.id;
    // Allow a clean heartbeat-driven exit. Older focused or suspended apps may
    // ignore the request, so the supervisor also enforces a bounded restart.
    if (desktop) exitDeadline = Date.now() + 3000;
    update = "Installing build " + next.id;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function activate() {
  restarting = true;
  healthy = false;
  await Promise.all([stop(web), stop(child)]);
  let swap;
  if (macApp) {
    try {
      swap = swapMacBundle(macApp, join(root, String(pending), "Forge.app"));
    } catch (error) {
      console.error(error);
      installed.failed = pending;
      atomic(installedFile, installed);
      update = "Could not install build " + pending;
      pending = null;
      restarting = false;
      if (!(await launch(installed.id))) await shutdown(1);
      return;
    }
  }
  if (await launch(pending)) {
    recordHealthy();
    swap?.commit();
  } else {
    await Promise.all([stop(web), stop(child)]);
    swap?.rollback();
    installed.failed = pending;
    atomic(installedFile, installed);
    update = "Rolled back failed build " + pending;
    if (!(await launch(installed.id))) await shutdown(1);
  }
  pending = null;
  restarting = false;
}

function recordHealthy() {
  const previous = installed.previous;
  installed = { id: pending, previous: installed.id };
  atomic(installedFile, installed);
  update = "Up to date";
  if (Number.isSafeInteger(previous) && previous > 0 && previous !== installed.id)
    rmSync(join(root, String(previous)), { recursive: true, force: true });
}

if (installed.id || bootstrap || automatic) {
  if (!(await launch(installed.id))) {
    if ((!automatic && !bootstrap) || !installed.id || stopping) await shutdown(1);
    await Promise.all([stop(child), stop(web)]);
    if (macApp) {
      if (!installed.previous) await shutdown(1);
      swapMacBundle(macApp, join(root, String(installed.previous), "Forge.app")).commit();
    }
    installed = { id: installed.previous || 0, failed: installed.id };
    atomic(installedFile, installed);
    if (!(await launch(installed.id))) await shutdown(1);
  }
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
        nextCheck = Date.now() + (builder ? 1000 : 15000);
      });
  }
  const exited = child && (child.exitCode !== null || child.signalCode);
  // Remote connection changes ask the supervisor to relaunch the same app.
  if (desktop && exited && child.exitCode === 75) {
    if (pending) await activate();
    else if (!(await launch(installed.id))) await shutdown(1);
    continue;
  }
  if (exited && !(desktop && pending)) await shutdown(desktop ? 0 : 1);
  if (web && (web.exitCode !== null || web.signalCode)) await shutdown(1);
  if (pending && (!desktop || exited || Date.now() >= exitDeadline) && !builder?.state.busy)
    await activate();
  await delay(1000);
}
