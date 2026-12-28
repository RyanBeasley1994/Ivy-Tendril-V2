import React from "react";
import { DialogShell } from "@ivy-interactive/components/dialogs";
import { Button, Callout, Input, Label, Spinner } from "@ivy-interactive/components/ui";
import { Check, Copy, Monitor, Server } from "lucide-react";
import { bridge } from "../../api/bridge";
import { remoteApi, type RemoteConnection } from "../../api/remoteApi";
import { describeBridgeError } from "../../types/api";

export interface ConnectServerDialogProps {
  isOpen: boolean;
  /** "Not now": the app asks again the next time it starts without a server. */
  onClose: () => void;
}

type Step = "choose" | "server" | "local";

/**
 * Shown when the app has no server to talk to. Walks the operator through the two ways out: connect to
 * a Tendril server on another machine (set its login password, find its address, sign in), or start
 * the server bundled in this app. Connecting uses the same call as Settings > Remote Server and
 * restarts the app onto the new server.
 */
export const ConnectServerDialog: React.FC<ConnectServerDialogProps> = ({ isOpen, onClose }) => {
  const [step, setStep] = React.useState<Step>("choose");
  const [current, setCurrent] = React.useState<RemoteConnection | null>(null);
  const [url, setUrl] = React.useState("");
  const [username, setUsername] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    if (!isOpen) return;
    remoteApi.getConnection().then(setCurrent).catch(() => setCurrent(null));
  }, [isOpen]);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* The command is on screen to select by hand. */
    }
  };

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      await remoteApi.connect(url.trim(), username.trim(), password);
      setDone("Connected. The app is restarting onto the server…");
    } catch (e) {
      setError(describeBridgeError(e));
    } finally {
      setBusy(false);
    }
  };

  const startLocal = async () => {
    setBusy(true);
    setError(null);
    try {
      await bridge.restartService();
      setDone("Starting the local server. This window updates when it is ready.");
    } catch (e) {
      setError(describeBridgeError(e));
    } finally {
      setBusy(false);
    }
  };

  const back = step !== "choose" && !done ? (
    <Button type="button" variant="ghost" onClick={() => { setStep("choose"); setError(null); }}>
      Back
    </Button>
  ) : null;

  return (
    <DialogShell
      isOpen={isOpen}
      onClose={onClose}
      title="Connect to a Tendril server"
      description="This app can't reach a server right now. Pick how you want to run it."
      testId="connect-server-dialog"
      width="rem40"
      footer={
        <>
          {back}
          <Button type="button" variant="outline" onClick={onClose}>
            Not now
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm">
        {current?.active && step === "choose" && (
          <Callout.Warning data-testid="connect-current">
            It is set to connect to <code className="font-mono text-xs">{current.url}</code>, which is not answering.
            Check that server is running, or pick a different one below.
          </Callout.Warning>
        )}
        {done && <Callout.Info data-testid="connect-done">{done}</Callout.Info>}
        {error && (
          <p className="text-xs text-destructive" data-testid="connect-error">
            {error}
          </p>
        )}

        {step === "choose" && !done && (
          <div className="grid gap-3">
            <button
              type="button"
              onClick={() => setStep("server")}
              data-testid="connect-choose-server"
              className="flex items-start gap-3 rounded-lg border border-border p-3 text-left hover:border-primary/60"
            >
              <Server className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
              <span>
                <span className="block font-medium">Connect to my server</span>
                <span className="block text-xs text-muted-foreground">
                  Your VPS or studio. The agents run there, and this app is the window onto them.
                </span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => setStep("local")}
              data-testid="connect-choose-local"
              className="flex items-start gap-3 rounded-lg border border-border p-3 text-left hover:border-primary/60"
            >
              <Monitor className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
              <span>
                <span className="block font-medium">Run on this Mac</span>
                <span className="block text-xs text-muted-foreground">
                  Starts the Tendril server bundled in this app. Agents run on this machine.
                </span>
              </span>
            </button>
          </div>
        )}

        {step === "server" && !done && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (url.trim() && password) void connect();
            }}
          >
            <ol className="space-y-4">
              <li className="space-y-1.5">
                <p className="font-medium">1. Give the server a login password (once)</p>
                <p className="text-xs text-muted-foreground">On the server, from the coding-env folder:</p>
                <div className="flex items-center gap-2">
                  <code className="min-w-0 flex-1 select-all rounded-md bg-muted px-2.5 py-2 font-mono text-[12px]">
                    ./scripts/tendril.sh password
                  </code>
                  <Button type="button" variant="outline" size="sm" onClick={() => void copy("./scripts/tendril.sh password")}>
                    {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                    {copied ? "Copied" : "Copy"}
                  </Button>
                </div>
              </li>
              <li className="space-y-1.5">
                <p className="font-medium">2. Find its address</p>
                <p className="text-xs text-muted-foreground">
                  Over Tailscale (private, recommended) it is <code className="font-mono">http://coder:5010</code>; your
                  Mac needs to be on the same tailnet. A public address works too, but anyone can reach it, so
                  use a strong password.
                </p>
              </li>
              <li className="space-y-2">
                <p className="font-medium">3. Sign in</p>
                <div className="space-y-1.5">
                  <Label htmlFor="connect-url">Server address</Label>
                  <Input id="connect-url" value={url} placeholder="http://coder:5010" autoComplete="url"
                    onChange={(e) => setUrl(e.target.value)} data-testid="connect-url" />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="connect-username">Username (if you set one)</Label>
                    <Input id="connect-username" value={username} autoComplete="username"
                      onChange={(e) => setUsername(e.target.value)} data-testid="connect-username" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="connect-password">Password</Label>
                    <Input id="connect-password" type="password" value={password} autoComplete="current-password"
                      onChange={(e) => setPassword(e.target.value)} data-testid="connect-password" />
                  </div>
                </div>
              </li>
            </ol>
            <Button type="submit" disabled={busy || !url.trim() || !password} data-testid="connect-submit">
              {busy && <Spinner size="sm" aria-hidden />}
              Connect
            </Button>
            <p className="text-xs text-muted-foreground">You can change this later in Settings, under Remote Server.</p>
          </form>
        )}

        {step === "local" && !done && (
          <div className="space-y-3">
            <p>
              This starts the Tendril server that comes with the app, on this Mac. Your projects and agents
              here are separate from any server you connect to later.
            </p>
            <Button type="button" disabled={busy} onClick={() => void startLocal()} data-testid="connect-start-local">
              {busy && <Spinner size="sm" aria-hidden />}
              Start the local server
            </Button>
          </div>
        )}
      </div>
    </DialogShell>
  );
};
