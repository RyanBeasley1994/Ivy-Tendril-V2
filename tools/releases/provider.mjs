import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createPublicKey, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { atomic, digest, pointer, read, run, signed, serveFeed } from "./feed.mjs";

// Correlate a dry-run desktop matrix with this request AND the exact reviewed commit.
async function desktops(repo, stage, branch, revision, version, step) {
  const nonce = randomUUID();
  const gh = (...args) => run(repo, "gh", ...args);
  await gh(
    "workflow",
    "run",
    "release-full.yml",
    "--ref",
    branch,
    "-f",
    "version=" + version,
    "-f",
    "fleet=" + nonce,
  );
  for (let n = 0; n < 720; n++) {
    await delay(15000);
    const runs = JSON.parse(
      await gh(
        "run",
        "list",
        "--workflow",
        "release-full.yml",
        "--limit",
        "30",
        "--json",
        "databaseId,displayTitle,headSha,status,conclusion",
      ),
    );
    const match = runs.find((r) => r.displayTitle === "Fleet " + nonce);
    if (!match) {
      if (n > 20) throw Error("Desktop workflow was not found");
      continue;
    }
    if (match.headSha !== revision) throw Error("Branch moved during dispatch");
    if (match.status !== "completed") continue;
    if (match.conclusion !== "success") throw Error("Desktop workflow failed");
    step("Collect desktop archives");
    await gh("run", "download", String(match.databaseId), "--pattern", "fleet-*", "--dir", stage);
    return;
  }
  throw Error("Desktop build timed out");
}

const desktopTargets = ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"];

export function provider(config, root, target) {
  const { repository, branch, channel, desktop } = config;
  const feed = join(root, "feed");
  mkdirSync(feed, { recursive: true });
  if (config.feedPort) serveFeed(feed, channel, config.feedPort);
  const key = readFileSync(config.signingKey);
  const expected = createPublicKey(readFileSync(config.publicKey));
  if (expected.asymmetricKeyType !== "ed25519" || !expected.equals(createPublicKey(key)))
    throw Error("Release keys do not match");
  const historyFile = join(root, "history.json");
  const history = read(historyFile, []);
  if (history[0]?.running) {
    Object.assign(history[0], { running: false, stage: "Interrupted" });
    atomic(historyFile, history);
  }
  const targets = [target, ...(desktop ? desktopTargets : [])];
  const state = { branch, targets, revision: null, busy: false, history };
  async function refresh() {
    try {
      const ref = await run(
        root,
        "git",
        "ls-remote",
        "--exit-code",
        repository,
        "refs/heads/" + branch,
      );
      state.revision = ref.split("\t")[0];
    } catch {
      state.revision = null;
    }
  }
  void refresh();
  const timer = setInterval(refresh, 60000);
  timer.unref();

  async function build(job) {
    function step(stage) {
      job.stage = stage;
      job.steps.push(new Date().toISOString() + "  " + stage);
      atomic(historyFile, history);
    }
    let temp;
    try {
      step("Check out " + job.revision);
      temp = mkdtempSync(join(root, "build-"));
      const repo = join(temp, "source");
      await run(
        temp,
        "git",
        "clone",
        "--depth",
        "1",
        "--branch",
        branch,
        "--single-branch",
        repository,
        repo,
      );
      if ((await run(repo, "git", "rev-parse", "HEAD")) !== job.revision)
        throw Error("Branch moved. Refresh and retry.");
      const vendor = join(repo, "src/crates/tendril-wireframe/pipeline/vendor");
      step("Generate wireframe assets");
      await run(vendor, "pnpm", "install", "--frozen-lockfile");
      await run(vendor, "node", "build-all.mjs");
      step("Build web application");
      await run(
        repo,
        "pnpm",
        "install",
        "--frozen-lockfile",
        "--filter",
        "@ivy-interactive/tendril-app...",
      );
      for (const pkg of ["components", "tendril-app"])
        await run(repo, "pnpm", "--filter", "@ivy-interactive/" + pkg, "build");
      step("Run server tests");
      await run(repo, "cargo", "test", "--locked", "-p", "tendril-server", "--lib");
      step("Build daemon");
      await run(repo, "cargo", "build", "--release", "--locked", "-p", "tendril-cli");
      const binaryDir = process.env.CARGO_TARGET_DIR || join(repo, "target");
      await run(
        temp,
        "tar",
        "-czf",
        target + ".tgz",
        "-C",
        join(binaryDir, "release"),
        "tendril",
        "-C",
        join(repo, "src/apps/tendril-app"),
        "dist",
      );
      if (desktop) {
        step("Build desktop apps on GitHub");
        // MSI major/minor are bytes. The minute within the month fits the 16-bit patch.
        const date = new Date(job.id);
        const minute =
          (date.getUTCDate() - 1) * 1440 + date.getUTCHours() * 60 + date.getUTCMinutes();
        const version = [date.getUTCFullYear() - 2000, date.getUTCMonth() + 1, minute].join(".");
        await desktops(repo, temp, branch, job.revision, version, step);
      }
      const files = {};
      for (const name of targets) {
        const file = join(temp, name === target ? "." : "fleet-" + name, name + ".tgz");
        files[name] = await digest(file);
        if (job.publish && !existsSync(join(feed, files[name] + ".tgz")))
          renameSync(file, join(feed, files[name] + ".tgz"));
      }
      if (job.publish) {
        step("Sign and publish");
        atomic(
          pointer(feed, channel),
          signed(
            { id: job.id, published: Date.now(), revision: job.revision, channel, files },
            key,
          ),
        );
      }
      step(job.publish ? "Published" : "Test passed");
    } catch (error) {
      console.error(error);
      job.steps.push("Check the supervisor log for details.");
      step("Failed during " + job.stage);
    } finally {
      job.running = false;
      state.busy = false;
      atomic(historyFile, history);
      if (temp) rmSync(temp, { recursive: true, force: true });
    }
  }

  return {
    state,
    close: () => clearInterval(timer),
    start(request) {
      if (
        state.busy ||
        !state.revision ||
        request.revision !== state.revision ||
        typeof request.publish !== "boolean"
      )
        return false;
      state.busy = true;
      const job = {
        id: Math.max(Date.now(), (history[0]?.id ?? 0) + 1),
        started: new Date().toISOString(),
        revision: state.revision,
        publish: request.publish,
        running: true,
        steps: [],
      };
      history.unshift(job);
      history.length = Math.min(history.length, 15);
      void build(job);
      return true;
    },
  };
}
