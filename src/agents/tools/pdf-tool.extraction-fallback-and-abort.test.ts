// PDF tool tests cover extraction fallback (partial reads, coverage warnings,
// password handling, Codex instructions), native-provider credential chains,
// model-facing schema, and abort behavior. Model discovery/input validation
// and PDF reference resolution live in pdf-tool.test.ts.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/config.js";
import * as pdfExtractModule from "../../media/pdf-extract.js";
import { withEnvAsync } from "../../test-utils/env.js";
import * as modelAuth from "../model-auth.js";
import { createContainerWorkspaceSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import * as pdfNativeProviders from "./pdf-native-providers.js";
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

      // The mock never reports coverage, so extraction continues in batches up to the
      // default 20-page cap instead of silently stopping after the first 10-page batch.
      expect(extractSpy).toHaveBeenCalledTimes(2);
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
      // The mock never reports coverage, so extraction continues to the default 20-page
      // cap (2 chunks), which triggers the per-chunk-then-synthesize analysis path.
      expect(completeMock).toHaveBeenCalledTimes(3);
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
      // The mock never reports coverage, so extraction continues to the default 20-page
      // cap (2 chunks), which triggers the per-chunk-then-synthesize analysis path.
      expect(completeMock).toHaveBeenCalledTimes(3);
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
