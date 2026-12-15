export function httpErrorOf(status: number, text: string): { message: string; body?: unknown } {
  try {
    const body: unknown = JSON.parse(text);
    const { error, message } = (body ?? {}) as { error?: unknown; message?: unknown };
    const named = [message, error].find(Boolean);
    return { message: named ? String(named) : `Request failed with status ${status}`, body };
  } catch {
    return { message: text || `Request failed with status ${status}` };
  }
}
