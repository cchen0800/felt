import { describe, expect, it } from "vitest";
import { isAssetPath } from "./static-fallback";

describe("isAssetPath — SPA fallback vs. 404", () => {
  it("treats hashed bundles and other static files as assets (→ 404 when missing)", () => {
    expect(isAssetPath("/assets/index-B7m0Sp52.js")).toBe(true);
    expect(isAssetPath("/assets/index-DaXwPZze.css")).toBe(true);
    expect(isAssetPath("/sw.js")).toBe(true);
    expect(isAssetPath("/registerSW.js")).toBe(true);
    expect(isAssetPath("/favicon.ico")).toBe(true);
    expect(isAssetPath("/manifest.webmanifest")).toBe(true);
    expect(isAssetPath("/apple-touch-icon.png")).toBe(true);
  });

  it("treats extensionless navigation routes as SPA (→ index.html)", () => {
    expect(isAssetPath("/")).toBe(false);
    expect(isAssetPath("/table")).toBe(false);
    expect(isAssetPath("/table/main")).toBe(false);
    expect(isAssetPath("/settings")).toBe(false);
  });
});
