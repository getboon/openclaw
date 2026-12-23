/**
 * Regression coverage for compact tool display formatting.
 * Ensures tool names, actions, and details stay readable and redacted.
 * Covers shell-tool-name matching, curated tool presentations, detail-field
 * formatting, and exec/bash command stage summarization including cd/pushd/
 * popd context. Heredoc stage splitting, exec node-label detail, middle
 * truncation, and sessions_spawn scaffolding redaction live in
 * tool-display.heredoc-and-truncation.test.ts.
 */
import { describe, expect, it } from "vitest";
import { resolveToolSearchCodeDisplayTarget } from "./tool-display-common.js";
import {
  hasShellCompoundCommand,
  splitTopLevelPipes,
  splitTopLevelStages,
} from "./tool-display-exec-shell.js";
import { resolveExecDetail } from "./tool-display-exec.js";
import {
  formatToolDetail,
  formatToolSummary,
  isShellToolDisplayName,
  resolveToolDisplay,
} from "./tool-display.js";

describe("isShellToolDisplayName", () => {
  it("matches shell tools whatever case the backend spells them in", () => {
    // The Claude CLI sends "Bash"; embedded runs send "bash"/"exec".
    for (const name of ["Bash", "bash", "BASH", "Exec", "exec", "shell"]) {
      expect(isShellToolDisplayName(name)).toBe(true);
    }
    for (const name of ["Read", "web_search", undefined, ""]) {
      expect(isShellToolDisplayName(name)).toBe(false);
    }
  });

  it("keeps the compact summary form for a capitalized shell tool", () => {
    const display = resolveToolDisplay({ name: "Bash", args: { command: "echo alpha" } });
    // Compact form is "<emoji> <detail>", not "<emoji> Bash: <detail>".
    expect(formatToolSummary(display)).toBe(`${display.emoji} ${formatToolDetail(display)}`);
  });
});

describe("tool display details", () => {
  it("preserves the curated presentation for historical image activity", () => {
    const display = resolveToolDisplay({
      name: "image",
      args: { image: "/tmp/screenshot.png", prompt: "Inspect the error" },
    });

    expect(display).toMatchObject({ emoji: "🖼️", title: "Image" });
  });

  it("uses the curated view_image presentation", () => {
    const display = resolveToolDisplay({
      name: "view_image",
      args: { path: "/tmp/screenshot.png", prompt: "Inspect the error" },
    });

    expect(display).toMatchObject({ emoji: "🖼️", title: "View Image" });
    expect(formatToolDetail(display)).toBe("path /tmp/screenshot.png, prompt Inspect the error");
  });

  it("keeps sessions_yield private context out of tool status", () => {
    const display = resolveToolDisplay({
      name: "sessions_yield",
      args: {
        message: "private resume context",
        acknowledgment: "Public waiting status",
      },
    });

    expect(formatToolSummary(display)).toBe("⏸️ Yield");
    expect(formatToolDetail(display)).toBeUndefined();
  });

  it("puts the camera PTZ operation before its node and device", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "nodes",
        args: {
          action: "camera_ptz",
          ptzOperation: "status",
          node: "Mac",
          deviceId: "camera-id",
        },
      }),
    );

    expect(detail).toBe("ptz operation status, node Mac, device id camera-id");
  });

  it("keeps same-line heredoc operators from attaching the body to later stages", () => {
    const command = "cat <<EOF && printf ok\nbody | secret\nEOF\nprintf done";
    const stages = splitTopLevelStages(command);

    expect(stages).toHaveLength(2);
    expect(stages[0]).toBe("cat <<EOF");
    expect(stages[1]).toContain("printf ok");
    expect(stages[1]).toContain("printf done");
    expect(stages[1]).not.toContain("body | secret");
    expect(splitTopLevelPipes(stages[1] ?? "")).toHaveLength(1);
  });

  it("summarizes tool-search code targets from described tool ids", () => {
    expect(
      resolveToolSearchCodeDisplayTarget({
        code: "const tool = await openclaw.tools.describe('openclaw:core:exec'); return await openclaw.tools.call(tool.id, { command: 'echo hi' });",
      }),
    ).toEqual({
      toolName: "openclaw:core:exec",
      displayToolName: "exec",
      displayArgs: { command: "echo hi" },
      detail: "echo hi",
      bridgeVerb: "call",
    });
  });

  it("normalizes direct tool-search catalog ids to native display names and args", () => {
    expect(
      resolveToolSearchCodeDisplayTarget({
        code: 'return await openclaw.tools.call("openclaw:core:exec", { command: "echo hi" });',
      }),
    ).toEqual({
      toolName: "openclaw:core:exec",
      displayToolName: "exec",
      displayArgs: { command: "echo hi" },
      detail: "echo hi",
      bridgeVerb: "call",
    });
  });

  it("preserves JS numeric literals in tool-search call args", () => {
    expect(
      resolveToolSearchCodeDisplayTarget({
        code: 'return await openclaw.tools.call("web_search", { query: "OpenClaw", count: 1e3, limit: +3, threshold: .5 });',
      })?.displayArgs,
    ).toEqual({
      query: "OpenClaw",
      count: 1000,
      limit: 3,
      threshold: 0.5,
    });
  });

  it("skips zero/false values for optional detail fields", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "sessions_history",
        args: {
          sessionKey: "agent:main:main",
          limit: 0,
          includeTools: false,
        },
      }),
    );

    expect(detail).toBe("agent:main:main");
  });

  it("includes only truthy boolean details", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "message",
        args: {
          action: "react",
          provider: "discord",
          to: "chan-1",
          remove: false,
        },
      }),
    );

    expect(detail).toContain("provider discord");
    expect(detail).toContain("to chan-1");
    expect(detail).not.toContain("remove");
  });

  it("keeps positive numbers and true booleans", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "sessions_history",
        args: {
          sessionKey: "agent:main:main",
          limit: 20,
          includeTools: true,
        },
      }),
    );

    expect(detail).toContain("session agent:main:main");
    expect(detail).toContain("limit 20");
    expect(detail).toContain("tools true");
  });

  it("formats read/write/edit with intent-first file detail", () => {
    const readDetail = formatToolDetail(
      resolveToolDisplay({
        name: "read",
        args: { file_path: "/tmp/a.txt", offset: 2, limit: 2 },
      }),
    );
    const writeDetail = formatToolDetail(
      resolveToolDisplay({
        name: "write",
        args: { file_path: "/tmp/a.txt", content: "abc" },
      }),
    );
    const editDetail = formatToolDetail(
      resolveToolDisplay({
        name: "edit",
        args: { path: "/tmp/a.txt", newText: "abcd" },
      }),
    );

    expect(readDetail).toBe("lines 2-3 from /tmp/a.txt");
    expect(writeDetail).toBe("to /tmp/a.txt (3 chars)");
    expect(editDetail).toBe("in /tmp/a.txt (4 chars)");
  });

  it("formats web_search query with quotes", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "web_search",
        args: { query: "OpenClaw docs", count: 3 },
      }),
    );

    expect(detail).toBe('for "OpenClaw docs" (top 3)');
  });

  it("formats web_search provider query shapes", () => {
    expect(
      formatToolDetail(
        resolveToolDisplay({
          name: "web_search",
          args: { q: "Codex OAuth API key", max_results: 5 },
        }),
      ),
    ).toBe('for "Codex OAuth API key" (top 5)');

    expect(
      formatToolDetail(
        resolveToolDisplay({
          name: "web_search",
          args: {
            search_query: [
              { q: "latest Kimi model" },
              { q: "latest Gemini model" },
              { q: "latest Claude model" },
              { q: "latest OpenAI model" },
            ],
          },
        }),
      ),
    ).toBe('for "latest Kimi model", "latest Gemini model", "latest Claude model"…');
  });

  it("formats Parallel's native objective + search_queries shape", () => {
    expect(
      formatToolDetail(
        resolveToolDisplay({
          name: "web_search",
          args: {
            objective: "Find the OpenClaw repository on GitHub",
            search_queries: ["openclaw github", "openclaw repository"],
            count: 5,
          },
        }),
      ),
    ).toBe(
      'for "Find the OpenClaw repository on GitHub", "openclaw github", "openclaw repository" (top 5)',
    );
  });

  it("summarizes exec commands with context", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "exec",
        args: {
          command:
            "set -euo pipefail\ngit -C /Users/adityasingh/.openclaw/workspace status --short | head -n 3",
          workdir: "/Users/adityasingh/.openclaw/workspace",
        },
      }),
    );

    expect(detail).toContain("check git status -> show first 3 lines");
    expect(detail).toContain("(agent)");
  });

  it("summarizes bash commands with the same command explainer", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "bash",
        args: { command: "sed -n '1,80p' extensions/discord/src/draft-stream.ts" },
        detailMode: "explain",
      }),
    );

    expect(detail).toBe("print lines 1-80 from extensions/discord/src/draft-stream.ts");
  });

  it("summarizes Boon PDF commands without exposing shell arguments in explain mode", () => {
    const command =
      "pdf-tools page-text ~/.boon-agent/workspace/scratch/waseca_98099/E5.10.pdf --pages=1 2>&1 | head -100";
    expect(resolveExecDetail({ command }, { detailMode: "explain" })).toBe(
      "extracting text from E5.10.pdf",
    );
  });

  it("uses a safe summary when a Boon command appears in any pipeline stage", () => {
    expect(
      resolveExecDetail({ command: "echo data | boon-specs attach" }, { detailMode: "explain" }),
    ).toBe("reviewing the specifications");
  });

  it("retains compact raw commands outside explain mode", () => {
    const command =
      "pdf-tools page-text ~/.boon-agent/workspace/scratch/waseca_98099/E5.10.pdf --pages=1 2>&1 | head -100";
    for (const options of [{ detailMode: "raw" as const }, undefined]) {
      expect(resolveExecDetail({ command }, options)).toContain("pdf-tools page-text");
    }
  });

  it("uses a generic explain-mode summary for unknown commands", () => {
    const detail = resolveExecDetail(
      { command: "unknown-tool inspect ~/workspace 2>&1 | head -100" },
      { detailMode: "explain" },
    );
    expect(detail).toBe("run command");
    expect(detail).not.toContain("~/");
    expect(detail).not.toContain("/home/");
    expect(detail).not.toContain("2>&1");
    expect(detail).not.toContain("|");
    expect(detail).not.toContain("`");
  });

  it("keeps shell compound commands intact instead of inventing command stages", () => {
    const loop = 'for d in $(find . -type d); do echo "$d"; ls "$d"; done';
    const conditional = "echo start && if test -f package.json; then pnpm test; fi";
    const subshell = "(echo one; echo two)";
    const functionBody = "f() { echo one; echo two; }";
    const functionKeyword = "function f { echo one; echo two; }";
    const hyphenatedFunction = "function deploy-prod { echo one; echo two; }";
    const namespacedFunction = "function log::info { echo one; echo two; }";
    const selectLoop = 'select d in a b; do echo "$d"; break; done';
    const doubleBracket = "[[ -f package.json && -f pnpm-lock.yaml ]] && pnpm test";
    const pipedSelect = "printf x | select d in a b; do break; done";
    const pipedDoubleBracket = "printf x | [[ -n x ]]";
    const backgroundSelect = "true & select d in a b; do break; done";
    const stderrPipedSelect = "printf x |& select d in a b; do break; done";
    const pipedFunction = "printf x | function deploy-prod { echo one; echo two; }";
    const conditionalFunction = "function deploy-prod if true; then echo ok; fi";
    const doubleBracketFunction = "function check [[ -n x ]]";
    const arithmeticFunction = "function bump (( n++ )) && pnpm test";
    const subshellFunction = "function sub() (echo one; echo two)";
    const posixConditionalFunction = "plain() if true; then echo ok; fi";
    const negatedDoubleBracket = "! [[ -f a && -f b ]] && pnpm test";
    const timedNegatedDoubleBracket = "time -p ! [[ -n x ]]";
    const negatedTimedDoubleBracket = "! time [[ -n x ]]";
    const operatorTimedSubshell = "time(echo one; echo two)";
    const operatorArithmeticFunction = "function bump(( n++ )) && pnpm test";

    for (const command of [
      loop,
      conditional,
      subshell,
      functionBody,
      functionKeyword,
      hyphenatedFunction,
      namespacedFunction,
      "deploy-prod() { echo one; echo two; }",
      "log::info() { echo one; echo two; }",
      selectLoop,
      "coproc worker { echo one; echo two; }",
      "coproc (echo one; echo two)",
      doubleBracket,
      pipedSelect,
      pipedDoubleBracket,
      backgroundSelect,
      stderrPipedSelect,
      pipedFunction,
      conditionalFunction,
      doubleBracketFunction,
      arithmeticFunction,
      subshellFunction,
      "function worker (echo one; echo two)",
      "function worker(echo one; echo two)",
      posixConditionalFunction,
      negatedDoubleBracket,
      timedNegatedDoubleBracket,
      negatedTimedDoubleBracket,
      operatorTimedSubshell,
      operatorArithmeticFunction,
      "time -- if true; then echo one; echo two; fi",
    ]) {
      expect(splitTopLevelStages(command)).toEqual([command]);
      expect(
        formatToolDetail(
          resolveToolDisplay({ name: "exec", args: { command }, detailMode: "explain" }),
        ),
      ).toBe(command);
    }

    for (const command of [
      "(( ready && enabled )) && pnpm test",
      "time (( ready || fallback )) && pnpm test",
      ["(\\", "( ready && enabled )) && pnpm test"].join("\n"),
      ["echo $\\", "(( ready && enabled )) && pnpm test"].join("\n"),
      "time(( n++ )) && pnpm test",
      "time -p(( n++ )) && pnpm test",
      "!(( n++ )) && pnpm test",
      "time -p -- (( n++ )) && pnpm test",
    ]) {
      const separatorIndex = command.lastIndexOf(" && ");
      expect(splitTopLevelStages(command)).toEqual([command.slice(0, separatorIndex), "pnpm test"]);
    }

    for (const command of [
      ["true && \\", "if true; then echo ok; fi"].join("\n"),
      ["printf x | \\", "select d in a b; do break; done"].join("\n"),
      ["true && \\\\", "if true; then echo ok; fi"].join("\n"),
    ]) {
      expect(splitTopLevelStages(command)).toEqual([command]);
    }

    for (const quoted of [
      "printf '%s' '; if ' && pnpm test",
      "printf '%s' 'function f { echo; }' && pnpm test",
      "printf '%s' 'select d; do echo; done' && pnpm test",
      "printf '%s' '[[ a && b ]]' && pnpm test",
      "printf '%s' $'can\\'t; if literal' && pnpm test",
      ["printf '%s' $\\", "'can\\'t; if literal' && pnpm test"].join("\n"),
    ]) {
      expect(splitTopLevelStages(quoted)).toEqual([
        quoted.slice(0, quoted.lastIndexOf(" && ")),
        "pnpm test",
      ]);
      expect(
        formatToolDetail(
          resolveToolDisplay({ name: "exec", args: { command: quoted }, detailMode: "explain" }),
        ),
      ).toBe("print text → run tests");
    }

    for (const command of [
      "select-editor --version && pnpm test",
      "coprocess --version && pnpm test",
      "[[helper arg && pnpm test",
      '"x"select --version && pnpm test',
      "select'' --version && pnpm test",
      'selec"t" --version && pnpm test',
    ]) {
      expect(splitTopLevelStages(command)).toEqual([
        command.slice(0, command.lastIndexOf(" && ")),
        "pnpm test",
      ]);
    }

    for (const command of [
      "function f{ echo one; echo two; }",
      "function f {not-a-body; echo two; }",
      "printf x >& select",
      "printf x &> select",
      "printf x >| select",
    ]) {
      expect(hasShellCompoundCommand(command)).toBe(false);
    }
  });

  it("keeps normal search patterns concise", () => {
    for (const [command, expected] of [
      ['rg "foo|bar" src/agents', 'search "foo|bar" in src/agents'],
      ["rg 'search engine' src/agents", 'search "search engine" in src/agents'],
      ["rg 'search textual data' src/agents", 'search "search textual data" in src/agents'],
      ["rg 'research text in docs' src/agents", 'search "research text in docs" in src/agents'],
    ]) {
      expect(
        formatToolDetail(
          resolveToolDisplay({ name: "exec", args: { command }, detailMode: "explain" }),
        ),
      ).toBe(expected);
    }
  });

  it("uses a neutral label for recursive or malformed search patterns", () => {
    for (const command of [
      `rg 'search "foo" in src/agents' src`,
      `rg 'Bash failed: search "foo" in src|search "bar"' src`,
      `rg 'run printf -> search "foo" in src' src`,
      "rg 'search text' src",
      "rg 'search text in src/agents' src",
      "rg 'foo|search text in src/agents' src",
      "rg 'run printf -> search text' src",
      "rg 'line1\nline2' src",
      "rg 'line with trailing newline\n' src",
      "rg '`generated command`' src",
      `rg '${"x".repeat(121)}' src`,
      `rg '${" ".repeat(121)}x' src`,
    ]) {
      expect(
        formatToolDetail(
          resolveToolDisplay({ name: "exec", args: { command }, detailMode: "explain" }),
        ),
      ).toBe("search text in src");
    }
  });

  it("sanitizes recursive search patterns inside pipelines", () => {
    expect(
      formatToolDetail(
        resolveToolDisplay({
          name: "exec",
          args: { command: `printf x | rg 'search "foo" in src' .` },
          detailMode: "explain",
        }),
      ),
    ).toBe("print text -> search text in .");
  });

  it("moves cd path to context suffix and appends raw command", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "exec",
        args: { command: "cd ~/my-project && npm install" },
      }),
    );

    expect(detail).toBe("install dependencies (in ~/my-project), `cd ~/my-project && npm install`");
  });

  it("omits raw command details in explain mode", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "exec",
        args: { command: "cd ~/my-project && npm install" },
        detailMode: "explain",
      }),
    );

    expect(detail).toBe("install dependencies (in ~/my-project)");
  });

  it("uses compact workspace markers for common workspace paths", () => {
    expect(
      formatToolDetail(
        resolveToolDisplay({
          name: "bash",
          args: { command: "git fetch", workdir: "/Users/peter/mantis-workspace/openclaw" },
          detailMode: "explain",
        }),
      ),
    ).toBe("fetch git changes (agent)");

    expect(
      formatToolDetail(
        resolveToolDisplay({
          name: "bash",
          args: { command: "git status", workdir: "/Users/peter/Projects/openclaw" },
          detailMode: "explain",
        }),
      ),
    ).toBe("check git status (repo)");

    expect(
      formatToolDetail(
        resolveToolDisplay({
          name: "bash",
          args: {
            command: "command -v discrawl",
            workdir: "/root/.openclaw/sandboxes/agent-clawsweeper-sandbox-discor-766423d0",
          },
          detailMode: "explain",
        }),
      ),
    ).toBe("run command");
  });

  it("omits bash and exec names from compact tool summaries", () => {
    expect(
      formatToolSummary(
        resolveToolDisplay({
          name: "bash",
          args: { command: "git fetch", workdir: "/Users/peter/mantis-workspace/openclaw" },
          detailMode: "explain",
        }),
      ),
    ).toBe("🛠️ fetch git changes (agent)");

    expect(
      formatToolSummary(
        resolveToolDisplay({
          name: "web_search",
          args: { query: "OpenClaw docs" },
        }),
      ),
    ).toBe('🔎 Web Search: for "OpenClaw docs"');
  });

  it("moves cd path to context suffix with multiple stages and raw command", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "exec",
        args: { command: "cd ~/my-project && npm install && npm test" },
      }),
    );

    expect(detail).toBe(
      "install dependencies → run tests (in ~/my-project), `cd ~/my-project && npm install && npm test`",
    );
  });

  it("moves pushd path to context suffix and appends raw command", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "exec",
        args: { command: "pushd /tmp && git status" },
      }),
    );

    expect(detail).toBe("check git status (in /tmp), `pushd /tmp && git status`");
  });

  it("clears inferred cwd when popd is stripped from preamble", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "exec",
        args: { command: "pushd /tmp && popd && npm install" },
      }),
    );

    expect(detail).toBe("install dependencies, `pushd /tmp && popd && npm install`");
  });

  it("moves cd path to context suffix with || separator", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "exec",
        args: { command: "cd /app || npm install" },
      }),
    );

    // || means npm install runs when cd FAILS — cd should NOT be stripped as preamble.
    // Both stages are summarized; cd is not treated as context prefix.
    expect(detail).toMatch(/^run cd \/app → install dependencies/);
  });

  it("explicit workdir takes priority over cd path", () => {
    const detail = formatToolDetail(
      resolveToolDisplay({
        name: "exec",
        args: { command: "cd /tmp && npm install", workdir: "/app" },
      }),
    );

    expect(detail).toBe("install dependencies (in /app), `cd /tmp && npm install`");
  });
});
