// Wraps raw test skill content with a valid `## TLDR` section so fixtures
// satisfy assertValidSkillTldr (tldr.ts) without each test hand-writing the
// exact required structure.
export function withTldr(content: string): string {
  const normalized = content.trim();
  const firstLineEnd = normalized.indexOf("\n");
  const hasTitle = normalized.startsWith("# ");
  const title = hasTitle
    ? normalized.slice(0, firstLineEnd === -1 ? undefined : firstLineEnd)
    : "# Test Skill";
  const instructions = hasTitle
    ? normalized.slice(firstLineEnd === -1 ? normalized.length : firstLineEnd).trim()
    : normalized;
  return `${title}

## TLDR

This skill follows a reusable workflow from request to verified result.

When you run this, the agent will:

- Confirm the request and required context.
- Follow the documented workflow in order.
- Check the result before returning it.

**Output:** A completed and verified result for the requested workflow.

## Instructions

${instructions}
`;
}
