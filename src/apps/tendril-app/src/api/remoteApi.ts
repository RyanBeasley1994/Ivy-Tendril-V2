import { invoke } from "@tauri-apps/api/core";

/** Which server the desktop app is using. Never carries the key or the server's secret. */
export interface RemoteConnection {
  /** True when the app is pointed at a remote server rather than the local one. */
  active: boolean;
  /** `ssh://user@host`. */
  url: string | null;
  username: string | null;
  /** The SSH tunnel is up and the server answered. */
  authenticated: boolean;
  /** Why it is not connected, when it is not. */
  error: string | null;
}

export interface SshTarget {
  host: string;
  user: string;
  port?: number;
  keyPath: string;
  /** Reach the server through a Cloudflare tunnel with `cloudflared access ssh`. */
  cloudflare?: boolean;
}

/**
 * Connecting the desktop app to a Tendril server on another machine, over SSH with a key and nothing
 * else (`service::remote` in src-tauri). Connect and disconnect both restart the app on success, so
 * their promises resolve just before the window reloads.
 */
export const remoteApi = {
  async getConnection(this: void): Promise<RemoteConnection> {
    return invoke<RemoteConnection>("cmd_get_remote_connection");
  },
  /** Signs in with the key first; a key the server does not accept is reported and nothing is saved. */
  async connectSsh(this: void, target: SshTarget): Promise<void> {
    return invoke<void>("cmd_connect_ssh", {
      host: target.host,
      user: target.user,
      port: target.port ?? null,
      keyPath: target.keyPath,
      cloudflare: target.cloudflare ?? false,
    });
  },
  /** Writes a private key made in the app to `~/.ssh/forge_<name>` (owner-only) and returns its path. */
  async saveKey(this: void, name: string, privateKey: string): Promise<string> {
    return invoke<string>("cmd_save_ssh_key", { name, privateKey });
  },
  async disconnect(this: void): Promise<void> {
    return invoke<void>("cmd_disconnect_remote");
  },
};

export type RemoteApi = typeof remoteApi;
