import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { GitRepos } from "./GitRepos";
import { useRepoWorkspace } from "./useRepoWorkspace";

const api = vi.hoisted(() => ({
  gitRepos: vi.fn(),
  gitPrs: vi.fn(async () => ({})),
  gitRepo: vi.fn(),
  gitGraph: vi.fn(async () => ({ rows: [] })),
}));
vi.mock("../../api/bridge", () => ({ bridge: api }));
vi.mock("../projects/ProjectPalette", () => ({ fuzzyScore: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("a 16.6s repository scan completes without a second scan and picks up pending cards", async () => {
  const card = { id: "demo", name: "slow checkout", project: "demo", summary: null, pending: true };
  api.gitRepos
    .mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve([card]), 16600)),
    )
    .mockResolvedValueOnce([{ ...card, pending: false, error: "no checkout" }]);
  render(<GitRepos onOpenRepo={vi.fn()} />);
  await act(() => vi.advanceTimersByTimeAsync(16600));
  expect(api.gitRepos).toHaveBeenCalledTimes(1);
  screen.getByText("Scanning…");
  expect(screen.getByRole("button", { name: "Refresh" }).hasAttribute("disabled")).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(2600));
  screen.getByText("no checkout");
  expect(screen.queryByText("Scanning…")).toBeNull();
});

test("workspace polling allows slow history reads to finish", async () => {
  api.gitRepo.mockImplementation(
    () => new Promise((resolve) => setTimeout(() => resolve({ id: "demo" }), 16600)),
  );
  const { result } = renderHook(() => useRepoWorkspace("demo"));
  await act(() => vi.advanceTimersByTimeAsync(16600));
  expect(api.gitRepo).toHaveBeenCalledTimes(1);
  expect(result.current.detail).toEqual({ id: "demo" });
  expect(result.current.graph?.rows).toEqual([]);
});
