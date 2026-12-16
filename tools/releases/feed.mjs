// Immutable archives and one atomically replaced, signed channel pointer.
import { createServer } from "node:http";
import { createHash, createPublicKey, sign, verify, randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";

export function atomic(file, data) {
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, file);
}
export function read(file, fallback) {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback;
}

export function run(cwd, command, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    let tail = "";
    child.stdout.on("data", (chunk) => {
      tail = (tail + chunk).slice(-65536);
      if (!["git", "gh"].includes(command)) process.stdout.write(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve(tail.trim()) : reject(new Error(command + " failed (" + code + ")")),
    );
  });
}

export async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export function signed(manifest, key) {
  const payload = JSON.stringify(manifest);
  return { payload, signature: sign(null, Buffer.from(payload), key).toString("base64") };
}

export function authenticate(envelope, key, channel, target, installed) {
  const { payload, signature } = envelope;
  if (!verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")))
    throw Error("Untrusted update");
  const release = JSON.parse(payload);
  if (release.channel !== channel || !Number.isSafeInteger(release.id))
    throw Error("Invalid channel or build");
  if (release.id <= installed) return null;
  const hash = release.files[target];
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("No matching artifact for " + target);
  return { id: release.id, published: release.published ?? release.id, hash };
}

// Trust comes from the manually installed build, never the download host.
export const RELEASE_KEY = createPublicKey(`-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAXHSHGJy9OXCyjtBH0+7tS0b+lYr2RbmFa92BtBWZ9k0=
-----END PUBLIC KEY-----`);
export const UPDATE_ORIGIN = "https://forge.beasley.dev:443";

export async function download(name, destination) {
  if (!/^(?:[a-z][a-z0-9-]{0,31}\.json|[a-f0-9]{64}\.tgz)$/.test(name))
    throw Error("Invalid update filename");
  const response = await fetch(UPDATE_ORIGIN + "/" + name, {
    redirect: "error",
    signal: AbortSignal.timeout(600000),
    cache: "no-store",
  });
  if (!response.ok) throw Error("Feed returned " + response.status);
  await pipeline(response.body, createWriteStream(destination, { flags: "wx" }));
}

export async function unpack(archive, dir, hash) {
  if ((await digest(archive)) !== hash) throw Error("Archive checksum mismatch");
  await run(dir, "tar", "-xzf", archive);
}

export function pointer(root, channel) {
  return join(root, channel + ".json");
}

// Expose just the current pointer and content-addressed archives to a private TLS proxy.
export function serveFeed(root, channel, port) {
  const server = createServer((req, res) => {
    const name = req.url.slice(1);
    if (req.method !== "GET" || (name !== channel + ".json" && !/^[a-f0-9]{64}\.tgz$/.test(name))) {
      res.writeHead(404).end();
      return;
    }
    const stream = createReadStream(join(root, name));
    stream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(404).end()));
    res.setHeader("Cache-Control", name.endsWith(".json") ? "no-store" : "private, immutable");
    stream.pipe(res);
    res.on("close", () => stream.destroy());
  });
  server.listen(port, "127.0.0.1");
  return server;
}
