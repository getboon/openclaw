/**
 * Chunked PDF extraction with page-coverage accounting.
 *
 * Large PDFs are extracted and analyzed in bounded page batches so the model can read
 * documents whose full text/image payload would not fit one extraction pass. Every batch
 * records which pages it actually covered, so the final answer can state precisely which
 * pages were processed instead of letting the model silently infer (and misreport) that an
 * unprocessed page was absent from the document.
 */
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { extractPdfContent, type PdfExtractedContent } from "../../media/pdf-extract.js";
import type {
  DocumentExtractionCoverage,
  DocumentExtractionTruncationReason,
} from "../../plugins/document-extractor-types.js";
import type { AgentToolUpdateCallback } from "../runtime/index.js";
import { buildTextToolResult } from "./media-tool-shared.js";

const PDF_MIN_TEXT_CHARS = 200;
const PDF_MAX_PIXELS = 4_000_000;
const PDF_EXTRACTION_BATCH_PAGES = 10;

const log = createSubsystemLogger("agents/tools/pdf");

export type PdfExtractionChunk = PdfExtractedContent & {
  filename: string;
  pdfIndex: number;
  chunkIndex: number;
};

export type PdfCoverageSummary = DocumentExtractionCoverage & {
  filename: string;
};

function pageRange(start: number, end: number): number[] {
  if (end < start) {
    return [];
  }
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

export function formatPageRanges(pages: readonly number[]): string {
  const sorted = [...new Set(pages)].toSorted((a, b) => a - b);
  if (sorted.length === 0) {
    return "none";
  }
  const ranges: string[] = [];
  // `sorted.length === 0` already returned above, so index 0 is always present.
  let start = sorted[0]!;
  let end = start;
  for (const page of sorted.slice(1)) {
    if (page === end + 1) {
      end = page;
      continue;
    }
    ranges.push(start === end ? String(start) : `${start}-${end}`);
    start = page;
    end = page;
  }
  ranges.push(start === end ? String(start) : `${start}-${end}`);
  return ranges.join(", ");
}

// Progress is best-effort UI state; a throwing subscriber must not fail
// document processing. Keeps the same content/details shape the exec tool
// established (see bash-tools.exec-runtime.ts's emitUpdate) rather than
// switching to emitToolProgress's separate progress-field shape.
function safeEmitUpdate(
  onUpdate: AgentToolUpdateCallback | undefined,
  payload: Parameters<AgentToolUpdateCallback>[0],
): void {
  if (!onUpdate) {
    return;
  }
  try {
    onUpdate(payload);
  } catch {
    // Progress is best-effort UI state; tool execution must not depend on subscribers.
  }
}

function aggregatePdfCoverage(params: {
  filename: string;
  chunks: PdfExtractionChunk[];
  maxPages: number;
  requestedPages?: number[];
}): PdfCoverageSummary | undefined {
  const coverages = params.chunks.flatMap((chunk) => (chunk.coverage ? [chunk.coverage] : []));
  const first = coverages[0];
  if (!first) {
    return undefined;
  }
  const documentPageCount = first.documentPageCount;
  const requestedPages =
    params.requestedPages ??
    pageRange(1, Math.min(documentPageCount, Math.max(0, params.maxPages)));
  const pagesProcessed = [
    ...new Set(coverages.flatMap((coverage) => coverage.pagesProcessed)),
  ].toSorted((a, b) => a - b);
  const processedSet = new Set(pagesProcessed);
  const truncationReasons = [
    ...new Set(
      coverages
        .flatMap((coverage) => coverage.truncationReasons)
        .filter((reason) => reason !== "page_limit"),
    ),
    // SAFETY: every element already came from a typed truncationReasons array; Set dedup erases that type.
  ] as DocumentExtractionTruncationReason[];
  if (requestedPages.length < documentPageCount) {
    truncationReasons.unshift("page_limit");
  }
  const coverageComplete =
    truncationReasons.length === 0 &&
    requestedPages.length === documentPageCount &&
    requestedPages.every((page) => processedSet.has(page));
  return {
    filename: params.filename,
    documentPageCount,
    requestedPages,
    pagesProcessed,
    complete: coverageComplete,
    textChars: coverages.reduce((total, coverage) => total + coverage.textChars, 0),
    textBytes: coverages.reduce((total, coverage) => total + coverage.textBytes, 0),
    maxTextChars: coverages.reduce((total, coverage) => total + coverage.maxTextChars, 0),
    truncationReasons,
  };
}

export function buildCoverageInstruction(coverage: readonly PdfCoverageSummary[]): string {
  if (coverage.length === 0) {
    return [
      "PDF coverage accounting is unavailable for these extraction results.",
      "You must not claim that a sheet, discipline, term, or item is absent from the document.",
    ].join("\n");
  }
  const lines = coverage.map((entry) => {
    const processed = formatPageRanges(entry.pagesProcessed);
    return entry.complete
      ? `${entry.filename}: all ${entry.documentPageCount} pages were processed (${processed}).`
      : `${entry.filename}: only pages ${processed} of ${entry.documentPageCount} were processed.`;
  });
  const incomplete = coverage.some((entry) => !entry.complete);
  return [
    "PDF coverage accounting:",
    ...lines,
    incomplete
      ? "Coverage is incomplete. You must not claim that a sheet, discipline, term, or item is absent from the document; state that unprocessed pages were not checked."
      : "Coverage is complete across the requested documents.",
  ].join("\n");
}

function formatCoverageResultText(text: string, coverage: readonly PdfCoverageSummary[]): string {
  const lines = coverage.map((entry) => {
    const processed = formatPageRanges(entry.pagesProcessed);
    return entry.complete
      ? `PDF coverage: processed pages ${processed} of ${entry.documentPageCount}.`
      : `⚠️ Partial PDF read: processed pages ${processed} of ${entry.documentPageCount}. Do not infer that omitted sheets or terms are absent.`;
  });
  return `${lines.join("\n")}\n\n${text}`;
}

/**
 * Extracts every loaded PDF in bounded page batches, splitting a batch further whenever
 * extraction reports `text_limit` truncation, and returns both the extracted chunks and a
 * per-document coverage summary.
 */
export async function buildPdfExtractionPipeline(params: {
  loadedPdfs: Array<{ buffer: Buffer; filename: string }>;
  pageNumbers?: number[];
  password?: string;
  config?: OpenClawConfig;
  configuredMaxPages: number;
  onUpdate?: AgentToolUpdateCallback;
  signal?: AbortSignal;
}): Promise<{ chunks: PdfExtractionChunk[]; coverage: PdfCoverageSummary[] }> {
  const { loadedPdfs, pageNumbers, password, config, configuredMaxPages, onUpdate, signal } =
    params;
  const chunks: PdfExtractionChunk[] = [];
  const coverage: PdfCoverageSummary[] = [];
  for (const [pdfIndex, pdf] of loadedPdfs.entries()) {
    // Extraction is sequential and can be CPU-heavy. Do not start the next
    // document after the owning agent run has been cancelled.
    signal?.throwIfAborted();
    const firstRequestedPages = pageNumbers
      ? pageNumbers.slice(0, PDF_EXTRACTION_BATCH_PAGES)
      : pageRange(1, Math.min(PDF_EXTRACTION_BATCH_PAGES, configuredMaxPages));
    let documentPageCount: number | undefined;
    let nextChunkIndex = 0;
    const extractBatch = async (requestedPages: number[]): Promise<PdfExtractionChunk[]> => {
      const extracted = await extractPdfContent({
        buffer: pdf.buffer,
        maxPages: requestedPages.length,
        maxPixels: PDF_MAX_PIXELS,
        minTextChars: PDF_MIN_TEXT_CHARS,
        ...(password ? { password } : {}),
        pageNumbers: requestedPages,
        config,
      });
      documentPageCount ??= extracted.coverage?.documentPageCount;
      const pagesActuallyExtracted = extracted.coverage?.pagesProcessed ?? requestedPages;
      const knownDocumentPageCount = extracted.coverage?.documentPageCount ?? documentPageCount;
      safeEmitUpdate(onUpdate, {
        content: [
          {
            type: "text",
            text: `Extracted pages ${formatPageRanges(pagesActuallyExtracted)} of ${knownDocumentPageCount ?? "?"}`,
          },
        ],
        details: {
          status: "extracting",
          documentPageCount: knownDocumentPageCount,
        },
      });
      if (
        requestedPages.length > 1 &&
        extracted.coverage?.truncationReasons.includes("text_limit")
      ) {
        const midpoint = Math.ceil(requestedPages.length / 2);
        const left = await extractBatch(requestedPages.slice(0, midpoint));
        const right = await extractBatch(requestedPages.slice(midpoint));
        return [...left, ...right];
      }
      return [
        {
          ...extracted,
          filename: pdf.filename,
          pdfIndex,
          chunkIndex: nextChunkIndex++,
        },
      ];
    };
    if (firstRequestedPages.length > 0) {
      chunks.push(...(await extractBatch(firstRequestedPages)));
    }
    // Coverage is optional per the document-extractor contract (custom plugins may omit
    // it). Fall back to configuredMaxPages, matching the first batch's own unclamped
    // request, instead of silently dropping every page past the first batch.
    const allRequestedPages =
      pageNumbers ??
      pageRange(
        1,
        Math.max(
          0,
          documentPageCount !== undefined
            ? Math.min(documentPageCount, configuredMaxPages)
            : configuredMaxPages,
        ),
      );
    for (
      let offset = PDF_EXTRACTION_BATCH_PAGES;
      offset < allRequestedPages.length;
      offset += PDF_EXTRACTION_BATCH_PAGES
    ) {
      // Re-check between batches, not just once per PDF, so cancellation during a
      // long multi-batch document does not wait for every remaining batch to resolve.
      signal?.throwIfAborted();
      chunks.push(
        ...(await extractBatch(
          allRequestedPages.slice(offset, offset + PDF_EXTRACTION_BATCH_PAGES),
        )),
      );
    }
    const pdfChunks = chunks.filter((chunk) => chunk.pdfIndex === pdfIndex);
    const summary = aggregatePdfCoverage({
      filename: pdf.filename,
      chunks: pdfChunks,
      maxPages: configuredMaxPages,
      ...(pageNumbers ? { requestedPages: pageNumbers } : {}),
    });
    if (summary) {
      coverage.push(summary);
    }
  }
  return { chunks, coverage };
}

/**
 * Analyzes a document's extraction chunks, synthesizing across chunks when extraction
 * produced more than one: each chunk is analyzed on its own (with a prompt scoped to the
 * pages it covers) before a final synthesis pass combines the per-chunk findings.
 */
export async function runChunkedPdfAnalysis(params: {
  extractions: PdfExtractionChunk[];
  coverage: PdfCoverageSummary[];
  prompt: string;
  onUpdate?: AgentToolUpdateCallback;
  analyzeExtractions: (
    selectedExtractions: PdfExtractionChunk[],
    analysisPrompt: string,
  ) => Promise<string>;
}): Promise<string> {
  const { extractions, coverage, prompt, onUpdate, analyzeExtractions } = params;
  if (extractions.length <= 1) {
    return analyzeExtractions(
      extractions,
      [prompt, buildCoverageInstruction(coverage)].join("\n\n"),
    );
  }

  const chunkSummaries: PdfExtractionChunk[] = [];
  for (const [chunkPosition, extraction] of extractions.entries()) {
    const chunkCoverage = extraction.coverage;
    const chunkPrompt = [
      prompt,
      chunkCoverage
        ? `This pass covers only pages ${formatPageRanges(chunkCoverage.pagesProcessed)} of ${chunkCoverage.documentPageCount}.`
        : "This pass covers only one bounded chunk of the PDF.",
      "Return grounded findings and page references from this chunk only. Do not make document-wide absence claims.",
    ].join("\n\n");
    const chunkText = await analyzeExtractions([extraction], chunkPrompt);
    chunkSummaries.push({
      ...extraction,
      text: chunkText,
      images: [],
    });
    safeEmitUpdate(onUpdate, {
      content: [
        {
          type: "text",
          text: `Read pages ${formatPageRanges(chunkCoverage?.pagesProcessed ?? [])} of ${chunkCoverage?.documentPageCount ?? "?"} (chunk ${chunkPosition + 1}/${extractions.length})`,
        },
      ],
      details: {
        status: "running",
        chunkIndex: chunkPosition + 1,
        totalChunks: extractions.length,
        documentPageCount: chunkCoverage?.documentPageCount,
      },
    });
  }
  const synthesisPrompt = [prompt, buildCoverageInstruction(coverage)].join("\n\n");
  return analyzeExtractions(chunkSummaries, synthesisPrompt);
}

/**
 * Builds the final tool result, annotating the result text with a coverage summary and
 * logging each incompletely-processed document so coverage gaps stay visible in production
 * (not only in the model-facing instruction text).
 */
export function buildPdfCoverageAwareResult(
  result: {
    text: string;
    provider: string;
    model: string;
    native: boolean;
    attempts: Array<{ provider: string; model: string; error: string }>;
    coverage?: PdfCoverageSummary[];
  },
  pdfDetails: Record<string, unknown>,
): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } {
  if (!result.coverage || result.coverage.length === 0) {
    return buildTextToolResult(result, { native: result.native, ...pdfDetails });
  }
  const partial = result.coverage.some((entry) => !entry.complete);
  if (partial) {
    for (const entry of result.coverage.filter((coverageEntry) => !coverageEntry.complete)) {
      log.warn("pdf_coverage_partial", {
        filename: entry.filename,
        documentPageCount: entry.documentPageCount,
        pagesProcessed: entry.pagesProcessed,
        lastPageProcessed: entry.pagesProcessed.at(-1),
        truncationReasons: entry.truncationReasons,
        textChars: entry.textChars,
        textBytes: entry.textBytes,
        maxTextChars: entry.maxTextChars,
      });
    }
  }
  return buildTextToolResult(
    { ...result, text: formatCoverageResultText(result.text, result.coverage) },
    {
      native: result.native,
      ...pdfDetails,
      status: partial ? "partial" : "ok",
      coverage: result.coverage,
    },
  );
}
