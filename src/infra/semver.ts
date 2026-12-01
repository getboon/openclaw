import { compareBuild, parse, type SemVer } from "semver";

export function compareValidSemver(left: string, right: string): number | null {
  const parsedLeft = parse(left);
  const parsedRight = parse(right);
  return parsedLeft && parsedRight ? parsedLeft.compare(parsedRight) : null;
}

export function isOpenClawCorrectionSemver(version: SemVer): boolean {
  if (version.prerelease.length === 1 && typeof version.prerelease[0] === "number") {
    return true;
  }
  // The Boon fork ships stable releases as `<base>-boon.N` (e.g. 2026.6.11-boon.1).
  // Treat it as a correction of its upstream base too, so comparison and
  // channel/doctor-convergence callers rank the fork build alongside stable
  // instead of as an unrelated, lower-precedence prerelease.
  return (
    version.prerelease.length === 2 &&
    version.prerelease[0] === "boon" &&
    typeof version.prerelease[1] === "number"
  );
}

function toOpenClawComparableVersion(version: SemVer): string {
  if (isOpenClawCorrectionSemver(version)) {
    const correctionNumber = version.prerelease[version.prerelease.length - 1];
    return `${version.major}.${version.minor}.${version.patch}+${correctionNumber}`;
  }
  // SemVer.version excludes build metadata, which remains precedence-neutral.
  return version.version;
}

/** Compares prereleases, stable releases, then OpenClaw numeric corrections. */
export function compareOpenClawSemver(left: SemVer, right: SemVer): number {
  return compareBuild(toOpenClawComparableVersion(left), toOpenClawComparableVersion(right));
}

/** Converts legacy OpenClaw `1.2.3.beta.N` tags into valid SemVer prereleases. */
export function normalizeLegacyDotBetaVersion(version: string): string {
  const trimmed = version.trim();
  const dotBetaMatch = /^([vV]?[0-9]+\.[0-9]+\.[0-9]+)\.beta(?:\.([0-9A-Za-z.-]+))?$/.exec(trimmed);
  if (!dotBetaMatch) {
    return trimmed;
  }
  const base = dotBetaMatch[1];
  const suffix = dotBetaMatch[2];
  return suffix ? `${base}-beta.${suffix}` : `${base}-beta`;
}
