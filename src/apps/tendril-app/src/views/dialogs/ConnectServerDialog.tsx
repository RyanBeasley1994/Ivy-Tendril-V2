import React from "react";
import { DialogShell } from "@ivy-interactive/components/dialogs";
import { Button, Callout, Spinner } from "@ivy-interactive/components/ui";
import { SshConnectForm } from "../settings/SshConnectForm";
import { Monitor, Server } from "lucide-react";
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
 * a Tendril server on another machine over SSH with a key (the only remote option), or start the
 * server bundled in this app. Connecting uses the same form as Settings and restarts the app onto it.
 */
export const ConnectServerDialog: React.FC<ConnectServerDialogProps> = ({ isOpen, onClose }) => {
  const [step, setStep] = React.useState<Step>("choose");
  const [current, setCurrent] = React.useState<RemoteConnection | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!isOpen) return;
    remoteApi.getConnection().then(setCurrent).catch(() => setCurrent(null));
  }, [isOpen]);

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
            It is set to connect to <code className="font-mono text-xs">{current.url}</code>, which is not answering
            ({current.error ?? "no reason given"}). Check that server is running, or pick a different one below.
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
                  Your VPS or studio, over SSH with a key. The agents run there, and this app is the window onto them.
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

        {step === "server" && !done && <SshConnectForm onConnected={() => setDone("Connected. The app is restarting onto the server…")} />}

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
