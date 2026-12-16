import { useEffect, useState, useRef, useCallback } from "react";
import { Button } from "@ivy-interactive/components/ui";
import { bridge } from "../../api/bridge";
import type { BuildRequest, ReleaseStatus } from "../../api/releases";
import { useTranslation } from "../../i18n";
import { SettingsSection } from "./fields";

export function UpdatesSection() {
  const { t } = useTranslation("settings");
  const [status, setStatus] = useState<ReleaseStatus | null>();
  const [failed, setFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const order = useRef(0);
  const pending = useRef(false);
  const request = useCallback(async (build?: BuildRequest) => {
    if (pending.current && !build) return;
    const sequence = ++order.current;
    pending.current = true;
    if (build) setSending(true);
    try {
      const next = await bridge.releases(build);
      if (order.current !== sequence) return;
      setStatus(next);
      setFailed(false);
      setConfirm((old) =>
        next?.provider?.revision === old && !next?.provider?.busy ? old : undefined,
      );
    } catch {
      if (order.current !== sequence) return;
      setFailed(true);
      setConfirm(undefined);
    } finally {
      if (order.current === sequence) {
        pending.current = false;
        setSending(false);
      }
    }
  }, []);
  const provider = status?.provider;
  useEffect(() => {
    void request();
    const timer = setInterval(() => void request(), provider?.busy ? 2500 : 15000);
    return () => clearInterval(timer);
  }, [request, provider?.busy]);
  const revision = provider?.revision;
  return (
    <>
      <SettingsSection
        title={t("sections.updates")}
        hint={t("updates.hint")}
        action={
          <Button type="button" size="sm" variant="outline" onClick={() => void request()}>
            {t("updates.refresh")}
          </Button>
        }
      >
        {failed ? (
          <p role="alert">{t("updates.failed")}</p>
        ) : !status ? (
          <p className="text-sm text-muted-foreground">
            {t(status === null ? "updates.unavailable" : "updates.loading")}
          </p>
        ) : (
          <div className="space-y-2 text-sm">
            <div className="flex justify-between">
              {t("updates.channel")}
              <strong>{status.channel}</strong>
            </div>
            <div className="flex justify-between">
              {t("updates.installed")}
              <code>{status.installed}</code>
            </div>
            <p role="status" className="text-muted-foreground">
              {status.update}
            </p>
          </div>
        )}
      </SettingsSection>
      {!failed && provider && status && (
        <>
          <SettingsSection title={t("updates.provider")} hint={provider.targets.join(" · ")}>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <code className="mr-auto" title={revision ?? ""}>
                {provider.branch} · {revision?.slice(0, 10) ?? t("updates.pending")}
              </code>
              {revision && !confirm && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={sending || provider.busy}
                    onClick={() => void request({ revision, publish: false })}
                  >
                    {t("updates.build")}
                  </Button>
                  <Button
                    type="button"
                    disabled={sending || provider.busy}
                    onClick={() => setConfirm(revision)}
                  >
                    {t("updates.publish")}
                  </Button>
                </>
              )}
              {confirm && (
                <>
                  <p className="w-full">
                    {t("updates.confirm", {
                      revision: confirm.slice(0, 10),
                      channel: status.channel,
                    })}
                  </p>
                  <Button type="button" variant="outline" onClick={() => setConfirm(undefined)}>
                    {t("updates.cancel")}
                  </Button>
                  <Button
                    type="button"
                    disabled={sending || provider.busy}
                    onClick={() => void request({ revision: confirm, publish: true })}
                  >
                    {t("updates.accept")}
                  </Button>
                </>
              )}
            </div>
          </SettingsSection>
          <SettingsSection title={t("updates.history")}>
            {!provider.history.length && (
              <p className="text-sm text-muted-foreground">{t("updates.empty")}</p>
            )}
            {provider.history.map((build) => (
              <details key={build.id} className="border-b py-3 text-sm">
                <summary className="cursor-pointer">
                  {new Date(build.started).toLocaleString()} · {build.revision.slice(0, 8)} ·{" "}
                  {t(build.publish ? "updates.publish" : "updates.build")} · {build.stage}
                </summary>
                <pre className="mt-2 whitespace-pre-wrap text-xs text-muted-foreground">
                  {build.steps.join("\n")}
                </pre>
              </details>
            ))}
          </SettingsSection>
        </>
      )}
    </>
  );
}
