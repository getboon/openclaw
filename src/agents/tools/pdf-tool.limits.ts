/**
 * Byte-size limits for PDF ingestion and native-provider inlining.
 */

/**
 * Largest base64 payload we will inline into ONE native-provider request, per provider.
 *
 * Three things this has to get right, each of which an earlier per-file raw-byte constant
 * got wrong:
 *
 * 1. These are caps on the *encoded* request, not on the file. base64 inflates 4/3, so the
 *    raw budget is 3/4 of the number here.
 * 2. Every PDF in the call goes into a SINGLE request — `pdf-native-providers.ts` builds one
 *    content array and one JSON body — so the budget is the SUM across pdfs, not each one.
 *    With DEFAULT_MAX_PDFS = 10 a per-file check is an order of magnitude too permissive.
 * 3. The cap is provider-specific, and the provider varies per fallback attempt, so this
 *    cannot be hoisted out of the `run` callback.
 *
 * Anything over routes through local extraction instead, whose cost is bounded by
 * pdfMaxPages rather than by file size. Above 384MB raw the encode is not merely wasteful
 * but impossible: V8 caps a string at 0x1fffffe8 (512MB) chars.
 *
 * anthropic 32MB is Anthropic's documented Messages request cap. google 20MB is Gemini's
 * documented inline-request limit and is NOT verified against a live 413; it is also the
 * default for any future native provider, being the tighter of the two.
 */
const NATIVE_INLINE_REQUEST_CAP_BYTES: Record<string, number> = {
  anthropic: 32 * 1024 * 1024,
  google: 20 * 1024 * 1024,
};
const NATIVE_INLINE_REQUEST_CAP_DEFAULT_BYTES = 20 * 1024 * 1024;

/**
 * Prompt text and the rest of the JSON request envelope ride in the same request as the
 * inlined PDFs, so a PDF payload sized to exactly reach the provider cap still overflows it.
 * Not measured per call (the prompt isn't available here); a conservative fixed margin
 * instead of zero.
 */
const NATIVE_INLINE_REQUEST_OVERHEAD_MARGIN_BYTES = 2 * 1024 * 1024;

/** Whether every PDF in this call, base64-encoded into one request, fits the provider's cap. */
export function canInlineNativePdfs(provider: string, pdfs: Array<{ buffer: Buffer }>): boolean {
  const rawBytes = pdfs.reduce((total, p) => total + p.buffer.byteLength, 0);
  const encodedBytes = Math.ceil(rawBytes / 3) * 4;
  const cap =
    (NATIVE_INLINE_REQUEST_CAP_BYTES[provider] ?? NATIVE_INLINE_REQUEST_CAP_DEFAULT_BYTES) -
    NATIVE_INLINE_REQUEST_OVERHEAD_MARGIN_BYTES;
  return encodedBytes <= cap;
}

/**
 * Hard ceiling on accepted PDF bytes, applied on top of pdfMaxMb.
 *
 * PDFium runs in a WASM heap capped at 2GiB, and FPDF_LoadMemDocument copies the whole file
 * into it, so the file and its per-page working set have to share those 2GiB. Measured on
 * real bid sets: a 328MB set needs ~270MB of working set on top of the copy, while a 1.34GB
 * set loads but aborts mid-extraction with "Cannot enlarge memory, requested 2147487744
 * bytes, but the limit is 2147483648". 768MB leaves ~1.2GB of headroom, roughly 2x the worst
 * working set observed.
 *
 * ponytail: one global ceiling. Split it per tier if trial (1GB container) and paid (uncapped
 * EC2) need different answers -- note peak RSS runs ~2x file size, so the trial ceiling is
 * container RAM, not this.
 */
export const PDF_MAX_BYTES_CEILING = 768 * 1024 * 1024;
