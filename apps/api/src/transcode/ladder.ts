/**
 * Rendition ladder selection.
 *
 * PRODUCTION CONSTRAINT: the target host is a free-tier instance with
 * 0.1 CPU / 512 MB RAM. The ladder is capped at 360p — never upscale a
 * smaller source, and never emit 720p/1080p renditions.
 */

export interface Rendition {
  /** Directory/playlist name, e.g. "360p". */
  name: string;
  /** Target height in pixels (always even). */
  height: number;
}

/** Highest rendition height allowed in production. */
export const MAX_RENDITION_HEIGHT = 360;

/**
 * Pick the renditions for a source of `sourceHeight` pixels.
 * - Source taller than 360p → single downscaled 360p rendition.
 * - Source ≤ 360p → single rendition at the source's own (even) height.
 * - Unknown height → assume the worst case and emit 360p.
 */
export function selectRenditions(sourceHeight: number | null | undefined): Rendition[] {
  if (sourceHeight === null || sourceHeight === undefined || sourceHeight <= 0) {
    return [{ name: "360p", height: MAX_RENDITION_HEIGHT }];
  }
  if (sourceHeight > MAX_RENDITION_HEIGHT) {
    return [{ name: "360p", height: MAX_RENDITION_HEIGHT }];
  }
  const even = Math.max(2, sourceHeight - (sourceHeight % 2));
  return [{ name: `${even}p`, height: even }];
}
