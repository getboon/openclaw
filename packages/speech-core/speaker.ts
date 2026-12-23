// Speaker-selection compatibility helpers for plugins that renamed voice fields
// over time but still need one normalized config object.
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export type SpeakerSelectionConfig = Record<string, unknown>;

/** Populate canonical and legacy speaker voice fields together. */
export function withSpeakerSelectionCompat(
  config: SpeakerSelectionConfig | undefined,
): SpeakerSelectionConfig {
  const next: SpeakerSelectionConfig = config ? { ...config } : {};
  const speakerVoice = normalizeOptionalString(next.speakerVoice);
  const speakerVoiceId = normalizeOptionalString(next.speakerVoiceId);
  const voice = normalizeOptionalString(next.voice);
  const voiceName = normalizeOptionalString(next.voiceName);
  const voiceId = normalizeOptionalString(next.voiceId);
  const canonicalVoice = speakerVoice ?? voice ?? voiceName;
  const canonicalVoiceId = speakerVoiceId ?? voiceId;
  if (canonicalVoice) {
    next.speakerVoice = canonicalVoice;
    next.voice = canonicalVoice;
    next.voiceName = canonicalVoice;
  }
  if (canonicalVoiceId) {
    next.speakerVoiceId = canonicalVoiceId;
    next.voiceId = canonicalVoiceId;
  }
  return next;
}

/** Fill legacy speaker fields only when callers have not set them explicitly. */
export function withSpeakerSelectionFallbackCompat(
  config: SpeakerSelectionConfig | undefined,
): SpeakerSelectionConfig {
  const next: SpeakerSelectionConfig = config ? { ...config } : {};
  const speakerVoice = normalizeOptionalString(next.speakerVoice);
  const speakerVoiceId = normalizeOptionalString(next.speakerVoiceId);
  if (speakerVoice) {
    next.voice ??= speakerVoice;
    next.voiceName ??= speakerVoice;
  }
  if (speakerVoiceId) {
    next.voiceId ??= speakerVoiceId;
  }
  return next;
}
