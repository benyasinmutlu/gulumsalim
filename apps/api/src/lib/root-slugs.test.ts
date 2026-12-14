import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RESERVED_ROOT_SLUGS, isRootSlugReserved } from "./root-slugs";

const webSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../../../web/src");

// Dinamik ([..]) ve grup ((..)) segmentleri dışındaki üst seviye klasörler.
function staticRouteSegments(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith("[") && !name.startsWith("("));
}

describe("isRootSlugReserved (bkz. mağaza denetimi VB-2)", () => {
  it("reserves static Next routes, infra paths and legacy category keys", () => {
    for (const slug of ["sepet", "satici", "admin", "magazalar", "api", "uploads", "_next", "robots", "elbiseler", "aksesuarlar", "ev-yasam"]) {
      expect(isRootSlugReserved(slug)).toBe(true);
    }
  });

  it("normalizes case and surrounding whitespace", () => {
    expect(isRootSlugReserved(" Sepet ")).toBe(true);
  });

  it("does not reserve ordinary store or category slugs", () => {
    for (const slug of ["elbise", "ayse-butik", "hakkimizda", "sepetim", "admin-butik"]) {
      expect(isRootSlugReserved(slug)).toBe(false);
    }
  });

  it("covers every static top-level route of the web app", () => {
    const segments = [
      ...staticRouteSegments(resolve(webSrc, "app")),
      ...staticRouteSegments(resolve(webSrc, "app/(site)")),
    ];
    expect(segments.length).toBeGreaterThan(0);
    const missing = segments.filter((segment) => !RESERVED_ROOT_SLUGS.has(segment));
    expect(missing).toEqual([]);
  });

  it("covers every legacy category redirect key", () => {
    const source = readFileSync(resolve(webSrc, "lib/category-redirects.ts"), "utf8");
    const block = source.slice(source.indexOf("{"), source.indexOf("};"));
    const keys = [...block.matchAll(/^\s*"?([a-z0-9-]+)"?\s*:/gm)].map((m) => m[1]!);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((key) => !RESERVED_ROOT_SLUGS.has(key))).toEqual([]);
  });
});
