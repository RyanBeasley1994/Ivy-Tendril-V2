import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

const mock = vi.hoisted(() => ({
  connect: vi.fn(async () => {}),
  restart: vi.fn(async () => ({})),
}));
vi.mock("../../api/remoteApi", () => ({
  remoteApi: {
    getConnection: async () => ({ active: true, url: "https://forge.example", authenticated: false }),
    connect: mock.connect,
  },
}));
vi.mock("../../api/bridge", () => ({ bridge: { restartService: mock.restart } }));

import { ConnectServerDialog } from "./ConnectServerDialog";

test("walks from the choice to signing in to a server", async () => {
  render(<ConnectServerDialog isOpen onClose={() => {}} />);
  // The saved server that is not answering is named, so the operator knows what it was set to.
  expect(await screen.findByTestId("connect-current")).toHaveTextContent("https://forge.example");
  fireEvent.click(screen.getByTestId("connect-choose-server"));
  expect(screen.getByText("./scripts/tendril.sh password")).toBeVisible();
  fireEvent.change(screen.getByTestId("connect-url"), { target: { value: " http://coder:5010 " } });
  fireEvent.change(screen.getByTestId("connect-password"), { target: { value: "secret" } });
  fireEvent.click(screen.getByTestId("connect-submit"));
  await waitFor(() => expect(mock.connect).toHaveBeenCalledWith("http://coder:5010", "", "secret"));
  expect(await screen.findByTestId("connect-done")).toBeVisible();
});

test("can start the local server instead", async () => {
  render(<ConnectServerDialog isOpen onClose={() => {}} />);
  fireEvent.click(await screen.findByTestId("connect-choose-local"));
  fireEvent.click(screen.getByTestId("connect-start-local"));
  await waitFor(() => expect(mock.restart).toHaveBeenCalled());
});
