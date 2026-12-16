// One-time enrollment. Never copy a provider's private key to subscribers.
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { run } from "./feed.mjs";

const [kind, url, keyPath, channel = "nightly"] = process.argv.slice(2);
const provider = kind === "provider";
if (
  !["desktop", "server", "provider"].includes(kind) ||
  !/^[a-z][a-z0-9-]{0,31}$/.test(channel) ||
  (provider ? !!url : !url || !keyPath)
) {
  throw Error(
    "Usage: node setup.mjs provider | <desktop|server> <https-feed> <release.pub> [channel]",
  );
}
const dir = join(homedir(), ".config", "tendril-release");
const data = join(homedir(), ".local", "share");
const name = provider ? "provider" : kind + "-" + channel;
const path = join(dir, name + ".json");
const options = { flag: "wx", mode: 0o600 };
if (existsSync(path)) throw Error("Configuration already exists at " + path);
mkdirSync(dir, { recursive: true, mode: 0o700 });
let config;
if (provider) {
  const repo = resolve(import.meta.dirname, "../..");
  const repository = await run(repo, "git", "remote", "get-url", "origin");
  if (!/^(https:\/\/github\.com\/|git@github\.com:)[\w.-]+\/[\w.-]+$/.test(repository))
    throw Error("Expected a GitHub origin without embedded credentials");
  const branch = await run(repo, "git", "branch", "--show-current");
  if (!branch) throw Error("Check out the branch you want to publish first");
  const signingKey = join(dir, "release.key");
  const publicKey = join(dir, "release.pub");
  if (!existsSync(signingKey) && !existsSync(publicKey)) {
    const pair = generateKeyPairSync("ed25519");
    writeFileSync(signingKey, pair.privateKey.export({ type: "pkcs8", format: "pem" }), options);
    writeFileSync(publicKey, pair.publicKey.export({ type: "spki", format: "pem" }), options);
  }
  const expected = createPublicKey(readFileSync(publicKey));
  if (
    expected.asymmetricKeyType !== "ed25519" ||
    !expected.equals(createPublicKey(readFileSync(signingKey)))
  )
    throw Error("Existing signing key and public key must be a matching Ed25519 pair");
  config = {
    kind: "server",
    root: join(data, "tendril-fleet"),
    bootstrap: join(data, "tendril-bootstrap"),
    host: "0.0.0.0",
    web: "/usr/local/bin/tendril-web.mjs",
    repository,
    branch,
    channel,
    desktop: true,
    publicKey,
    signingKey,
    feedPort: 5011,
  };
  console.log("Release source", repository, branch);
  console.log("Subscriber public key", publicKey);
} else {
  const feed = new URL(url);
  if (feed.protocol !== "https:" || feed.username || feed.password || feed.search || feed.hash)
    throw Error("Provide a private HTTPS feed URL without credentials or query parameters");
  if (!feed.pathname.endsWith("/")) feed.pathname += "/";
  const key = createPublicKey(readFileSync(keyPath));
  if (key.asymmetricKeyType !== "ed25519") throw Error("Expected an Ed25519 public key");
  const publicKey = join(dir, name + ".pub");
  writeFileSync(publicKey, key.export({ type: "spki", format: "pem" }), options);
  config = { kind, root: join(data, "tendril-" + name), channel, publicKey, feed: feed.href };
}
writeFileSync(path, JSON.stringify(config, null, 2) + "\n", options);
console.log("Created", path);
