import { expect, test } from "@playwright/test";

test.describe("anasayfa ve üyelik düzeni", () => {
  test("anasayfada tekrar eden promosyon ve kategori vitrini gösterilmez", async ({ page }) => {
    await page.goto("/");

    await expect(page.locator(".home-hero-cards")).toHaveCount(0);
    await expect(page.locator(".home-categories")).toHaveCount(0);

    await expect(page.locator(".discovery-banner-track")).toHaveCount(
      await page.locator(".discovery-banner").count() ? 1 : 0
    );
    if (await page.locator(".product-card").count()) {
      await expect(page.locator(".all-catalog")).toBeVisible();
    }
  });

  test("sıralama ürün alanında, kategori solda ve sonuç başlığı normal akışta", async ({ page }) => {
    await page.goto("/urunler");
    const panel = page.locator(".filter-sidebar-desktop");
    await expect(panel.locator("summary").first()).toContainText("Kategori");
    await expect(panel).toHaveCSS("position", "sticky");
    await expect(page.locator(".catalog-sticky-toolbar")).toHaveCSS("position", "relative");
    const dropdown = page.locator(".catalog-sort-desktop");
    await dropdown.locator("summary").click();
    await expect(dropdown.locator(".catalog-sort-options")).toHaveCSS("width","230px");
    await page.keyboard.press("Escape");
    await expect(dropdown.locator(".catalog-sort-options")).toBeHidden();
    await dropdown.locator("summary").click();
    await dropdown.getByRole("button", { name: "En Düşük Fiyat" }).click();
    await expect(page).toHaveURL(/(?:\?|&)sort=price-asc(?:&|$)/);
  });

  test("kurumsal kayıt vitrini masaüstünde ilk ekranda dengeli görünür", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/satici/kayit");

    const visual = page.locator(".ga-vendor-register .ga-visual");
    const content = page.locator(".ga-vendor-register .ga-visual-inner");
    await expect(visual).toBeVisible();
    await expect(content).toBeVisible();

    const visualBox = await visual.boundingBox();
    const contentBox = await content.boundingBox();
    expect(visualBox).not.toBeNull();
    expect(contentBox).not.toBeNull();
    expect(visualBox!.height).toBeGreaterThanOrEqual(799);
    expect(contentBox!.y).toBeLessThan(180);
  });

  test("kurumsal kayıt formu mobilde tek kolon kalır", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/satici/kayit");

    await expect(page.locator(".ga-vendor-register .ga-visual")).toBeHidden();
    await expect(page.getByRole("heading", { name: "Kurumsal Üyelik Başvurusu" })).toBeVisible();
    await page.locator("#business-storeName").fill("Test Mağazası");
    await page.locator("#business-fullName").fill("Test Satıcı");
    await page.getByRole("button",{name:"Devam et"}).click();
    await expect(page.getByRole("button", { name: "Başvuruyu Gönder" })).toBeVisible();
  });
});
