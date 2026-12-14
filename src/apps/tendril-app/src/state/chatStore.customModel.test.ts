import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/bridge", () => ({ bridge: { getConfig: vi.fn(async () => ({})) } }));
vi.mock("../api/agentsApi", () => ({ agentsApi: { listAgents: vi.fn() } }));

import { agentsApi } from "../api/agentsApi";
import type { AgentOption } from "../types/agents";
import { ChatStore } from "./chatStore";

const efforts = (...ids: string[]) => ids.map((id) => ({ id, displayName: id }));
const codex = (...models: string[]): AgentOption => ({
  id: "codex",
  label: "Codex",
  icon: "OpenAI",
  defaultModel: models[0],
  supportsEffort: true,
  efforts: efforts("default", "low", "high"),
  models: models.map((id) => ({
    id,
    displayName: id,
    efforts: id === "gpt-6.3-astra" ? efforts("default", "low", "ultra") : efforts("default", "low"),
  })),
});

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => void saved.set(k, v),
  removeItem: (k: string) => void saved.delete(k),
});

describe("a model picked by hand", () => {
  beforeEach(() => {
    saved.clear();
    vi.mocked(agentsApi.listAgents).mockResolvedValue([codex("gpt-6.3-astra", "gpt-6.2-sol")]);
  });

  const open = async () => {
    const store = new ChatStore();
    await store.loadAgents();
    await store.loadProfileConfig();
    return store;
  };

  it("replaces the profile, keeps the model's own effort, and survives a reload", async () => {
    const store = await open();
    expect(store.getState().selectedProfile).toBe("balanced");

    store.setModelForAgent("codex", "gpt-6.3-astra");
    store.setEffortForAgent("codex", "ultra");
    await store.loadProfileConfig();

    for (const s of [store, await open()]) {
      expect(s.profileFor("codex")).toBe("custom");
      expect(s.getState()).toMatchObject({ selectedModelId: "gpt-6.3-astra", selectedEffort: "ultra" });
    }
  });

  it("drops an effort the next model does not take, and gives way to a profile", async () => {
    const store = await open();
    store.setModelForAgent("codex", "gpt-6.3-astra");
    store.setEffortForAgent("codex", "ultra");
    store.setModelForAgent("codex", "gpt-6.2-sol");
    expect(store.getState()).toMatchObject({ selectedModelId: "gpt-6.2-sol", selectedEffort: "default" });

    store.setProfileForAgent("codex", "deep");
    expect(store.profileFor("codex")).toBe("deep");
    expect(store.getState().selectedModelId).toBe("gpt-5.6-sol");
  });

  it("ignores a model remembered from before profiles", async () => {
    saved.set("tendril:chat:agent_preferences", JSON.stringify({ codex: { modelId: "gpt-6.2-sol" } }));
    expect((await open()).profileFor("codex")).toBe("balanced");
  });

  it("offers newly listed models without touching the selection", async () => {
    const store = await open();
    store.setModelForAgent("codex", "gpt-6.2-sol");
    vi.mocked(agentsApi.listAgents).mockResolvedValue([codex("gpt-7", "gpt-6.2-sol")]);
    await store.refreshAgents();
    expect(store.getState().agents[0].models[0].id).toBe("gpt-7");
    expect(store.getState().selectedModelId).toBe("gpt-6.2-sol");
  });
});
