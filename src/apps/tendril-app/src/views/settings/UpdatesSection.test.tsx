import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { bridge } from "../../api/bridge";
import { UpdatesSection } from "./UpdatesSection";

test("only a capable server offers publishing and confirmation pins the revision", async () => {
  const revision = "a".repeat(40);
  const releases = vi
    .spyOn(bridge, "releases")
    .mockResolvedValueOnce(null)
    .mockResolvedValue({
      installed: "12",
      update: "Up to date",
      channel: "nightly",
      provider: {
        revision,
        branch: "development",
        targets: ["server-linux-x64"],
        busy: false,
        history: [],
      },
    });
  render(<UpdatesSection />);
  await screen.findByText(/no update supervisor/);
  expect(screen.queryByText("Build & release")).toBeNull();
  fireEvent.click(screen.getByText("Refresh"));
  fireEvent.click(await screen.findByText("Build & release"));
  expect(releases.mock.calls.filter(([arg]) => arg)).toHaveLength(0);
  fireEvent.click(screen.getByText("Confirm release"));
  await waitFor(() => expect(releases).toHaveBeenCalledWith({ revision, publish: true }));
  releases.mockRestore();
});
