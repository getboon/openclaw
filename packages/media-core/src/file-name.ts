// Media Core module implements file name behavior. This module is reachable
// from browser bundles (via UI media normalization), so it must stay
// dependency-free of Node's "path" module, which bundlers externalize and
// which throws at call time in client code.

/** Returns the final filename segment for either POSIX or Windows-style paths. */
export function basenameFromAnyPath(value: string): string {
  const trimmed = value.replace(/[/\\]+$/, "");
  return trimmed.split(/[/\\]/).at(-1) ?? "";
}

// Ported from Node's path.extname algorithm, restricted to a slash-free
// filename (callers already take the basename first), so behavior for
// leading-dot and all-dot names (".gitignore", "..", "...") matches Node
// exactly instead of the naive "text after the last dot" approximation.
function extnameFromFileName(name: string): string {
  const end = name.length;
  let startDot = -1;
  let preDotState = 0;
  for (let i = end - 1; i >= 0; i -= 1) {
    if (name.charCodeAt(i) === 46 /* "." */) {
      if (startDot === -1) {
        startDot = i;
      } else if (preDotState !== 1) {
        preDotState = 1;
      }
    } else if (startDot !== -1) {
      preDotState = -1;
    }
  }
  if (
    startDot === -1 ||
    preDotState === 0 ||
    (preDotState === 1 && startDot === end - 1 && startDot === 1)
  ) {
    return "";
  }
  return name.slice(startDot);
}

/** Returns the extension from the final filename segment of any path flavor. */
export function extnameFromAnyPath(value: string): string {
  return extnameFromFileName(basenameFromAnyPath(value));
}

/** Returns the extensionless filename from the final segment of any path flavor. */
export function nameFromAnyPath(value: string): string {
  const base = basenameFromAnyPath(value);
  const ext = extnameFromFileName(base);
  return ext ? base.slice(0, -ext.length) : base;
}
