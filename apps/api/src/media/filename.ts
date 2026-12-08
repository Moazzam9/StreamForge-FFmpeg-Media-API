/**
 * Sanitize a client-supplied filename for display/storage.
 * Strips path components (both separators), control characters, and
 * characters outside a conservative allowlist. Never returns a value
 * that could traverse a filesystem path.
 */
export function sanitizeFilename(raw: string | undefined): string {
  const base = (raw ?? "")
    .split(/[\\/]/)
    .pop()!
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[^\w .()\-+[\]{}]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 200);
  return base.length > 0 ? base : "upload";
}

/** Extract a safe lowercase extension (no dot) from a filename, or "". */
export function safeExtension(raw: string | undefined): string {
  const base = (raw ?? "").split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  const ext = base.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : "";
}
