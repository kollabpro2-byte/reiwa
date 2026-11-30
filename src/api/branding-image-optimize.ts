/**
 * Shrink operator branding rasters before reiwa serves them.
 *
 * Favicon / apple-touch-icon and the header logo are uploaded at 512×512 and
 * can still weigh 400–500 KB as poorly compressed RGBA PNGs. Those bytes are
 * fetched on the first cabinet paint. The URL and content type stay the same
 * (`.png` remains `image/png`) so apple-touch-icon and the manifest keep
 * working; only the payload is resized (max 512px) and recompressed.
 */
import sharp from "sharp";

/** Do not spend CPU on tiny uploads or already-small cache hits. */
export const BRANDING_IMAGE_OPTIMIZE_MIN_BYTES = 48_000;

/** Longest edge for a logo / PWA icon; 512 covers 192 and 180 slots. */
export const BRANDING_IMAGE_MAX_EDGE_PX = 512;

const RASTER_EXT = new Set([".png", ".jpg", ".jpeg", ".webp"]);

function normalizeExt(ext: string): string {
  const lower = ext.toLowerCase();
  return lower.startsWith(".") ? lower : `.${lower}`;
}

/**
 * Returns a smaller buffer when the input is a large raster, or the original
 * buffer (same reference) when shrinking is not applicable or would not help.
 */
export async function optimizeBrandingAsset(buffer: Buffer, ext: string): Promise<Buffer> {
  if (buffer.length < BRANDING_IMAGE_OPTIMIZE_MIN_BYTES) return buffer;
  const normalized = normalizeExt(ext);
  if (!RASTER_EXT.has(normalized)) return buffer;

  try {
    const image = sharp(buffer, { failOn: "none", animated: false }).rotate();
    const meta = await image.metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    const pipeline =
      width > BRANDING_IMAGE_MAX_EDGE_PX || height > BRANDING_IMAGE_MAX_EDGE_PX
        ? image.resize(BRANDING_IMAGE_MAX_EDGE_PX, BRANDING_IMAGE_MAX_EDGE_PX, {
            fit: "inside",
            withoutEnlargement: true,
          })
        : image;

    const out =
      normalized === ".jpg" || normalized === ".jpeg"
        ? await pipeline.jpeg({ quality: 82, mozjpeg: true }).toBuffer()
        : normalized === ".webp"
          ? await pipeline.webp({ quality: 82 }).toBuffer()
          : // Palette PNG stays a PNG, so apple-touch-icon and existing URLs
            // keep working. 256 colours is plenty for a 512px mark.
            await pipeline
              .png({ compressionLevel: 9, palette: true, quality: 80, effort: 10 })
              .toBuffer();

    return out.length < buffer.length ? Buffer.from(out) : buffer;
  } catch {
    return buffer;
  }
}
