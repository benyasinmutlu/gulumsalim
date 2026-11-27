import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ sendMail: vi.fn(async (_to: string, _subject: string, _html: string) => undefined) }));

vi.mock("../../lib/mailer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/mailer")>()),
  sendMail: mocks.sendMail,
}));
vi.mock("./notifications.repository", () => ({ createNotification: vi.fn(async () => undefined) }));

import { notifyVendorActivated } from "./vendor-activation-notification.service";

// bkz. güvenlik denetimi M1: kayıt formundaki ad/mağaza adı e-postaya
// HTML olarak gömülmemeli.
describe("notifyVendorActivated", () => {
  it("escapes the vendor's full name and store name", async () => {
    await notifyVendorActivated({
      id: 1,
      email: "satici@example.com",
      fullName: `<a href="https://evil.example">Hesabınız askıya alındı</a>`,
      storeName: `<img src=x onerror=alert(1)>`,
    });
    const html = mocks.sendMail.mock.calls[0]![2];
    expect(html).not.toContain(`<a href="https://evil.example"`);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("Merhaba &lt;a href=&quot;https://evil.example&quot;&gt;");
  });
});
