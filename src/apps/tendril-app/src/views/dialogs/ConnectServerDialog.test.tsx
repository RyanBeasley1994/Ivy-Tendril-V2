import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

const mock = vi.hoisted(() => ({
  connectSsh: vi.fn(async () => {}),
  saveKey: vi.fn(async (name: string) => `/Users/me/.ssh/forge_${name}`),
  restart: vi.fn(async () => ({})),
}));
vi.mock("../../api/remoteApi", () => ({
  remoteApi: {
    getConnection: async () => ({ active: true, url: "ssh://dev@old-host", authenticated: false, error: "The server did not answer" }),
    connectSsh: mock.connectSsh,
    saveKey: mock.saveKey,
  },
}));
vi.mock("../../api/bridge", () => ({ bridge: { restartService: mock.restart } }));

import { ConnectServerDialog } from "./ConnectServerDialog";

test("names the saved server that is not answering, then connects with a key made in the app", async () => {
  render(<ConnectServerDialog isOpen onClose={() => {}} />);
  expect(await screen.findByTestId("connect-current")).toHaveTextContent("ssh://dev@old-host");
  fireEvent.click(screen.getByTestId("connect-choose-server"));

  // There is no address-and-password sign-in any more: only the SSH form.
  expect(screen.queryByText(/password/i, { selector: "label" })).toBeNull();
  fireEvent.change(screen.getByTestId("ssh-host"), { target: { value: "coder" } });
  fireEvent.change(screen.getByTestId("ssh-key-name-input"), { target: { value: "MacBook" } });
  fireEvent.click(screen.getByTestId("ssh-generate"));

  // The key is saved on this Mac and the one line to authorise it on the server is shown.
  const line = await screen.findByTestId("ssh-authorise");
  expect(mock.saveKey).toHaveBeenCalledWith("MacBook", expect.stringContaining("OPENSSH PRIVATE KEY"));
  expect(line.textContent).toMatch(/ssh-ed25519 \S+ forge:MacBook/);

  fireEvent.click(screen.getByTestId("ssh-connect"));
  await waitFor(() =>
    expect(mock.connectSsh).toHaveBeenCalledWith({ host: "coder", user: "dev", port: 22, keyPath: "/Users/me/.ssh/forge_MacBook", cloudflare: false }),
  );
  expect(await screen.findByTestId("connect-done")).toBeVisible();
});

test("an existing key file can be used, and a server error is shown", async () => {
  mock.connectSsh.mockRejectedValueOnce({ message: "The server did not accept this key." });
  render(<ConnectServerDialog isOpen onClose={() => {}} />);
  fireEvent.click(await screen.findByTestId("connect-choose-server"));
  fireEvent.click(screen.getByTestId("ssh-existing"));
  fireEvent.change(screen.getByTestId("ssh-host"), { target: { value: "code.example.dev" } });
  fireEvent.click(screen.getByTestId("ssh-cloudflare"));
  fireEvent.click(screen.getByTestId("ssh-connect"));
  await waitFor(() =>
    expect(mock.connectSsh).toHaveBeenLastCalledWith({ host: "code.example.dev", user: "dev", port: 22, keyPath: "~/.ssh/id_ed25519", cloudflare: true }),
  );
  expect(await screen.findByTestId("ssh-connect-error")).toHaveTextContent("did not accept this key");
});

test("can start the local server instead", async () => {
  render(<ConnectServerDialog isOpen onClose={() => {}} />);
  fireEvent.click(await screen.findByTestId("connect-choose-local"));
  fireEvent.click(screen.getByTestId("connect-start-local"));
  await waitFor(() => expect(mock.restart).toHaveBeenCalled());
});
