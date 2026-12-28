import React from "react";
import { Button, Callout, Input, Label, Spinner } from "@ivy-interactive/components/ui";
import { Check, Copy, KeyRound } from "lucide-react";
import { remoteApi, type RemoteApi } from "../../api/remoteApi";
import { describeBridgeError } from "../../types/api";
import { generateSshKey } from "../../utils/sshKey";

export interface SshConnectFormProps {
  /** Injectable for tests; the Tauri-backed API otherwise. */
  api?: RemoteApi;
  /** The connection was saved and the app is restarting onto it. */
  onConnected?: () => void;
}

type KeyChoice = "generate" | "existing";

/**
 * Connect to a Tendril server over SSH with a key: the only way to reach a remote server. Either
 * make a key here (saved to `~/.ssh/forge_<name>`, with the one line to authorise it on the server) or
 * point at a key you already have. "Connect" signs in first, so a key the server rejects is reported
 * here and nothing is saved.
 */
export const SshConnectForm: React.FC<SshConnectFormProps> = ({ api = remoteApi, onConnected }) => {
  const [host, setHost] = React.useState("");
  const [user, setUser] = React.useState("dev");
  const [port, setPort] = React.useState("22");
  const [cloudflare, setCloudflare] = React.useState(false);
  const [choice, setChoice] = React.useState<KeyChoice>("generate");
  const [keyPath, setKeyPath] = React.useState("~/.ssh/id_ed25519");
  const [keyName, setKeyName] = React.useState("");
  const [made, setMade] = React.useState<{ path: string; publicKey: string } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);

  const authorise = made
    ? `docker exec -u dev coder bash -c 'umask 077; mkdir -p ~/.ssh; echo "${made.publicKey}" >> ~/.ssh/authorized_keys'`
    : "";

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* The command is on screen to select by hand. */
    }
  };

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      const label = keyName.trim().replace(/[^A-Za-z0-9._-]+/g, "-");
      const pair = await generateSshKey(`forge:${label}`);
      const path = await api.saveKey(label, pair.privateKey);
      setMade({ path, publicKey: pair.publicKey });
      setKeyPath(path);
    } catch (e) {
      setError(describeBridgeError(e));
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.connectSsh({ host: host.trim(), user: user.trim(), port: Number(port) || 22, keyPath, cloudflare });
      onConnected?.();
    } catch (e) {
      setError(describeBridgeError(e));
    } finally {
      setBusy(false);
    }
  };

  const keyReady = choice === "existing" ? keyPath.trim().length > 0 : made !== null;

  return (
    <form
      className="space-y-4"
      data-testid="ssh-connect-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (host.trim() && keyReady) void connect();
      }}
    >
      {error && (
        <p className="text-xs text-destructive" data-testid="ssh-connect-error">
          {error}
        </p>
      )}

      <div className="space-y-2">
        <p className="font-medium">1. The server</p>
        <div className="grid grid-cols-[1fr_7rem] gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="ssh-host">Address</Label>
            <Input id="ssh-host" value={host} placeholder="coder (Tailscale) or code.example.dev" autoComplete="off"
              onChange={(e) => setHost(e.target.value)} data-testid="ssh-host" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ssh-user">User</Label>
            <Input id="ssh-user" value={user} autoComplete="off" onChange={(e) => setUser(e.target.value)} data-testid="ssh-user" />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2">
            <Label htmlFor="ssh-port">SSH port</Label>
            <Input id="ssh-port" className="w-20" value={port} inputMode="numeric" onChange={(e) => setPort(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={cloudflare} onChange={(e) => setCloudflare(e.target.checked)} data-testid="ssh-cloudflare" />
            Behind a Cloudflare tunnel (needs <code className="font-mono">cloudflared</code>)
          </label>
        </div>
        <p className="text-xs text-muted-foreground">
          Over Tailscale the address is the server's tailnet name, usually <code className="font-mono">coder</code>.
        </p>
      </div>

      <div className="space-y-2">
        <p className="font-medium">2. Your key</p>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant={choice === "generate" ? "default" : "outline"} onClick={() => setChoice("generate")}>
            Make a new key
          </Button>
          <Button type="button" size="sm" variant={choice === "existing" ? "default" : "outline"} onClick={() => setChoice("existing")} data-testid="ssh-existing">
            Use a key I have
          </Button>
        </div>

        {choice === "existing" ? (
          <div className="space-y-1.5">
            <Label htmlFor="ssh-key-path">Private key file</Label>
            <Input id="ssh-key-path" value={keyPath} onChange={(e) => setKeyPath(e.target.value)} data-testid="ssh-key-path" />
          </div>
        ) : !made ? (
          <div className="flex items-end gap-3">
            <div className="min-w-0 flex-1 space-y-1.5">
              <Label htmlFor="ssh-key-name">Name this Mac</Label>
              <Input id="ssh-key-name" value={keyName} placeholder="MacBook" maxLength={40} autoComplete="off"
                onChange={(e) => setKeyName(e.target.value.replace(/[^A-Za-z0-9._ -]/g, ""))} data-testid="ssh-key-name-input" />
            </div>
            <Button type="button" disabled={busy || !keyName.trim()} onClick={() => void generate()} data-testid="ssh-generate">
              {busy ? <Spinner size="sm" aria-hidden /> : <KeyRound className="size-4" aria-hidden />}
              Make key
            </Button>
          </div>
        ) : (
          <Callout.Success data-testid="ssh-key-made">
            <div className="space-y-2">
              <p className="text-sm font-medium">
                Key saved to <code className="font-mono text-xs">{made.path}</code>. Now authorise it: on the server, paste
                this once.
              </p>
              <code className="block select-all break-all rounded-md bg-background/60 px-2.5 py-2 font-mono text-[12px]" data-testid="ssh-authorise">
                {authorise}
              </code>
              <Button type="button" variant="outline" size="sm" onClick={() => void copy(authorise)}>
                {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                {copied ? "Copied" : "Copy the server command"}
              </Button>
            </div>
          </Callout.Success>
        )}
      </div>

      <div className="space-y-2">
        <p className="font-medium">3. Connect</p>
        <Button type="submit" disabled={busy || !host.trim() || !keyReady} data-testid="ssh-connect">
          {busy && <Spinner size="sm" aria-hidden />}
          Connect
        </Button>
        <p className="text-xs text-muted-foreground">
          The app signs in with the key and carries everything over that connection. There is no password and no public
          address.
        </p>
      </div>
    </form>
  );
};
