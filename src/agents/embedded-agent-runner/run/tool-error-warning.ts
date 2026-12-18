import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { VerboseLevel } from "../../../auto-reply/thinking.js";
import { formatToolAggregate } from "../../../auto-reply/tool-meta.js";
import { isCronSessionKey } from "../../../routing/session-key.js";
import { formatInlineCodeSpan } from "../../../shared/markdown-code.js";
import { normalizeTextForComparison } from "../../embedded-agent-helpers.js";
import {
  isExecLikeToolName,
  shouldSurfaceToolFailure,
  type ProcessTerminalDiagnostic,
  type ToolErrorSummary,
} from "../../tool-error-summary.js";
import {
  buildToolFailureDigest,
  type ToolFailureDigest,
  type ToolFailureDigestEntry,
} from "../../tool-failure-digest.js";
import { TOOL_LOOP_RUN_ENDED_CODE } from "../../tool-loop-detection.js";

type ToolErrorWarningPolicy = {
  showWarning: boolean;
  includeDetails: boolean;
  includeRawError: boolean;
};

const MUTATING_FAILURE_ACTION_PATTERN =
  "(?:write|edit|update|save|create|delete|remove|modify|change|apply|patch|move|rename|send|reply|message|run|execute|execution|command|script|shell|bash|exec|tool|action|operation)";

const MUTATING_FAILURE_INABILITY_PATTERN = new RegExp(
  `\\b(?:couldn't|could not|can't|cannot|unable to|am unable to|wasn't able to|was not able to|were unable to)\\b.{0,100}\\b${MUTATING_FAILURE_ACTION_PATTERN}\\b`,
  "u",
);
const MUTATING_FAILURE_ACTION_THEN_FAILURE_PATTERN = new RegExp(
  `\\b${MUTATING_FAILURE_ACTION_PATTERN}\\b.{0,100}\\b(?:failed|failure|errored)\\b`,
  "u",
);
const MUTATING_FAILURE_FAILURE_THEN_ACTION_PATTERN = new RegExp(
  `\\b(?:failed|failure)\\b.{0,100}\\b${MUTATING_FAILURE_ACTION_PATTERN}\\b`,
  "u",
);
const MUTATING_FAILURE_ERROR_WHILE_ACTION_PATTERN = new RegExp(
  `\\b(?:hit|encountered|ran into)\\b.{0,60}\\berror\\b.{0,100}\\b(?:while|trying to|when)\\b.{0,100}\\b${MUTATING_FAILURE_ACTION_PATTERN}\\b`,
  "u",
);
const DID_NOT_FAIL_PATTERN = /\b(?:did not|didn't)\s+fail\b/u;
const NEGATED_FAILURE_PATTERN = /\b(?:no|not|without)\s+(?:failures?|errors?)\b/u;

/** True when assistant-visible text explicitly acknowledges a failed mutating action. */
export function hasExplicitMutatingToolFailureAcknowledgement(text: string): boolean {
  const normalizedText = normalizeTextForComparison(text);
  if (!normalizedText) {
    return false;
  }
  if (DID_NOT_FAIL_PATTERN.test(normalizedText)) {
    return false;
  }
  if (MUTATING_FAILURE_INABILITY_PATTERN.test(normalizedText)) {
    return true;
  }
  if (NEGATED_FAILURE_PATTERN.test(normalizedText)) {
    return false;
  }
  return (
    MUTATING_FAILURE_ACTION_THEN_FAILURE_PATTERN.test(normalizedText) ||
    MUTATING_FAILURE_FAILURE_THEN_ACTION_PATTERN.test(normalizedText) ||
    MUTATING_FAILURE_ERROR_WHILE_ACTION_PATTERN.test(normalizedText)
  );
}

function isVerboseToolDetailEnabled(level?: VerboseLevel): boolean {
  return level === "full";
}

// Whether the raw `error` text itself (arbitrary tool stderr — can embed
// resolved paths, secrets, or other operator-only content) is safe to quote
// verbatim. Separate from `shouldIncludeToolErrorDetails`'s broader
// "unlock the exec subject/command" gate: the cron/heartbeat carve-out below
// exists because there's no other reply channel to say *what ran*, not
// because raw stderr becomes safe to expose — only full verbosity or the
// fixed authored TOOL_LOOP_RUN_ENDED_CODE copy clears that bar.
function shouldIncludeRawToolErrorText(params: {
  lastToolError: ToolErrorSummary;
  verboseLevel?: VerboseLevel;
}): boolean {
  return (
    isVerboseToolDetailEnabled(params.verboseLevel) ||
    params.lastToolError.errorCode === TOOL_LOOP_RUN_ENDED_CODE
  );
}

function shouldIncludeToolErrorDetails(params: {
  lastToolError: ToolErrorSummary;
  isCronTrigger?: boolean;
  isHeartbeatTrigger?: boolean;
  sessionKey: string;
  verboseLevel?: VerboseLevel;
}): boolean {
  if (isVerboseToolDetailEnabled(params.verboseLevel)) {
    return true;
  }
  // A loop guard that ENDED the run is the one failure whose text the user must
  // see by default: it is fixed authored copy (not leaked tool output), and the
  // bare "<tool> failed" badge would otherwise blame the tool for a run the
  // agent stopped on purpose. Gated on the structured code, never on the notice
  // text — a tool error that merely quotes it must not open this gate.
  if (params.lastToolError.errorCode === TOOL_LOOP_RUN_ENDED_CODE) {
    return true;
  }
  if (!isExecLikeToolName(params.lastToolError.toolName)) {
    return false;
  }
  // Heartbeat runs usually have no assistant reply to carry the command
  // output, so keep exec details in the warning instead of a generic label.
  if (params.isHeartbeatTrigger === true) {
    return true;
  }
  return (
    params.lastToolError.timedOut === true &&
    (params.isCronTrigger === true || isCronSessionKey(params.sessionKey))
  );
}

// Command-execution tools whose errors are recoverable sub-steps, not mutating
// deliverables. A non-zero exec/bash/process exit that the agent recovered from —
// the turn still produced a real reply — is non-terminal: the deliverable is the
// answer, not the command call. Write/edit/message stay strict (a failed write
// with a "done" reply is confabulation, #53), so they are NOT listed here. `tmux`
// is intentionally absent: it is neither in MUTATING_TOOL_NAMES nor exec-like, so
// `resolveToolErrorWarningPolicy` already sets showWarning=false (no badge at all)
// once a reply exists — it never reaches this helper, so listing it was dead.
const RECOVERABLE_EXEC_CLASS_TOOL_NAMES = new Set(["exec", "bash", "process"]);

function isRecoverableExecClassToolName(toolName: string): boolean {
  return RECOVERABLE_EXEC_CLASS_TOOL_NAMES.has(normalizeOptionalLowercaseString(toolName) ?? "");
}

/** Renders one digest entry as `tool — reason` (`tool` alone when unclassified), with a `×N` suffix for repeats. */
function formatToolFailureDigestEntry(entry: ToolFailureDigestEntry): string {
  const reason = entry.reasonText ? ` — ${entry.reasonText}` : "";
  const repeatSuffix = entry.count > 1 ? ` (×${entry.count})` : "";
  return `${entry.toolName}${reason}${repeatSuffix}`;
}

/**
 * Intermediate-status copy for NON-TERMINAL tool failures: recovered
 * command-execution errors on a turn that still produced a real reply. A
 * terminal "⚠️ <tool> failed" banner is the over-eager lie Mona flagged (#53):
 * it reads as a hard failure while work actually continued. Middleware
 * (post-processing) failures never reach this builder — they are suppressed
 * upstream in `resolveToolErrorWarningPolicy` because "output unavailable"
 * is not evidence the step itself failed.
 *
 * Names EVERY unrecovered failed step (ENG-18812 — previously only the most
 * recent failure's identity was tracked, so a turn with two distinct
 * failures could only ever describe one) with its classified reason, plus
 * what it means for the reply already delivered, so a user can tell whether
 * their output is trustworthy instead of only hearing "a step didn't
 * complete, but I kept going."
 */
function buildNonTerminalToolStatusText(params: {
  digest: ToolFailureDigest;
  /** Operator-only raw error text for the representative failure, appended when verbose (includeDetails). */
  detailSuffix?: string;
}): string {
  const { digest } = params;
  // At least one step didn't finish even when toolMetas has no other entries
  // to derive a count from (e.g. legacy callers with an empty toolMetas array).
  const didNotFinishCount = Math.max(1, digest.totalToolCount - digest.completedToolCount);
  const isMultiple = didNotFinishCount > 1;
  const header = isMultiple ? `${didNotFinishCount} steps didn't finish` : "One step didn't finish";
  // The digest can legitimately name fewer failures than `didNotFinishCount`
  // implies — a caller that doesn't track the full-turn `toolFailures` list
  // (the Codex path, or a test that hand-builds a single `lastToolError`)
  // still reports an accurate toolMetas-derived count. Treat that gap the
  // same as the cap-based omission below rather than silently implying the
  // named list is complete (the exact swallow this note exists to fix).
  const namedFailureCount =
    digest.failures.reduce((sum, entry) => sum + entry.count, 0) + digest.omittedCount;
  const unaccountedCount = Math.max(0, didNotFinishCount - namedFailureCount);
  const totalOmitted = digest.omittedCount + unaccountedCount;
  const stepLabel = digest.failures.length > 1 || totalOmitted > 0 ? "Steps" : "Step";
  const steps =
    digest.completedToolCount > 0
      ? ` (${digest.completedToolCount} of ${digest.totalToolCount} steps completed)`
      : "";
  const list = digest.failures.map(formatToolFailureDigestEntry).join("; ");
  const omitted = totalOmitted > 0 ? `; …and ${totalOmitted} more` : "";
  const detail = params.detailSuffix ? `: ${params.detailSuffix}` : "";
  const closing = isMultiple
    ? "The reply above may be missing what those steps produced. Ask me to redo them if something looks off."
    : "The reply above may be missing what that step produced. Ask me to redo that step if something looks off.";
  return `↻ ${header}${steps}.\n${stepLabel}: ${list}${omitted}${detail}\n` + closing;
}

function formatExecLikeFailureSubject(meta: string | undefined, markdown: boolean): string {
  const normalized = normalizeOptionalString(meta);
  if (!normalized) {
    return "";
  }

  const { flags, body } = splitExecLikeFailureMeta(normalized);
  if (!body) {
    return flags.join(" · ");
  }

  const { text, suffix } = splitDisplayContextSuffix(body);
  const literalCommand = extractLiteralExecCommand(text);
  const subject = `${maybeWrapInlineCode(literalCommand ?? text, markdown)}${suffix}`;
  return flags.length > 0 ? `${flags.join(" · ")} · ${subject}` : subject;
}

function splitExecLikeFailureMeta(meta: string): { flags: string[]; body: string } {
  const flags: string[] = [];
  const bodyParts: string[] = [];
  for (const part of meta
    .split(" · ")
    .map((candidate) => candidate.trim())
    .filter(Boolean)) {
    if (part === "elevated" || part === "pty") {
      flags.push(part);
      continue;
    }
    bodyParts.push(part);
  }
  return { flags, body: bodyParts.join(" · ") };
}

const SEMANTIC_RUN_SUMMARIES = new Set(["tests", "build", "lint", "script", "command"]);
const LITERAL_RUN_SUMMARY_PREFIXES = new Set([
  "python",
  "python3",
  "ruby",
  "php",
  "git",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "openclaw",
  "make",
  "cargo",
  "go",
  "docker",
  "npx",
  "uv",
  "poetry",
  "pytest",
  "vitest",
  "jest",
  "deno",
]);

function extractLiteralExecCommand(body: string): string | undefined {
  const rawCommand = extractRawExecCommand(body);
  if (rawCommand) {
    return rawCommand;
  }

  const nodeScript = body.match(/^run node script (.+)$/u);
  if (nodeScript?.[1]) {
    return `node ${nodeScript[1]}`;
  }

  const runSubject = body.match(/^run (.+)$/u)?.[1];
  if (runSubject && isKnownLiteralRunSummary(runSubject)) {
    return runSubject;
  }

  return undefined;
}

type RawExecContext = {
  leading: string[];
  trailing: string[];
};

function extractRawExecCommand(body: string): string | undefined {
  const codeSpan = extractTrailingMarkdownCodeSpan(body);
  if (!codeSpan) {
    return undefined;
  }
  const context = extractRawExecContext(codeSpan.prefix, codeSpan.value);
  const command = context.trailing.reduce((value, suffix) => `${value} ${suffix}`, codeSpan.value);
  return context.leading.length > 0 ? `${context.leading.join(" · ")} · ${command}` : command;
}

function extractTrailingMarkdownCodeSpan(
  body: string,
): { prefix: string | undefined; value: string } | undefined {
  const trimmed = body.trimEnd();
  if (!trimmed.endsWith("`")) {
    return undefined;
  }
  let delimiterLength = 0;
  for (let index = trimmed.length - 1; index >= 0 && trimmed[index] === "`"; index -= 1) {
    delimiterLength += 1;
  }
  const delimiter = "`".repeat(delimiterLength);
  const valueEnd = trimmed.length - delimiterLength;
  let searchIndex = 0;
  while (searchIndex < valueEnd) {
    const openIndex = trimmed.indexOf(delimiter, searchIndex);
    if (openIndex < 0 || openIndex >= valueEnd) {
      return undefined;
    }
    const prefixMatch = trimmed.slice(0, openIndex).match(/^(?:(.*)(?:,\s*| · ))?$/u);
    if (prefixMatch) {
      return {
        prefix: prefixMatch[1],
        value: unwrapMarkdownInlineCodePadding(
          trimmed.slice(openIndex + delimiterLength, valueEnd),
        ),
      };
    }
    searchIndex = openIndex + delimiterLength;
  }
  return undefined;
}

function unwrapMarkdownInlineCodePadding(value: string): string {
  if (value.length < 2 || !value.startsWith(" ") || !value.endsWith(" ")) {
    return value;
  }
  const unwrapped = value.slice(1, -1);
  return /\S/u.test(unwrapped) ? unwrapped : value;
}

function extractRawExecContext(prefix: string | undefined, inlineCode: string): RawExecContext {
  const value = prefix ?? "";
  const leading = [...value.matchAll(/(?:^|,\s*| · )(node:\s*[^,·]+)(?=,\s*| · |$)/gu)]
    .map((match) => match[1]?.trim())
    .filter((part): part is string => Boolean(part));
  const trailing = [
    ...value.matchAll(
      /(\((?:agent|repo|sandbox|workspace)\)|\(in [^)\r\n]+\))(?=\s*(?:,\s*| · |$))/gu,
    ),
  ]
    .filter((match) => shouldKeepRawExecTrailingContext(value, match, inlineCode))
    .map((match) => match[1]?.trim())
    .filter((part): part is string => Boolean(part));
  return { leading, trailing };
}

function shouldKeepRawExecTrailingContext(
  prefix: string,
  match: RegExpMatchArray,
  inlineCode: string,
): boolean {
  const suffix = match[1]?.trim();
  if (!suffix || inlineCode.includes(suffix)) {
    return false;
  }
  const segment = prefix
    .slice(0, match.index ?? 0)
    .trimEnd()
    .split(/,\s*| · /u)
    .at(-1)
    ?.trim();
  const segmentCommand = segment ? extractLiteralExecCommand(segment) : undefined;
  if (segmentCommand === inlineCode || segment === inlineCode) {
    return true;
  }
  if (isCompactCwdSuffix(suffix)) {
    return true;
  }
  return isPathLikeCwdSuffix(suffix);
}

function isCompactCwdSuffix(suffix: string): boolean {
  return /^\((?:agent|repo|workspace)\)$/u.test(suffix);
}

function isPathLikeCwdSuffix(suffix: string): boolean {
  const cwd = suffix.match(/^\(in ([^)\r\n]+)\)$/u)?.[1]?.trim();
  return Boolean(
    cwd && (/^(?:\/|~|\.{1,2}(?:\/|$)|[A-Za-z]:[\\/]|\\\\)/u.test(cwd) || cwd.includes("/")),
  );
}

function isKnownLiteralRunSummary(subject: string): boolean {
  if (
    SEMANTIC_RUN_SUMMARIES.has(subject) ||
    subject.includes("→") ||
    subject.includes("->") ||
    /^(?:node|python3?|ruby|php) inline script(?: \(heredoc\))?$/u.test(subject)
  ) {
    return false;
  }
  const match = subject.match(/^(\S+)\s+(.+)$/u);
  const command = match?.[1];
  const remainder = match?.[2];
  if (!command || !remainder || remainder === "command") {
    return false;
  }
  return LITERAL_RUN_SUMMARY_PREFIXES.has(command);
}

function splitDisplayContextSuffix(value: string): { text: string; suffix: string } {
  const match = /^(.*?)( \((?:agent|repo|workspace|sandbox)\))$/u.exec(value);
  if (!match) {
    return { text: value, suffix: "" };
  }
  return { text: match[1] ?? value, suffix: match[2] ?? "" };
}

function formatConciseExecExitSuffix(error: string | undefined): string {
  const normalized = normalizeOptionalString(error);
  const code = normalized?.match(
    /\b(?:command\s+)?(?:failed\s+with\s+exit\s+code|exited\s+with\s+code|exit(?:ed)?\s+code|exit\s+status)\s+(-?\d+)\b/iu,
  )?.[1];
  return code ? ` (exit ${code})` : "";
}

function maybeWrapInlineCode(value: string, markdown: boolean): string {
  if (!markdown) {
    return value;
  }
  return formatInlineCodeSpan(value);
}

/** Terminal (non-digest) "⚠️ <tool> failed" text; exec-like tools get the literal command and exit code. */
function formatTerminalToolFailureText(params: {
  toolName: string;
  meta?: string;
  error?: string;
  includeDetails: boolean;
  includeRawError: boolean;
  useMarkdown: boolean;
  /** False when the tool never ran (e.g. rejected approval); renders "blocked" instead of "failed". */
  executionStarted?: boolean;
  terminalDiagnostic?: ProcessTerminalDiagnostic;
}): string {
  const verb = params.executionStarted === false ? "blocked" : "failed";
  const errorSuffix = params.includeRawError && params.error ? `: ${params.error}` : "";
  if (params.terminalDiagnostic?.kind === "process") {
    const toolLabel = formatToolAggregate(
      "process",
      params.includeDetails ? [params.terminalDiagnostic.sessionId] : undefined,
      { markdown: params.useMarkdown },
    );
    const reason =
      params.terminalDiagnostic.reason.kind === "exit"
        ? `exit ${params.terminalDiagnostic.reason.exitCode}`
        : params.terminalDiagnostic.reason.kind === "signal"
          ? `signal ${params.terminalDiagnostic.reason.signal}`
          : params.terminalDiagnostic.reason.timeoutKind === "no-output-timeout"
            ? "timed out waiting for output"
            : "timed out";
    const recoveryHint = params.includeDetails ? "" : ". Use /verbose full for complete output";
    return `⚠️ ${toolLabel} ${verb} (${reason})${errorSuffix}${recoveryHint}.`;
  }
  if (!isExecLikeToolName(params.toolName)) {
    const toolSummary = formatToolAggregate(
      params.toolName,
      params.meta ? [params.meta] : undefined,
      {
        markdown: params.useMarkdown,
      },
    );
    return `⚠️ ${toolSummary} ${verb}${errorSuffix}`;
  }
  const toolLabel = formatToolAggregate(params.toolName, undefined, {
    markdown: params.useMarkdown,
  });
  // Non-verbose callers never see the literal command/cwd subject, even when
  // one is available on lastToolError.meta — only the exit-code suffix.
  // `meta` is captured at raw/full tool-progress detail and is redacted here
  // at render time based on the *reply's* verbosity, not the capture-time
  // setting.
  if (!params.includeDetails) {
    return `⚠️ ${toolLabel} ${verb}${formatConciseExecExitSuffix(params.error)}`;
  }
  const subject = formatExecLikeFailureSubject(params.meta, params.useMarkdown);
  if (subject) {
    return `⚠️ ${toolLabel} ${verb}: ${subject}${errorSuffix}`;
  }
  // `includeDetails` unlocked the subject (e.g. the cron/heartbeat carve-out),
  // but there was no meta to show one — fall back to the same concise
  // exit-code suffix compact callers get, instead of a bare, uninformative
  // label, unless the raw error text is itself cleared for exposure.
  return errorSuffix
    ? `⚠️ ${toolLabel} ${verb}${errorSuffix}`
    : `⚠️ ${toolLabel} ${verb}${formatConciseExecExitSuffix(params.error)}`;
}

/**
 * Chooses whether a tool failure needs a separate user-visible warning and
 * whether to include raw details. Mutating failures are stricter because a
 * silent failed write/send/delete can make the assistant look successful.
 */
function resolveToolErrorWarningPolicy(params: {
  lastToolError: ToolErrorSummary;
  hasUserFacingReply: boolean;
  hasUserFacingErrorReply: boolean;
  hasUserFacingFailureAcknowledgement: boolean;
  suppressToolErrors: boolean;
  suppressToolErrorWarnings?: boolean | (() => boolean | undefined);
  isCronTrigger?: boolean;
  isHeartbeatTrigger?: boolean;
  sessionKey: string;
  verboseLevel?: VerboseLevel;
  /** ENG-19495 — a yield-to-a-spawned-subagent turn is a deliberate handoff, not a failure. */
  yieldHandoff?: boolean;
}): ToolErrorWarningPolicy {
  let toolErrorWarningOverride: boolean | undefined;
  let dynamicToolErrorWarningsDisabled = false;
  if (typeof params.suppressToolErrorWarnings === "function") {
    toolErrorWarningOverride = params.suppressToolErrorWarnings();
    dynamicToolErrorWarningsDisabled = toolErrorWarningOverride === false;
  } else {
    toolErrorWarningOverride = params.suppressToolErrorWarnings;
  }
  const resolvedVerboseLevel = dynamicToolErrorWarningsDisabled ? "off" : params.verboseLevel;
  const includeDetails = shouldIncludeToolErrorDetails({
    ...params,
    verboseLevel: resolvedVerboseLevel,
  });
  const includeRawError = shouldIncludeRawToolErrorText({
    lastToolError: params.lastToolError,
    verboseLevel: resolvedVerboseLevel,
  });
  const suppressToolErrorWarnings = toolErrorWarningOverride === true;
  // These are turn-wide overrides, not per-failure decisions — they must
  // win before any failure-shape check runs, and the digest builder applies
  // them the same way (as a single upfront gate) for the same reason.
  if (suppressToolErrorWarnings || params.suppressToolErrors || params.yieldHandoff) {
    return { showWarning: false, includeDetails, includeRawError };
  }
  // Per-failure classification (sessions_send, sessions_spawn, middlewareError,
  // mutating, exec-like) lives once in the shared `shouldSurfaceToolFailure`
  // (tool-error-summary.ts), not duplicated here — it is also the tool-failure
  // digest's source of truth, so the two can never disagree (ENG-18812).
  return {
    showWarning: shouldSurfaceToolFailure(params.lastToolError, {
      hasUserFacingReply: params.hasUserFacingReply,
      hasUserFacingErrorReply: params.hasUserFacingErrorReply,
      hasUserFacingFailureAcknowledgement: params.hasUserFacingFailureAcknowledgement,
      includeDetails,
    }),
    includeDetails,
    includeRawError,
  };
}

export type ToolFailureWarningResult = {
  text: string;
  nonTerminalToolErrorWarning: boolean;
  toolFailureDigest?: ToolFailureDigest;
  /** ENG-16318 — a benign housekeeping command errored but produced nothing worth noting. */
  suppressBenignHousekeepingNote: boolean;
};

/**
 * Builds the user-facing tool-failure warning for one attempt, across every
 * unrecovered failure this turn (ENG-18812), with mutating-failure
 * acknowledgement, exec-class non-terminal reframing (#53), cron/heartbeat
 * detail inclusion, and benign-housekeeping suppression (ENG-16318).
 */
export function buildFailureWarning(params: {
  lastToolError: ToolErrorSummary;
  /** Every errored call this turn, independent of lastToolError's single-slot lifecycle (ENG-18812). */
  toolFailures: readonly (ToolErrorSummary & { retried?: boolean })[];
  toolMetas: readonly { errored?: boolean; isError?: boolean; status?: "blocked" | "partial" }[];
  hasUserFacingReply: boolean;
  hasUserFacingErrorReply: boolean;
  hasUserFacingFailureAcknowledgement: boolean;
  suppressToolErrors: boolean;
  suppressToolErrorWarnings?: boolean | (() => boolean | undefined);
  isCronTrigger?: boolean;
  isHeartbeatTrigger?: boolean;
  sessionKey: string;
  verboseLevel?: VerboseLevel;
  /** ENG-19495 — a yield-to-a-spawned-subagent turn is a deliberate handoff, not a failure. */
  yieldHandoff?: boolean;
  useMarkdown: boolean;
}): ToolFailureWarningResult | undefined {
  const warningPolicy = resolveToolErrorWarningPolicy(params);
  if (!warningPolicy.showWarning) {
    return undefined;
  }
  // Every OTHER unrecovered failure this turn that the same policy would also
  // surface — `shouldSurfaceToolFailure` (shared with `resolveToolErrorWarningPolicy`
  // above) decides each entry under the identical context, so this can never
  // disagree with `showWarning` about the representative failure itself (ENG-18812).
  const digest = buildToolFailureDigest({
    toolFailures: params.toolFailures,
    toolMetas: params.toolMetas,
    surfaceContext: {
      hasUserFacingReply: params.hasUserFacingReply,
      hasUserFacingErrorReply: params.hasUserFacingErrorReply,
      hasUserFacingFailureAcknowledgement: params.hasUserFacingFailureAcknowledgement,
      includeDetails: warningPolicy.includeDetails,
    },
  });
  // Middleware failures never reach here as non-terminal: `resolveToolErrorWarningPolicy`
  // only lets one through when no reply was delivered, so it stays a genuine
  // terminal failure below. Requiring a non-empty digest keeps this flag and the
  // emitted text in lockstep — the representative failure always yields a
  // non-empty digest (it is always a `toolFailures` member and always passes the
  // same predicate that just proved `showWarning`), so this is a defensive tie.
  const isNonTerminalWarning =
    params.hasUserFacingReply &&
    isRecoverableExecClassToolName(params.lastToolError.toolName) &&
    digest !== undefined;
  // ENG-16318: when a real answer was delivered and the exec command that
  // errored was entirely benign housekeeping (e.g. `mkdir … && find /` that hit
  // permission-denied noise), append nothing — not even the "↻ kept going" note.
  const suppressBenignHousekeepingNote =
    isNonTerminalWarning && params.lastToolError.benignHousekeepingError === true;
  const text =
    isNonTerminalWarning && digest
      ? buildNonTerminalToolStatusText({
          digest,
          detailSuffix: warningPolicy.includeRawError ? params.lastToolError.error : undefined,
        })
      : formatTerminalToolFailureText({
          toolName: params.lastToolError.toolName,
          meta: params.lastToolError.meta,
          error: params.lastToolError.error,
          includeDetails: warningPolicy.includeDetails,
          includeRawError: warningPolicy.includeRawError,
          useMarkdown: params.useMarkdown,
          executionStarted: params.lastToolError.executionStarted,
          terminalDiagnostic: params.lastToolError.terminalDiagnostic,
        });
  return {
    text,
    nonTerminalToolErrorWarning: isNonTerminalWarning,
    ...(isNonTerminalWarning && digest ? { toolFailureDigest: digest } : {}),
    suppressBenignHousekeepingNote,
  };
}
