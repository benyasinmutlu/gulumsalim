import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// apps/web/src/lib/category-redirects.ts: web paketinde test koşucusu olmadığı
// için burada doğrulanır (bkz. web-client-api-errors.test.ts aynı desen).
interface CategoryRedirectsModule {
  legacyCategoryRedirectPath(slug: string): string | null;
  resolveLegacyCategorySlug(slug: string): string | null;
  RETIRED_CATEGORY_SLUGS: readonly string[];
}
const WEB_MODULE = fileURLToPath(new URL("../../../web/src/lib/category-redirects.ts", import.meta.url));
async function load(): Promise<CategoryRedirectsModule> {
  return (await import(/* @vite-ignore */ WEB_MODULE)) as CategoryRedirectsModule;
}

describe("category redirects", () => {
  it("sends the retired Ev & Yaşam category to the homepage", async () => {
    const mod = await load();
    expect(mod.RETIRED_CATEGORY_SLUGS).toContain("ev-yasam");
    expect(mod.legacyCategoryRedirectPath("ev-yasam")).toBe("/");
  });

  it("keeps merged legacy categories pointing at their new slug", async () => {
    const mod = await load();
    expect(mod.legacyCategoryRedirectPath("ayakkabi-canta")).toBe("/cantalar");
    expect(mod.legacyCategoryRedirectPath("elbise")).toBeNull();
    expect(mod.resolveLegacyCategorySlug("ev-yasam")).toBeNull();
  });
});
