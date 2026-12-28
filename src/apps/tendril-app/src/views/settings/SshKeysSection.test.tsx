import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { SshKeysSection } from "./SshKeysSection";

vi.mock("../../api/bridge", () => ({
  bridge: { listSshKeys: async () => ({ enabled: false, user: "", keys: [] }) },
}));
vi.mock("./fields", () => ({
  SettingsSection: ({ children, hint }: { children: React.ReactNode; hint: string }) => (
    <section>
      <p>{hint}</p>
      {children}
    </section>
  ),
}));

test("without a server that manages keys, it makes one here and gives the line to authorise it", async () => {
  render(<SshKeysSection />);
  fireEvent.change(await screen.findByTestId("ssh-key-name"), { target: { value: "My Laptop" } });
  fireEvent.click(screen.getByTestId("ssh-key-create"));
  const line = await screen.findByTestId("ssh-key-authorise");
  expect(line.textContent).toMatch(/^docker exec -u dev coder bash -c 'umask 077; mkdir -p ~\/\.ssh; echo "ssh-ed25519 \S+ tendril:My-Laptop" >> ~\/\.ssh\/authorized_keys'$/);
  expect(screen.getByTestId("ssh-key-download")).toBeVisible();
});
