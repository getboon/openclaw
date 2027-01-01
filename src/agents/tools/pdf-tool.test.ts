// PDF tool tests cover model discovery/input validation, PDF reference
// resolution (schemes, media:// refs, file:// refs, producer-staged handles),
// and remote-fetch SSRF/timeout policy. Extraction fallback, native-provider
// credential handling, schema, and abort behavior live in
// pdf-tool.extraction-fallback-and-abort.test.ts.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
      // The mock never reports coverage, so extraction continues in batches up to the
      // default 20-page cap instead of silently stopping after the first 10-page batch.
      expect(extractSpy).toHaveBeenCalledTimes(2);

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
      // 3 PDFs x 2 batches each: the mock never reports coverage, so each PDF continues
      // extracting up to the default 20-page cap instead of stopping after 10 pages.
      expect(extractSpy).toHaveBeenCalledTimes(6);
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
});
