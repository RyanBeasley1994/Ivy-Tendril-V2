import React from "react";
import { Button, Callout, Input, Label, Spinner } from "@ivy-interactive/components/ui";
import { Check, Copy, Download, KeyRound, Trash2 } from "lucide-react";
import { bridge, type IssuedSshKey, type SshKeys } from "../../api/bridge";
import { describeBridgeError } from "../../types/api";
import { generateSshKey } from "../../utils/sshKey";
import { SettingsSection } from "./fields";

const fileName = (name: string) => `id_ed25519_${name.trim().replace(/[^A-Za-z0-9._-]+/g, "_")}`;

/**
 * SSH keys for the machine's shell user, issued here so password logins can stay off. The private key is
 * shown once, when it is made: download it, `chmod 600` it, and connect with `ssh -i`.
 *
 * Where the server manages keys (inside coding-env) it installs the public half itself and lists, and
 * revokes, them. Anywhere else the key is made in the app and the card gives the one line to paste on the
 * server to authorise it.
 */
export const SshKeysSection: React.FC = () => {
  const [state, setState] = React.useState<SshKeys | null>(null);
  const [name, setName] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [fresh, setFresh] = React.useState<IssuedSshKey | null>(null);
  const [copied, setCopied] = React.useState<string | null>(null);

  const load = React.useCallback(async () => setState(await bridge.listSshKeys()), []);
  React.useEffect(() => {
    void load();
  }, [load]);

  if (!state) return null;
  const manual = !state.enabled;
  const user = state.user || "dev";

  const host = window.location.hostname && window.location.hostname !== "tauri.localhost" ? window.location.hostname : "<server-address>";
  const command = fresh ? `chmod 600 ~/Downloads/${fileName(fresh.name)} && ssh -i ~/Downloads/${fileName(fresh.name)} ${user}@${host}` : "";
  // The public line has no quotes: the name is limited to letters, digits and `._-` below.
  const authorise = fresh
    ? `docker exec -u dev coder bash -c 'umask 077; mkdir -p ~/.ssh; echo "${fresh.publicKey}" >> ~/.ssh/authorized_keys'`
    : "";

  const copy = async (what: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied((c) => (c === what ? null : c)), 1800);
    } catch {
      /* The text is on screen to select by hand. */
    }
  };

  const download = (key: IssuedSshKey) => {
    const url = URL.createObjectURL(new Blob([key.privateKey], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName(key.name);
    link.click();
    URL.revokeObjectURL(url);
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const made = manual
        ? await (async () => {
            const label = name.trim().replace(/[^A-Za-z0-9._-]+/g, "-");
            const pair = await generateSshKey(`tendril:${label}`);
            return { name: name.trim(), fingerprint: "", ...pair };
          })()
        : await bridge.createSshKey(name.trim());
      setFresh(made);
      setName("");
      await load();
    } catch (e) {
      setError(describeBridgeError(e));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (fingerprint: string) => {
    setError(null);
    try {
      await bridge.revokeSshKey(fingerprint);
      if (fresh?.fingerprint === fingerprint) setFresh(null);
      await load();
    } catch (e) {
      setError(describeBridgeError(e));
    }
  };

  return (
    <SettingsSection
      title="SSH keys"
      hint={
        manual
          ? `Make a key for a device here, then paste the one line it gives you on the server to authorise it. SSH there is key-only.`
          : `Keys that can sign in over SSH as ${user}. Issue one per device; revoke it here to cut that device off. The server keeps only the public half.`
      }
      testId="ssh-keys-card"
    >
      <div className="space-y-4">
        {error && <p className="text-xs text-destructive">{error}</p>}

        {fresh && (
          <Callout.Success data-testid="ssh-key-fresh">
            <div className="space-y-2">
              <p className="text-sm font-medium">Key "{fresh.name}" issued. Save it now: it is not shown again.</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" onClick={() => download(fresh)} data-testid="ssh-key-download">
                  <Download className="size-3.5" aria-hidden /> Download {fileName(fresh.name)}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => void copy("private", fresh.privateKey)}>
                  {copied === "private" ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                  {copied === "private" ? "Copied" : "Copy private key"}
                </Button>
              </div>
              {manual && (
                <>
                  <p className="text-xs text-muted-foreground">1. On the server, paste this to authorise the key:</p>
                  <code className="block select-all break-all rounded-md bg-background/60 px-2.5 py-2 font-mono text-[12px]" data-testid="ssh-key-authorise">{authorise}</code>
                  <Button type="button" variant="ghost" size="sm" onClick={() => void copy("authorise", authorise)}>
                    {copied === "authorise" ? "Copied" : "Copy the server command"}
                  </Button>
                  <p className="text-xs text-muted-foreground">2. Then connect from this device:</p>
                </>
              )}
              <code className="block select-all break-all rounded-md bg-background/60 px-2.5 py-2 font-mono text-[12px]">{command}</code>
              <Button type="button" variant="ghost" size="sm" onClick={() => void copy("command", command)}>
                {copied === "command" ? "Copied" : "Copy the connect command"}
              </Button>
            </div>
          </Callout.Success>
        )}

        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) void create();
          }}
        >
          <div className="min-w-[180px] flex-1 space-y-1.5">
            <Label htmlFor="ssh-key-name">Device name</Label>
            <Input
              id="ssh-key-name"
              value={name}
              placeholder="MacBook, phone, work laptop"
              maxLength={60}
              onChange={(e) => setName(e.target.value.replace(/[^A-Za-z0-9._ -]/g, ""))}
              data-testid="ssh-key-name"
            />
          </div>
          <Button type="submit" disabled={busy || !name.trim()} data-testid="ssh-key-create">
            {busy ? <Spinner size="sm" aria-hidden /> : <KeyRound className="size-4" aria-hidden />}
            {manual ? "Generate key" : "Issue key"}
          </Button>
        </form>

        {!manual && <div className="divide-y divide-border rounded-lg border border-border">
          {state.keys.length === 0 && <p className="p-3 text-xs text-muted-foreground">No keys yet. Issue one before turning password login off.</p>}
          {state.keys.map((k) => (
            <div key={k.fingerprint} className="flex items-center gap-3 px-3 py-2.5" data-testid="ssh-key-row">
              <KeyRound className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm">
                  {k.name || "Unnamed key"}
                  {!k.issuedHere && <span className="ml-2 text-[11px] text-muted-foreground">added by hand</span>}
                </div>
                <div className="truncate font-mono text-[11px] text-muted-foreground">
                  {k.type} · {k.fingerprint}
                </div>
              </div>
              <Button type="button" variant="ghost" size="sm" onClick={() => void revoke(k.fingerprint)} aria-label={`Revoke ${k.name || "key"}`}>
                <Trash2 className="size-4" aria-hidden />
              </Button>
            </div>
          ))}
        </div>}
      </div>
    </SettingsSection>
  );
};
