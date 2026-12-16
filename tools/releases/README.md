# Managed updates

Open **Settings → Advanced → Updates** in Forge, connected to the build server. The web app and desktop use the same authenticated daemon API. Only a server running the provider offers **Test build** and **Build & release**. A test build runs the same build steps without updating the feed. Publishing asks you to confirm the channel and commit. Open a history row for timestamps and stages. Full compiler output stays in the service log.

The provider checks the configured remote branch once a minute. Push changes first. If the branch moves before checkout or the GitHub build uses a different commit, the build fails. The running app and working checkout remain in place during a build.

## Provision the coding-env VPS

Use a trusted single-operator environment. **Everyone with full daemon access can publish** when this is enabled. Protect the branch, restrict server access, configure the operator password and use a private network or TLS. A fresh Git checkout isolates edits, but build scripts and agents still run as the same OS account and can access that account's signing key. Use an isolated signer before enabling this on an untrusted or multi-user host.

1. Put this revision in the VPS checkout at `/workspace/Ivy-Tendril-V2`. The first start builds the local checkout once. Future releases use the configured Git remote. The regular coding-env image supplies Node, Git, tar, pnpm and Rust. Check Git access as the service user. With desktop builds enabled, also check `gh auth status` and Actions read/write access. The updated workflow must exist on the selected branch and be registered on the default branch.
2. From the host's `coding-env` directory, run the following once. This generates the Ed25519 key pair and provider configuration in the persistent dev home. Existing configuration is never overwritten.

```sh
./scripts/compose.sh exec --user dev coder node /workspace/Ivy-Tendril-V2/tools/releases/setup.mjs provider
```

3. Check the printed GitHub origin and branch. They come from the VPS checkout. The generated `~/.config/tendril-release/provider.json` uses the nightly channel, port 5011 and desktop builds. Set `desktop` to false for a server-only trial. Keep a secure backup of `release.key`. Distribute only `release.pub` over a trusted channel. Each provider manages one branch and channel.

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

5. Forward a private HTTPS origin to `127.0.0.1:5011` **inside the shared coder network namespace**. The feed serves the channel JSON and hashed archives to anyone who can reach it. Restrict access at the proxy or tailnet. The release control port is separate, random and loopback-only. Leave it private.
6. Log in, run **Test build**, inspect its stages, then publish to the test channel. Fleet desktop builds use Actions artifacts only. The workflow skips npm and GitHub release publishing. Actions artifacts are visible to repository readers.

## Subscribe another machine

Install Node 22+ and tar. Copy the `tools/releases` directory and the trusted `release.pub` to the machine. From that directory, replace the example HTTPS origin with your private feed and run the following.

```sh
node setup.mjs desktop https://updates.example.net/ /path/to/release.pub
node launcher.mjs "$HOME/.config/tendril-release/desktop-nightly.json"
```

Use the second command with absolute paths in a shortcut or service manager. For a server replace `desktop` with `server` in both commands. Set `host` in the generated JSON if remote access is required (defaults to loopback) and optionally set `web` to the coding-env web proxy script path. Stop the previous server before switching. Run only one launcher per root. On an empty root the launcher waits for a matching signed build. On subsequent starts it can run offline.

Servers need the provider's OS, architecture and compatible runtime libraries. Desktop targets are Apple Silicon and Intel macOS, Linux x64 AppImage and Windows x64 with WebView2. These are portable supervised apps. Existing standalone installations require a one-time switch to the launcher. The Ed25519 signature authenticates the feed, separate from OS signing or notarization.

## Update behaviour and recovery

- Servers check every minute and desktops every five minutes. The provider gives other machines a two-minute head start after publication. There is no fleet acknowledgement barrier.
- The launcher verifies the signature, channel, increasing build ID, target and SHA-256 before extraction. It waits for no non-terminal jobs, active chat generation or terminal sessions on a server. This is a point-in-time check. Avoid scheduling new work while a restart is pending.
- Desktop restart requires five minutes unfocused with no open dialog or detected editor draft. Save work before deploying. The web UI restarts with the server and may require signing in again.
- A candidate must answer the authenticated daemon probe or report a mounted desktop shell. On startup failure the launcher restores the previous build and skips the failed ID. This rolls back executables only. Back up data before schema changes. Publish a new build to retry. A first install has no previous build to restore.
- Settings shows the supervisor build ID. The CLI package version can remain unchanged across builds. Monitor disk space for the Cargo cache and feed archives. The provider retains published archives. Update launcher files separately during maintenance.

## Local verification

```sh
cargo build --locked -p tendril-cli
TEST_TENDRIL=target/debug node --test tools/releases/releases.test.mjs
```

The tests use temporary directories, a local feed, a real daemon, a desktop heartbeat fixture and a Git fixture with compiler substitutes. They do not dispatch Actions or publish a real release.
