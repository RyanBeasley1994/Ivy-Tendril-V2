# Managed updates

Open **Settings → Advanced → Updates** in Forge, connected to the build server. The web app and desktop use the same authenticated daemon API. Only a server running the provider offers **Test build** and **Build & release**. A test build runs the same build steps without updating the feed. Publishing asks you to confirm the channel and commit. Open a history row for timestamps and stages. Full compiler output stays in the service log.

The provider checks the configured remote branch once a minute. Push changes first. If the branch moves before checkout or the GitHub build uses a different commit, the build fails. The running app and working checkout remain in place during a build.

## Provision the coding-env VPS

Use a trusted single-operator environment. **Everyone with full daemon access can publish** when this is enabled. Protect the branch, restrict server access, configure the operator password and use a private network or TLS. A fresh Git checkout isolates edits, but build scripts and agents still run as the same OS account and can access that account's signing key. Use an isolated signer before enabling this on an untrusted or multi-user host.

1. Put this revision in the VPS checkout at `/workspace/Ivy-Tendril-V2`. The first start builds the local checkout once. Future releases use the configured Git remote. The regular coding-env image supplies Node, Git, tar, pnpm and Rust. Check Git access as the service user. With desktop builds enabled, also check `gh auth status` and Actions read/write access. The updated workflow must exist on the selected branch and be registered on the default branch.
2. From the host's `coding-env` directory, run the following once. Skip this if the provider is already configured. Setup expects your existing signing key pair in the persistent dev home under `~/.config/tendril-release/`. It verifies the keys match the public key embedded in clients and never overwrites configuration.

```sh
./scripts/compose.sh exec --user dev coder node /workspace/Ivy-Tendril-V2/tools/releases/setup.mjs provider
```

3. Check the printed GitHub origin and branch. They come from the VPS checkout. The generated `~/.config/tendril-release/provider.json` uses the nightly channel, port 5011 and desktop builds. Set `desktop` to false for a server-only trial. Keep a secure backup of `release.key`. Do not regenerate the signing key. A key rotation requires a client trust update. Each provider manages one branch and channel.

4. Merge this command into the existing `coding-env/docker-compose.override.yml` on the host. Keep the existing network and volumes. Recreate the tendril service during an idle window. The supervisor owns the daemon and web process. The environment variables `TENDRIL_HOME` and `TENDRIL_PORT` retain their usual meanings. If the daemon requires a separate API key, provide `TENDRIL_API_KEY` for local readiness probes.

```yaml
services:
  tendril:
    command: ["bash", "/workspace/Ivy-Tendril-V2/tools/releases/coding-env.sh"]
```

```sh
./scripts/compose.sh up -d --no-deps tendril
./scripts/tendril.sh logs
```

5. Route `https://forge.beasley.dev:443/nightly.json` and `/<64 lowercase hex digits>.tgz` without redirects to `127.0.0.1:5011` **inside the shared coder network namespace**. The feed serves the channel JSON and hashed archives to anyone who can reach it. Restrict access at the proxy or tailnet. The release control port is separate, random and loopback-only. Leave it private.
6. Log in, run **Test build**, inspect its stages, then publish to the test channel. Fleet desktop builds use Actions artifacts only. The workflow skips npm and GitHub release publishing. Actions artifacts are visible to repository readers.

## One-time client upgrade

Pull this change and install a release build once. For source installs, use the repo's Rust toolchain, pnpm, Node 22+ and tar. On macOS quit Forge and run from the repo root

```sh
git pull --ff-only origin development
bash tools/releases/update.sh
```

The script builds and installs `/Applications/Forge.app`, keeps a backup, and opens it. Forge also provisions its bundled CLI in the Tendril home. If `command -v tendril` points to a separate standalone install, upgrade that too. For standalone CLI or Linux server installs run

```sh
git pull --ff-only origin development
bash tools/releases/update.sh cli
```

The CLI installer targets the existing executable on PATH or `~/.local/bin/tendril`. For a symlink, specify the actual file with `TENDRIL_CLI_PATH`. Restart an existing daemon once when idle. Use the normal app icon, service or CLI from then on. Stop any previous manually configured launcher before switching. The publishing VPS continues to use `coding-env.sh`.

No client config, key file or login item is needed. Keep Node 22+ and tar installed. Forge and the standard HTTP `tendril run` and `tendril serve` entry points start the embedded checker in release builds. They can start locally when the feed is offline. Debug builds, custom TLS listeners and processes with `TENDRIL_DISABLE_AUTO_UPDATE=1` skip automatic startup. The checker stages signed versions under `~/.local/share`. The original executable is retained as the startup and recovery path.

Short CLI commands check in the background at most every five minutes on use. A healthy signed CLI is selected on the next invocation. `tendril update --check` checks without installing. `tendril update --yes` updates the CLI immediately. Service registration stays bound to the original executable.

Desktop targets are Apple Silicon and Intel macOS, Linux x64 AppImage and Windows x64 with WebView2. Mac and Windows CLI clients use the companion within the matching desktop archive, so enable desktop builds. Linux CLI clients need the provider's architecture and compatible runtime libraries.

## Verify the feed

The fixed HTTPS origin must serve the signed manifest and archives without a browser session. Restrict network access to intended devices. Keep all other routes behind the existing application authentication. In a proxy sharing the coder network namespace, route just these requests to `http://127.0.0.1:5011`, preserving the path

- `GET /nightly.json`
- `GET /<64 lowercase hex digits>.tgz`

After publishing, run `curl -fsS https://forge.beasley.dev:443/nightly.json` on a client. Expect JSON containing `payload` and `signature`. A login page, redirect or HTTP 401 indicates the request did not reach the feed. Port 5011 listens inside the shared Docker network namespace, so the host loopback address is different. Keep the private signing key on the provider.

## Update behaviour and recovery

- Servers check every minute and desktops every five minutes. The provider gives other machines a two-minute head start after publication. There is no fleet acknowledgement barrier.
- The launcher verifies the signature, channel, increasing build ID, target and SHA-256 before extraction. It waits for no non-terminal jobs, active chat generation or terminal sessions on a server. This is a point-in-time check. Avoid scheduling new work while a restart is pending.
- Desktop restart requires five minutes unfocused with no open dialog or detected editor draft. Save work before deploying. The web UI restarts with the server and may require signing in again.
- A candidate must answer the daemon health probe with the expected process ID or report a mounted desktop shell. On startup failure the launcher restores the previous build and skips the failed ID. This rolls back executables only. Back up data before schema changes. Publish a new build to retry. A first install has no previous build to restore.
- Settings shows the supervisor build ID. The CLI package version can remain unchanged across builds. Monitor disk space for the Cargo cache and feed archives. The provider retains published archives. The native client embeds the launcher. The provider uses the files in its working checkout.

## Local verification

```sh
cargo build --locked --release -p tendril-cli
TEST_RELEASE=target/release TEST_TENDRIL=target/release node --test tools/releases/releases.test.mjs
```

The tests use temporary directories, a local feed, a real daemon, a desktop heartbeat fixture and a Git fixture with compiler substitutes. They do not dispatch Actions or publish a real release.
