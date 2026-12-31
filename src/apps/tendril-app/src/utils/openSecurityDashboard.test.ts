import { afterEach, expect, test, vi } from "vitest";

const securityDashboardLink = vi.fn();
vi.mock("../api/securityDashboard", () => ({ securityDashboardLink: (...args: unknown[]) => securityDashboardLink(...args) }));

const openUrl = vi.fn();
vi.mock("./opener", () => ({ openUrl: (...args: unknown[]) => openUrl(...args) }));

const notifyError = vi.fn();
vi.mock("../state/notificationsStore", () => ({ notificationsStore: { notifyError: (...args: unknown[]) => notifyError(...args) } }));

const { openSecurityDashboard } = await import("./openSecurityDashboard");

afterEach(() => {
  securityDashboardLink.mockReset();
  openUrl.mockReset();
  notifyError.mockReset();
});

test("opens the forwarded port's URL with the fresh one-time token", async () => {
  securityDashboardLink.mockResolvedValueOnce({ port: 8089, path: "/?token=one-time-abc" });
  await openSecurityDashboard();
  expect(openUrl).toHaveBeenCalledWith("http://localhost:8089/?token=one-time-abc");
  expect(notifyError).not.toHaveBeenCalled();
});

test("a failure to mint a link is reported, not thrown into the caller", async () => {
  securityDashboardLink.mockRejectedValueOnce(new Error("The scanner is not running"));
  await openSecurityDashboard();
  expect(openUrl).not.toHaveBeenCalled();
  expect(notifyError).toHaveBeenCalled();
});
