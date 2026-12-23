// web_fetch tool tests cover maxChars/title clamping, a guarded real HTTP
// fetch, http_<status> error tagging, and 429 retry/backoff/Retry-After
// behavior. External-content wrapping, typed progress events, spill-file
// capping, charset decoding, and readability/provider fallback chains
// live in web-tools.fetch.test.ts.
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LookupFn } from "../../infra/net/ssrf.js";
import { resolveRequestUrl } from "../../plugin-sdk/request-url.js";
import { withFetchPreconnect } from "../../test-utils/fetch-mock.js";
const {
  extractReadableContentMock,
  resolveWebFetchDefinitionMock,
  resolveWebFetchToolRuntimeContextMock,
} = vi.hoisted(() => ({
  extractReadableContentMock: vi.fn(),
  resolveWebFetchDefinitionMock: vi.fn(),
  resolveWebFetchToolRuntimeContextMock: vi.fn(),
}));

vi.mock("../../web-fetch/content-extractors.runtime.js", () => ({
  extractReadableContent: extractReadableContentMock,
}));
vi.mock("../../web-fetch/runtime.js", () => ({
  resolveWebFetchDefinition: resolveWebFetchDefinitionMock,
}));
vi.mock("./web-tool-runtime-context.js", () => ({
  resolveWebFetchToolRuntimeContext: resolveWebFetchToolRuntimeContextMock,
}));
import { createWebFetchTool } from "./web-fetch.js";

const lookupMock = vi.fn();

function responseWithUrl(body: BodyInit, init: ResponseInit, url: string): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function htmlResponse(html: string, url = "https://example.com/"): Response {
  return responseWithUrl(
    html,
    {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    },
    url,
  );
}

function textResponse(
  text: string,
  url = "https://example.com/",
  contentType = "text/plain; charset=utf-8",
): Response {
  return responseWithUrl(
    text,
    {
      status: 200,
      headers: { "content-type": contentType },
    },
    url,
  );
}

// The error body is never read on this path, so a plain marker string is
// enough to prove nothing scrapes it into the thrown error.
function errorResponse(
  status: number,
  options?: { url?: string; statusText?: string; retryAfter?: string },
): Response {
  return responseWithUrl(
    "body is never read on the error path",
    {
      status,
      statusText: options?.statusText ?? "",
      headers: options?.retryAfter ? { "retry-after": options.retryAfter } : undefined,
    },
    options?.url ?? "https://example.com/",
  );
}
function installMockFetch(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
) {
  const mockFetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => await impl(input, init),
  );
  global.fetch = withFetchPreconnect(mockFetch);
  return mockFetch;
}

function createFetchTool(fetchOverrides: Record<string, unknown> = {}) {
  return createWebFetchTool({
    config: {
      tools: {
        web: {
          fetch: {
            cacheTtlMinutes: 0,
            ...fetchOverrides,
          },
        },
      },
    },
    sandboxed: false,
    lookupFn: lookupMock as unknown as LookupFn,
  });
}

function installPlainTextFetch(text: string) {
  installMockFetch((input: RequestInfo | URL) =>
    Promise.resolve(textResponse(text, resolveRequestUrl(input))),
  );
}

function createProviderFallbackTool() {
  return createFetchTool();
}

function withoutAmbientFirecrawlEnv() {
  vi.stubEnv("FIRECRAWL_API_KEY", "");
}

async function executeFetch(
  tool: ReturnType<typeof createFetchTool>,
  params: { url: string; extractMode?: "text" | "markdown" },
) {
  return tool?.execute?.("call", params);
}

async function captureToolErrorMessage(params: {
  tool: ReturnType<typeof createWebFetchTool>;
  url: string;
}) {
  try {
    await params.tool?.execute?.("call", { url: params.url });
    return "";
  } catch (error) {
    return (error as Error).message;
  }
}

async function captureToolError(params: {
  tool: ReturnType<typeof createWebFetchTool>;
  url: string;
}): Promise<(Error & { code?: string }) | undefined> {
  try {
    await params.tool?.execute?.("call", { url: params.url });
    return undefined;
  } catch (error) {
    return error as Error & { code?: string };
  }
}

function withoutSpillFooter(text: string | undefined): string {
  return text?.split("\n\n[Showing truncated web_fetch content.")[0] ?? "";
}

describe("web_fetch extraction fallbacks", () => {
  const priorFetch = global.fetch;

  beforeEach(() => {
    withoutAmbientFirecrawlEnv();
    extractReadableContentMock.mockReset();
    extractReadableContentMock.mockResolvedValue(null);
    resolveWebFetchDefinitionMock.mockReset();
    resolveWebFetchDefinitionMock.mockReturnValue(null);
    resolveWebFetchToolRuntimeContextMock.mockReset();
    resolveWebFetchToolRuntimeContextMock.mockImplementation(
      (params: { config?: unknown; runtimeWebFetch?: unknown }) => ({
        config: params.config,
        preferRuntimeProviders: true,
        providerSelectionId: "",
        runtimeWebFetch: params.runtimeWebFetch,
      }),
    );
    lookupMock.mockImplementation(async (hostname: string) => {
      void hostname;
      return [
        { address: "93.184.216.34", family: 4 },
        { address: "93.184.216.35", family: 4 },
      ];
    });
  });

  afterEach(() => {
    global.fetch = priorFetch;
    lookupMock.mockReset();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("wraps external content and clamps oversized maxChars", async () => {
    installPlainTextFetch("a".repeat(80_000));

    const tool = createFetchTool({
      firecrawl: { enabled: false },
      maxCharsCap: 10_000,
    });

    const result = await tool?.execute?.("call", {
      url: "https://example.com/large",
      maxChars: 200_000,
    });
    const details = result?.details as {
      text?: string;
      length?: number;
      truncated?: boolean;
      spill?: { path: string };
    };
    expect(details.text).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/);
    expect(details.text).toContain("Source: Web Fetch");
    expect(withoutSpillFooter(details.text).length).toBeLessThanOrEqual(10_000);
    expect(details.length).toBe(details.text?.length);
    expect(details.truncated).toBe(true);
    if (details.spill) {
      await rm(details.spill.path, { force: true });
    }
  });

  it.each(["raw-html", "readability"])(
    "bounds oversized HTML titles alongside body content from %s",
    async (extractor) => {
      const title = "Page title ".repeat(6_000);
      const body = "Useful page content.";
      installMockFetch(async (input) =>
        htmlResponse(
          `<html><head><title>${title}</title></head><body><p>${body}</p></body></html>`,
          resolveRequestUrl(input),
        ),
      );
      if (extractor === "readability") {
        extractReadableContentMock.mockResolvedValue({ title, text: body, extractor });
      }

      const result = await createFetchTool()?.execute("title-budget", {
        url: "https://example.com/title-budget",
        maxChars: 1_000,
      });
      const details = result?.details as {
        text: string;
        title: string;
        truncated: boolean;
        extractor: string;
        spill?: { path: string };
      };
      try {
        expect(details.extractor).toBe(extractor);
        expect(details.text).toContain(body);
        expect(details.title).toContain("Page title");
        expect(details.title.length).toBeLessThanOrEqual(400);
        expect(details.text.length + details.title.length).toBeLessThanOrEqual(1_000);
        expect(details.truncated).toBe(true);
        expect(details.spill).toBeUndefined();
        // The session guard still caps ingestion; this protects the fetch budget
        // from metadata displacement before that outer guard sees serialized JSON.
        const serialized = result?.content.find((block) => block.type === "text");
        expect(serialized?.text.length).toBeLessThan(2_000);
      } finally {
        if (details.spill) {
          await rm(details.spill.path, { force: true });
        }
      }
    },
  );

  it.each(["Ordinary page title", "", undefined])(
    "preserves ordinary or absent HTML title %j",
    async (title) => {
      installMockFetch(async (input) =>
        htmlResponse(
          `<html><head>${title === undefined ? "" : `<title>${title}</title>`}</head><body><p>Useful body.</p></body></html>`,
          resolveRequestUrl(input),
        ),
      );
      const result = await createFetchTool()?.execute("ordinary-title", {
        url: "https://example.com/ordinary-title",
      });
      const details = result?.details as { title?: string; text: string; truncated: boolean };

      if (title) {
        expect(details.title).toContain(`\n${title}\n`);
      } else {
        expect(details).not.toHaveProperty("title");
      }
      expect(details.text).toContain("Useful body.");
      expect(details.truncated).toBe(false);
    },
  );

  it("bounds page titles through a real guarded HTTP fetch", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        `<html><head><title>${"title ".repeat(12_000)}</title></head><body><p>Live HTTP body.</p></body></html>`,
      );
    });
    try {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("expected loopback TCP address");
      }
      const tool = createWebFetchTool({
        config: {
          tools: {
            web: {
              fetch: { cacheTtlMinutes: 0, ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } },
            },
          },
        },
      });
      const result = await tool?.execute("live-title-budget", {
        url: `http://127.0.0.1:${address.port}/title`,
        maxChars: 1_000,
      });
      const details = result?.details as { text: string; title: string; truncated: boolean };
      expect(details.text).toContain("Live HTTP body.");
      expect(details.title.length).toBeLessThanOrEqual(400);
      expect(details.text.length + details.title.length).toBeLessThanOrEqual(1_000);
      expect(details.truncated).toBe(true);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });

  it("rejects fractional maxChars before fetching", async () => {
    const fetchMock = installMockFetch(async (input) =>
      textResponse("unused", resolveRequestUrl(input)),
    );

    const tool = createFetchTool({ firecrawl: { enabled: false } });

    await expect(
      tool?.execute?.("call", {
        url: "https://example.com/fractional",
        maxChars: 100.5,
      }),
    ).rejects.toThrow("maxChars must be a positive integer");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ENG-21225: a routine external HTTP failure must not carry the
  // untrusted-content security banner or a scraped page body into the thrown
  // error — that's what made Sentry issue titles for these unreadable, and
  // it must carry a stable `code` so after_tool_call hook consumers (e.g.
  // sentry-monitor) can classify it without sniffing the message text.
  it("throws a clean, bannerless error with an http_<status> code for a 403", async () => {
    installMockFetch(() => Promise.resolve(errorResponse(403, { statusText: "Forbidden" })));

    const tool = createFetchTool({ firecrawl: { enabled: false } });
    const error = await captureToolError({ tool, url: "https://example.com/blocked" });

    expect(error?.message).toBe("Web fetch failed: HTTP 403 Forbidden");
    expect(error?.code).toBe("http_403");
    expect(error?.message).not.toContain("SECURITY NOTICE");
    expect(error?.message).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
  });

  it("throws a clean, bannerless error with an http_<status> code for a 404", async () => {
    installMockFetch(() => Promise.resolve(errorResponse(404, { statusText: "Not Found" })));

    const tool = createFetchTool({ firecrawl: { enabled: false } });
    const error = await captureToolError({ tool, url: "https://example.com/missing" });

    expect(error?.message).toBe("Web fetch failed: HTTP 404 Not Found");
    expect(error?.code).toBe("http_404");
  });

  it("tags a non-4xx failure with an http_<status> code too, for consistency", async () => {
    installMockFetch(() =>
      Promise.resolve(errorResponse(500, { statusText: "Internal Server Error" })),
    );

    const tool = createFetchTool({ firecrawl: { enabled: false } });
    const error = await captureToolError({ tool, url: "https://example.com/oops" });

    expect(error?.message).toBe("Web fetch failed: HTTP 500 Internal Server Error");
    expect(error?.code).toBe("http_500");
  });

  it("retries a 429 with backoff and succeeds once the target recovers", async () => {
    const fetchMock = installMockFetch((input: RequestInfo | URL) => {
      const attempt = fetchMock.mock.calls.length;
      if (attempt < 3) {
        return Promise.resolve(errorResponse(429, { statusText: "Too Many Requests" }));
      }
      return Promise.resolve(textResponse("recovered", resolveRequestUrl(input)));
    });

    const tool = createFetchTool({ firecrawl: { enabled: false } });
    const result = await executeFetch(tool, { url: "https://example.com/rate-limited" });
    const details = result?.details as { text?: string };

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(details.text).toContain("recovered");
  }, 10_000);

  it("honors a Retry-After header while retrying a 429", async () => {
    // Real timers deliberately: faking timers risks perturbing the SSRF
    // guard's own internal abort/timeout plumbing. A 1s Retry-After — double
    // the 500ms default backoff floor — is enough to prove the header value
    // is actually being read, not just the default backoff recurring.
    const fetchMock = installMockFetch(() => {
      const attempt = fetchMock.mock.calls.length;
      if (attempt < 2) {
        return Promise.resolve(
          errorResponse(429, { statusText: "Too Many Requests", retryAfter: "1" }),
        );
      }
      return Promise.resolve(textResponse("recovered"));
    });

    const tool = createFetchTool({ firecrawl: { enabled: false } });
    const start = Date.now();
    const result = await executeFetch(tool, { url: "https://example.com/retry-after" });
    const elapsedMs = Date.now() - start;
    const details = result?.details as { text?: string };

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(details.text).toContain("recovered");
    expect(elapsedMs).toBeGreaterThanOrEqual(900);
  }, 10_000);

  it("throws http_429 once retries are exhausted against a persistently rate-limited target", async () => {
    const fetchMock = installMockFetch(() =>
      Promise.resolve(errorResponse(429, { statusText: "Too Many Requests" })),
    );

    const tool = createFetchTool({ firecrawl: { enabled: false } });
    const error = await captureToolError({ tool, url: "https://example.com/always-limited" });

    expect(error?.message).toBe("Web fetch failed: HTTP 429 Too Many Requests");
    expect(error?.code).toBe("http_429");
    // 1 initial attempt + 2 retries, per WEB_FETCH_429_MAX_ATTEMPTS.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  }, 10_000);

  // cubic review (PR #282): a Retry-After beyond WEB_FETCH_429_MAX_DELAY_MS
  // (8s) was being silently clamped to 8s and retried anyway — violating the
  // server's stated cooldown instead of just missing a retry opportunity.
  it("does not retry a 429 whose Retry-After exceeds the max delay — surfaces it instead of violating the cooldown", async () => {
    const fetchMock = installMockFetch(() =>
      Promise.resolve(errorResponse(429, { statusText: "Too Many Requests", retryAfter: "30" })),
    );

    const tool = createFetchTool({ firecrawl: { enabled: false } });
    const error = await captureToolError({ tool, url: "https://example.com/long-cooldown" });

    expect(error?.message).toBe("Web fetch failed: HTTP 429 Too Many Requests");
    expect(error?.code).toBe("http_429");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a 403 — retrying would not change the outcome", async () => {
    const fetchMock = installMockFetch(() =>
      Promise.resolve(errorResponse(403, { statusText: "Forbidden" })),
    );

    const tool = createFetchTool({ firecrawl: { enabled: false } });
    await captureToolError({ tool, url: "https://example.com/blocked" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces provider fallback errors when direct fetch throws", async () => {
    installMockFetch(() => Promise.reject(new Error("network down")));
    resolveWebFetchDefinitionMock.mockReturnValue({
      provider: { id: "test-fetch", label: "Test Fetch" },
      definition: {
        description: "test provider",
        parameters: {},
        execute: async () => {
          throw new Error("provider fallback failed");
        },
      },
    });

    const tool = createProviderFallbackTool();
    await expect(
      captureToolErrorMessage({
        tool,
        url: "https://example.com/provider-error",
      }),
    ).resolves.toContain("provider fallback failed");
  });
});
