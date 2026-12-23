type ParsedReleaseVersion = {
  version: string;
  baseVersion: string;
  channel: "stable" | "alpha" | "beta";
  year: number;
  month: number;
  patch: number;
  alphaNumber?: number;
  betaNumber?: number;
  correctionNumber?: number;
};

type ReleaseTrain =
  | "alpha"
  | "beta"
  | "stable"
  | "extended-stable"
  | "unsupported-extended-stable-correction";

type ParsedForkReleaseVersion = ParsedReleaseVersion & { forkPatch: number };

export function parseReleaseVersion(version: string): ParsedReleaseVersion | null;
export function parseForkReleaseVersion(
  version: string,
): ParsedForkReleaseVersion | ParsedReleaseVersion | null;
export function classifyReleaseTrain(parsedVersion: ParsedReleaseVersion): ReleaseTrain;
export function collectReleaseVersionFloorErrors(
  version: string | ParsedReleaseVersion | null,
): string[];
export function compareReleaseVersions(left: string, right: string): number | null;
