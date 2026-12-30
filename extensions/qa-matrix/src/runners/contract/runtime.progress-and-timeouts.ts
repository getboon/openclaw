// Qa Matrix plugin module implements runtime progress logging and deadline/timeout behavior.
import fs from "node:fs/promises";
import path from "node:path";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/logging-core";
import {
  parseStrictPositiveInteger,
  resolveTimerTimeoutMs,
} from "openclaw/plugin-sdk/number-runtime";

const DEFAULT_MATRIX_QA_RUN_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_MATRIX_QA_CLEANUP_TIMEOUT_MS = 90_000;
const DEFAULT_MATRIX_QA_CANARY_TIMEOUT_MS = 45_000;
export const MATRIX_QA_GATEWAY_STDERR_LOG = "gateway.stderr.log";
const MATRIX_QA_GATEWAY_DEBUG_MAX_LINES = 6;
const MATRIX_QA_GATEWAY_DEBUG_MAX_LINE_CHARS = 700;

export function shouldWriteMatrixQaProgress() {
  const override = process.env.OPENCLAW_QA_MATRIX_PROGRESS;
  if (override === "0") {
    return false;
  }
  if (override === "1") {
    return true;
  }
  return true;
}

export function formatMatrixQaDurationMs(durationMs: number) {
  return durationMs >= 1_000 ? `${(durationMs / 1_000).toFixed(1)}s` : `${durationMs}ms`;
}

export function writeMatrixQaProgress(message: string) {
  if (!shouldWriteMatrixQaProgress()) {
    return;
  }
  process.stderr.write(`[matrix-qa] ${message}\n`);
}

function isMatrixQaGatewayDebugRelevantLine(line: string) {
  return /\b(?:auth|authorization|unauthorized|forbidden|missing|error|fail(?:ed|ure)?|exception|provider|api[-_ ]?key|token|denied|rejected|timeout)\b/iu.test(
    line,
  );
}

function trimMatrixQaGatewayDebugLine(line: string) {
  const redacted = redactSensitiveText(line.trim());
  return redacted.length > MATRIX_QA_GATEWAY_DEBUG_MAX_LINE_CHARS
    ? `${redacted.slice(0, MATRIX_QA_GATEWAY_DEBUG_MAX_LINE_CHARS)}...`
    : redacted;
}

export function summarizeMatrixQaGatewayStderrLog(stderrText: string) {
  const lines = stderrText.split(/\r?\n/u).map(trimMatrixQaGatewayDebugLine).filter(Boolean);
  if (lines.length === 0) {
    return undefined;
  }

  const relevantLines = lines.filter(isMatrixQaGatewayDebugRelevantLine);
  const selectedLines = (relevantLines.length > 0 ? relevantLines : lines).slice(
    -MATRIX_QA_GATEWAY_DEBUG_MAX_LINES,
  );
  return ["gateway stderr tail:", ...selectedLines.map((line) => `- ${line}`)].join("\n");
}

export async function readMatrixQaGatewayDebugSummary(debugDirPath: string) {
  const stderrText = await fs
    .readFile(path.join(debugDirPath, MATRIX_QA_GATEWAY_STDERR_LOG), "utf8")
    .catch((error: unknown) => {
      // SAFETY: node:fs rejections are Error instances with an optional POSIX errno `code`.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return "";
      }
      throw error;
    });
  return summarizeMatrixQaGatewayStderrLog(stderrText);
}

export function parsePositiveMatrixQaEnvMs(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined) {
    return fallback;
  }
  return resolveTimerTimeoutMs(parseStrictPositiveInteger(raw), fallback);
}

export function createMatrixQaRunDeadline() {
  const timeoutMs = parsePositiveMatrixQaEnvMs(
    "OPENCLAW_QA_MATRIX_TIMEOUT_MS",
    DEFAULT_MATRIX_QA_RUN_TIMEOUT_MS,
  );
  return {
    timeoutMs,
    deadlineMs: Date.now() + timeoutMs,
  };
}

export function resolveMatrixQaCanaryTimeoutMs() {
  return parsePositiveMatrixQaEnvMs(
    "OPENCLAW_QA_MATRIX_CANARY_TIMEOUT_MS",
    DEFAULT_MATRIX_QA_CANARY_TIMEOUT_MS,
  );
}

export function remainingMatrixQaRunMs(
  deadline: { deadlineMs: number; timeoutMs: number },
  label: string,
) {
  const remainingMs = Math.floor(deadline.deadlineMs - Date.now());
  if (!Number.isFinite(deadline.deadlineMs) || remainingMs <= 0) {
    throw new Error(
      `${label} not started because Matrix QA run timed out after ${formatMatrixQaDurationMs(deadline.timeoutMs)}`,
    );
  }
  return remainingMs;
}

export async function withMatrixQaTimeout<T>(
  label: string,
  timeoutMs: number,
  task: () => Promise<T>,
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

export async function withMatrixQaRunDeadline<T>(
  deadline: { deadlineMs: number; timeoutMs: number },
  label: string,
  task: () => Promise<T>,
) {
  return await withMatrixQaTimeout(label, remainingMatrixQaRunMs(deadline, label), task);
}

export async function cleanupMatrixQaResource(params: {
  action: () => Promise<void>;
  label: string;
  recovery?: string;
}) {
  const timeoutMs = parsePositiveMatrixQaEnvMs(
    "OPENCLAW_QA_MATRIX_CLEANUP_TIMEOUT_MS",
    DEFAULT_MATRIX_QA_CLEANUP_TIMEOUT_MS,
  );
  try {
    await withMatrixQaTimeout(params.label, timeoutMs, params.action);
  } catch (error) {
    const recovery = params.recovery ? `\nRecovery: ${params.recovery}` : "";
    throw new Error(`${formatErrorMessage(error)}${recovery}`, { cause: error });
  }
}

export async function measureMatrixQaStep<T>(step: () => Promise<T>) {
  const startedAtMs = Date.now();
  const result = await step();
  return {
    durationMs: Date.now() - startedAtMs,
    result,
  };
}
