// Only pipe a fresh sandbox paymentPageUrl from the isolated checkout response.
// Never accept a token in argv or log Playwright errors containing the URL.
import { chromium } from "@playwright/test";
async function run() {
  if (process.stdin.isTTY) return 2;
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 4096) return 2;
  }
  if (!raw.trim()) return 2;
  const url = new URL(raw.trim());
  if (url.origin !== "https://sandbox-cpp.iyzipay.com" || url.username || url.password ||
      url.hash || url.searchParams.getAll("token").length !== 1 || !url.searchParams.get("token")) return 2;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    await page.route("**/*", route => {
      const req = route.request();
      const dest = new URL(req.url());
      if ((req.isNavigationRequest() && req.frame() === page.mainFrame() && dest.origin !== url.origin) ||
          ["api.iyzipay.com","cpp.iyzipay.com"].includes(dest.hostname)) return route.abort();
      return route.continue();
    });
    await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 20000 });
    for (let n = 0; n < 40; n++) {
      for (const frame of page.frames()) {
        const field = frame.locator('input[autocomplete="cc-number"],input[name="cardNumber"],input[placeholder*="Kart Numarası" i]').first();
        if (await field.isVisible() && await field.isEditable() && new URL(page.url()).origin === url.origin) return 0;
      }
      await page.waitForTimeout(500);
    }
    return 1;
  } finally { await browser.close(); }
}
run().catch(() => 1).then(code => {
  console.log(["Sandbox kart alanı görünür ve düzenlenebilir. Tahsilat yapılmadı.","Kart alanı doğrulanamadı.","Atlandı. Geçerli sandbox bağlantısı gerekli."][code]);
  process.exitCode = code;
});
