import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CategoryNotSelectableError,
  categorySelectionProblem,
  categorySlugCandidates,
  LEGACY_CATEGORY_SLUG_TARGETS,
  resolveLegacyCategorySlug,
} from "./category-guard";

// bkz. listeleme denetimi PL-8
describe("legacy category mapping (migration 0076)", () => {
  it("maps every merged legacy slug to its canonical target", () => {
    expect(resolveLegacyCategorySlug("elbiseler")).toBe("elbise");
    expect(resolveLegacyCategorySlug("bluzlar")).toBe("ust-giyim");
    expect(resolveLegacyCategorySlug("pantolonlar")).toBe("alt-giyim");
    expect(resolveLegacyCategorySlug("etekler")).toBe("alt-giyim");
    expect(resolveLegacyCategorySlug("ceketler")).toBe("dis-giyim");
    expect(resolveLegacyCategorySlug("aksesuarlar")).toBe("aksesuar");
    expect(resolveLegacyCategorySlug("ayakkabi-canta")).toBe("cantalar");
    expect(resolveLegacyCategorySlug("elbise")).toBeNull();
  });

  it("stays identical to the web redirect table", () => {
    const webFile = fileURLToPath(new URL("../../../../web/src/lib/category-redirects.ts", import.meta.url));
    const source = readFileSync(webFile, "utf8");
    const webEntries = Object.fromEntries(
      [...source.matchAll(/^\s*"?([a-z-]+)"?:\s*"([a-z-]+)",?\s*$/gm)].map((match) => [match[1], match[2]]),
    );
    expect(webEntries).toEqual(LEGACY_CATEGORY_SLUG_TARGETS);
  });

  it("derives slug candidates from spreadsheet names", () => {
    expect(categorySlugCandidates("Elbiseler")).toEqual(["Elbiseler", "elbiseler", "elbise"]);
    expect(categorySlugCandidates("Ayakkabı & Çanta")).toContain("cantalar");
    expect(categorySlugCandidates("elbise")).toEqual(["elbise"]);
    expect(categorySlugCandidates("  ")).toEqual([]);
  });
});

describe("categorySelectionProblem", () => {
  it("requires an existing, active category (no leaf rule)", () => {
    expect(categorySelectionProblem(null)).toBe("missing");
    expect(categorySelectionProblem({ isActive: false })).toBe("inactive");
    expect(categorySelectionProblem({ isActive: true })).toBeNull();
  });

  it("explains the problem in Turkish", () => {
    expect(new CategoryNotSelectableError("inactive").message).toContain("artık kullanılmıyor");
    expect(new CategoryNotSelectableError("missing").message).toContain("bulunamadı");
  });
});
