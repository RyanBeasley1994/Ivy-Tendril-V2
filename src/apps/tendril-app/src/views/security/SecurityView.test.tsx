import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import type { SecurityApi, SecurityStatus } from "../../api/securityApi";

const open = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../utils/opener", () => ({ openUrl: open }));

import { SecurityView } from "./SecurityView";

const projects = [{ name: "Shop", repos: ["/workspace/shop"], verifications: [] }];

const ready: SecurityStatus = {
  enabled: true,
  runnerUp: true,
  version: "1.8.1",
  viewer: "/?token=abc",
  model: { route: "chatgpt", hasKey: false },
  targets: [
    { type: "code", value: "/workspace/shop", label: "Shop" },
    { type: "url", value: "https://example.com" },
  ],
  scans: [],
  firewall: { subnet: "172.31.77.0/24", command: "sudo sh -c 'iptables rule'", testCommand: "docker run --rm alpine" },
};

function makeApi(status: SecurityStatus): { [K in keyof SecurityApi]: ReturnType<typeof vi.fn> } {
  return {
    status: vi.fn(async () => status),
    saveModel: vi.fn(async () => ({})),
    chatgptLogin: vi.fn(async () => ({})),
    saveTargets: vi.fn(async () => ({})),
    startScan: vi.fn(async () => ({ id: "100-abc" })),
    scan: vi.fn(async () => ({
      id: "100-abc", state: "running", createdAt: 100, mode: "quick",
      status: { web: true, budget: 5, startedAt: Math.floor(Date.now() / 1000) },
      log: "scanning the target", reports: [{ name: "r1/report.md", text: "# SQL injection" }],
    })),
    stopScan: vi.fn(async () => ({})),
    managerAck: vi.fn(async () => ({})),
  };
}

beforeEach(() => {
  localStorage.clear();
  open.mockClear();
});

test("setup shows the firewall command and saves a custom model", async () => {
  const api = makeApi({ ...ready, runnerUp: true, model: { route: null, hasKey: false } });
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} />);
  fireEvent.click(await screen.findByTestId("tab-setup"));
  // The scanner is up and no model is chosen, so the stepper opens on the model step.
  fireEvent.click(await screen.findByTestId("route-custom"));
  fireEvent.change(screen.getByTestId("model-name"), { target: { value: "my-model" } });
  fireEvent.change(screen.getByTestId("model-key"), { target: { value: "sk-1" } });
  fireEvent.change(screen.getByTestId("model-base"), { target: { value: "https://ai.example/v1" } });
  fireEvent.change(screen.getByTestId("price-in"), { target: { value: "0.45" } });
  fireEvent.change(screen.getByTestId("price-out"), { target: { value: "2" } });
  fireEvent.change(screen.getByTestId("price-cached"), { target: { value: "0" } });
  fireEvent.click(screen.getByTestId("save-model"));
  await waitFor(() =>
    expect(api.saveModel).toHaveBeenCalledWith({
      route: "custom", model: "my-model", baseUrl: "https://ai.example/v1", apiKey: "sk-1", chatCompletions: true,
      inputCostPerMtok: 0.45, outputCostPerMtok: 2, cachedInputCostPerMtok: 0,
    }),
  );
  fireEvent.click(await screen.findByTestId("step-3"));
  expect(await screen.findByTestId("firewall-command")).toHaveTextContent("iptables rule");
  fireEvent.click(screen.getByTestId("firewall-done"));
  expect(localStorage.getItem("security.firewallDone")).toBe("1");
});

test("a code scan runs without confirmation; a URL scan needs it, then shows the live panel and dashboard", async () => {
  const api = makeApi(ready);
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} />);
  await screen.findByTestId("security-scan");
  const [code, url] = await screen.findAllByTestId("target-pick");
  const run = screen.getByTestId("run-scan");
  expect(run).toBeDisabled();

  fireEvent.click(url);
  expect(run).toBeDisabled(); // a URL needs the owner confirmation
  fireEvent.click(screen.getByTestId("owner-confirm").querySelector("input")!);
  expect(run).toBeEnabled();
  fireEvent.click(code);
  fireEvent.click(run);

  await waitFor(() => expect(api.startScan).toHaveBeenCalled());
  expect(api.startScan.mock.calls[0][0]).toMatchObject({ mode: "quick", budget: 5, minutes: 60, confirmedOwner: true });
  expect(api.startScan.mock.calls[0][0].targets).toHaveLength(2);

  expect(await screen.findByTestId("scan-log")).toHaveTextContent("scanning the target");
  expect(screen.getByTestId("scan-reports")).toHaveTextContent("SQL injection");
  fireEvent.click(screen.getByTestId("open-dashboard"));
  expect(open).toHaveBeenCalledWith("http://localhost:8089/?token=abc");
  fireEvent.click(screen.getByTestId("stop-scan"));
  await waitFor(() => expect(api.stopScan).toHaveBeenCalledWith("100-abc"));
});

test("a code-only scan needs no confirmation, and ⌘Enter runs it", async () => {
  const api = makeApi(ready);
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} />);
  const [code] = await screen.findAllByTestId("target-pick");
  fireEvent.click(code);
  expect(screen.queryByTestId("owner-confirm")).toBeNull();
  fireEvent.keyDown(window, { key: "Enter", metaKey: true });
  await waitFor(() => expect(api.startScan).toHaveBeenCalledTimes(1));
  expect(api.startScan.mock.calls[0][0].confirmedOwner).toBeUndefined();
});

test("a server without the scanner says how to set it up", async () => {
  const api = makeApi({ enabled: false, error: "not set up" });
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} />);
  expect(await screen.findByTestId("setup-command")).toHaveTextContent("./scripts/configure.sh");
});

test("saving a model that hits the root-owned folder shows the command that fixes it", async () => {
  const api = makeApi({ ...ready, model: { route: null, hasKey: false } });
  api.saveModel.mockRejectedValueOnce(new Error("Permission denied (os error 13)"));
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} />);
  fireEvent.click(await screen.findByTestId("tab-setup"));
  fireEvent.click(await screen.findByTestId("route-custom"));
  fireEvent.change(screen.getByTestId("model-name"), { target: { value: "m" } });
  fireEvent.change(screen.getByTestId("model-key"), { target: { value: "k" } });
  fireEvent.change(screen.getByTestId("model-base"), { target: { value: "https://ai.example/v1" } });
  fireEvent.click(screen.getByTestId("save-model"));
  expect(await screen.findByTestId("fix-card")).toHaveTextContent("chown");
});

test("a failed scan whose log says docker is missing offers the rebuild commands", async () => {
  const api = makeApi(ready);
  api.scan.mockResolvedValue({
    id: "100-abc", state: "failed", createdAt: 100, mode: "quick", status: { web: true, budget: 5 },
    log: "│  DOCKER NOT INSTALLED  │\n│ The 'docker' CLI was not found in your PATH.", reports: [],
  });
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} />);
  const [code] = await screen.findAllByTestId("target-pick");
  fireEvent.click(code);
  fireEvent.click(screen.getByTestId("run-scan"));
  const card = await screen.findByTestId("fix-card");
  expect(card).toHaveTextContent("git pull");
  expect(card).toHaveTextContent("--build strix");
});

test("a stopped scan can be resumed with new caps from the results tab", async () => {
  const stopped = { id: "100-abc", state: "stopped", createdAt: 100, targets: [{ type: "url" as const, value: "https://example.com" }], mode: "quick" as const, status: { strixRun: "site_4511", budget: 10, minutes: 60, web: true } };
  const api = makeApi({ ...ready, scans: [stopped] });
  api.scan.mockResolvedValue({ ...stopped, log: "stopped at the cap", reports: [] });
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} />);
  fireEvent.click(await screen.findByTestId("tab-results"));
  fireEvent.click(await screen.findByTestId("scan-row"));
  const budget = (await screen.findByTestId("resume-budget")) as HTMLInputElement;
  expect(budget.value).toBe("20");
  fireEvent.change(budget, { target: { value: "30" } });
  fireEvent.click(screen.getByTestId("resume-scan"));
  await waitFor(() => expect(api.startScan).toHaveBeenCalledWith({ resumeOf: "100-abc", budget: 30, minutes: 60 }));
});

test("findings can be sent to a project manager as a draft", async () => {
  const send = vi.fn();
  const api = makeApi(ready);
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} onSendToManager={send} />);
  const [code] = await screen.findAllByTestId("target-pick");
  fireEvent.click(code);
  fireEvent.click(screen.getByTestId("run-scan"));
  fireEvent.click(await screen.findByTestId("send-all"));
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe("Shop");
  expect(send.mock.calls[0][1]).toContain("SQL injection");
  expect(send.mock.calls[0][1]).toContain("triage");
  fireEvent.click(screen.getByTestId("send-one"));
  expect(send).toHaveBeenCalledTimes(2);
});

test("a sent finding shows a status badge and survives a re-render", async () => {
  const send = vi.fn();
  const api = makeApi(ready);
  const { unmount } = render(<SecurityView projects={projects} api={api as unknown as SecurityApi} onSendToManager={send} />);
  const [code] = await screen.findAllByTestId("target-pick");
  fireEvent.click(code);
  fireEvent.click(screen.getByTestId("run-scan"));
  expect(screen.queryByTestId("sent-badge")).toBeNull();
  fireEvent.click(await screen.findByTestId("send-all"));
  expect(await screen.findByTestId("sent-badge")).toHaveTextContent("Sent to Shop");
  expect(screen.getByTestId("all-sent-badge")).toBeInTheDocument();
  expect(screen.getByTestId("send-one")).toHaveTextContent("Resend to Shop");
  // The badge is stored outside React state, so it is still there after the component remounts.
  unmount();
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} onSendToManager={send} />);
  const [codeAgain] = await screen.findAllByTestId("target-pick");
  fireEvent.click(codeAgain);
  fireEvent.click(screen.getByTestId("run-scan"));
  expect(await screen.findByTestId("sent-badge")).toBeInTheDocument();
});

const handedOver = {
  id: "100-abc", state: "done", createdAt: 100, mode: "quick",
  targets: [{ type: "code" as const, value: "/workspace/shop", label: "Shop" }],
  status: { foundIssues: true },
  log: "", reports: [],
  managerRequests: [
    { finding_id: "vuln-1", message: "Please fix the SQL injection", status: "requested" as const },
    { finding_id: "vuln-2", message: "already handled", status: "sent" as const },
  ],
};

test("a finding sent from the Strix dashboard goes to the project manager once, then is marked sent", async () => {
  const send = vi.fn(async () => true);
  const api = makeApi({ ...ready, scans: [{ id: "100-abc", state: "done", createdAt: 100, managerPending: 1, targets: handedOver.targets, status: { foundIssues: true } }] });
  api.scan.mockImplementation(async () => handedOver);
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} onSendToManager={send} />);
  await waitFor(() => expect(api.managerAck).toHaveBeenCalledWith("100-abc", "vuln-1", "Shop"));
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith("Shop", "Please fix the SQL injection");
  // The next status poll must not send it again while the ack is still landing.
  await new Promise((r) => setTimeout(r, 50));
  expect(send).toHaveBeenCalledTimes(1);
});

test("a dashboard finding that could not be sent is not marked sent", async () => {
  const send = vi.fn(async () => false);
  const api = makeApi({ ...ready, scans: [{ id: "100-abc", state: "done", createdAt: 100, managerPending: 1, targets: handedOver.targets }] });
  api.scan.mockImplementation(async () => handedOver);
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} onSendToManager={send} />);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(api.managerAck).not.toHaveBeenCalled();
});

const scanRow = (n: number, extra: object = {}) => ({
  id: `${1000 + n}-abc`, state: "done", createdAt: 1000 + n, mode: "quick" as const,
  targets: [{ type: "url" as const, value: `https://site${n}.example` }], status: { foundIssues: false }, ...extra,
});

test("results can be filtered, finished off the review list, brought back, and paged", async () => {
  const scans = [...Array.from({ length: 11 }, (_, i) => scanRow(i)), scanRow(50, { status: { foundIssues: true } })];
  const api = makeApi({ ...ready, scans });
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} />);
  fireEvent.click(await screen.findByTestId("tab-results"));

  // 12 scans, 8 to a page.
  expect(await screen.findAllByTestId("scan-row")).toHaveLength(8);
  expect(screen.getByTestId("results-pager")).toHaveTextContent("1-8 of 12");
  fireEvent.click(screen.getByTestId("page-next"));
  expect(screen.getAllByTestId("scan-row")).toHaveLength(4);
  expect(screen.getByTestId("page-next")).toBeDisabled();

  // Filters count and narrow the list.
  fireEvent.click(screen.getByTestId("filter-issues"));
  expect(screen.getByTestId("filter-issues")).toHaveTextContent("1");
  expect(screen.getAllByTestId("scan-row")).toHaveLength(1);

  // Finishing it takes it off the review list, and it lives under Finished.
  fireEvent.click(screen.getByTestId("finish-scan"));
  expect(screen.queryAllByTestId("scan-row")).toHaveLength(0);
  fireEvent.click(screen.getByTestId("filter-review"));
  expect(screen.getByTestId("filter-review")).toHaveTextContent("11");
  fireEvent.click(screen.getByTestId("filter-finished"));
  expect(screen.getAllByTestId("scan-row")).toHaveLength(1);
  expect(JSON.parse(localStorage.getItem("security.finishedScans")!)).toEqual(["1050-abc"]);

  // Reopen puts it back.
  fireEvent.click(screen.getByTestId("reopen-scan"));
  fireEvent.click(screen.getByTestId("filter-review"));
  expect(screen.getByTestId("filter-review")).toHaveTextContent("12");
});

test("an old scan's dashboard link names its own run, not the running one", async () => {
  const api = makeApi({ ...ready, scans: [scanRow(1)] });
  api.scan.mockImplementation(async () => ({ ...scanRow(1), log: "", reports: [], status: { strixRun: "site_old", foundIssues: false } }));
  render(<SecurityView projects={projects} api={api as unknown as SecurityApi} />);
  fireEvent.click(await screen.findByTestId("tab-results"));
  fireEvent.click(await screen.findByTestId("scan-row"));
  fireEvent.click(await screen.findByTestId("open-dashboard"));
  expect(open).toHaveBeenCalledWith("http://localhost:8089/?token=abc&run=site_old");
});
