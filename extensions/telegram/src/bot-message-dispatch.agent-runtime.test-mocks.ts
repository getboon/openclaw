// Agent-model resolution mocks for bot-message-dispatch.test-harness.ts,
// split out to keep the harness file under its line budget.
import { vi } from "vitest";

const loadModelCatalogHoisted = vi.hoisted(() => vi.fn(async () => ({})));
const findModelInCatalogHoisted = vi.hoisted(() => vi.fn(() => null));
const modelSupportsVisionHoisted = vi.hoisted(() => vi.fn(() => false));
const resolveAgentDirHoisted = vi.hoisted(() => vi.fn(() => "/tmp/agent"));
const resolveAgentWorkspaceDirHoisted = vi.hoisted(() => vi.fn(() => "/tmp/workspace"));
const resolveDefaultModelForAgentHoisted = vi.hoisted(() =>
  vi.fn(() => ({ provider: "openai", model: "gpt-test" })),
);
const resolveHumanDelayConfigHoisted = vi.hoisted(() => vi.fn());

export const loadModelCatalog = loadModelCatalogHoisted;
export const findModelInCatalog = findModelInCatalogHoisted;
export const modelSupportsVision = modelSupportsVisionHoisted;
export const resolveAgentDir = resolveAgentDirHoisted;
export const resolveDefaultModelForAgent = resolveDefaultModelForAgentHoisted;
export const resolveHumanDelayConfig = resolveHumanDelayConfigHoisted;

vi.mock("./bot-message-dispatch.agent.runtime.js", () => ({
  findModelInCatalog: findModelInCatalogHoisted,
  loadPreparedModelCatalog: loadModelCatalogHoisted,
  modelSupportsVision: modelSupportsVisionHoisted,
  resolveAgentDir: resolveAgentDirHoisted,
  resolveAgentWorkspaceDir: resolveAgentWorkspaceDirHoisted,
  resolveDefaultModelForAgent: resolveDefaultModelForAgentHoisted,
  resolveHumanDelayConfig: resolveHumanDelayConfigHoisted,
}));
