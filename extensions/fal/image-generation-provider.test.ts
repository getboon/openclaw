// Fal tests cover model-geometry publishing, GPT Image 2.5 contracts,
// sync-API image generation, download deadline/timeout/media-cap handling,
// and GPT Image 2 edit endpoint routing. Nano Banana 2/Lite, Grok Imagine,
// Krea 2, and Flux model-specific routing/validation edge cases live in
// image-generation-provider.model-routing.test.ts.
import type { ImageGenerationRequest } from "openclaw/plugin-sdk/image-generation";
import { generateImage } from "openclaw/plugin-sdk/image-generation-runtime";
import * as providerAuth from "openclaw/plugin-sdk/provider-auth-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchWithSsrFGuardMock } = vi.hoisted(() => ({
  fetchWithSsrFGuardMock: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

import { buildFalImageGenerationProvider } from "./image-generation-provider.js";

const falApiKey = { apiKey: "fal-test-key", source: "env", mode: "api-key" } as const;

function releasedJson(payload: unknown, release = vi.fn(async () => {})) {
  return { response: Response.json(payload), release };
}

function releasedImage(data: BodyInit, release = vi.fn(async () => {})) {
  return {
    response: new Response(data, { status: 200, headers: { "content-type": "image/png" } }),
    release,
  };
}

function expectFalJsonPost(params: { call?: number; url: string; body: Record<string, unknown> }) {
  const callIndex = (params.call ?? 1) - 1;
  const request = fetchWithSsrFGuardMock.mock.calls[callIndex]?.[0];
  if (!request) {
    throw new Error(`expected fal fetch request #${callIndex + 1}`);
  }
  expect(request.url).toBe(params.url);
  expect(request.auditContext).toBe("fal-image-generate");
  expect(request.policy).toBeUndefined();
  expect(request.init?.method).toBe("POST");
  const headers = new Headers(request.init?.headers);
  expect(headers.get("authorization")).toBe("Key fal-test-key");
  expect(headers.get("content-type")).toBe("application/json");
  expect(JSON.parse(String(request.init?.body))).toEqual(params.body);
}

function expectFalDownload(params: { call: number; url: string; timeoutMs?: number }) {
  expect(fetchWithSsrFGuardMock.mock.calls[params.call - 1]?.[0]).toEqual({
    url: params.url,
    timeoutMs: params.timeoutMs ?? 30_000,
    policy: undefined,
    auditContext: "fal-image-download",
  });
}

describe("fal image-generation provider", () => {
  let provider: ReturnType<typeof buildFalImageGenerationProvider>;

  function sourceImage(buffer: string, mimeType = "image/png", fileName?: string) {
    return { buffer: Buffer.from(buffer), mimeType, ...(fileName ? { fileName } : {}) };
  }

  function generateFalImage(
    fileName: string,
    imageData: string,
    request: Omit<ImageGenerationRequest, "provider" | "model" | "cfg"> &
      Partial<Pick<ImageGenerationRequest, "model" | "cfg">>,
  ) {
    fetchWithSsrFGuardMock
      .mockResolvedValueOnce(
        releasedJson({ images: [{ url: `https://v3.fal.media/files/example/${fileName}` }] }),
      )
      .mockResolvedValueOnce(releasedImage(Buffer.from(imageData)));
    return provider.generateImage({
      provider: "fal",
      model: "fal-ai/flux/dev",
      cfg: {},
      ...request,
    });
  }

  beforeEach(() => {
    fetchWithSsrFGuardMock.mockReset();
    vi.clearAllMocks();
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue(falApiKey);
    provider = buildFalImageGenerationProvider();
  });

  afterEach(() => {
    fetchWithSsrFGuardMock.mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("publishes model-specific Grok and Nano Banana 2 Lite geometry", () => {
    const { geometry, edit } = provider.capabilities;
    const grokRatios = geometry?.aspectRatiosByModel?.["xai/grok-imagine-image"];
    const grokResolutions = geometry?.resolutionsByModel?.["xai/grok-imagine-image"];
    const nanoResolutions = geometry?.resolutionsByModel?.["google/nano-banana-2-lite"];

    expect(grokRatios).toContain("2:1");
    expect(grokRatios).toContain("20:9");
    expect(geometry?.aspectRatiosByModel?.["fal-ai/nano-banana"]).toContain("21:9");
    expect(geometry?.aspectRatiosByModel?.["fal-ai/nano-banana"]).not.toContain("4:1");
    expect(grokResolutions).toEqual(["1K", "2K"]);
    expect(geometry?.aspectRatiosByModel?.["xai/grok-imagine-image/edit"]).toEqual(grokRatios);
    expect(geometry?.resolutionsByModel?.["xai/grok-imagine-image/quality/edit"]).toEqual(
      grokResolutions,
    );
    expect(nanoResolutions).toEqual([]);
    expect(geometry?.resolutionsByModel?.["google/nano-banana-2-lite/edit"]).toEqual([]);
    expect(edit.maxInputImages).toBe(1);
    expect(edit.maxInputImagesByModel?.["fal-ai/nano-banana"]).toBe(3);
    expect(edit.maxInputImagesByModelPrefix?.["fal-ai/nano-banana-"]).toBe(14);
    expect(edit.maxInputImagesByModelPrefix?.["google/nano-banana-2-lite"]).toBe(14);
    expect(edit.maxInputImagesByModelPrefix?.["xai/grok-imagine-image"]).toBe(3);
    expect(edit.maxInputImagesByModelPrefix?.["openai/gpt-image-"]).toBe(10);
    expect(geometry?.resolutionsByModel?.["xai/grok-imagine-image/quality"]).toEqual(
      grokResolutions,
    );
  });

  it("publishes GPT Image 2.5 fal contracts", () => {
    const gptImage25Provider = buildFalImageGenerationProvider();
    const model = "openai/gpt-image-2.5/flare/text-to-image";

    expect(gptImage25Provider.models).toContain(model);
    expect(gptImage25Provider.models).toContain("openai/gpt-image-2.5/sunburst/edit");
    expect(gptImage25Provider.capabilities.edit.maxInputImagesByModel?.[model]).toBe(16);
    expect(gptImage25Provider.capabilities.geometry?.sizesByModel?.[model]).toEqual([]);
    expect(gptImage25Provider.capabilities.geometry?.resolutionsByModel?.[model]).toEqual([]);
    expect(gptImage25Provider.capabilities.geometry?.aspectRatiosByModel?.[model]).toContain(
      "21:9",
    );
    expect(gptImage25Provider.capabilities.geometry?.aspectRatiosByModel?.[model]).not.toContain(
      "4:1",
    );
    expect(gptImage25Provider.capabilities.output?.formatsByModel?.[model]).toEqual([
      "png",
      "jpeg",
      "webp",
    ]);
    expect(gptImage25Provider.capabilities.output?.qualitiesByModel?.[model]).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "auto",
    ]);
    expect(gptImage25Provider.capabilities.output?.backgroundsByModel?.[model]).toEqual([
      "transparent",
      "opaque",
      "auto",
    ]);
  });

  it("generates with GPT Image 2.5 fal options", async () => {
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: "fal-test-key",
      source: "env",
      mode: "api-key",
    });
    fetchWithSsrFGuardMock
      .mockResolvedValueOnce({
        response: new Response(
          JSON.stringify({ images: [{ url: "https://v3.fal.media/files/example/flare.webp" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
        release: vi.fn(async () => {}),
      })
      .mockResolvedValueOnce({
        response: new Response(Buffer.from("webp-data"), {
          status: 200,
          headers: { "content-type": "image/webp" },
        }),
        release: vi.fn(async () => {}),
      });

    await buildFalImageGenerationProvider().generateImage({
      provider: "fal",
      model: "openai/gpt-image-2.5/flare/text-to-image",
      prompt: "draw a release badge",
      cfg: {},
      size: "1536x864",
      quality: "xhigh",
      outputFormat: "webp",
      background: "transparent",
    });

    expectFalJsonPost({
      call: 1,
      url: "https://fal.run/openai/gpt-image-2.5/flare/text-to-image",
      body: {
        prompt: "draw a release badge",
        image_size: { width: 1536, height: 864 },
        num_images: 1,
        output_format: "webp",
        quality: "xhigh",
        background: "transparent",
      },
    });
  });

  it.each([
    {
      model: "krea/v2/medium/text-to-image",
      supported: "2.35:1",
      unsupported: "21:9",
    },
    {
      model: "krea/v2/large/text-to-image",
      supported: "2.35:1",
      unsupported: "21:9",
    },
    {
      model: "fal-ai/nano-banana-2",
      supported: "21:9",
      unsupported: "2.35:1",
    },
    {
      model: "fal-ai/nano-banana-2/edit",
      supported: "21:9",
      unsupported: "2.35:1",
    },
  ])(
    "publishes the native aspect-ratio contract for $model",
    ({ model, supported, unsupported }) => {
      const aspectRatios = provider.capabilities.geometry?.aspectRatiosByModel?.[model];

      expect(aspectRatios).toContain(supported);
      expect(aspectRatios).not.toContain(unsupported);
    },
  );

  it.each([
    {
      model: "krea/v2/medium/text-to-image",
      requested: "21:9",
      applied: "2.35:1",
      mode: "generate",
    },
    {
      model: "krea/v2/large/text-to-image",
      requested: "21:9",
      applied: "2.35:1",
      mode: "style",
    },
    {
      model: "fal-ai/nano-banana-2",
      requested: "2.35:1",
      applied: "21:9",
      mode: "generate",
    },
    {
      model: "fal-ai/nano-banana-2/edit",
      requested: "2.35:1",
      applied: "21:9",
      mode: "edit",
    },
  ])("normalizes unsupported $model geometry before provider submission", async (testCase) => {
    const image = sourceImage("reference");
    const inputImages = testCase.mode === "generate" ? undefined : [image];
    try {
      fetchWithSsrFGuardMock
        .mockResolvedValueOnce(releasedJson({ images: [{ url: "https://v3.fal.media/out.png" }] }))
        .mockResolvedValueOnce(releasedImage(Buffer.from("png-data")));

      const result = await generateImage(
        {
          cfg: {
            agents: {
              defaults: {
                mediaModels: { image: { primary: `fal/${testCase.model}` } },
              },
            },
          },
          prompt: "preserve the closest native image shape",
          aspectRatio: testCase.requested,
          ...(inputImages ? { inputImages } : {}),
        },
        {
          getProvider: () => provider,
          listProviders: () => [provider],
        },
      );

      expect(result.normalization?.aspectRatio).toEqual({
        requested: testCase.requested,
        applied: testCase.applied,
      });
      expectFalJsonPost({
        url: `https://fal.run/${testCase.model}`,
        body: {
          prompt: "preserve the closest native image shape",
          aspect_ratio: testCase.applied,
          ...(testCase.mode === "style"
            ? {
                creativity: "medium",
                image_style_references: [
                  { image_url: `data:image/png;base64,${image.buffer.toString("base64")}` },
                ],
              }
            : testCase.mode === "edit"
              ? {
                  num_images: 1,
                  output_format: "png",
                  image_urls: [`data:image/png;base64,${image.buffer.toString("base64")}`],
                }
              : testCase.model.startsWith("krea/")
                ? { creativity: "medium" }
                : { num_images: 1, output_format: "png" }),
        },
      });
    } finally {
      fetchWithSsrFGuardMock.mockReset();
    }
  });

  it("generates image buffers from the fal sync API", async () => {
    const releaseRequest = vi.fn(async () => {});
    const releaseDownload = vi.fn(async () => {});
    fetchWithSsrFGuardMock
      .mockResolvedValueOnce(
        releasedJson(
          {
            images: [
              {
                url: "https://v3.fal.media/files/example/generated.png",
                content_type: "image/png",
              },
            ],
            prompt: "draw a cat",
          },
          releaseRequest,
        ),
      )
      .mockResolvedValueOnce(releasedImage(Buffer.from("png-data"), releaseDownload));

    const result = await provider.generateImage({
      provider: "fal",
      model: "fal-ai/flux/dev",
      prompt: "draw a cat",
      cfg: {},
      count: 2,
      size: "1536x1024",
      outputFormat: "jpeg",
    });

    expectFalJsonPost({
      url: "https://fal.run/fal-ai/flux/dev",
      body: {
        prompt: "draw a cat",
        image_size: { width: 1536, height: 1024 },
        num_images: 2,
        output_format: "jpeg",
      },
    });
    expectFalDownload({ call: 2, url: "https://v3.fal.media/files/example/generated.png" });
    expect(releaseRequest).toHaveBeenCalledTimes(1);
    expect(releaseDownload).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      images: [
        {
          buffer: Buffer.from("png-data"),
          mimeType: "image/png",
          fileName: "image-1.png",
        },
      ],
      model: "fal-ai/flux/dev",
      metadata: { prompt: "draw a cat" },
    });
  });

  it("shares an explicit operation deadline across generated image downloads", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T00:00:00Z"));
    vi.mocked(providerAuth.resolveApiKeyForProvider).mockImplementation(async () => {
      vi.advanceTimersByTime(5_000);
      return falApiKey;
    });
    fetchWithSsrFGuardMock
      .mockImplementationOnce(async () => {
        vi.advanceTimersByTime(10_000);
        return releasedJson({
          images: [
            { url: "https://v3.fal.media/files/example/first.png" },
            { url: "https://v3.fal.media/files/example/second.png" },
          ],
        });
      })
      .mockImplementationOnce(async () => {
        vi.advanceTimersByTime(20_000);
        return releasedImage(Buffer.from("first"));
      })
      .mockResolvedValueOnce(releasedImage(Buffer.from("second")));

    const result = await provider.generateImage({
      provider: "fal",
      model: "fal-ai/flux/dev",
      prompt: "draw two cats",
      cfg: {},
      timeoutMs: 180_000,
      count: 2,
    });

    expect(fetchWithSsrFGuardMock.mock.calls[0]?.[0]?.timeoutMs).toBe(175_000);
    expectFalDownload({
      call: 2,
      url: "https://v3.fal.media/files/example/first.png",
      timeoutMs: 165_000,
    });
    expectFalDownload({
      call: 3,
      url: "https://v3.fal.media/files/example/second.png",
      timeoutMs: 145_000,
    });
    expect(result.images.map((image) => image.buffer.toString())).toEqual(["first", "second"]);
  });

  it("releases a timed-out generated image download", async () => {
    const releaseDownload = vi.fn(async () => {});
    fetchWithSsrFGuardMock
      .mockResolvedValueOnce(
        releasedJson({ images: [{ url: "https://v3.fal.media/files/example/slow.png" }] }),
      )
      .mockResolvedValueOnce(
        releasedImage(
          new ReadableStream({
            start(controller) {
              controller.error(new DOMException("timed out", "TimeoutError"));
            },
          }),
          releaseDownload,
        ),
      );

    await expect(
      buildFalImageGenerationProvider().generateImage({
        provider: "fal",
        model: "fal-ai/flux/dev",
        prompt: "draw a cat",
        cfg: {},
      }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(releaseDownload).toHaveBeenCalledTimes(1);
  });

  it("rejects generated image downloads that exceed the configured media cap", async () => {
    fetchWithSsrFGuardMock
      .mockResolvedValueOnce(
        releasedJson({ images: [{ url: "https://v3.fal.media/files/example/generated.png" }] }),
      )
      .mockResolvedValueOnce(releasedImage(Buffer.from("too-large")));

    await expect(
      provider.generateImage({
        provider: "fal",
        model: "fal-ai/flux/dev",
        prompt: "draw a cat",
        cfg: { agents: { defaults: { mediaMaxMb: 0.000001 } } },
      }),
    ).rejects.toThrow("fal generated image download exceeds 1 bytes");
  });

  it("wraps wrong-shape successful fal image responses", async () => {
    fetchWithSsrFGuardMock.mockResolvedValueOnce(
      releasedJson({ images: { url: "https://example.test/image.png" } }),
    );

    await expect(
      provider.generateImage({
        provider: "fal",
        model: "fal-ai/flux/dev",
        prompt: "draw a cat",
        cfg: {},
      }),
    ).rejects.toThrow("fal image generation response malformed");
  });

  it("uses image-to-image endpoint and data-uri input for edits", async () => {
    await generateFalImage("edited.png", "edited-data", {
      prompt: "turn this into a noir poster",
      resolution: "2K",
      inputImages: [sourceImage("source-image", "image/jpeg", "source.jpg")],
    });

    expectFalJsonPost({
      url: "https://fal.run/fal-ai/flux/dev/image-to-image",
      body: {
        prompt: "turn this into a noir poster",
        image_size: { width: 2048, height: 2048 },
        num_images: 1,
        output_format: "png",
        image_url: `data:image/jpeg;base64,${Buffer.from("source-image").toString("base64")}`,
      },
    });
  });

  it("routes GPT Image 2 edits through /edit with image_urls", async () => {
    await generateFalImage("gpt-edited.png", "gpt-edited-data", {
      model: "openai/gpt-image-2",
      prompt: "combine these references",
      aspectRatio: "16:9",
      inputImages: [sourceImage("first"), sourceImage("second", "image/jpeg")],
    });

    expectFalJsonPost({
      url: "https://fal.run/openai/gpt-image-2/edit",
      body: {
        prompt: "combine these references",
        image_size: "landscape_16_9",
        num_images: 1,
        output_format: "png",
        image_urls: [
          `data:image/png;base64,${Buffer.from("first").toString("base64")}`,
          `data:image/jpeg;base64,${Buffer.from("second").toString("base64")}`,
        ],
      },
    });
  });

  it("allows GPT Image 2 edits up to 10 reference images", async () => {
    const inputImages = Array.from({ length: 10 }, (_, index) => sourceImage(`ref-${index + 1}`));

    await generateFalImage("gpt-edited.png", "gpt-edited-data", {
      model: "openai/gpt-image-2",
      prompt: "combine all references",
      inputImages,
    });

    expectFalJsonPost({
      url: "https://fal.run/openai/gpt-image-2/edit",
      body: {
        prompt: "combine all references",
        num_images: 1,
        output_format: "png",
        image_urls: inputImages.map(
          (image) => `data:image/png;base64,${image.buffer.toString("base64")}`,
        ),
      },
    });
  });

  it("rejects GPT Image 2 edits above 10 reference images", async () => {
    await expect(
      provider.generateImage({
        provider: "fal",
        model: "openai/gpt-image-2",
        prompt: "too many references",
        cfg: {},
        inputImages: Array.from({ length: 11 }, () => ({
          buffer: Buffer.from("ref"),
          mimeType: "image/png",
        })),
      }),
    ).rejects.toThrow("fal GPT Image edit supports at most 10 reference images");
    expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
  });

  it("routes Nano Banana 2 text generation with native resolution", async () => {
    await generateFalImage("nb2-wide.png", "nb2-wide-data", {
      model: "fal-ai/nano-banana-2",
      prompt: "ultrawide banana test",
      aspectRatio: "4:1",
      resolution: "2K",
    });

    expectFalJsonPost({
      url: "https://fal.run/fal-ai/nano-banana-2",
      body: {
        prompt: "ultrawide banana test",
        aspect_ratio: "4:1",
        resolution: "2K",
        num_images: 1,
        output_format: "png",
      },
    });
  });

  it("does not synthesize Nano Banana 2 aspect ratio from resolution alone", async () => {
    await generateFalImage("nb2-auto.png", "nb2-auto-data", {
      model: "fal-ai/nano-banana-2",
      prompt: "auto aspect banana test",
      resolution: "2K",
    });

    expectFalJsonPost({
      url: "https://fal.run/fal-ai/nano-banana-2",
      body: {
        prompt: "auto aspect banana test",
        resolution: "2K",
        num_images: 1,
        output_format: "png",
      },
    });
  });

  it.each([
    { model: "fal-ai/nano-banana", resolution: undefined },
    { model: "fal-ai/nano-banana-2", resolution: "2K" as const },
  ])("routes $model edits through /edit with model geometry", async ({ model, resolution }) => {
    await generateFalImage("nb2-edited.png", "nb2-edited-data", {
      model,
      prompt: "blend these references",
      aspectRatio: "9:16",
      ...(resolution ? { resolution } : {}),
      inputImages: [sourceImage("first"), sourceImage("second")],
    });

    expectFalJsonPost({
      url: `https://fal.run/${model}/edit`,
      body: {
        prompt: "blend these references",
        aspect_ratio: "9:16",
        ...(resolution ? { resolution } : {}),
        num_images: 1,
        output_format: "png",
        image_urls: [
          `data:image/png;base64,${Buffer.from("first").toString("base64")}`,
          `data:image/png;base64,${Buffer.from("second").toString("base64")}`,
        ],
      },
    });
  });

  it.each([
    {
      model: "fal-ai/nano-banana",
      inputCount: 4,
      error: "fal Nano Banana supports at most 3 reference images",
    },
    {
      model: "fal-ai/nano-banana-2",
      inputCount: 15,
      error: "fal Nano Banana 2 supports at most 14 reference images",
    },
  ])("rejects $model edits above its reference limit", async ({ model, inputCount, error }) => {
    await expect(
      provider.generateImage({
        provider: "fal",
        model,
        prompt: "too many references",
        cfg: {},
        inputImages: Array.from({ length: inputCount }, () => ({
          buffer: Buffer.from("ref"),
          mimeType: "image/png",
        })),
      }),
    ).rejects.toThrow(error);
    expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
  });
});
