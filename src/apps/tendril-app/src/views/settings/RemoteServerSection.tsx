import React from "react";
import { Button, Callout, Spinner } from "@ivy-interactive/components/ui";
import { Server } from "lucide-react";
import { remoteApi, type RemoteApi, type RemoteConnection } from "../../api/remoteApi";
import { describeBridgeError } from "../../types/api";
import { SettingsSection } from "./fields";
import { PortForwardsPanel } from "./PortForwardsPanel";
import { SshConnectForm } from "./SshConnectForm";

export interface RemoteServerSectionProps {
  /** Injectable for tests; the Tauri-backed API otherwise. */
  api?: RemoteApi;
}

/**
 * Where the desktop app gets its server: this Mac's own, or a Tendril server on another machine reached
 * over SSH with a key. That is the only remote option: there is no address-and-password sign-in. The
 * app keeps the SSH tunnel up and reconnects by itself; see `service::remote` in src-tauri.
 */
export const RemoteServerSection: React.FC<RemoteServerSectionProps> = ({ api = remoteApi }) => {
  const [connection, setConnection] = React.useState<RemoteConnection | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [restarting, setRestarting] = React.useState(false);

  React.useEffect(() => {
    let live = true;
    api
      .getConnection()
      .then((c) => live && setConnection(c))
      .catch(() => live && setConnection(null));
    return () => {
      live = false;
    };
  }, [api]);

  const disconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.disconnect();
      setRestarting(true);
    } catch (err) {
      setError(describeBridgeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      title="Server"
      hint="Run on this Mac, or connect to a Tendril server on another machine over SSH with a key. Nothing is exposed to the internet."
      testId="remote-server-section"
    >
      <div className="space-y-4">
        {restarting && <Callout.Info data-testid="remote-server-restarting">The app is restarting…</Callout.Info>}
        {error && (
          <p className="text-xs text-destructive" data-testid="remote-server-error">
            {error}
          </p>
        )}

        {connection?.active ? (
          <div className="space-y-3" data-testid="remote-server-connected">
            <div className="flex items-center gap-2 rounded-selector bg-muted/50 p-3 text-sm">
              <Server className="size-4 shrink-0 text-primary" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-xs text-foreground">{connection.url}</p>
                <p className="text-xs text-muted-foreground">
                  {connection.authenticated ? "Connected over SSH" : `Not connected: ${connection.error ?? "unknown error"}`}
                </p>
              </div>
            </div>
            <Button type="button" variant="outline" disabled={busy || restarting} onClick={() => void disconnect()} data-testid="remote-server-disconnect">
              {busy && <Spinner size="sm" aria-hidden />}
              Disconnect and use this Mac
            </Button>
            <PortForwardsPanel />
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">This app is using the server on this Mac. To use another machine instead:</p>
            <SshConnectForm api={api} onConnected={() => setRestarting(true)} />
          </div>
        )}
      </div>
    </SettingsSection>
  );
};
