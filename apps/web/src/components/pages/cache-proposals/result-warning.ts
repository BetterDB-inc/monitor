// The line an apply left when it cleared a part of what matched, or may have.
export function resultWarning(appliedResult: unknown): string | null {
  const details = (appliedResult as { details?: Record<string, unknown> } | null)?.details;
  return typeof details?.warning === 'string' ? details.warning : null;
}
