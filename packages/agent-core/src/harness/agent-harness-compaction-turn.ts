import type { Model } from "../../../llm-core/src/index.js";
import type { AgentCoreRuntimeDeps } from "../runtime-deps.js";
import type { ThinkingLevel } from "../types.js";
import { normalizeHarnessError } from "./agent-harness-turn-support.js";
import {
  collectEntriesForBranchSummary,
  generateBranchSummary,
} from "./compaction/branch-summarization.js";
import {
  compact,
  DEFAULT_COMPACTION_SETTINGS,
  prepareCompaction,
} from "./compaction/compaction.js";
import type {
  AgentHarnessEventResultMap,
  AgentHarnessOptions,
  AgentHarnessOwnEvent,
  NavigateTreeResult,
  PromptTemplate,
  Session,
  Skill,
} from "./types.js";
import { AgentHarnessError } from "./types.js";

/**
 * The live harness fields compact()/navigateTree() read; kept narrow (session,
 * model config, and the event-bus emit calls) rather than the full
 * CoreAgentHarness so this stays reusable without exposing turn/queue state.
 */
export interface AgentHarnessCompactionDeps<
  TSkill extends Skill = Skill,
  TPromptTemplate extends PromptTemplate = PromptTemplate,
> {
  session: Session;
  model: Model;
  thinkingLevel: ThinkingLevel;
  runtime?: AgentCoreRuntimeDeps;
  getApiKeyAndHeaders?: AgentHarnessOptions["getApiKeyAndHeaders"];
  emitHook: <TType extends keyof AgentHarnessEventResultMap>(
    event: Extract<AgentHarnessOwnEvent<TSkill, TPromptTemplate>, { type: TType }>,
  ) => Promise<AgentHarnessEventResultMap[TType] | undefined>;
  emitOwn: (
    event: AgentHarnessOwnEvent<TSkill, TPromptTemplate>,
    signal?: AbortSignal,
  ) => Promise<void>;
}

/** Body of CoreAgentHarness.compact(), run while the harness holds the "compaction" phase. */
export async function runHarnessCompaction<
  TSkill extends Skill,
  TPromptTemplate extends PromptTemplate,
>(
  deps: AgentHarnessCompactionDeps<TSkill, TPromptTemplate>,
  customInstructions?: string,
): Promise<{
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: unknown;
}> {
  try {
    const model = deps.model;
    if (!model) {
      throw new AgentHarnessError("invalid_state", "No model set for compaction");
    }
    const auth = await deps.getApiKeyAndHeaders?.(model);
    if (!auth) {
      throw new AgentHarnessError("auth", "No auth available for compaction");
    }
    const branchEntries = await deps.session.getBranch();
    const preparationResult = prepareCompaction(branchEntries, DEFAULT_COMPACTION_SETTINGS);
    if (!preparationResult.ok) {
      throw preparationResult.error;
    }
    const preparation = preparationResult.value;
    if (!preparation) {
      throw new AgentHarnessError("compaction", "Nothing to compact");
    }
    const hookResult = await deps.emitHook({
      type: "session_before_compact",
      preparation,
      branchEntries,
      customInstructions,
      signal: new AbortController().signal,
    });
    if (hookResult?.cancel) {
      throw new AgentHarnessError("compaction", "Compaction cancelled");
    }
    const provided = hookResult?.compaction;
    const compactResult = provided
      ? { ok: true as const, value: provided }
      : await compact(
          preparation,
          model,
          auth.apiKey,
          auth.headers,
          customInstructions,
          undefined,
          deps.thinkingLevel,
          undefined,
          deps.runtime,
        );
    if (!compactResult.ok) {
      throw compactResult.error;
    }
    const result = compactResult.value;
    const entryId = await deps.session.appendCompaction(
      result.summary,
      result.firstKeptEntryId,
      result.tokensBefore,
      result.details,
      provided !== undefined,
    );
    const entry = await deps.session.getEntry(entryId);
    if (entry?.type === "compaction") {
      await deps.emitOwn({
        type: "session_compact",
        compactionEntry: entry,
        fromHook: provided !== undefined,
      });
    }
    return result;
  } catch (error) {
    throw normalizeHarnessError(error, "compaction");
  }
}

/** Body of CoreAgentHarness.navigateTree(), run while the harness holds the "branch_summary" phase. */
export async function runHarnessTreeNavigation<
  TSkill extends Skill,
  TPromptTemplate extends PromptTemplate,
>(
  deps: AgentHarnessCompactionDeps<TSkill, TPromptTemplate>,
  targetId: string,
  options?: {
    summarize?: boolean;
    customInstructions?: string;
    replaceInstructions?: boolean;
    label?: string;
  },
): Promise<NavigateTreeResult> {
  try {
    const oldLeafId = await deps.session.getLeafId();
    if (oldLeafId === targetId) {
      return { cancelled: false };
    }
    const targetEntry = await deps.session.getEntry(targetId);
    if (!targetEntry) {
      throw new AgentHarnessError("invalid_argument", `Entry ${targetId} not found`);
    }
    const { entries, commonAncestorId } = await collectEntriesForBranchSummary(
      deps.session,
      oldLeafId,
      targetId,
    );
    const preparation = {
      targetId,
      oldLeafId,
      commonAncestorId,
      entriesToSummarize: entries,
      userWantsSummary: options?.summarize ?? false,
      customInstructions: options?.customInstructions,
      replaceInstructions: options?.replaceInstructions,
      label: options?.label,
    };
    const signal = new AbortController().signal;
    const hookResult = await deps.emitHook({ type: "session_before_tree", preparation, signal });
    if (hookResult?.cancel) {
      return { cancelled: true };
    }
    let summaryEntry: NavigateTreeResult["summaryEntry"];
    let summaryText: string | undefined = hookResult?.summary?.summary;
    let summaryDetails: unknown = hookResult?.summary?.details;
    if (!summaryText && options?.summarize && entries.length > 0) {
      const model = deps.model;
      if (!model) {
        throw new AgentHarnessError("invalid_state", "No model set for branch summary");
      }
      const auth = await deps.getApiKeyAndHeaders?.(model);
      if (!auth) {
        throw new AgentHarnessError("auth", "No auth available for branch summary");
      }
      const branchSummary = await generateBranchSummary(entries, {
        model,
        apiKey: auth.apiKey,
        headers: auth.headers,
        signal: new AbortController().signal,
        runtime: deps.runtime,
        customInstructions: hookResult?.customInstructions ?? options?.customInstructions,
        replaceInstructions: hookResult?.replaceInstructions ?? options?.replaceInstructions,
      });
      if (!branchSummary.ok) {
        if (branchSummary.error.code === "aborted") {
          return { cancelled: true };
        }
        throw new AgentHarnessError(
          "branch_summary",
          branchSummary.error.message,
          branchSummary.error,
        );
      }
      summaryText = branchSummary.value.summary;
      summaryDetails = {
        readFiles: branchSummary.value.readFiles,
        modifiedFiles: branchSummary.value.modifiedFiles,
      };
    }
    let editorText: string | undefined;
    let newLeafId: string | null;
    if (targetEntry.type === "message" && targetEntry.message.role === "user") {
      newLeafId = targetEntry.parentId;
      const content = targetEntry.message.content;
      editorText =
        typeof content === "string"
          ? content
          : content
              .filter(
                (c): c is { readonly type: "text"; readonly text: string } => c.type === "text",
              )
              .map((c) => c.text)
              .join("");
    } else if (targetEntry.type === "custom_message") {
      newLeafId = targetEntry.parentId;
      editorText =
        typeof targetEntry.content === "string"
          ? targetEntry.content
          : targetEntry.content
              .filter(
                (c): c is { readonly type: "text"; readonly text: string } => c.type === "text",
              )
              .map((c) => c.text)
              .join("");
    } else {
      newLeafId = targetId;
    }
    const summaryId = await deps.session.moveTo(
      newLeafId,
      summaryText
        ? {
            summary: summaryText,
            details: summaryDetails,
            fromHook: hookResult?.summary !== undefined,
          }
        : undefined,
    );
    if (summaryId) {
      const entry = await deps.session.getEntry(summaryId);
      if (entry?.type === "branch_summary") {
        summaryEntry = entry;
      }
    }
    await deps.emitOwn({
      type: "session_tree",
      newLeafId: await deps.session.getLeafId(),
      oldLeafId,
      summaryEntry,
      fromHook: hookResult?.summary !== undefined,
    });
    return { cancelled: false, editorText, summaryEntry };
  } catch (error) {
    throw normalizeHarnessError(error, "branch_summary");
  }
}
