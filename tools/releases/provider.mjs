import { mkdirSync, readFileSync, renameSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createPublicKey } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { atomic, digest, pointer, read, run, signed, serveFeed } from "./feed.mjs";

const target = "darwin-arm64";

export function provider(config, root) {
  const { repository, branch, channel } = config;
  const queue = join(root, "mac-build");
  const request = join(queue, "request.json");
  mkdirSync(queue, { recursive: true });
  rmSync(request, { force: true });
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
  const targets = [target, "local server + web"];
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
    const temp = join(queue, String(job.id));
    try {
      mkdirSync(temp);
      step("Check out server source");
      const repo = join(temp, "source");
      await run(
        temp,
        "git",
        "clone",
        "--depth",
        "1",
        "--single-branch",
        "--branch",
        branch,
        repository,
        repo,
      );
      if ((await run(repo, "git", "rev-parse", "HEAD")) !== job.revision)
        throw Error("Branch moved. Refresh and retry.");
      step("Waiting for Mac Studio");
      const requested = Date.now();
      atomic(request, { id: job.id, revision: job.revision });
      const result = join(temp, "Forge.tgz");
      const deadline = Date.now() + 3 * 60 * 60 * 1000;
      while (!existsSync(result)) {
        const status = read(join(temp, "status.json"));
        if (status?.failed) throw Error("Mac build failed. See the Mac Studio builder log.");
        if (status?.stage && status.stage !== job.stage) step(status.stage);
        if (Date.now() > deadline || (!status && Date.now() - requested > 120000))
          throw Error("Mac builder timed out");
        await delay(1000);
      }
      step("Verify Mac archive");
      const listing = (await run(temp, "tar", "-tzf", result)).split("\n");
      for (const binary of ["tendril-app", "tendril", "opencode"])
        if (!listing.includes("Forge.app/Contents/MacOS/" + binary))
          throw Error("Incomplete Mac archive");
      step("Build local server and web UI");
      const runtime = join(temp, "runtime");
      await run(repo, "bash", "tools/releases/build-server.sh", runtime);
      const files = { [target]: await digest(result) };
      const destination = join(feed, files[target] + ".tgz");
      if (job.publish && !existsSync(destination)) renameSync(result, destination);
      if (job.publish) {
        step("Sign and publish");
        // Keep the native server off the public feed. Only a matching, signed
        // Mac publication commits the staged runtime for local activation.
        atomic(join(runtime, "revision.json"), { revision: job.revision });
        renameSync(runtime, join(root, String(job.id)));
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
      job.steps.push("Check the Mac Studio builder and supervisor logs.");
      step("Failed during " + job.stage);
    } finally {
      job.running = false;
      state.busy = false;
      atomic(historyFile, history);
      rmSync(request, { force: true });
      rmSync(temp, { recursive: true, force: true });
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
