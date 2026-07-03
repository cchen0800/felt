import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { processAvatar } from "./avatar";

describe("processAvatar", () => {
  it("re-encodes a valid raster image to a fixed-size webp", async () => {
    const png = await sharp({ create: { width: 12, height: 12, channels: 3, background: { r: 10, g: 20, b: 30 } } })
      .png()
      .toBuffer();
    const rec = await processAvatar(png);
    expect(rec.contentType).toBe("image/webp");
    expect(rec.hash).toHaveLength(16);
    const meta = await sharp(rec.bytes).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(256);
    expect(meta.height).toBe(256);
  });

  it("rejects SVG (script-capable — stored-XSS risk)", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    await expect(processAvatar(svg)).rejects.toThrow();
  });

  it("rejects bytes that aren't a supported image", async () => {
    await expect(processAvatar(Buffer.from("definitely not an image"))).rejects.toThrow();
  });
});
