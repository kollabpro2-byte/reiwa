import { describe, expect, it } from "vitest";
import sharp from "sharp";

import {
  BRANDING_IMAGE_OPTIMIZE_MIN_BYTES,
  optimizeBrandingAsset,
} from "../../src/api/branding-image-optimize.js";

async function noisyPng(width: number, height: number, compressionLevel: number): Promise<Buffer> {
  const pixels = Buffer.alloc(width * height * 4);
  for (let i = 0; i < pixels.length; i += 1) {
    pixels[i] = (i * 13 + 7) & 255;
  }
  return sharp(pixels, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel })
    .toBuffer();
}

describe("optimizeBrandingAsset", () => {
  it("leaves a small buffer unchanged (same reference)", async () => {
    const input = Buffer.from("tiny");
    const out = await optimizeBrandingAsset(input, ".png");
    expect(out).toBe(input);
  });

  it("leaves non-raster uploads unchanged", async () => {
    const input = Buffer.alloc(BRANDING_IMAGE_OPTIMIZE_MIN_BYTES + 10, 7);
    const out = await optimizeBrandingAsset(input, ".svg");
    expect(out).toBe(input);
  });

  it("recompresses a large 512 PNG to a smaller PNG", async () => {
    const input = await noisyPng(512, 512, 0);
    expect(input.length).toBeGreaterThan(BRANDING_IMAGE_OPTIMIZE_MIN_BYTES);
    const out = await optimizeBrandingAsset(input, ".png");
    expect(out.length).toBeLessThan(input.length);
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(512);
    expect(meta.height).toBe(512);
  });

  it("downscales a raster larger than 512px on the long edge", async () => {
    const input = await noisyPng(1200, 800, 0);
    const out = await optimizeBrandingAsset(input, ".png");
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBeLessThanOrEqual(512);
    expect(meta.height).toBeLessThanOrEqual(512);
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBe(512);
  });
});
