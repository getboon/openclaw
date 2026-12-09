// PDF tool tests cover model discovery, input validation, managed inbound refs,
// native document providers, extraction fallback, and model-facing schema.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/config.js";
import * as pdfExtractModule from "../../media/pdf-extract.js";
import * as webMedia from "../../media/web-media.js";
import { withEnvAsync } from "../../test-utils/env.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import * as modelAuth from "../model-auth.js";
import { createContainerWorkspaceSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import * as pdfNativeProviders from "./pdf-native-providers.js";
import * as pdfModelConfigModule from "./pdf-tool.model-config.js";
import {
  createPdfToolInfraStub,
  FAKE_PDF_MEDIA,
  resetPdfToolAuthEnv,
  withTempPdfAgentDir,
} from "./pdf-tool.test-support.js";

const completeMock = vi.hoisted(() => vi.fn());
const registerProviderStreamForModelMock = vi.hoisted(() => vi.fn());
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

vi.mock("../../llm/stream.js", async () => {
  const actual = await vi.importActual<typeof import("../../llm/stream.js")>("../../llm/stream.js");
  return {
    ...actual,
    complete: completeMock,
  };
});

vi.mock("../provider-stream.js", () => ({
  registerProviderStreamForModel: registerProviderStreamForModelMock,
}));

const { stubPdfToolInfra } = createPdfToolInfraStub(completeMock);

type PdfToolModule = typeof import("./pdf-tool.js");
let createPdfTool: PdfToolModule["createPdfTool"];

async function loadCreatePdfTool() {
  if (!createPdfTool) {
    ({ createPdfTool } = await import("./pdf-tool.js"));
  }
  return createPdfTool;
}

const ANTHROPIC_PDF_MODEL = "anthropic/claude-opus-4-6";
const OPENAI_PDF_MODEL = "openai/gpt-5.4-mini";
const CODEX_PDF_MODEL = "openai/gpt-5.4";

function requirePdfTool(
  tool: Awaited<ReturnType<typeof loadCreatePdfTool>> extends (...args: any[]) => infer R
    ? R
    : never,
) {
  expect(typeof tool?.execute).toBe("function");
  if (!tool) {
    throw new Error("expected pdf tool");
  }
  return tool;
}

type PdfToolInstance = ReturnType<typeof requirePdfTool>;

async function withConfiguredPdfTool(
  run: (tool: PdfToolInstance, agentDir: string) => Promise<void>,
) {
  await withTempPdfAgentDir(async (agentDir) => {
    const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
    const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));
    await run(tool, agentDir);
  });
}

function withPdfModel(primary: string): OpenClawConfig {
  return {
    agents: { defaults: { pdfModel: { primary } } },
  } as OpenClawConfig;
}

function withDefaultModel(primary: string): OpenClawConfig {
  return {
    agents: { defaults: { model: { primary } } },
  } as OpenClawConfig;
}

function expectFields(value: unknown, expected: Record<string, unknown>): void {
  if (!value || typeof value !== "object") {
    throw new Error("expected fields object");
  }
  const record = value as Record<string, unknown>;
  for (const [key, expectedValue] of Object.entries(expected)) {
    expect(record[key], key).toEqual(expectedValue);
  }
}

function firstMockCall(mock: { mock: { calls: unknown[][] } }, label: string): unknown[] {
  const call = mock.mock.calls.at(0);
  if (!call) {
    throw new Error(`expected ${label} to be called`);
  }
  return call;
}

function firstCompletionContext(): { systemPrompt?: string } | undefined {
  const [, context] = firstMockCall(completeMock, "complete") as [
    unknown,
    { systemPrompt?: string } | undefined,
  ];
  return context;
}

async function withManagedInboundPdf(
  run: (params: { stateDir: string; mediaId: string; mediaPath: string }) => Promise<void>,
) {
  // Managed inbound PDFs live under state and may be addressed by claim-check
  // IDs or absolute paths even when workspace-only policy is active.
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-pdf-managed-inbound-"));
  const inboundDir = path.join(stateDir, "media", "inbound");
  const mediaId = "claim-check-test.pdf";
  const mediaPath = path.join(inboundDir, mediaId);
  await fs.mkdir(inboundDir, { recursive: true });
  await fs.writeFile(mediaPath, FAKE_PDF_MEDIA.buffer);
  try {
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      await run({ stateDir, mediaId, mediaPath });
    });
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

describe("createPdfTool", () => {
  const priorFetch = global.fetch;

  beforeEach(() => {
    resetPdfToolAuthEnv();
    completeMock.mockReset();
    registerProviderStreamForModelMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    global.fetch = priorFetch;
  });

  it("returns null without agentDir and no explicit config", async () => {
    expect((await loadCreatePdfTool())()).toBeNull();
  });

  it("throws when agentDir missing but explicit config present", async () => {
    const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
    const createTool = await loadCreatePdfTool();
    expect(() => createTool({ config: cfg })).toThrow("requires agentDir");
  });

  it("creates tool when a PDF model is configured", async () => {
    await withConfiguredPdfTool(async (tool) => {
      expect(tool.name).toBe("pdf");
      expect(tool.label).toBe("PDF");
      expect(tool.description).toContain("Analyze PDF(s)");
    });
  });

  it("auto-selects Bedrock PDF models with AWS SDK auth", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      vi.stubEnv("AWS_PROFILE", "");
      vi.stubEnv("AWS_ACCESS_KEY_ID", "");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "");
      vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "");
      const cfg: OpenClawConfig = {
        agents: { defaults: { model: { primary: "amazon-bedrock/text-1" } } },
        models: {
          mode: "replace",
          providers: {
            "amazon-bedrock": {
              baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
              auth: "aws-sdk",
              api: "bedrock-converse-stream",
              models: [
                {
                  id: "text-1",
                  name: "Bedrock Text",
                  input: ["text"],
                  contextWindow: 16_000,
                  maxTokens: 4_096,
                  reasoning: false,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
                {
                  id: "vision-1",
                  name: "Bedrock Vision",
                  input: ["text", "image"],
                  contextWindow: 16_000,
                  maxTokens: 4_096,
                  reasoning: false,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        },
      };

      const tool = (await loadCreatePdfTool())({ config: cfg, agentDir });
      expect(typeof tool?.execute).toBe("function");
    });
  });

  it("defers automatic model config resolution during registration (#76644)", async () => {
    const resolveSpy = vi.spyOn(pdfModelConfigModule, "resolvePdfModelConfigForTool");
    const cfg = withDefaultModel("openai/gpt-5.4");
    const authProfileStore = {
      version: 1,
      profiles: {
        "anthropic:default": {
          type: "api_key",
          provider: "anthropic",
          key: "fixture",
        },
      },
    } satisfies AuthProfileStore;
    const createTool = await loadCreatePdfTool();
    await withTempPdfAgentDir(async (agentDir) => {
      expect(
        createTool({
          config: cfg,
          agentDir,
          authProfileStore,
          deferAutoModelResolution: true,
        })?.name,
      ).toBe("pdf");
      expect(resolveSpy).not.toHaveBeenCalled();
    });
    resolveSpy.mockRestore();
  });

  it("keeps explicit model config resolution eager even when automatic resolution is deferred", async () => {
    const resolveSpy = vi.spyOn(pdfModelConfigModule, "resolvePdfModelConfigForTool");
    const createTool = await loadCreatePdfTool();
    await withTempPdfAgentDir(async (agentDir) => {
      expect(
        createTool({
          config: withPdfModel(ANTHROPIC_PDF_MODEL),
          agentDir,
          deferAutoModelResolution: true,
        })?.name,
      ).toBe("pdf");
      expect(resolveSpy).toHaveBeenCalledTimes(1);
    });
    resolveSpy.mockRestore();
  });

  it("resolves deferred model config on execution before loading PDFs", async () => {
    const resolveSpy = vi
      .spyOn(pdfModelConfigModule, "resolvePdfModelConfigForTool")
      .mockReturnValue(null);
    const loadSpy = vi.spyOn(webMedia, "loadWebMediaRaw");
    const createTool = await loadCreatePdfTool();
    const cfg = withDefaultModel("openai/gpt-5.4");
    await withTempPdfAgentDir(async (agentDir) => {
      const tool = requirePdfTool(
        createTool({
          config: cfg,
          agentDir,
          deferAutoModelResolution: true,
        }),
      );
      await expect(
        tool.execute("t1", {
          prompt: "summarize",
          pdf: "/tmp/doc.pdf",
        }),
      ).rejects.toThrow("No PDF model configured.");
    });
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).not.toHaveBeenCalled();
    resolveSpy.mockRestore();
  });

  it("rejects when no pdf input provided", async () => {
    await withConfiguredPdfTool(async (tool) => {
      await expect(tool.execute("t1", { prompt: "test" })).rejects.toThrow("pdf required");
    });
  });

  it("rejects too many PDFs", async () => {
    await withConfiguredPdfTool(async (tool) => {
      const manyPdfs = Array.from({ length: 15 }, (_, i) => `/tmp/doc${i}.pdf`);
      const result = await tool.execute("t1", { prompt: "test", pdfs: manyPdfs });
      expectFields(result.details, { error: "too_many_pdfs" });
    });
  });

  it("rejects invalid maxBytesMb before loading PDFs", async () => {
    await withConfiguredPdfTool(async (tool) => {
      const loadSpy = vi.spyOn(webMedia, "loadWebMediaRaw");

      await expect(
        tool.execute("t1", {
          prompt: "test",
          pdf: "/tmp/doc.pdf",
          maxBytesMb: 0,
        }),
      ).rejects.toThrow("maxBytesMb must be greater than 0");
      expect(loadSpy).not.toHaveBeenCalled();
    });
  });

  it("passes validated maxBytesMb to PDF loading", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      const { loadSpy } = await stubPdfToolInfra(agentDir, {
        provider: "anthropic",
        input: ["text", "document"],
      });
      vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");
      const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      await tool.execute("t1", {
        prompt: "summarize",
        pdf: "/tmp/doc.pdf",
        maxBytesMb: "0.5",
      });

      const [, loadOptions] = firstMockCall(loadSpy, "loadWebMediaRaw");
      expectFields(loadOptions, { maxBytes: 524_288 });
      expect(modelAuth.getApiKeyForModelCore).toHaveBeenCalledWith(
        expect.objectContaining({ secretSentinels: true }),
      );
    });
  });

  it("clamps a configured pdfMaxMb down to the engine ceiling", async () => {
    // The fleet configures 1024MB, which PDFium's 2GiB WASM heap cannot honor.
    await withTempPdfAgentDir(async (agentDir) => {
      const { loadSpy } = await stubPdfToolInfra(agentDir, { provider: "anthropic" });
      vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");
      const cfg = {
        agents: { defaults: { pdfModel: { primary: ANTHROPIC_PDF_MODEL }, pdfMaxMb: 1024 } },
      } as OpenClawConfig;
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      await tool.execute("t1", { prompt: "summarize", pdf: "/tmp/doc.pdf" });

      const [, loadOptions] = firstMockCall(loadSpy, "loadWebMediaRaw");
      expectFields(loadOptions, { maxBytes: 768 * 1024 * 1024 });
    });
  });

  it("processes a PDF past the V8 base64 ceiling without encoding it", async () => {
    // 385MiB is over the hard 384MB limit: base64 inflates 4/3 and V8 caps a string at
    // 0x1fffffe8 chars, so any toString("base64") on this buffer throws rather than
    // merely wasting memory. allocUnsafe leaves the pages untouched, so the fixture is
    // cheap unless something actually reads it.
    const oversized = Buffer.allocUnsafe(385 * 1024 * 1024);
    await withTempPdfAgentDir(async (agentDir) => {
      const { loadSpy } = await stubPdfToolInfra(agentDir, { provider: "anthropic" });
      loadSpy.mockResolvedValue({
        kind: "document",
        buffer: oversized,
        contentType: "application/pdf",
        fileName: "compiled-bid-set.pdf",
      } as never);
      const nativeSpy = vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf");
      const extractSpy = vi
        .spyOn(pdfExtractModule, "extractPdfContent")
        .mockResolvedValue({ text: "Sheet index", images: [] });
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "bid set summary" }],
      } as never);
      const toStringSpy = vi.spyOn(Buffer.prototype, "toString");

      const cfg = {
        agents: {
          defaults: { pdfModel: { primary: ANTHROPIC_PDF_MODEL }, pdfMaxMb: 512 },
        },
      } as OpenClawConfig;
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      const result = await tool.execute("t1", {
        prompt: "list the sheets",
        pdf: "/tmp/compiled-bid-set.pdf",
      });

      // Native inline is skipped, so the run completes through local extraction.
      expect(result.content).toEqual([{ type: "text", text: "bid set summary" }]);
      expectFields(result.details, { native: false });
      expect(nativeSpy).not.toHaveBeenCalled();
      expect(extractSpy).toHaveBeenCalledTimes(1);

      // No allocation proportional to the file: nothing base64-encodes the PDF bytes.
      const encodedFileSized = toStringSpy.mock.calls.some((args, index) => {
        // contexts, not instances: vitest documents `instances` as receivers from `new`,
        // and this needs the `this` of each call.
        const target = toStringSpy.mock.contexts[index] as Buffer | undefined;
        return args[0] === "base64" && (target?.byteLength ?? 0) > 64 * 1024 * 1024;
      });
      expect(encodedFileSized).toBe(false);
    });
  });

  it("skips native inline when several PDFs each fit the cap but their one request does not", async () => {
    // All PDFs in a call share ONE provider request, so the budget is their combined
    // encoded size. 3 x 12MiB raw = 36MiB -> 48MiB base64, over anthropic's 32MB request
    // cap, while every individual file is far under it. A per-file check passes this and
    // builds a 48MiB string; the aggregate check must not.
    const perFile = Buffer.allocUnsafe(12 * 1024 * 1024);
    await withTempPdfAgentDir(async (agentDir) => {
      const { loadSpy } = await stubPdfToolInfra(agentDir, { provider: "anthropic" });
      loadSpy.mockResolvedValue({
        kind: "document",
        buffer: perFile,
        contentType: "application/pdf",
        fileName: "sheet.pdf",
      } as never);
      const nativeSpy = vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf");
      const extractSpy = vi
        .spyOn(pdfExtractModule, "extractPdfContent")
        .mockResolvedValue({ text: "Sheet index", images: [] });
      completeMock.mockResolvedValue({
        stopReason: "stop",
        content: [{ type: "text", text: "combined summary" }],
      } as never);

      const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      const result = await tool.execute("t1", {
        prompt: "list the sheets",
        pdfs: ["/tmp/a.pdf", "/tmp/b.pdf", "/tmp/c.pdf"],
      });

      expect(result.content).toEqual([{ type: "text", text: "combined summary" }]);
      expectFields(result.details, { native: false });
      expect(nativeSpy).not.toHaveBeenCalled();
      expect(extractSpy).toHaveBeenCalledTimes(3);
    });
  });

  it("loads workspace-relative PDFs from workspaceDir", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      const workspaceDir = path.join(agentDir, "workspace");
      const relativePdf = path.join("docs", "guide.pdf");
      const workspaceBytes = Buffer.from("%PDF-1.4 workspace payload", "utf8");
      await fs.mkdir(path.join(workspaceDir, "docs"), { recursive: true });
      await fs.writeFile(path.join(workspaceDir, relativePdf), workspaceBytes);
      await stubPdfToolInfra(agentDir, {
        mockLoad: false,
        provider: "anthropic",
        input: ["text", "document"],
      });
      const nativeSpy = vi
        .spyOn(pdfNativeProviders, "anthropicAnalyzePdf")
        .mockResolvedValue("native summary");
      const tool = requirePdfTool(
        (await loadCreatePdfTool())({
          config: withPdfModel(ANTHROPIC_PDF_MODEL),
          agentDir,
          workspaceDir,
          fsPolicy: { workspaceOnly: true },
        }),
      );

      const result = await tool.execute("t1", {
        prompt: "summarize",
        pdf: relativePdf,
      });

      const analyzed = nativeSpy.mock.calls[0]?.[0];
      expect(analyzed?.pdfs[0]?.base64).toBe(workspaceBytes.toString("base64"));
      expect(result.content).toEqual([{ type: "text", text: "native summary" }]);
    });
  });

  it("respects fsPolicy.workspaceOnly for non-sandbox pdf paths", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-pdf-ws-"));
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-pdf-out-"));
      try {
        const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
        const tool = requirePdfTool(
          (await loadCreatePdfTool())({
            config: cfg,
            agentDir,
            workspaceDir,
            fsPolicy: { workspaceOnly: true },
          }),
        );

        const outsidePdf = path.join(outsideDir, "secret.pdf");
        await fs.writeFile(outsidePdf, "%PDF-1.4 fake");

        const deniedResult = (await tool.execute("t1", {
          prompt: "test",
          pdf: outsidePdf,
        })) as { details?: Record<string, unknown> };
        expect(deniedResult.details?.status).toBe("denied");
        expect(deniedResult.details?.error).toBe("media_path_not_allowed");
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    });
  });

  it("resolves a relative pdf path against workspaceDir", async () => {
    // Regression test: a relative path like "projects/doc.pdf" must resolve
    // against the agent workspace instead of the gateway process cwd.
    await withTempPdfAgentDir(async (agentDir) => {
      const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-pdf-ws-"));
      try {
        const subdir = path.join(workspaceDir, "projects");
        await fs.mkdir(subdir, { recursive: true });
        await fs.writeFile(path.join(subdir, "doc.pdf"), FAKE_PDF_MEDIA.buffer);

        const { loadSpy } = await stubPdfToolInfra(agentDir, {
          mockLoad: false,
          provider: "anthropic",
          input: ["text", "document"],
        });
        vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");
        const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
        const tool = requirePdfTool(
          (await loadCreatePdfTool())({
            config: cfg,
            agentDir,
            workspaceDir,
          }),
        );

        const result = await tool.execute("t1", {
          prompt: "summarize",
          pdf: "projects/doc.pdf",
        });

        const [loadRef, loadOptions] = firstMockCall(loadSpy, "loadWebMediaRaw");
        expect(loadRef).toBe("projects/doc.pdf");
        expectFields(loadOptions, { workspaceDir });
        expect(result.content).toEqual([{ type: "text", text: "native summary" }]);
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  it("still rejects a relative pdf path that escapes the workspace", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-pdf-ws-"));
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-pdf-out-"));
      try {
        const outsidePdf = path.join(outsideDir, "secret.pdf");
        await fs.writeFile(outsidePdf, "%PDF-1.4 fake");
        const relativeEscape = path.relative(workspaceDir, outsidePdf);

        const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
        const tool = requirePdfTool(
          (await loadCreatePdfTool())({
            config: cfg,
            agentDir,
            workspaceDir,
            fsPolicy: { workspaceOnly: true },
          }),
        );

        const deniedResult = (await tool.execute("t1", {
          prompt: "test",
          pdf: relativeEscape,
        })) as { details?: Record<string, unknown> };
        expect(deniedResult.details?.status).toBe("denied");
        expect(deniedResult.details?.error).toBe("media_path_not_allowed");
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    });
  });

  it("rejects unsupported scheme references", async () => {
    await withConfiguredPdfTool(async (tool) => {
      const result = await tool.execute("t1", {
        prompt: "test",
        pdf: "ftp://example.com/doc.pdf",
      });
      expectFields(result.details, { error: "unsupported_pdf_reference" });
    });
  });

  it("resolves media://inbound PDF refs", async () => {
    await withManagedInboundPdf(async ({ mediaId }) => {
      await withTempPdfAgentDir(async (agentDir) => {
        const { loadSpy } = await stubPdfToolInfra(agentDir, {
          mockLoad: false,
          provider: "anthropic",
          input: ["text", "document"],
        });
        vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");
        const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
        const tool = requirePdfTool(
          (await loadCreatePdfTool())({
            config: cfg,
            agentDir,
            fsPolicy: { workspaceOnly: true },
          }),
        );

        const result = await tool.execute("t1", {
          prompt: "summarize",
          pdf: `media://inbound/${mediaId}`,
        });

        const [loadRef, loadOptions] = firstMockCall(loadSpy, "loadWebMediaRaw");
        expect(loadRef).toBe(`media://inbound/${mediaId}`);
        expectFields(loadOptions, { localRoots: [] });
        expect(result.content).toEqual([{ type: "text", text: "native summary" }]);
        expectFields(result.details, {
          native: true,
          model: ANTHROPIC_PDF_MODEL,
        });
      });
    });
  });

  it.each(["file:///workspace/doc.pdf", "FILE:/workspace/doc.pdf"])(
    "reads a mounted PDF from %s",
    async (pdf) => {
      await withTempPdfAgentDir(async (agentDir) => {
        const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-pdf-sandbox-"));
        try {
          await fs.writeFile(path.join(workspaceDir, "doc.pdf"), FAKE_PDF_MEDIA.buffer);
          await stubPdfToolInfra(agentDir, {
            mockLoad: false,
            provider: "anthropic",
            input: ["text", "document"],
          });
          vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");
          const tool = requirePdfTool(
            (await loadCreatePdfTool())({
              config: withPdfModel(ANTHROPIC_PDF_MODEL),
              agentDir,
              workspaceDir,
              sandbox: {
                root: workspaceDir,
                bridge: createContainerWorkspaceSandboxFsBridge(workspaceDir),
              },
              fsPolicy: { workspaceOnly: true },
            }),
          );

          const result = await tool.execute("t1", { prompt: "summarize", pdf });
          expect(result.content).toEqual([{ type: "text", text: "native summary" }]);
        } finally {
          await fs.rm(workspaceDir, { recursive: true, force: true });
        }
      });
    },
  );

  it("resolves a producer-staged bare PDF handle", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      const workspaceDir = tempDirs.make("openclaw-pdf-sandbox-");
      const stagedPath = "media/inbound/openclaw-staged-proof/input-file_upload.pdf";
      await fs.mkdir(path.dirname(path.join(workspaceDir, stagedPath)), { recursive: true });
      await fs.writeFile(path.join(workspaceDir, stagedPath), FAKE_PDF_MEDIA.buffer);
      await stubPdfToolInfra(agentDir, {
        mockLoad: false,
        provider: "anthropic",
        input: ["text", "document"],
      });
      vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");
      const tool = requirePdfTool(
        (await loadCreatePdfTool())({
          config: withPdfModel(ANTHROPIC_PDF_MODEL),
          agentDir,
          workspaceDir,
          sandbox: {
            root: workspaceDir,
            bridge: createContainerWorkspaceSandboxFsBridge(workspaceDir),
            stagedMediaPaths: new Map([["file_upload", stagedPath]]),
          },
          fsPolicy: { workspaceOnly: true },
        }),
      );

      const result = await tool.execute("t1", { prompt: "summarize", pdf: "file_upload" });

      expect(result.content).toEqual([{ type: "text", text: "native summary" }]);
      expect(result.details).toMatchObject({ rewrittenFrom: "file_upload" });
    });
  });

  it("passes web_fetch SSRF policy when loading remote PDFs", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      const { loadSpy } = await stubPdfToolInfra(agentDir, {
        provider: "anthropic",
        input: ["text", "document"],
      });
      vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");
      const cfg: OpenClawConfig = {
        ...withPdfModel(ANTHROPIC_PDF_MODEL),
        tools: {
          web: {
            fetch: {
              ssrfPolicy: { allowRfc2544BenchmarkRange: true },
            },
          },
        },
      };
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      await tool.execute("t1", {
        prompt: "summarize",
        pdf: "http://198.18.0.153/doc.pdf",
      });

      const [loadRef, loadOptions] = firstMockCall(loadSpy, "loadWebMediaRaw");
      expect(loadRef).toBe("http://198.18.0.153/doc.pdf");
      expectFields(loadOptions, {
        readIdleTimeoutMs: 120_000,
        ssrfPolicy: { allowRfc2544BenchmarkRange: true },
      });
    });
  });

  it("passes the shared remote read idle timeout when loading remote PDFs", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      const { loadSpy } = await stubPdfToolInfra(agentDir, {
        provider: "anthropic",
        input: ["text", "document"],
      });
      vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");
      const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      await tool.execute("t1", {
        prompt: "summarize",
        pdf: "https://example.com/stalled.pdf",
      });

      const [loadRef, loadOptions] = firstMockCall(loadSpy, "loadWebMediaRaw");
      expect(loadRef).toBe("https://example.com/stalled.pdf");
      expectFields(loadOptions, {
        readIdleTimeoutMs: 120_000,
      });
    });
  });

  it("allows managed inbound absolute PDF paths when workspaceOnly is enabled", async () => {
    await withManagedInboundPdf(async ({ mediaPath }) => {
      await withTempPdfAgentDir(async (agentDir) => {
        const { loadSpy } = await stubPdfToolInfra(agentDir, {
          mockLoad: false,
          provider: "anthropic",
          input: ["text", "document"],
        });
        vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");
        const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
        const tool = requirePdfTool(
          (await loadCreatePdfTool())({
            config: cfg,
            agentDir,
            fsPolicy: { workspaceOnly: true },
          }),
        );

        await tool.execute("t1", {
          prompt: "summarize",
          pdf: mediaPath,
        });

        const [loadRef, loadOptions] = firstMockCall(loadSpy, "loadWebMediaRaw");
        expect(loadRef).toBe(mediaPath);
        expect(loadOptions).toBeTypeOf("object");
      });
    });
  });

  it.each([
    ["1.5", "1.5"],
    ["1,2.5", "2.5"],
    [`1,${String(Number.MAX_SAFE_INTEGER + 1)}`, String(Number.MAX_SAFE_INTEGER + 1)],
  ])(
    "rejects invalid page selection %s before loading or fallback extraction",
    async (pages, invalidPage) => {
      await withTempPdfAgentDir(async (agentDir) => {
        const { loadSpy } = await stubPdfToolInfra(agentDir, {
          provider: "openai",
          api: "openai-responses",
          input: ["text"],
        });
        const extractSpy = vi.spyOn(pdfExtractModule, "extractPdfContent").mockResolvedValue({
          text: "Extracted content",
          images: [],
        });
        const cfg = withPdfModel(OPENAI_PDF_MODEL);
        const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

        await expect(
          tool.execute("t1", {
            prompt: "summarize",
            pdf: "/tmp/doc.pdf",
            pages,
          }),
        ).rejects.toThrow(`Invalid page number: "${invalidPage}"`);
        expect(loadSpy).not.toHaveBeenCalled();
        expect(extractSpy).not.toHaveBeenCalled();
        expect(completeMock).not.toHaveBeenCalled();
      });
    },
  );

  it("rejects password parameter for native PDF providers", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, { provider: "anthropic", input: ["text", "document"] });
      const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      await expect(
        tool.execute("t1", {
          prompt: "summarize",
          pdf: "/tmp/doc.pdf",
          password: "test-password",
        }),
      ).rejects.toThrow("password is not supported with native PDF providers");
    });
  });

  it("uses extraction fallback for non-native models", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, {
        provider: "openai",
        api: "openai-responses",
        input: ["text"],
      });
      const extractSpy = vi.spyOn(pdfExtractModule, "extractPdfContent").mockResolvedValue({
        text: "Extracted content",
        images: [],
      });
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "fallback summary" }],
      } as never);

      const cfg = withPdfModel(OPENAI_PDF_MODEL);
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      const result = await tool.execute("t1", {
        prompt: "summarize",
        pdf: "/tmp/doc.pdf",
      });

      expect(extractSpy).toHaveBeenCalledTimes(1);
      expect(result.content).toEqual([{ type: "text", text: "fallback summary" }]);
      expectFields(result.details, {
        native: false,
        model: OPENAI_PDF_MODEL,
      });
      expect(firstCompletionContext()?.systemPrompt).toBeUndefined();
    });
  });

  it("reads a 59-page PDF in bounded batches and reports complete coverage", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, {
        provider: "openai",
        api: "openai-responses",
        input: ["text"],
      });
      const extractSpy = vi
        .spyOn(pdfExtractModule, "extractPdfContent")
        .mockImplementation(async ({ pageNumbers }) => {
          const requestedPages = pageNumbers ?? [];
          return {
            text: `Sheets ${requestedPages.at(0)}-${requestedPages.at(-1)}`,
            images: [],
            coverage: {
              documentPageCount: 59,
              requestedPages,
              pagesProcessed: requestedPages,
              complete: requestedPages.length === 59,
              textChars: 20,
              textBytes: 20,
              maxTextChars: 200_000,
              truncationReasons: requestedPages.length === 59 ? [] : ["page_limit"],
            },
          };
        });
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "E4.101 and S-301 are present." }],
      } as never);

      const cfg = {
        agents: {
          defaults: {
            pdfModel: { primary: OPENAI_PDF_MODEL },
            pdfMaxPages: 120,
          },
        },
      } as OpenClawConfig;
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      const result = await tool.execute("t1", {
        prompt: "List every discipline and sheet.",
        pdf: "/tmp/merged-set.pdf",
      });

      expect(extractSpy).toHaveBeenCalledTimes(6);
      expect(extractSpy.mock.calls.map(([args]) => args.pageNumbers)).toEqual([
        Array.from({ length: 10 }, (_, index) => index + 1),
        Array.from({ length: 10 }, (_, index) => index + 11),
        Array.from({ length: 10 }, (_, index) => index + 21),
        Array.from({ length: 10 }, (_, index) => index + 31),
        Array.from({ length: 10 }, (_, index) => index + 41),
        Array.from({ length: 9 }, (_, index) => index + 51),
      ]);
      expect(completeMock).toHaveBeenCalledTimes(7);
      expect(result.content).toEqual([
        {
          type: "text",
          text: expect.stringContaining("PDF coverage: processed pages 1-59 of 59."),
        },
      ]);
      expectFields(result.details, {
        native: false,
        status: "ok",
        coverage: [
          expect.objectContaining({
            documentPageCount: 59,
            pagesProcessed: Array.from({ length: 59 }, (_, index) => index + 1),
            complete: true,
            truncationReasons: [],
          }),
        ],
      });
    });
  });

  it("reports progress via onUpdate once per extraction chunk", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, {
        provider: "openai",
        api: "openai-responses",
        input: ["text"],
      });
      vi.spyOn(pdfExtractModule, "extractPdfContent").mockImplementation(
        async ({ pageNumbers }) => {
          const requestedPages = pageNumbers ?? [];
          return {
            text: `Sheets ${requestedPages.at(0)}-${requestedPages.at(-1)}`,
            images: [],
            coverage: {
              documentPageCount: 59,
              requestedPages,
              pagesProcessed: requestedPages,
              complete: requestedPages.length === 59,
              textChars: 20,
              textBytes: 20,
              maxTextChars: 200_000,
              truncationReasons: requestedPages.length === 59 ? [] : ["page_limit"],
            },
          };
        },
      );
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "E4.101 and S-301 are present." }],
      } as never);

      const cfg = {
        agents: {
          defaults: {
            pdfModel: { primary: OPENAI_PDF_MODEL },
            pdfMaxPages: 120,
          },
        },
      } as OpenClawConfig;
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));
      const onUpdateMock = vi.fn();

      await tool.execute(
        "t1",
        { prompt: "List every discipline and sheet.", pdf: "/tmp/merged-set.pdf" },
        undefined,
        onUpdateMock,
      );

      // 6 extraction batches + 6 analysis chunks (59 pages / 10-page
      // batches) = 12 updates: the extraction-phase updates (one per
      // extractPdfContent call, status:"extracting") fire first, in full,
      // before any analysis-phase update (status:"running") — extraction
      // for every batch completes before the per-chunk analysis loop
      // starts. The final synthesis call is NOT inside either loop and
      // must not fire a 13th update.
      expect(onUpdateMock).toHaveBeenCalledTimes(12);

      const extractionUpdates = onUpdateMock.mock.calls.slice(0, 6).map(([u]) => u);
      const analysisUpdates = onUpdateMock.mock.calls.slice(6, 12).map(([u]) => u);

      expect(extractionUpdates[0]).toEqual({
        content: [{ type: "text", text: "Extracted pages 1-10 of 59" }],
        details: { status: "extracting", documentPageCount: 59 },
      });
      expect(extractionUpdates[5]).toEqual({
        content: [{ type: "text", text: "Extracted pages 51-59 of 59" }],
        details: { status: "extracting", documentPageCount: 59 },
      });
      expect(extractionUpdates.every((u) => u.details.status === "extracting")).toBe(true);

      expect(analysisUpdates[0]).toEqual({
        content: [{ type: "text", text: "Read pages 1-10 of 59 (chunk 1/6)" }],
        details: {
          status: "running",
          chunkIndex: 1,
          totalChunks: 6,
          documentPageCount: 59,
        },
      });
      expect(analysisUpdates[5]).toEqual({
        content: [{ type: "text", text: "Read pages 51-59 of 59 (chunk 6/6)" }],
        details: {
          status: "running",
          chunkIndex: 6,
          totalChunks: 6,
          documentPageCount: 59,
        },
      });
      // chunkIndex must be strictly increasing 1..6, in call order, within
      // the analysis phase.
      expect(analysisUpdates.map((u) => u.details.chunkIndex)).toEqual([1, 2, 3, 4, 5, 6]);
    });
  });

  it("reports progress during extraction, before extraction as a whole completes", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, {
        provider: "openai",
        api: "openai-responses",
        input: ["text"],
      });

      // One deferred promise per expected extraction batch (59 pages / 10 =
      // 6 batches). Each extractPdfContent call blocks until its own
      // deferred is resolved, so the test can assert an onUpdate fired for
      // batch N before batch N+1 is even allowed to start -- proving
      // progress arrives DURING extraction (which is what actually resets
      // the activity watchdog for a slow multi-batch extraction), not only
      // after every batch has already finished.
      const deferreds = Array.from({ length: 6 }, () => {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => {
          resolve = r;
        });
        return { promise, resolve };
      });
      let callIndex = 0;

      vi.spyOn(pdfExtractModule, "extractPdfContent").mockImplementation(
        async ({ pageNumbers }) => {
          const thisCall = callIndex++;
          // thisCall is bounded by the 6 deferreds created above (one per batch); safe to assert.
          await deferreds[thisCall]!.promise;
          const requestedPages = pageNumbers ?? [];
          return {
            text: `Sheets ${requestedPages.at(0)}-${requestedPages.at(-1)}`,
            images: [],
            coverage: {
              documentPageCount: 59,
              requestedPages,
              pagesProcessed: requestedPages,
              complete: requestedPages.length === 59,
              textChars: 20,
              textBytes: 20,
              maxTextChars: 200_000,
              truncationReasons: requestedPages.length === 59 ? [] : ["page_limit"],
            },
          };
        },
      );
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "E4.101 and S-301 are present." }],
      } as never);

      const cfg = {
        agents: {
          defaults: {
            pdfModel: { primary: OPENAI_PDF_MODEL },
            pdfMaxPages: 120,
          },
        },
      } as OpenClawConfig;
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));
      const onUpdateMock = vi.fn();

      const executePromise = tool.execute(
        "t1",
        { prompt: "List every discipline and sheet.", pdf: "/tmp/merged-set.pdf" },
        undefined,
        onUpdateMock,
      );

      // Batches 0..4: extraction is still strictly sequential (batch N+1's
      // extractPdfContent doesn't even get called until batch N's resolves),
      // and the analysis phase can't start until every extraction batch is
      // done -- so resolving one batch at a time proves progress arrives
      // incrementally, one update per batch, well before the whole
      // multi-batch extraction (let alone the analysis phase) finishes.
      for (let batch = 0; batch < 5; batch++) {
        expect(onUpdateMock).toHaveBeenCalledTimes(batch);
        deferreds[batch]!.resolve();
        // Don't guess the microtask depth between the deferred resolving
        // and onUpdate firing -- poll until it happens (or the default
        // vi.waitFor timeout fails the test).
        await vi.waitFor(() => {
          expect(onUpdateMock).toHaveBeenCalledTimes(batch + 1);
        });
        expect(onUpdateMock.mock.calls[batch]![0]).toMatchObject({
          details: { status: "extracting" },
        });
      }

      // Resolving the last (6th) extraction batch also unblocks the entire
      // analysis phase in the same tick (nothing else gates it), so there is
      // no meaningful "exactly 6" moment to catch here -- just let the whole
      // execute() settle and check the 6th extraction update landed where
      // expected, at index 5.
      expect(onUpdateMock).toHaveBeenCalledTimes(5);
      deferreds[5]!.resolve();
      await executePromise;
      expect(onUpdateMock.mock.calls[5]![0]).toMatchObject({
        details: { status: "extracting" },
      });
    });
  });

  it("splits a dense batch when the extractor hits the text limit", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, {
        provider: "openai",
        api: "openai-responses",
        input: ["text"],
      });
      const extractSpy = vi
        .spyOn(pdfExtractModule, "extractPdfContent")
        .mockImplementation(async ({ pageNumbers }) => {
          const requestedPages = pageNumbers ?? [];
          const textLimited = requestedPages.length === 10;
          return {
            text: `Sheets ${requestedPages.at(0)}-${requestedPages.at(-1)}`,
            images: [],
            coverage: {
              documentPageCount: 12,
              requestedPages,
              pagesProcessed: textLimited ? requestedPages.slice(0, 7) : requestedPages,
              complete: !textLimited && requestedPages.length === 12,
              textChars: textLimited ? 200_000 : 20,
              textBytes: textLimited ? 200_000 : 20,
              maxTextChars: 200_000,
              truncationReasons: textLimited ? ["text_limit"] : ["page_limit"],
            },
          };
        });
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "All requested sheets were reviewed." }],
      } as never);

      const cfg = {
        agents: {
          defaults: {
            pdfModel: { primary: OPENAI_PDF_MODEL },
            pdfMaxPages: 120,
          },
        },
      } as OpenClawConfig;
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      const result = await tool.execute("t1", {
        prompt: "List every sheet.",
        pdf: "/tmp/dense-set.pdf",
      });

      expect(extractSpy.mock.calls.map(([args]) => args.pageNumbers)).toEqual([
        Array.from({ length: 10 }, (_, index) => index + 1),
        [1, 2, 3, 4, 5],
        [6, 7, 8, 9, 10],
        [11, 12],
      ]);
      expectFields(result.details, {
        status: "ok",
        coverage: [
          expect.objectContaining({
            documentPageCount: 12,
            pagesProcessed: Array.from({ length: 12 }, (_, index) => index + 1),
            complete: true,
            truncationReasons: [],
          }),
        ],
      });
    });
  });

  it("surfaces a partial read and forbids document-wide absence claims", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, {
        provider: "openai",
        api: "openai-responses",
        input: ["text"],
      });
      vi.spyOn(pdfExtractModule, "extractPdfContent").mockImplementation(
        async ({ pageNumbers }) => {
          const requestedPages = pageNumbers ?? [];
          return {
            text: "A-series sheets only",
            images: [],
            coverage: {
              documentPageCount: 59,
              requestedPages,
              pagesProcessed: requestedPages,
              complete: false,
              textChars: 20,
              textBytes: 20,
              maxTextChars: 200_000,
              truncationReasons: ["page_limit"],
            },
          };
        },
      );
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "I found architectural sheets." }],
      } as never);

      const cfg = {
        agents: {
          defaults: {
            pdfModel: { primary: OPENAI_PDF_MODEL },
            pdfMaxPages: 20,
          },
        },
      } as OpenClawConfig;
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      const result = await tool.execute("t1", {
        prompt: "Are there any electrical sheets?",
        pdf: "/tmp/merged-set.pdf",
      });

      expect(result.content).toEqual([
        {
          type: "text",
          text: expect.stringContaining(
            "Partial PDF read: processed pages 1-20 of 59. Do not infer that omitted sheets or terms are absent.",
          ),
        },
      ]);
      expectFields(result.details, {
        native: false,
        status: "partial",
        coverage: [
          expect.objectContaining({
            documentPageCount: 59,
            pagesProcessed: Array.from({ length: 20 }, (_, index) => index + 1),
            complete: false,
            truncationReasons: ["page_limit"],
          }),
        ],
      });
      const finalContext = completeMock.mock.calls.at(-1)?.[1] as
        | { messages?: Array<{ content?: Array<{ text?: string }> }> }
        | undefined;
      expect(JSON.stringify(finalContext)).toContain("must not claim that a sheet");
    });
  });

  it("adds the coverage warning to a single partial extraction prompt", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, {
        provider: "openai",
        api: "openai-responses",
        input: ["text"],
      });
      vi.spyOn(pdfExtractModule, "extractPdfContent").mockImplementation(
        async ({ pageNumbers }) => {
          const requestedPages = pageNumbers ?? [];
          return {
            text: "A-series sheets only",
            images: [],
            coverage: {
              documentPageCount: 59,
              requestedPages,
              pagesProcessed: requestedPages,
              complete: false,
              textChars: 20,
              textBytes: 20,
              maxTextChars: 200_000,
              truncationReasons: ["page_limit"],
            },
          };
        },
      );
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "I found architectural sheets." }],
      } as never);

      const cfg = {
        agents: {
          defaults: {
            pdfModel: { primary: OPENAI_PDF_MODEL },
            pdfMaxPages: 10,
          },
        },
      } as OpenClawConfig;
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      await tool.execute("t1", {
        prompt: "Are there any electrical sheets?",
        pdf: "/tmp/merged-set.pdf",
      });

      expect(completeMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(completeMock.mock.calls[0]?.[1])).toContain(
        "must not claim that a sheet",
      );
    });
  });

  it("uses the AWS SDK credential chain for Bedrock PDF models", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      const { setRuntimeApiKey } = await stubPdfToolInfra(agentDir, {
        provider: "amazon-bedrock",
        api: "bedrock-converse-stream",
        input: ["text", "image"],
      });
      vi.mocked(modelAuth.getApiKeyForModelCore).mockResolvedValue({
        apiKey: "",
        source: "aws-sdk default chain",
        mode: "aws-sdk",
      });
      vi.mocked(modelAuth.requireApiKey).mockImplementation(() => {
        throw new Error("Bedrock aws-sdk auth must not require a literal API key");
      });
      vi.spyOn(pdfExtractModule, "extractPdfContent").mockResolvedValue({
        text: "Extracted content",
        images: [],
      });
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Bedrock summary" }],
      } as never);

      const bedrockModel = "amazon-bedrock/us.anthropic.claude-sonnet-4-6";
      const tool = requirePdfTool(
        (await loadCreatePdfTool())({ config: withPdfModel(bedrockModel), agentDir }),
      );
      const result = await tool.execute("t1", {
        prompt: "summarize",
        pdf: "/tmp/doc.pdf",
      });

      expect(result.content).toEqual([{ type: "text", text: "Bedrock summary" }]);
      expect(modelAuth.requireApiKey).not.toHaveBeenCalled();
      expect(setRuntimeApiKey).not.toHaveBeenCalled();
      expect(registerProviderStreamForModelMock).toHaveBeenCalledWith(
        expect.objectContaining({
          model: expect.objectContaining({
            provider: "amazon-bedrock",
            api: "bedrock-converse-stream",
          }),
          cfg: expect.objectContaining({
            agents: expect.objectContaining({
              defaults: expect.objectContaining({ pdfModel: { primary: bedrockModel } }),
            }),
          }),
          agentDir,
        }),
      );
      expect(firstMockCall(completeMock, "complete")[2]).toMatchObject({ apiKey: "" });
    });
  });

  it("passes password to PDF extraction fallback", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, { provider: "openai", input: ["text"] });
      const extractSpy = vi.spyOn(pdfExtractModule, "extractPdfContent").mockResolvedValue({
        text: "Encrypted content",
        images: [],
      });
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "fallback summary" }],
      } as never);

      const cfg = withPdfModel(OPENAI_PDF_MODEL);
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      await tool.execute("t1", {
        prompt: "summarize",
        pdf: "/tmp/doc.pdf",
        password: "secret",
      });

      expect(extractSpy).toHaveBeenCalledWith(expect.objectContaining({ password: "secret" }));
    });
  });

  it("preserves PDF password whitespace before extraction fallback", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, { provider: "openai", input: ["text"] });
      const extractSpy = vi.spyOn(pdfExtractModule, "extractPdfContent").mockResolvedValue({
        text: "Plain content",
        images: [],
      });
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "fallback summary" }],
      } as never);

      const cfg = withPdfModel(OPENAI_PDF_MODEL);
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));
      await tool.execute("t1", {
        prompt: "summarize",
        pdf: "/tmp/doc.pdf",
        password: " secret ",
      });

      expect(extractSpy).toHaveBeenCalledWith(expect.objectContaining({ password: " secret " }));
    });
  });

  it("adds Codex instructions for PDF extraction fallback requests", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, {
        provider: "openai",
        api: "openai-chatgpt-responses",
        input: ["text", "image"],
      });

      vi.spyOn(pdfExtractModule, "extractPdfContent").mockResolvedValue({
        text: "Extracted content",
        images: [],
      });

      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "codex summary" }],
      } as never);

      const cfg = withPdfModel(CODEX_PDF_MODEL);
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      const result = await tool.execute("t1", {
        prompt: "summarize",
        pdf: "/tmp/doc.pdf",
      });

      expect(result.content).toEqual([{ type: "text", text: "codex summary" }]);
      expectFields(result.details, {
        native: false,
        model: CODEX_PDF_MODEL,
      });
      expect(completeMock).toHaveBeenCalledTimes(1);
      expect(firstCompletionContext()?.systemPrompt).toContain("Analyze the provided PDF content");
    });
  });

  it("adds Codex instructions when extraction has images but the model only accepts text", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, {
        provider: "openai",
        api: "openai-chatgpt-responses",
        input: ["text"],
      });

      vi.spyOn(pdfExtractModule, "extractPdfContent").mockResolvedValue({
        text: "Extracted content",
        images: [{ type: "image", data: "base64img", mimeType: "image/png" }],
      });

      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "codex summary" }],
      } as never);

      const cfg = withPdfModel(CODEX_PDF_MODEL);
      const tool = requirePdfTool((await loadCreatePdfTool())({ config: cfg, agentDir }));

      const result = await tool.execute("t1", {
        prompt: "summarize",
        pdf: "/tmp/doc.pdf",
      });

      expect(result.content).toEqual([{ type: "text", text: "codex summary" }]);
      expectFields(result.details, {
        native: false,
        model: CODEX_PDF_MODEL,
      });
      expect(completeMock).toHaveBeenCalledTimes(1);
      expect(firstCompletionContext()?.systemPrompt).toContain("Analyze the provided PDF content");
    });
  });

  it("tool parameters have correct schema shape", async () => {
    await withConfiguredPdfTool(async (tool) => {
      const schema = tool.parameters as {
        type?: string;
        properties?: Record<string, { type?: string; exclusiveMinimum?: number }>;
      };
      expect(schema.type).toBe("object");
      expect(schema).toHaveProperty("properties");
      expect(schema.properties).toHaveProperty("prompt");
      expect(schema.properties).toHaveProperty("pdf");
      expect(schema.properties).toHaveProperty("pdfs");
      expect(schema.properties).toHaveProperty("pages");
      expect(schema.properties).toHaveProperty("password");
      expect(schema.properties).toHaveProperty("model");
      expect(schema.properties).toHaveProperty("maxBytesMb");
      expect(schema.properties?.maxBytesMb).toMatchObject({
        type: "number",
        exclusiveMinimum: 0,
      });
    });
  });

  it("throws before loading or calling the model when the run signal is already aborted", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      const { loadSpy } = await stubPdfToolInfra(agentDir, { provider: "anthropic" });
      const nativeSpy = vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf");
      nativeSpy.mockResolvedValue("native summary");
      const tool = requirePdfTool(
        (await loadCreatePdfTool())({ config: withPdfModel(ANTHROPIC_PDF_MODEL), agentDir }),
      );
      const controller = new AbortController();
      controller.abort();

      await expect(
        tool.execute(
          "t1",
          { prompt: "summarize", pdfs: ["/tmp/a.pdf", "/tmp/b.pdf"] },
          controller.signal,
        ),
      ).rejects.toThrow();

      // Aborted run must not spend bandwidth on downloads or a paid model call.
      expect(loadSpy).not.toHaveBeenCalled();
      expect(nativeSpy).not.toHaveBeenCalled();
      expect(completeMock).not.toHaveBeenCalled();
    });
  });

  it("stops remaining downloads and skips the model call when aborted mid-run", async () => {
    await withTempPdfAgentDir(async (agentDir) => {
      const { loadSpy } = await stubPdfToolInfra(agentDir, {
        mockLoad: false,
        provider: "anthropic",
      });
      const controller = new AbortController();
      let markDownloadStarted: (() => void) | undefined;
      const downloadStarted = new Promise<void>((resolve) => {
        markDownloadStarted = resolve;
      });
      loadSpy.mockImplementation(async (_url, options) => {
        const downloadSignal =
          typeof options === "object" ? options.requestInit?.signal : undefined;
        expect(downloadSignal).toBe(controller.signal);
        markDownloadStarted?.();
        return await new Promise<never>((_, reject) => {
          downloadSignal?.addEventListener(
            "abort",
            () => reject(new Error("aborted", { cause: downloadSignal.reason })),
            { once: true },
          );
        });
      });
      const nativeSpy = vi.spyOn(pdfNativeProviders, "anthropicAnalyzePdf");
      nativeSpy.mockResolvedValue("native summary");
      const tool = requirePdfTool(
        (await loadCreatePdfTool())({ config: withPdfModel(ANTHROPIC_PDF_MODEL), agentDir }),
      );

      const execution = tool.execute(
        "t1",
        { prompt: "summarize", pdfs: ["/tmp/a.pdf", "/tmp/b.pdf", "/tmp/c.pdf"] },
        controller.signal,
      );
      await downloadStarted;
      controller.abort();

      await expect(execution).rejects.toThrow();

      // Only the first PDF is fetched; the loop exits before the rest and the
      // paid model call never fires for the dead run.
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(nativeSpy).not.toHaveBeenCalled();
      expect(completeMock).not.toHaveBeenCalled();
    });
  });
});
