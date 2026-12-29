import React from "react";
import { Button, Callout, Input, Label, Spinner } from "@ivy-interactive/components/ui";
import { ArrowLeft, ArrowRight, Check } from "lucide-react";
import type { ModelRoute, SecurityApi, SecurityStatus } from "../../api/securityApi";
import { describeBridgeError } from "../../types/api";
import { Cmd, diagnose, FixCard, type Fix } from "./parts";

const STEPS = [
  { id: 1, title: "Start the scanner", hint: "On the server" },
  { id: 2, title: "Choose the AI model", hint: "Codex, Anthropic or your own" },
  { id: 3, title: "Protect your network", hint: "Only for URL scans" },
] as const;

const Numbered: React.FC<{ n: number; children: React.ReactNode }> = ({ n, children }) => (
  <li className="flex gap-3">
    <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-medium text-muted-foreground">{n}</span>
    <div className="min-w-0 flex-1 space-y-2 text-sm">{children}</div>
  </li>
);

/** The fixes people usually need for a step, folded away until wanted. */
const Troubleshooting: React.FC<{ items: Fix[] }> = ({ items }) => (
  <details className="rounded-lg border border-border/80 px-3 py-2 text-sm" data-testid="troubleshooting">
    <summary className="cursor-pointer text-muted-foreground">Something not working?</summary>
    <div className="mt-3 space-y-3">
      {items.map((f) => (
        <FixCard key={f.title} fix={f} />
      ))}
    </div>
  </details>
);

const startFixes: Fix[] = [
  {
    title: "The step stays red after you start it",
    why: "Read what the scanner printed when it started.",
    commands: ["docker logs strix --tail 50"],
  },
  {
    title: "It says permission denied on the Docker socket",
    why: "The scanner was started before the guard socket existed. Recreate it.",
    commands: ["./scripts/compose.sh --profile strix up -d --force-recreate strix"],
  },
  {
    title: "Saving a model says permission denied",
    why: "The shared scanner folder belongs to root. Hand it to your server user.",
    commands: ["docker run --rm -v coding-env_strix-data:/d alpine chown $(id -u):$(id -g) /d"],
  },
  {
    title: "Tendril cannot see the scanner (it says not set up)",
    why: "Tendril learns about the scanner when it restarts. This does that.",
    commands: ["./scripts/update.sh"],
  },
];

export const SetupTab: React.FC<{
  status: SecurityStatus;
  api: SecurityApi;
  onChanged: () => void;
  onDone: () => void;
}> = ({ status, api, onChanged, onDone }) => {
  const saved = status.model;
  const [route, setRoute] = React.useState<ModelRoute>(saved?.route ?? "chatgpt");
  const [model, setModel] = React.useState(saved?.model ?? "");
  const [baseUrl, setBaseUrl] = React.useState(saved?.baseUrl ?? "");
  const [apiKey, setApiKey] = React.useState("");
  const [chat, setChat] = React.useState(saved?.chatCompletions ?? true);
  const priceText = (n?: number | null) => (n === null || n === undefined ? "" : String(n));
  const [priceIn, setPriceIn] = React.useState(priceText(saved?.inputCostPerMtok));
  const [priceOut, setPriceOut] = React.useState(priceText(saved?.outputCostPerMtok));
  const [priceCached, setPriceCached] = React.useState(priceText(saved?.cachedInputCostPerMtok));
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [savedNote, setSavedNote] = React.useState(false);
  const [fwDone, setFwDone] = React.useState(() => localStorage.getItem("security.firewallDone") === "1");

  const scannerOk = Boolean(status.runnerUp);
  const modelOk = Boolean(saved?.route) && (saved?.route === "chatgpt" || Boolean(saved?.hasKey));
  const firstOpen = !scannerOk ? 1 : !modelOk ? 2 : 3;
  const [step, setStep] = React.useState<number>(firstOpen);
  const doneOf = (id: number) => (id === 1 ? scannerOk : id === 2 ? modelOk : fwDone);

  const run = async (action: () => Promise<unknown>, note = false) => {
    setBusy(true);
    setError(null);
    setSavedNote(false);
    try {
      await action();
      if (note) setSavedNote(true);
      onChanged();
    } catch (e) {
      setError(describeBridgeError(e));
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      const price = (text: string) => (text.trim() === "" || Number.isNaN(Number(text)) ? undefined : Number(text));
      await api.saveModel({
        route,
        model: model || undefined,
        baseUrl: baseUrl || undefined,
        apiKey: apiKey || undefined,
        chatCompletions: chat,
        inputCostPerMtok: route === "chatgpt" ? undefined : price(priceIn),
        outputCostPerMtok: route === "chatgpt" ? undefined : price(priceOut),
        cachedInputCostPerMtok: route === "chatgpt" ? undefined : price(priceCached),
      });
      setApiKey("");
    }, true);

  const routeCard = (id: ModelRoute, title: string, blurb: string) => (
    <button
      type="button"
      onClick={() => setRoute(id)}
      data-testid={`route-${id}`}
      aria-pressed={route === id}
      className={`flex-1 rounded-xl border p-3 text-left transition-colors ${route === id ? "border-primary bg-primary/5" : "border-border/80 hover:bg-secondary/60"}`}
    >
      <p className="text-sm font-medium">{title}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{blurb}</p>
    </button>
  );

  const errorFix = error ? diagnose(error) : null;
  const ready = scannerOk && modelOk;

  return (
    <div className="space-y-5" data-testid="security-setup">
      <ol className="grid gap-2 sm:grid-cols-3" aria-label="Setup steps">
        {STEPS.map((s) => {
          const done = doneOf(s.id);
          const current = step === s.id;
          return (
            <li key={s.id}>
              <button
                type="button"
                data-testid={`step-${s.id}`}
                aria-current={current ? "step" : undefined}
                onClick={() => setStep(s.id)}
                className={`flex w-full items-center gap-3 rounded-xl border p-3 text-left transition-colors ${current ? "border-primary bg-primary/5" : "border-border/80 hover:bg-secondary/60"}`}
              >
                <span className={`flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${done ? "bg-success text-white" : current ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>
                  {done ? <Check className="size-4" aria-hidden /> : s.id}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{s.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">{done ? "Done" : s.hint}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      <section className="space-y-4 rounded-xl border border-border/80 p-5">
        {step === 1 && (
          <>
            <div className="flex items-center gap-2">
              <h3 className="text-base font-semibold">Start the scanner</h3>
              {scannerOk ? (
                <span className="rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">running{status.version ? ` ${status.version}` : ""}</span>
              ) : (
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Spinner size="sm" aria-hidden /> waiting for it, this page checks every few seconds
                </span>
              )}
            </div>
            {scannerOk ? (
              <p className="text-sm text-muted-foreground">The scanner is up. Code scans are isolated in a network with no route out.</p>
            ) : (
              <ol className="space-y-4">
                <Numbered n={1}>
                  <p>Open a terminal on the server and go to the coding-env folder.</p>
                </Numbered>
                <Numbered n={2}>
                  <p>Get the latest version:</p>
                  <Cmd text="git pull" />
                </Numbered>
                <Numbered n={3}>
                  {status.enabled ? (
                    <>
                      <p>Build and start the scanner. The first build takes a few minutes:</p>
                      <Cmd text="./scripts/compose.sh --profile strix up -d --build strix" testId="setup-command" />
                    </>
                  ) : (
                    <>
                      <p>Run the setup and answer <b>y</b> when it asks about Strix. It builds the scanner and restarts Tendril so it can see it:</p>
                      <Cmd text="./scripts/configure.sh" testId="setup-command" />
                    </>
                  )}
                </Numbered>
                <Numbered n={4}>
                  <p>Come back here. This step turns green by itself.</p>
                </Numbered>
              </ol>
            )}
            <Troubleshooting items={startFixes} />
          </>
        )}

        {step === 2 && (
          <>
            <h3 className="text-base font-semibold">Choose the AI model</h3>
            <div className="flex flex-col gap-2 sm:flex-row">
              {routeCard("chatgpt", "ChatGPT / Codex subscription", "Uses your plan, no per-token bill")}
              {routeCard("anthropic", "Anthropic key", "Pay per token")}
              {routeCard("custom", "Custom API", "Any OpenAI-compatible provider")}
            </div>

            {route === "chatgpt" && (
              <div className="space-y-4">
                <ol className="space-y-4">
                  <Numbered n={1}>
                    <p>Press sign in. A web address and a code appear below.</p>
                    <Button type="button" disabled={busy || !scannerOk} onClick={() => void run(() => api.chatgptLogin())} data-testid="chatgpt-login">
                      Sign in with ChatGPT
                    </Button>
                    {!scannerOk && <p className="text-xs text-muted-foreground">Start the scanner first (step 1).</p>}
                    {status.login?.output && (
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2.5 font-mono text-[11.5px]" data-testid="login-output">
                        {status.login.output}
                      </pre>
                    )}
                    {status.auth && <p className="text-xs text-muted-foreground">Sign-in status: {status.auth}</p>}
                  </Numbered>
                  <Numbered n={2}>
                    <p>Open the address in a browser, enter the code and approve.</p>
                  </Numbered>
                  <Numbered n={3}>
                    <div className="max-w-xs space-y-1.5">
                      <Label htmlFor="sec-model">Model</Label>
                      <Input id="sec-model" value={model} placeholder="gpt-5.4" onChange={(e) => setModel(e.target.value)} />
                    </div>
                    <Button type="button" variant="outline" disabled={busy} onClick={() => void save()} data-testid="save-model">
                      {busy && <Spinner size="sm" aria-hidden />} Use this model
                    </Button>
                  </Numbered>
                </ol>
                <Callout.Info>
                  OpenAI models refuse most offensive-security tasks unless the account has OpenAI's Trusted Access for Cyber. If scans stop with refusals, request
                  that access, or use another model.
                </Callout.Info>
              </div>
            )}

            {route !== "chatgpt" && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="sec-model">Model name</Label>
                  <Input id="sec-model" value={model} placeholder={route === "anthropic" ? "claude-sonnet-5-5" : "your provider's model name"} onChange={(e) => setModel(e.target.value)} data-testid="model-name" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="sec-key">API key {saved?.hasKey && <span className="text-xs text-muted-foreground">(saved, leave blank to keep)</span>}</Label>
                  <Input id="sec-key" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} data-testid="model-key" />
                </div>
                {route === "custom" && (
                  <>
                    <div className="space-y-1.5 sm:col-span-2">
                      <Label htmlFor="sec-base">API base URL (OpenAI-compatible)</Label>
                      <Input id="sec-base" value={baseUrl} placeholder="https://api.your-provider.com/v1" onChange={(e) => setBaseUrl(e.target.value)} data-testid="model-base" />
                    </div>
                    <label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
                      <input type="checkbox" checked={chat} onChange={(e) => setChat(e.target.checked)} />
                      Use the chat-completions format (most compatible providers need this)
                    </label>
                  </>
                )}
                <div className="space-y-2 sm:col-span-2">
                  <p className="text-sm font-medium">Prices (optional, but set them)</p>
                  <p className="text-xs text-muted-foreground">
                    Dollars per million tokens, from your provider's model page. Strix stops a scan at the spend cap using its own price guess, and the
                    guess can be far too high for a model it does not know, so a scan stops while your real bill is still tiny. Real prices make the cap
                    follow the bill. Cached input is often much cheaper or free.
                  </p>
                  <div className="grid grid-cols-3 gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="sec-price-in">Input</Label>
                      <Input id="sec-price-in" inputMode="decimal" placeholder="0.45" value={priceIn} onChange={(e) => setPriceIn(e.target.value)} data-testid="price-in" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="sec-price-out">Output</Label>
                      <Input id="sec-price-out" inputMode="decimal" placeholder="2.00" value={priceOut} onChange={(e) => setPriceOut(e.target.value)} data-testid="price-out" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="sec-price-cached">Cached input</Label>
                      <Input id="sec-price-cached" inputMode="decimal" placeholder="0" value={priceCached} onChange={(e) => setPriceCached(e.target.value)} data-testid="price-cached" />
                    </div>
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <Button type="button" disabled={busy} onClick={() => void save()} data-testid="save-model">
                    {busy && <Spinner size="sm" aria-hidden />} Save model
                  </Button>
                </div>
              </div>
            )}

            {savedNote && !error && <p className="text-sm text-success" data-testid="saved-note">Saved.</p>}
            {error && (
              <div className="space-y-2" data-testid="security-error">
                <p className="text-xs text-destructive">{error}</p>
                {errorFix && <FixCard fix={errorFix} />}
              </div>
            )}
          </>
        )}

        {step === 3 && (
          <>
            <h3 className="text-base font-semibold">Protect your network</h3>
            <Callout.Info>Only needed to scan websites and APIs. Code scans have no network at all, so you can skip this and scan code now.</Callout.Info>
            <ol className="space-y-4">
              <Numbered n={1}>
                <p>
                  Scanning a URL means the scanner reaches the internet, and Docker cannot limit that to your sites alone. This one command, run on the server host,
                  blocks the scanner's network from your LAN, tailnet and cloud metadata. It needs sudo.
                </p>
                <Cmd text={status.firewall?.command ?? ""} testId="firewall-command" />
              </Numbered>
              <Numbered n={2}>
                <p>Check it worked. The answer should be <b>blocked</b>:</p>
                <Cmd text={status.firewall?.testCommand ?? ""} />
              </Numbered>
              <Numbered n={3}>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={fwDone}
                    data-testid="firewall-done"
                    onChange={(e) => {
                      setFwDone(e.target.checked);
                      localStorage.setItem("security.firewallDone", e.target.checked ? "1" : "0");
                    }}
                  />
                  I ran it, and the check said blocked
                </label>
                <p className="text-xs text-muted-foreground">
                  The rule lasts until the host's firewall resets, and a reboot can do that. Run the same command again to restore it. If the check says
                  <b> REACHABLE</b>, the rule is not in place: run the first command again and look for errors.
                </p>
              </Numbered>
            </ol>
          </>
        )}

        <div className="flex items-center justify-between border-t border-border/60 pt-4">
          <Button type="button" variant="ghost" size="sm" disabled={step === 1} onClick={() => setStep(step - 1)}>
            <ArrowLeft className="size-3.5" aria-hidden /> Back
          </Button>
          {step < 3 ? (
            <Button type="button" size="sm" variant={doneOf(step) ? "default" : "outline"} onClick={() => setStep(step + 1)} data-testid="step-next">
              {doneOf(step) ? "Next" : "Skip for now"} <ArrowRight className="size-3.5" aria-hidden />
            </Button>
          ) : (
            <Button type="button" size="sm" disabled={!ready} onClick={onDone} data-testid="setup-finish">
              {ready ? "Go to Scan" : "Finish steps 1 and 2 first"} <ArrowRight className="size-3.5" aria-hidden />
            </Button>
          )}
        </div>
      </section>
      <p className="text-xs text-muted-foreground">Every command on this page runs on the server, in the coding-env folder, not on this Mac.</p>
    </div>
  );
};
