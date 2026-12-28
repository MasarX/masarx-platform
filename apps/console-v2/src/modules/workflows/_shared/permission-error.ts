/** The server refused because the person lacks a permission that this workflow or step needs. */
export function isWorkflowPermissionError(err: unknown): boolean {
  const message = (err as { message?: unknown } | null)?.message;
  return (
    typeof message === 'string' && /capability denied|workflow_(?:step|input)_not_allowed/i.test(message)
  );
}
