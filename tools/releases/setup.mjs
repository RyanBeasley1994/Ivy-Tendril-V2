// One-time enrollment. Never copy a provider's private key to subscribers.
import { createPublicKey } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { run, UPDATE_ORIGIN, RELEASE_KEY } from "./feed.mjs";

const [kind, channel = "nightly", ...extra] = process.argv.slice(2);
const provider = kind === "provider";
if (
  !["desktop", "server", "provider"].includes(kind) ||
  !/^[a-z][a-z0-9-]{0,31}$/.test(channel) ||
  extra.length ||
  (provider && process.argv.length !== 3)
)
  throw Error("Usage: node setup.mjs provider | <desktop|server> [channel]");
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
  if (!existsSync(signingKey) || !existsSync(publicKey))
    throw Error(
      "Restore the original release.key and release.pub in " +
        dir +
        " before enabling this provider",
    );
  const expected = createPublicKey(readFileSync(publicKey));
  if (!expected.equals(RELEASE_KEY) || !expected.equals(createPublicKey(readFileSync(signingKey))))
    throw Error("Signing key must match the pinned Forge public key");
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
  config = { kind, root: join(data, "tendril-" + name), channel };
  console.log("Update source", UPDATE_ORIGIN);
}
writeFileSync(path, JSON.stringify(config, null, 2) + "\n", options);
console.log("Created", path);
