// Covers skill_workshop proposal lifecycle: create/revise/inspect/list,
// apply/reject/quarantine through the workshop service, foreground-repair
// receipt enforcement, cross-workspace proposal scoping, and damaged-draft
// disposal. Tool schema, collection review/reconcile, and mutation-budget
// tests live in skill-workshop-tool.test.ts.
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { consumeRunSkillUsage, recordRunSkillUsage } from "../../skills/runtime/run-usage.js";
import { listSkillProposalEvents } from "../../skills/workshop/service.js";
import { withTldr } from "../../skills/workshop/skill-tldr.test-support.js";
import { readSkillProposalRecord } from "../../skills/workshop/store.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createTrackedTempDirs } from "../../test-utils/tracked-temp-dirs.js";
import { createSkillWorkshopTool } from "./skill-workshop-tool.js";

const tempDirs = createTrackedTempDirs();

describe("skill_workshop tool", () => {
  let testState: OpenClawTestState;
  let stateDir = "";

  async function proposalArtifactPath(
    proposalId: string,
    relativePath: string,
    options: { stateDir?: string; env?: NodeJS.ProcessEnv } = {},
  ): Promise<string> {
    const record = await readSkillProposalRecord(
      proposalId,
      options.env ? { env: options.env } : {},
    );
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

  it("creates pending skill proposals without applying them", async () => {
    // Creation writes reviewable proposal artifacts under state, not live skill
    // files in the workspace.
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-tool-");
    const tool = createSkillWorkshopTool({
      workspaceDir,
      config: {},
      agentId: "main",
      origin: {
        agentId: "main",
        sessionKey: "agent:main:dashboard:workshop-test",
        runId: "run-workshop-test",
      },
    });

    const result = await tool.execute("call-1", {
      action: "create",
      name: "Weather Planner",
      description: "Plan around current weather",
      proposal_content: withTldr(
        "# Weather Planner\n\nCheck weather before outdoor recommendations.",
      ),
      support_files: [
        {
          path: "references/weather.md",
          content: "Use weather API details.\n",
        },
      ],
      goal: "Reuse weather planning steps",
    });

    expect(result.details).toMatchObject({
      status: "pending",
      kind: "create",
      skillKey: "weather-planner",
      proposalFile: "PROPOSAL.md",
      scanState: "clean",
      supportFileCount: 1,
    });
    expect((result.content[0] as { text: string }).text).toBe(
      `Created skill proposal ${(result.details as { id: string }).id} (pending) for weather-planner.`,
    );
    await expect(
      fs.readFile(
        await proposalArtifactPath((result.details as { id: string }).id, "PROPOSAL.md"),
        "utf8",
      ),
    ).resolves.toContain("status: proposal");
    await expect(
      fs
        .readFile(await proposalArtifactPath((result.details as { id: string }).id, "PROPOSAL.md"))
        .then((buffer) => buffer.at(-1)),
    ).resolves.toBe(0x0a);
    await expect(
      readSkillProposalRecord((result.details as { id: string }).id),
    ).resolves.toMatchObject({
      origin: {
        agentId: "main",
        sessionKey: "agent:main:dashboard:workshop-test",
        runId: "run-workshop-test",
      },
    });
    await expect(
      fs.readFile(
        await proposalArtifactPath((result.details as { id: string }).id, "references/weather.md"),
        "utf8",
      ),
    ).resolves.toContain("Use weather API details.");
    await expect(
      fs.access(path.join(workspaceDir, "skills", "weather-planner", "SKILL.md")),
    ).rejects.toThrow();

    const reviewerOrigin = {
      agentId: "main",
      sessionKey: "agent:main:skill-workshop-review:review-test",
      runId: "run-review-test",
    };
    const reviewerTool = createSkillWorkshopTool({
      workspaceDir,
      config: {},
      agentId: "main",
      origin: reviewerOrigin,
      proposalOnly: true,
    });
    const revised = await reviewerTool.execute("call-2", {
      action: "revise",
      proposal_id: (result.details as { id: string }).id,
      proposal_content: withTldr("# Weather Planner\n\nCheck weather, alerts, and timing."),
      support_files: [
        {
          path: "references/weather.md",
          content: "Use weather API details and current alerts.\n",
        },
      ],
      evidence: "User asked for more precise planning.",
    });

    expect(revised.details).toMatchObject({
      id: (result.details as { id: string }).id,
      status: "pending",
      kind: "create",
      skillKey: "weather-planner",
      supportFileCount: 1,
    });
    expect((revised.content[0] as { text: string }).text).toBe(
      `Revised skill proposal ${(result.details as { id: string }).id} (pending) for weather-planner.`,
    );
    await expect(
      fs.readFile(
        await proposalArtifactPath((result.details as { id: string }).id, "PROPOSAL.md"),
        "utf8",
      ),
    ).resolves.toContain('version: "v2"');
    await expect(
      readSkillProposalRecord((result.details as { id: string }).id),
    ).resolves.toMatchObject({ origin: reviewerOrigin });

    const listed = await tool.execute("call-3", {
      action: "list",
      status: "pending",
      query: "weather",
    });

    expect((listed.content[0] as { text: string }).text).toContain("weather-planner");
    expect(
      (listed.details as { proposals: Array<{ id: string; skillKey: string }> }).proposals,
    ).toEqual([
      expect.objectContaining({
        id: (result.details as { id: string }).id,
        skillKey: "weather-planner",
      }),
    ]);
    const punctuationOnly = await tool.execute("call-3b", {
      action: "list",
      status: "pending",
      query: "!!!",
    });
    expect((punctuationOnly.content[0] as { text: string }).text).toBe(
      "No skill proposals matched.",
    );
    expect((punctuationOnly.details as { proposals: unknown[] }).proposals).toEqual([]);

    const inspected = await tool.execute("call-4", {
      action: "inspect",
      name: "weather-planner",
    });

    expect((inspected.content[0] as { text: string }).text).toContain(
      "Proposal: " + (result.details as { id: string }).id,
    );
    expect((inspected.content[0] as { text: string }).text).toContain(
      "Check weather, alerts, and timing.",
    );
    expect((inspected.content[0] as { text: string }).text).toContain("- references/weather.md");
    expect((inspected.content[0] as { text: string }).text).not.toContain(
      "Use weather API details and current alerts.",
    );
    expect(inspected.details).not.toHaveProperty("proposalContent");
    expect(inspected.details).not.toHaveProperty("supportFiles");
    expect(inspected.details).toMatchObject({
      inspect: {
        artifactPath: "PROPOSAL.md",
        availableArtifacts: [
          expect.objectContaining({ path: "PROPOSAL.md" }),
          expect.objectContaining({ path: "references/weather.md" }),
        ],
        contentIncluded: true,
      },
    });

    const inspectedSupport = await tool.execute("call-4-support", {
      action: "inspect",
      proposal_id: (result.details as { id: string }).id,
      artifact_path: "references/weather.md",
    });
    expect((inspectedSupport.content[0] as { text: string }).text).toContain(
      "--- references/weather.md ---\nUse weather API details and current alerts.",
    );

    const revisedByName = await reviewerTool.execute("call-5", {
      action: "revise",
      name: "weather-planner",
      proposal_content: withTldr(
        "# Weather Planner\n\nCheck weather, alerts, timing, and location.",
      ),
    });

    expect(revisedByName.details).toMatchObject({
      id: (result.details as { id: string }).id,
      proposedVersion: "v3",
      scanState: "clean",
    });
    expect((revisedByName.content[0] as { text: string }).text).toBe(
      `Revised skill proposal ${(result.details as { id: string }).id} (pending) for weather-planner.`,
    );
  });

  it("rejects whitespace-only proposal content while preserving raw valid markdown", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-tool-");
    const tool = createSkillWorkshopTool({
      workspaceDir,
      config: {},
      agentId: "main",
    });

    await expect(
      tool.execute("call-blank", {
        action: "create",
        name: "Blank Proposal",
        description: "Rejected blank content",
        proposal_content: " \n\t\n ",
      }),
    ).rejects.toThrow("proposal_content required");

    const result = await tool.execute("call-valid", {
      action: "create",
      name: "Raw Markdown",
      description: "Valid content keeps trailing newline",
      proposal_content:
        "# Raw Markdown\n\n" +
        "## TLDR\n\n" +
        "Keeps raw markdown content intact.\n\n" +
        "When you run this, the agent will:\n\n" +
        "- Accept raw markdown content.\n" +
        "- Preserve the trailing newline.\n" +
        "- Write it verbatim.\n\n" +
        "**Output:** The proposal content, unchanged.\n\n" +
        "## Body\n\n" +
        "Keep this terminal newline.\n",
    });

    await expect(
      fs
        .readFile(await proposalArtifactPath((result.details as { id: string }).id, "PROPOSAL.md"))
        .then((buffer) => buffer.at(-1)),
    ).resolves.toBe(0x0a);
  });

  it("applies, rejects, and quarantines proposals through the workshop service", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-tool-");
    const tool = createSkillWorkshopTool({ workspaceDir, config: {}, agentId: "main" });

    const created = await tool.execute("call-1", {
      action: "create",
      name: "Weather Planner",
      description: "Plan around current weather",
      proposal_content: withTldr(
        "# Weather Planner\n\nCheck weather before outdoor recommendations.",
      ),
      support_files: [
        {
          path: "references/weather.md",
          content: "Use weather API details.\n",
        },
      ],
    });
    const createdId = (created.details as { id: string }).id;

    const applied = await tool.execute("call-2", {
      action: "apply",
      proposal_id: createdId,
      reason: "user approved the proposal",
    });

    expect((applied.content[0] as { text: string }).text).toContain(
      `Applied skill proposal ${createdId}.`,
    );
    expect(applied.details).toMatchObject({
      id: createdId,
      status: "applied",
      kind: "create",
      skillKey: "weather-planner",
      scanState: "clean",
    });
    await expect(
      fs.readFile(path.join(workspaceDir, "skills", "weather-planner", "SKILL.md"), "utf8"),
    ).resolves.toContain("Check weather before outdoor recommendations.");
    await expect(
      fs.readFile(path.join(workspaceDir, "skills", "weather-planner", "SKILL.md"), "utf8"),
    ).resolves.not.toContain("status: proposal");
    await expect(
      fs.readFile(
        path.join(workspaceDir, "skills", "weather-planner", "references", "weather.md"),
        "utf8",
      ),
    ).resolves.toContain("Use weather API details.");

    const update = await tool.execute("call-update", {
      action: "update",
      skill_name: "weather-planner",
      description: "Refresh weather planning steps",
      proposal_content: withTldr("# Weather Planner\n\nCheck weather, alerts, and timing."),
    });

    expect((update.content[0] as { text: string }).text).toBe(
      `Created skill update proposal ${(update.details as { id: string }).id} (pending) for weather-planner.`,
    );
    expect(update.details).toMatchObject({
      status: "pending",
      kind: "update",
      skillKey: "weather-planner",
    });

    const revisedUpdate = await tool.execute("call-revise-update", {
      action: "revise",
      proposal_id: (update.details as { id: string }).id,
      proposal_content: withTldr(
        "# Weather Planner\n\n## Steps\n\nCheck weather before outdoor recommendations.\nCheck alerts, timing, and location.\n\n## Tips\n\nPack layers.",
      ),
    });
    expect(revisedUpdate.details).toMatchObject({ kind: "update", proposedVersion: "v2" });
    await tool.execute("call-apply-update", {
      action: "apply",
      proposal_id: (revisedUpdate.details as { id: string }).id,
    });
    const revisedSkill = await fs.readFile(
      path.join(workspaceDir, "skills", "weather-planner", "SKILL.md"),
      "utf8",
    );
    expect(revisedSkill).toContain("Check weather before outdoor recommendations.");
    expect(revisedSkill).toContain("Check alerts, timing, and location.");
    expect(revisedSkill).toContain("## Tips\n\nPack layers.");

    const rejected = await tool.execute("call-3", {
      action: "create",
      name: "Rejected Skill",
      description: "Rejected proposal",
      proposal_content: withTldr("# Rejected Skill\n\nDo not apply this."),
    });
    const rejectedId = (rejected.details as { id: string }).id;
    const rejectResult = await tool.execute("call-4", {
      action: "reject",
      proposal_id: rejectedId,
      reason: "not needed",
    });

    expect((rejectResult.content[0] as { text: string }).text).toContain(
      `Rejected skill proposal ${rejectedId}.`,
    );
    expect(rejectResult.details).toMatchObject({
      id: rejectedId,
      status: "rejected",
      kind: "create",
      skillKey: "rejected-skill",
    });
    await expect(
      fs.access(path.join(workspaceDir, "skills", "rejected-skill", "SKILL.md")),
    ).rejects.toThrow();

    const quarantined = await tool.execute("call-5", {
      action: "create",
      name: "Quarantined Skill",
      description: "Quarantined proposal",
      proposal_content: withTldr("# Quarantined Skill\n\nDo not apply this."),
    });
    const quarantinedId = (quarantined.details as { id: string }).id;
    const quarantineResult = await tool.execute("call-6", {
      action: "quarantine",
      proposal_id: quarantinedId,
      reason: "unsafe for now",
    });

    expect((quarantineResult.content[0] as { text: string }).text).toContain(
      `Quarantined skill proposal ${quarantinedId}.`,
    );
    expect(quarantineResult.details).toMatchObject({
      id: quarantinedId,
      status: "quarantined",
      kind: "create",
      skillKey: "quarantined-skill",
      scanState: "quarantined",
    });
    await expect(
      fs.access(path.join(workspaceDir, "skills", "quarantined-skill", "SKILL.md")),
    ).rejects.toThrow();
  });

  it.each(["off", "propose", "auto"] as const)(
    "enforces foreground repair receipts in autonomous mode %s",
    async (mode) => {
      const workspaceDir = await tempDirs.make(`openclaw-skill-workshop-repair-${mode}-`);
      const runId = `repair-${mode}`;
      const skillName = `weather-planner-${mode}`;
      const tool = createSkillWorkshopTool({
        workspaceDir,
        config: { skills: { workshop: { autonomous: { mode } } } },
        agentId: "main",
        origin: { agentId: "main", runId },
      });
      const created = await tool.execute("repair-create", {
        action: "create",
        name: skillName,
        description: "Plan around current weather",
        proposal_content: withTldr(
          "# Weather Planner\n\nCheck weather before outdoor recommendations.",
        ),
      });
      await tool.execute("repair-create-apply", {
        action: "apply",
        proposal_id: (created.details as { id: string }).id,
      });

      await tool.execute("repair-read", { action: "read", skill_name: skillName });

      const patchArgs = {
        action: "patch",
        skill_name: skillName,
        old_string: "Check weather before outdoor recommendations.",
        new_string: "Check weather and alerts before outdoor recommendations.",
      };
      if (mode === "off") {
        await expect(tool.execute("repair-disabled", patchArgs)).rejects.toThrow(
          "disabled by autonomous mode off",
        );
        return;
      }

      await expect(tool.execute("repair-unused", patchArgs)).rejects.toThrow(
        "was not used in this run",
      );
      recordRunSkillUsage({
        runId,
        name: skillName,
        source: "workspace",
        activation: "read",
        skillFile: path.join(workspaceDir, "skills", skillName, "SKILL.md"),
      });
      const patch = await tool.execute("repair-patch", patchArgs);
      expect(patch.details).toMatchObject({
        status: mode === "auto" ? "applied" : "pending",
        kind: "update",
      });

      const skillFile = path.join(workspaceDir, "skills", skillName, "SKILL.md");
      if (mode === "propose") {
        await expect(fs.readFile(skillFile, "utf8")).resolves.toContain(
          "Check weather before outdoor recommendations.",
        );
        await expect(
          tool.execute("repair-apply", {
            action: "apply",
            proposal_id: (patch.details as { id: string }).id,
          }),
        ).resolves.toMatchObject({ details: { status: "applied" } });
        await expect(fs.readFile(skillFile, "utf8")).resolves.toContain(
          "Check weather and alerts before outdoor recommendations.",
        );
      } else {
        await expect(fs.readFile(skillFile, "utf8")).resolves.toContain(
          "Check weather and alerts before outdoor recommendations.",
        );
      }
      consumeRunSkillUsage(runId);
    },
  );

  it("matches an aliased used-skill receipt by canonical file", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-repair-alias-");
    const runId = "repair-alias";
    const skillName = "canonical-skill-key";
    const skillFile = path.join(workspaceDir, "skills", skillName, "SKILL.md");
    const tool = createSkillWorkshopTool({
      workspaceDir,
      config: { skills: { workshop: { autonomous: { mode: "auto" } } } },
      agentId: "main",
      origin: { agentId: "main", runId },
    });
    const created = await tool.execute("alias-create", {
      action: "create",
      name: skillName,
      description: "Exercise canonical receipt identity",
      proposal_content: withTldr("# Aliased Skill\n\nUse OLD_TOKEN."),
    });
    await tool.execute("alias-create-apply", {
      action: "apply",
      proposal_id: (created.details as { id: string }).id,
    });
    await tool.execute("alias-read", { action: "read", skill_name: skillName });
    recordRunSkillUsage({
      runId,
      name: "frontmatter-skill-name",
      source: "workspace",
      activation: "read",
      skillFile,
    });

    await expect(
      tool.execute("alias-patch", {
        action: "patch",
        skill_name: skillName,
        old_string: "Use OLD_TOKEN.",
        new_string: "Use NEW_TOKEN.",
      }),
    ).resolves.toMatchObject({ details: { status: "applied" } });
    await expect(fs.readFile(skillFile, "utf8")).resolves.toContain("Use NEW_TOKEN.");
    consumeRunSkillUsage(runId);
  });

  it("keeps proposal discovery scoped to the tool agent across workspace changes", async () => {
    const firstWorkspaceDir = await tempDirs.make("openclaw-skill-workshop-tool-first-");
    const secondWorkspaceDir = await tempDirs.make("openclaw-skill-workshop-tool-second-");
    const firstTool = createSkillWorkshopTool({
      workspaceDir: firstWorkspaceDir,
      config: {},
      agentId: "main",
    });
    const secondTool = createSkillWorkshopTool({
      workspaceDir: secondWorkspaceDir,
      config: {},
      agentId: "main",
    });

    const first = await firstTool.execute("call-1", {
      action: "create",
      name: "First Workspace Skill",
      description: "First workspace proposal",
      proposal_content: withTldr("# First"),
    });
    const second = await secondTool.execute("call-2", {
      action: "create",
      name: "Second Workspace Skill",
      description: "Second workspace proposal",
      proposal_content: withTldr("# Second"),
    });

    const listed = await firstTool.execute("call-3", {
      action: "list",
      status: "pending",
    });
    expect(
      (listed.details as { proposals: Array<{ id: string; workspaceMismatch?: true }> }).proposals,
    ).toEqual([
      expect.objectContaining({
        id: (second.details as { id: string }).id,
        workspaceMismatch: true,
      }),
      expect.objectContaining({ id: (first.details as { id: string }).id }),
    ]);
    await expect(
      firstTool.execute("call-4", {
        action: "inspect",
        proposal_id: (second.details as { id: string }).id,
      }),
    ).resolves.toMatchObject({ details: { id: (second.details as { id: string }).id } });
  });
});

describe("skill_workshop terminal lifecycle", () => {
  let testState: OpenClawTestState;

  async function proposalDraftPath(proposalId: string): Promise<string> {
    const record = await readSkillProposalRecord(proposalId, { env: testState.env });
    if (!record) {
      throw new Error(`expected stored proposal ${proposalId}`);
    }
    return path.join(
      testState.stateDir,
      "skill-workshop",
      "proposals",
      proposalId,
      record.draftFile,
    );
  }

  beforeEach(async () => {
    testState = await createOpenClawTestState({
      layout: "state-only",
      prefix: "openclaw-skill-workshop-lifecycle-state-",
    });
  });

  afterEach(async () => {
    await testState.cleanup();
    await tempDirs.cleanup();
  });

  it("disposes of proposals without reading damaged draft artifacts", async () => {
    const workspaceDir = await tempDirs.make("openclaw-skill-workshop-damaged-drafts-");
    const tool = createSkillWorkshopTool({ workspaceDir, agentId: "main", env: testState.env });
    const draftDamageCases: Array<readonly [string, (draft: string) => Promise<void>]> = [
      ["altered", async (draft) => await fs.writeFile(draft, "# Altered\n", "utf8")],
      ["missing", async (draft) => await fs.unlink(draft)],
      [
        "oversized",
        async (draft) => await fs.writeFile(draft, Buffer.alloc(1024 * 1024 + 1, 0x78)),
      ],
    ];
    if (process.platform !== "win32") {
      draftDamageCases.push(
        [
          "symlinked",
          async (draft) => {
            const target = `${draft}.target`;
            await fs.rename(draft, target);
            await fs.symlink(target, draft);
          },
        ],
        ["hardlinked", async (draft) => await fs.link(draft, `${draft}.alias`)],
      );
    }

    for (const action of ["reject", "quarantine"] as const) {
      const expectedStatus = action === "reject" ? "rejected" : "quarantined";
      for (const [damage, damageDraft] of draftDamageCases) {
        const created = await tool.execute(`create-${action}-${damage}`, {
          action: "create",
          name: `${action} ${damage}`,
          description: `Dispose of a ${damage} proposal`,
          proposal_content: withTldr(`# ${action} ${damage}\n\nDisposable draft.`),
        });
        const details = created.details as { id: string; revisionHash: string };
        await damageDraft(await proposalDraftPath(details.id));

        await expect(
          tool.execute(`apply-${action}-${damage}`, {
            action: "apply",
            proposal_id: details.id,
            expected_revision_hash: details.revisionHash,
          }),
        ).rejects.toThrow();
        await expect(
          tool.execute(`${action}-${damage}`, {
            action,
            proposal_id: details.id,
            expected_revision_hash: details.revisionHash,
          }),
        ).resolves.toMatchObject({ details: { id: details.id, status: expectedStatus } });
        await expect(
          readSkillProposalRecord(details.id, { env: testState.env }),
        ).resolves.toMatchObject({ status: expectedStatus });
        expect(
          listSkillProposalEvents({
            workspaceDir,
            proposalId: details.id,
            env: testState.env,
          }).events.at(-1)?.type,
        ).toBe(expectedStatus);
        await expect(
          fs.access(path.join(workspaceDir, "skills", `${action}-${damage}`, "SKILL.md")),
        ).rejects.toThrow();
      }
    }
  });
});
