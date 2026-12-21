// skill_workshop tests cover proposal creation/revision/listing without
// applying generated skills to the workspace. This file covers tool schema,
// collection review/reconcile, autonomous mode gating, review-completion
// gating, and mutation-budget behavior. Proposal lifecycle (create, revise,
// apply, reject, quarantine) and foreground-repair-receipt tests live in
// skill-workshop-tool.lifecycle.test.ts.
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeWorkspaceSkills } from "../../skills/test-support/e2e-test-helpers.js";
import {
  applySkillProposal,
  listSkillProposalEvents,
  proposeCreateSkill,
} from "../../skills/workshop/service.js";
import { SKILL_AUTHORING_STANDARDS_PROMPT } from "../../skills/workshop/skill-authoring-standards.js";
import { withTldr } from "../../skills/workshop/skill-tldr.test-support.js";
import { readSkillProposalRecord } from "../../skills/workshop/store.js";
import { withSkillCollectionLock } from "../../skills/workshop/target-lock.js";
import type { SkillWorkshopProposalMutationBudget } from "../../skills/workshop/types.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createTrackedTempDirs } from "../../test-utils/tracked-temp-dirs.js";
import { createOpenClawTools } from "../openclaw-tools.js";
import { listCoreToolSections } from "../tool-catalog.js";
import { createSkillWorkshopTool } from "./skill-workshop-tool.js";

const tempDirs = createTrackedTempDirs();
let testState: OpenClawTestState;
let stateDir = "";

async function proposalArtifactPath(
  proposalId: string,
  relativePath: string,
  options: { stateDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const record = await readSkillProposalRecord(proposalId, options.env ? { env: options.env } : {});
  if (!record) {
    throw new Error(`expected stored proposal ${proposalId}`);
  }
  return path.join(
    options.stateDir ?? stateDir,
    "skill-workshop",
    "proposals",
    proposalId,
    path.dirname(record.draftFile),
    relativePath,
  );
}

beforeEach(async () => {
  testState = await createOpenClawTestState({
    layout: "state-only",
    prefix: "openclaw-skill-workshop-state-",
  });
  stateDir = testState.stateDir;
});

afterEach(async () => {
  await testState.cleanup();
  await tempDirs.cleanup();
});

describe("skill_workshop tool", () => {
  it("gives an isolated collection review only read and reconcile", async () => {
    const workspaceDir = await fs.realpath(await tempDirs.make("openclaw-skill-collection-tool-"));
    // Drop targets must be Workshop-owned: seed via an applied create proposal, not a raw write.
    const seeded = await proposeCreateSkill({
      workspaceDir,
      env: testState.env,
      name: "duplicate",
      description: "Duplicate procedure",
      content: withTldr("# duplicate"),
    });
    await applySkillProposal({
      workspaceDir,
      env: testState.env,
      proposalId: seeded.record.id,
      expectedRevisionHash: seeded.revisionHash,
    });
    const collectionReconcile = { approvedSkillNames: new Set(["duplicate"]) };
    const tool = createSkillWorkshopTool({
      workspaceDir,
      env: testState.env,
      collectionReconcile,
    });

    expect(JSON.stringify(tool.parameters)).toContain('"enum":["read","reconcile"]');
    expect(JSON.stringify(tool.parameters)).toContain(
      "Only the skills to change; unlisted skills stay. write requires description and complete SKILL.md content; drop requires a reason. Skills not created by Skill Workshop are read-only.",
    );
    expect(JSON.stringify(tool.parameters)).toContain('"enum":["write","drop"]');
    expect(tool.description).toContain(SKILL_AUTHORING_STANDARDS_PROMPT);
    await tool.execute("read", { action: "read", skill_name: "duplicate" });
    await tool.execute("reconcile", {
      action: "reconcile",
      collection: [{ action: "drop", name: "duplicate", reason: "redundant" }],
    });

    expect(collectionReconcile).toMatchObject({
      result: { kept: [], written: [], dropped: [{ name: "duplicate", reason: "redundant" }] },
    });
    await expect(fs.access(path.join(workspaceDir, "skills", "duplicate"))).rejects.toThrow();

    const foregroundTool = createSkillWorkshopTool({ workspaceDir, env: testState.env });
    const restored = await foregroundTool.execute("restore", { action: "restore_collection" });
    expect(restored.details).toMatchObject({ restored: ["duplicate"], removed: [] });
    await expect(
      fs.readFile(path.join(workspaceDir, "skills", "duplicate", "SKILL.md"), "utf8"),
    ).resolves.toContain("Duplicate procedure");
  });

  it("reserves the one reconciliation before awaiting its commit", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-collection-concurrent-tool-");
    await writeWorkspaceSkills(workspaceDir, [{ name: "procedure", description: "Procedure" }]);
    const collectionReconcile = { approvedSkillNames: new Set(["procedure"]) };
    const tool = createSkillWorkshopTool({
      workspaceDir,
      env: testState.env,
      collectionReconcile,
    });
    await tool.execute("read", { action: "read", skill_name: "procedure" });
    let releaseLock: (() => void) | undefined;
    let markAcquired: (() => void) | undefined;
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve;
    });
    const heldLock = withSkillCollectionLock(
      workspaceDir,
      async () => {
        markAcquired?.();
        await new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
      },
      { env: testState.env },
    );
    await acquired;

    const first = tool.execute("first", {
      action: "reconcile",
      collection: [],
    });
    await expect(
      tool.execute("second", {
        action: "reconcile",
        collection: [{ action: "drop", name: "procedure", reason: "duplicate" }],
      }),
    ).rejects.toThrow("already been reconciled");

    releaseLock?.();
    await heldLock;
    await first;
  });

  it("bounds total collection text returned to the reviewer", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-collection-budget-");
    await writeWorkspaceSkills(workspaceDir, [
      {
        name: "oversized",
        description: "Oversized procedure",
        body: "x".repeat(240_001),
      },
    ]);
    const tool = createSkillWorkshopTool({
      workspaceDir,
      config: { skills: { workshop: { maxSkillBytes: 300_000 } } },
      collectionReconcile: { approvedSkillNames: new Set(["oversized"]) },
    });

    await expect(tool.execute("read", { action: "read", skill_name: "oversized" })).rejects.toThrow(
      "review limit",
    );
  });

  it("keeps reconcile unavailable to ordinary off and propose sessions", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-collection-policy-");
    for (const mode of ["off", "propose"] as const) {
      const tool = createSkillWorkshopTool({
        workspaceDir,
        config: { skills: { workshop: { autonomous: { mode } } } },
      });
      await expect(
        tool.execute("reconcile", { action: "reconcile", collection: [] }),
      ).rejects.toThrow("only an isolated collection review");
    }
  });

  it("describes action selection and pending-proposal discovery in its schema", () => {
    const tool = createSkillWorkshopTool({ workspaceDir: "/tmp/openclaw" });
    const schema = JSON.stringify(tool.parameters);
    const lazyDescription = listCoreToolSections()
      .flatMap((section) => section.tools)
      .find((entry) => entry.id === "skill_workshop")?.description;
    if (!lazyDescription) {
      throw new Error("expected lazy skill_workshop description");
    }

    expect(schema).toContain("create = new skill");
    expect(schema).toContain("patch = targeted");
    expect(schema).toContain("read = existing live skill");
    expect(schema).toContain("update = full-body rewrite");
    expect(schema).toContain("revise = existing pending proposal");
    expect(schema).toContain("evaluate runs plugin evaluators");
    expect(schema).toContain("not filesystem search");
    expect(schema).toContain("when proposal_id is unknown");
    expect(schema).toContain("returns candidates");
    expect(schema).toContain("max 160 bytes");
    expect(schema).toContain("shortens the proposal listing entry");
    expect(schema).toContain("artifact_path");
    expect(schema).toContain("stored proposal record changed");
    expect(schema).toContain("run interrupted-apply recovery first");
    expect(schema).toContain("then use only the stored record");
    expect(schema).not.toContain("action fails if content or support files changed");
    expect(tool.description).toContain(lazyDescription);
    expect(tool.description).toContain(SKILL_AUTHORING_STANDARDS_PROMPT);
  });

  it("evaluates an exact pending draft and exposes the persisted result", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-evaluate-");
    const tool = createSkillWorkshopTool({ workspaceDir, agentId: "main" });
    const created = await tool.execute("call-create", {
      action: "create",
      name: "Evaluated Skill",
      description: "Exercise the explicit evaluation primitive",
      proposal_content: withTldr("# Evaluated Skill"),
    });
    const details = created.details as { id: string; revisionHash: string };

    await expect(
      tool.execute("call-evaluate", {
        action: "evaluate",
        proposal_id: details.id,
        expected_revision_hash: details.revisionHash,
        correlation_id: "optimization-run-1",
      }),
    ).resolves.toMatchObject({
      details: {
        id: details.id,
        revisionHash: details.revisionHash,
        evaluation: {
          trigger: "manual",
          correlationId: "optimization-run-1",
          outcomes: [],
        },
      },
    });
    await expect(
      tool.execute("call-inspect", { action: "inspect", proposal_id: details.id }),
    ).resolves.toMatchObject({
      details: {
        evaluation: {
          correlationId: "optimization-run-1",
        },
      },
    });
    expect(
      listSkillProposalEvents({ workspaceDir, proposalId: details.id }).events.map(
        (event) => event.actor,
      ),
    ).toEqual([
      { type: "agent", id: "main" },
      { type: "agent", id: "main" },
    ]);
  });

  it("documents that proposal_content must be final skill body content, not a plan or change description", () => {
    const tool = createSkillWorkshopTool({ workspaceDir: "/tmp/openclaw" });
    const schema = JSON.stringify(tool.parameters);
    const proposalOnlySchema = JSON.stringify(
      createSkillWorkshopTool({ workspaceDir: "/tmp/openclaw", proposalOnly: true }).parameters,
    );

    expect(schema).toContain("final skill body");
    expect(schema).toContain("not a plan");
    expect(schema).toContain("change description");
    expect(schema).toContain("preserve all existing content");
    expect(proposalOnlySchema).toContain("preserve all existing content");
    expect(schema).toContain("Proposal frontmatter is added automatically");
  });

  it("is exposed in the OpenClaw tool set", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-tool-");
    const tools = createOpenClawTools({
      workspaceDir,
      config: {},
      disablePluginTools: true,
    });
    expect(tools.some((tool) => tool.name === "skill_workshop")).toBe(true);
  });

  it("documents the required TLDR scaffold in the proposal content schema", () => {
    const tool = createSkillWorkshopTool({ workspaceDir: "/tmp/openclaw" });
    const parameters = tool.parameters as {
      properties?: Record<string, { description?: string }>;
    };
    const description = parameters.properties?.proposal_content?.description;

    expect(description).toContain("## TLDR");
    expect(description).toContain("When you run this, the agent will:");
    expect(description).toContain("3-6");
    expect(description).toContain("**Output:**");
  });

  it("stays exposed when autonomous proposal capture is disabled", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-tool-");
    const tools = createOpenClawTools({
      workspaceDir,
      config: {
        skills: {
          workshop: {
            autonomous: {
              mode: "off",
            },
          },
        },
      },
      disablePluginTools: true,
    });
    expect(tools.some((tool) => tool.name === "skill_workshop")).toBe(true);
  });

  it("describes the configured foreground repair outcome", () => {
    const disabled = createSkillWorkshopTool({
      workspaceDir: "/tmp/openclaw",
      config: { skills: { workshop: { autonomous: { mode: "off" } } } },
    });
    const enabled = createSkillWorkshopTool({
      workspaceDir: "/tmp/openclaw",
      config: { skills: { workshop: { autonomous: { mode: "propose" } } } },
    });

    expect(disabled.description).toContain("Foreground repair is disabled.");
    expect(enabled.description).toContain("stays pending for review");
    expect(enabled.description).not.toContain("Experience capture");
  });

  it("keeps proposal state inside an injected state directory", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-isolated-workspace-");
    const isolatedStateDir = await tempDirs.make("openclaw-skill-workshop-isolated-state-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: isolatedStateDir };
    const isolatedTool = createSkillWorkshopTool({ workspaceDir, env, proposalOnly: true });

    const created = await isolatedTool.execute("call-isolated-create", {
      action: "create",
      name: "Isolated Learning",
      description: "Keep review proposals in the requested state directory",
      proposal_content: withTldr("# Isolated Learning\n\nReuse the isolated workflow."),
    });
    const proposalId = (created.details as { id: string }).id;

    await expect(
      fs.access(
        await proposalArtifactPath(proposalId, "PROPOSAL.md", {
          stateDir: isolatedStateDir,
          env,
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      isolatedTool.execute("call-isolated-list", { action: "list" }),
    ).resolves.toMatchObject({ details: { proposals: [{ id: proposalId }] } });
    await expect(
      createSkillWorkshopTool({ workspaceDir, proposalOnly: true }).execute("call-default-list", {
        action: "list",
      }),
    ).resolves.toMatchObject({ details: { proposals: [] } });
  });

  it("pins the default action enum and blocks work after proposal review completion", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-review-completion-");
    let completions = 0;
    const progress: Array<{ proposalIds: string[]; remaining: number }> = [];
    let releaseProgress!: () => void;
    const progressGate = new Promise<void>((resolve) => {
      releaseProgress = resolve;
    });
    let markProgressStarted!: () => void;
    const progressStarted = new Promise<void>((resolve) => {
      markProgressStarted = resolve;
    });
    const proposalMutationBudget: SkillWorkshopProposalMutationBudget = { remaining: 1 };
    const proposalReviewCompletion = {
      completed: false,
      complete: async () => {
        completions += 1;
      },
      recordProgress: async (next: { proposalIds: string[]; remaining: number }) => {
        progress.push(next);
        markProgressStarted();
        await progressGate;
      },
    };
    const tool = createSkillWorkshopTool({
      workspaceDir,
      proposalOnly: true,
      proposalMutationBudget,
      proposalReviewCompletion,
    });

    expect(
      (tool.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum,
    ).toEqual([
      "create",
      "prepare_patch",
      "patch",
      "update",
      "read",
      "revise",
      "list",
      "inspect",
      "evaluate",
      "apply",
      "reject",
      "quarantine",
      "history",
      "restore_collection",
      "complete",
    ]);
    const create = tool.execute("call-create-before-complete", {
      action: "create",
      name: "Checkpointed Learning",
      description: "Reuse a checkpointed workflow",
      proposal_content: withTldr("# Checkpointed Learning\n\nFollow the workflow."),
    });
    await progressStarted;
    const complete = tool.execute("call-complete", { action: "complete" });
    await Promise.resolve();
    expect(completions).toBe(0);
    releaseProgress();
    await create;
    await expect(complete).resolves.toMatchObject({ details: { completed: true } });
    expect(progress).toHaveLength(1);
    expect(progress[0]).toMatchObject({ remaining: 0 });
    expect(progress[0]?.proposalIds).toHaveLength(1);
    await expect(
      tool.execute("call-complete-retry", { action: "complete" }),
    ).resolves.toMatchObject({ details: { completed: true } });
    expect(completions).toBe(1);
    await expect(tool.execute("call-list-after-complete", { action: "list" })).rejects.toThrow(
      "review is already completing or complete",
    );
  });

  it("revises support files without requiring the proposal body again", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-support-revise-");
    const tool = createSkillWorkshopTool({ workspaceDir, agentId: "main" });
    const created = await tool.execute("call-create", {
      action: "create",
      name: "Support Revision",
      description: "Exercise support-file-only revisions",
      proposal_content: withTldr("# Support Revision"),
      support_files: [{ path: "references/input.txt", content: "before\n" }],
    });
    const details = created.details as { id: string; revisionHash: string };

    await expect(
      tool.execute("call-revise", {
        action: "revise",
        proposal_id: details.id,
        expected_revision_hash: details.revisionHash,
        support_files: [{ path: "references/input.txt", content: "after\n" }],
      }),
    ).resolves.toMatchObject({
      details: {
        id: details.id,
        revisionHash: expect.not.stringMatching(details.revisionHash),
        supportFileCount: 1,
      },
    });

    await expect(
      tool.execute("call-revise-stale", {
        action: "revise",
        proposal_id: details.id,
        expected_revision_hash: details.revisionHash,
        support_files: [{ path: "references/input.txt", content: "stale\n" }],
      }),
    ).rejects.toThrow("proposal revision changed");
  });

  it("honors a larger internal review mutation budget", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-history-review-");
    const proposalMutationBudget: SkillWorkshopProposalMutationBudget = { remaining: 3 };
    const tool = createSkillWorkshopTool({
      workspaceDir,
      proposalOnly: true,
      proposalMutationBudget,
    });

    for (const index of [1, 2, 3]) {
      await tool.execute(`call-create-${index}`, {
        action: "create",
        name: `Review Learning ${index}`,
        description: `Reusable workflow ${index}`,
        proposal_content: withTldr(`# Review Learning ${index}\n\nFollow workflow ${index}.`),
      });
    }
    expect(proposalMutationBudget.completed).toBe(3);
    await expect(
      tool.execute("call-create-4", {
        action: "create",
        name: "Review Learning 4",
        description: "Must stay bounded",
        proposal_content: withTldr("# Review Learning 4"),
      }),
    ).rejects.toThrow("reached its proposal mutation limit");
  });

  it("counts repeated revisions as one distinct proposal idea", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-distinct-review-");
    const proposalMutationBudget: SkillWorkshopProposalMutationBudget = { remaining: 3 };
    const tool = createSkillWorkshopTool({
      workspaceDir,
      proposalOnly: true,
      proposalMutationBudget,
    });
    const created = await tool.execute("call-create", {
      action: "create",
      name: "One Review Learning",
      description: "One reusable workflow",
      proposal_content: withTldr("# One Review Learning\n\nFirst draft."),
    });
    const proposalId = (created.details as { id: string }).id;
    for (const version of [2, 3]) {
      await tool.execute(`call-revise-${version}`, {
        action: "revise",
        proposal_id: proposalId,
        proposal_content: withTldr(`# One Review Learning\n\nDraft ${version}.`),
      });
    }

    expect(proposalMutationBudget.completed).toBe(1);
    expect(proposalMutationBudget.successfulMutations).toBe(3);
  });

  it("is not exposed from sandboxed OpenClaw tool sets", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-tool-");
    const tools = createOpenClawTools({
      workspaceDir,
      config: {},
      disablePluginTools: true,
      sandboxed: true,
    });

    expect(tools.some((tool) => tool.name === "skill_workshop")).toBe(false);
  });
});
