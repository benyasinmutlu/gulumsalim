import "dotenv/config";
import { readFileSync } from "node:fs";
import { MikroClient, MikroError, extractMikroRows, istanbulDay, sqlLiteral } from "../modules/accounting/providers/mikro.client";
import { splitVat } from "../modules/accounting/providers/mikro.mapper";
import { DEFAULT_SERVICE_INVOICE_TEMPLATE, parseMikroTemplateJson, renderMikroTemplate } from "../modules/accounting/providers/mikro.template";

// MikroAPI SALT OKUNUR keşif aracı (bkz. docs/MIKRO_INTEGRATION.md). Hiçbir
// yazma ucu çağırmaz. Kimlik bilgilerini yazdırmaz; yanıtlardaki API
// anahtarı/şifre/MD5 hash maskelenir.
//   pnpm --filter @gulumsalim/api mikro:probe
//   pnpm --filter @gulumsalim/api mikro:probe -- --fatura GS-12   (örnek faturanın Mikro kodlarını oku)
//   pnpm --filter @gulumsalim/api mikro:probe -- --cari 120.01.F017 (cari var mı)
//   pnpm --filter @gulumsalim/api mikro:probe -- --vkn 1234567890  (e-Fatura mükellefi mi -> seri)
//   pnpm --filter @gulumsalim/api mikro:probe -- --ornek-fatura   (göndereceğimiz gövdeyi göster, GÖNDERMEZ)
const args = process.argv.slice(2);
const arg = (name: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const required = ["MIKRO_API_URL", "MIKRO_API_KEY", "MIKRO_FIRMA_KODU", "MIKRO_KULLANICI_KODU", "MIKRO_SIFRE"] as const;
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Eksik ortam değişkeni: ${missing.join(", ")}`);
  process.exit(2);
}

const client = new MikroClient({
  baseUrl: process.env.MIKRO_API_URL!,
  apiKey: process.env.MIKRO_API_KEY!,
  firmaKodu: process.env.MIKRO_FIRMA_KODU!,
  kullaniciKodu: process.env.MIKRO_KULLANICI_KODU!,
  sifre: process.env.MIKRO_SIFRE!,
  firmaNo: Number(process.env.MIKRO_FIRMA_NO ?? 0),
  subeNo: Number(process.env.MIKRO_SUBE_NO ?? 0),
  timeoutMs: Number(process.env.MIKRO_TIMEOUT_MS ?? 20_000),
});

function show(title: string, value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  console.log(`\n== ${title}\n${client.safeMessage(text.length > 3000 ? `${text.slice(0, 3000)} ...` : text).replace(/\[GIZLI\]/g, "***")}`);
}

async function step(title: string, run: () => Promise<unknown>) {
  try {
    show(title, await run());
  } catch (error) {
    show(`${title} -> HATA`, error instanceof MikroError ? `${error.code}: ${error.message}` : String(error));
  }
}

const year = istanbulDay(new Date()).year;
console.log(`MikroAPI keşif (salt okunur) - firma ${process.env.MIKRO_FIRMA_KODU}, çalışma yılı ${year}`);

await step("1. HealthCheck", async () => ((await client.healthCheck()) ? "UP" : "YANIT YOK"));

// Ham yanıt biçimi: dokümanda şema yok, satır ayrıştırıcısı buna göre doğrulanır.
await step("2. SqlVeriOkuV2 ham yanıt (ilk 3 cari)", async () => {
  const response = await client.post("/Api/apiMethods/SqlVeriOkuV2", { Mikro: {}, SQLSorgu: "SELECT TOP 3 cari_kod, cari_unvan1 FROM CARI_HESAPLAR" }, { mode: "read" });
  const rows = extractMikroRows(response.json);
  return { httpStatus: response.status, satirAyrisiyor: rows !== null, satirSayisi: rows?.length ?? null, ham: response.text.slice(0, 1500) };
});

await step("3. Vergi listesi (KDV pointer -> oran)", async () => {
  const response = await client.post("/API/APIMethods/VergiListesiV2", { Mikro: {} }, { mode: "read" });
  return response.json ?? response.text;
});

await step("4. Hizmet kartları (ilk 20)", async () => client.sqlRows("SELECT TOP 20 hiz_kod, hiz_isim FROM HIZMET_HESAPLARI ORDER BY hiz_kod"));

const serviceCodes = [process.env.MIKRO_HIZMET_KOMISYON ?? "GS.KOMISYON", process.env.MIKRO_HIZMET_YAPAY_ZEKA ?? "GS.YAPAYZEKA", process.env.MIKRO_HIZMET_CEZA ?? "GS.CEZA"];
await step("4b. Bizim hizmet kartlarımız açılmış mı", async () => {
  const result: Record<string, string> = {};
  for (const code of serviceCodes) {
    const rows = await client.sqlRows(`SELECT TOP 1 hiz_kod FROM HIZMET_HESAPLARI WHERE hiz_kod = ${sqlLiteral(code)}`);
    result[code] = rows.length > 0 ? "VAR" : "YOK (Mikro'da açılmalı)";
  }
  return result;
});

const fatura = arg("--fatura");
if (fatura) {
  const match = /^([A-Za-z0-9]{1,10})-(\d{1,9})$/.exec(fatura);
  if (!match) {
    console.error("--fatura SERI-SIRA biçiminde olmalı (ör. GS-12)");
  } else {
    await step(`5. Örnek fatura ${fatura} (CARI_HESAP_HAREKETLERI, dolu alanlar)`, async () => {
      const rows = await client.sqlRows(
        `SELECT TOP 1 * FROM CARI_HESAP_HAREKETLERI WHERE cha_evrakno_seri = ${sqlLiteral(match[1]!)} AND cha_evrakno_sira = ${Number(match[2])}`,
      );
      if (rows.length === 0) return "Bulunamadı";
      return Object.fromEntries(Object.entries(rows[0]!).filter(([, value]) => value !== null && value !== "" && value !== 0 && value !== "0"));
    });
  }
}

const vkn = arg("--vkn");
if (vkn) {
  await step(`5b. Mükellef sorgusu ${vkn.slice(0, 3)}***`, async () => {
    const response = await client.post("/API/APIMethods/EMukellefSorgulamaV2", { Mikro: { EMukellef: { VKN_TCKN: vkn } } }, { mode: "read" });
    let yorum: string;
    try {
      yorum = (await client.isEInvoiceTaxpayer(vkn)) ? `e-Fatura mükellefi -> seri ${process.env.MIKRO_SERI_EFATURA ?? "SYA"}` : `e-Fatura mükellefi değil -> seri ${process.env.MIKRO_SERI_EARSIV ?? "SYE"}`;
    } catch (error) {
      yorum = error instanceof MikroError ? `${error.code}: ${error.message}` : String(error);
    }
    return { ham: response.text.slice(0, 500), yorum };
  });
}

const cari = arg("--cari");
if (cari) {
  await step(`6. Cari ${cari}`, async () => client.sqlRows(`SELECT TOP 1 cari_kod, cari_unvan1, cari_vdaire_adi, cari_vdaire_no FROM CARI_HESAPLAR WHERE cari_kod = ${sqlLiteral(cari)}`));
}

if (args.includes("--ornek-fatura")) {
  await step("7. Gönderilecek örnek komisyon faturası gövdesi (GÖNDERİLMEDİ)", async () => {
    const template = process.env.MIKRO_FATURA_SABLONU_DOSYASI
      ? parseMikroTemplateJson(readFileSync(process.env.MIKRO_FATURA_SABLONU_DOSYASI, "utf8"))
      : DEFAULT_SERVICE_INVOICE_TEMPLATE;
    const amounts = splitVat("100.00", Number(process.env.MIKRO_KDV_ORANI ?? 20), (process.env.MIKRO_TUTARLAR_KDV_DAHIL ?? "true") !== "false");
    const day = istanbulDay(new Date());
    return {
      endpoint: template.endpoint,
      body: renderMikroTemplate(template, {
        ref: "GS-K-1",
        aciklama: "Komisyon (%10) - sipariş kalemi #1",
        tarih: day.tr,
        tarihIso: day.iso,
        seri: process.env.MIKRO_SERI_EARSIV ?? "SYE",
        cariKod: `${process.env.MIKRO_CARI_MUSTERI_ONEKI ?? "120.01."}F001`,
        hizmetKod: process.env.MIKRO_HIZMET_KOMISYON ?? "GS.KOMISYON",
        araToplam: Number(amounts.net),
        kdvTutari: Number(amounts.vat),
        toplam: Number(amounts.gross),
        kdvOrani: Number(process.env.MIKRO_KDV_ORANI ?? 20),
        kdvPntr: Number(process.env.MIKRO_KDV_PNTR ?? 4),
      }),
    };
  });
}
