import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import type { PeerStatus } from "../../types/projectAssets";
import { Collaborators, OthersStrip, PresenceChip } from "./Collaborators";

const peerSend = vi.fn().mockResolvedValue({});
const peerInvite = vi.fn().mockResolvedValue({ link: "tendril-peer:v1:abc", expiresAt: "2099-01-01T00:00:00Z" });
const peerRead = vi.fn().mockResolvedValue(undefined);
const peerUnlink = vi.fn().mockResolvedValue(undefined);

vi.mock("../../api/bridge", () => ({
  bridge: {
    peerSend: (...a: unknown[]) => peerSend(...a),
    peerInvite: (...a: unknown[]) => peerInvite(...a),
    peerRead: (...a: unknown[]) => peerRead(...a),
    peerUnlink: (...a: unknown[]) => peerUnlink(...a),
    peerAccept: vi.fn(),
  },
}));

const status: PeerStatus = {
  mine: { name: "Ryan", project: "Shop", missions: [{ id: "1", title: "Add SSO", state: "Running", passed: 1, total: 4, step: "Wire the callback", files: ["src/auth.rs"] }], tasks: [] },
  peers: [{
    peer: { id: "p1", project: "Shop", name: "Sam", myName: "Ryan", url: "https://sam.example.com", pairedAt: "2026-12-20T10:00:00Z", lastSeen: null },
    online: true,
    overlaps: [{ path: "src/auth.rs", mine: ["Add SSO"], theirs: ["Fix login"] }],
    unread: 1,
    feed: { name: "Sam", project: "Shop", missions: [{ id: "9", title: "Old cleanup", state: "Completed", passed: 3, total: 3, files: [] }], tasks: [{ id: "t", title: "Fix login", files: ["src/auth.rs", "src/ui.rs"] }] },
  }],
  messages: [
    { id: "m1", peerId: "p1", at: new Date().toISOString(), fromMe: false, author: "Sam", kind: "message", text: "I'm in the login code", delivered: true, read: false },
    { id: "m2", peerId: "p1", at: new Date().toISOString(), fromMe: true, author: "Ryan", kind: "event", text: "Mission \"Add SSO\" is now Running", delivered: true, read: true },
  ],
};

beforeEach(() => vi.clearAllMocks());

test("shows their lane only and no finished missions, warns about the shared file, and marks the thread read", async () => {
  const reload = vi.fn().mockResolvedValue(undefined);
  render(<Collaborators project="Shop" status={status} reload={reload} />);
  screen.getByText("Fix login");
  expect(screen.queryByText("Add SSO")).toBeNull();
  expect(screen.queryByText("Old cleanup")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("src/auth.rs");
  screen.getByText("I'm in the login code");
  await waitFor(() => expect(peerRead).toHaveBeenCalledWith("Shop", "p1"));
});

test("the overview strip lists what they have running and hides when quiet", () => {
  const onOpen = vi.fn();
  const { rerender } = render(<OthersStrip status={status} onOpen={onOpen} />);
  expect(screen.getByTestId("others-strip").textContent).toContain("Fix login");
  expect(screen.getByTestId("others-strip").textContent).not.toContain("Old cleanup");
  fireEvent.click(screen.getByTestId("others-strip"));
  expect(onOpen).toHaveBeenCalled();
  rerender(<OthersStrip status={{ ...status, peers: [{ ...status.peers[0], feed: { ...status.peers[0].feed!, tasks: [] } }] }} onOpen={onOpen} />);
  expect(screen.queryByTestId("others-strip")).toBeNull();
});

test("sends a message with Enter", async () => {
  render(<Collaborators project="Shop" status={status} reload={vi.fn().mockResolvedValue(undefined)} />);
  const box = screen.getByLabelText("Message Sam");
  fireEvent.change(box, { target: { value: "taking checkout" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(peerSend).toHaveBeenCalledWith("Shop", "p1", "taking checkout"));
});

test("unlinking asks first", () => {
  render(<Collaborators project="Shop" status={status} reload={vi.fn().mockResolvedValue(undefined)} />);
  fireEvent.click(screen.getByText("Unlink"));
  expect(peerUnlink).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByText("Unlink")[0]);
  expect(peerUnlink).toHaveBeenCalledWith("Shop", "p1");
});

test("creating a share link needs the public address and shows the link", async () => {
  render(<Collaborators project="Shop" status={{ ...status, peers: [], messages: [] }} reload={vi.fn()} />);
  fireEvent.click(screen.getByText("Share this project"));
  const make = screen.getByText("Create share link").closest("button")!;
  expect(make.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Your public address"), { target: { value: "https://me.example.com" } });
  fireEvent.click(make);
  await waitFor(() => screen.getByTestId("peer-link"));
  expect(peerInvite).toHaveBeenCalledWith("Shop", { url: "https://me.example.com", name: "" });
});

test("the header chip counts unread messages and flags overlaps, and hides with nobody linked", () => {
  const { container, rerender } = render(<PresenceChip status={status} onOpen={() => undefined} />);
  expect(container.textContent).toContain("Sam");
  expect(container.textContent).toContain("1");
  rerender(<PresenceChip status={{ ...status, peers: [] }} onOpen={() => undefined} />);
  expect(container.textContent).toBe("");
});
