import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  insert: vi.fn(async () => ({ id: 1 }) as { id: number } | null),
  fingerprints: vi.fn(async () => new Set<string>()),
}));

vi.mock("../catalog/category-guard", () => ({ findSelectableCategoryIdByValue: vi.fn(async () => 1) }));
vi.mock("./vendor-products.repository", () => ({
  findProductBySlugAnyVendor: vi.fn(async () => null),
  findVendorProductFingerprints: mocks.fingerprints,
  insertVendorProductWithVariants: mocks.insert,
}));
vi.mock("../product-intelligence/enrichment/pipeline", () => ({
  enrichProduct: vi.fn(async () => ({ sources: {} })),
  defaultProviders: () => [{ name: "rule", priority: 2, isEnabled: () => true }],
}));
vi.mock("./bulk-import-ai-budget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bulk-import-ai-budget")>()),
  bulkAiBudgetRedis: vi.fn(),
}));

import {
  BULK_IMPORT_ABORTED_REASON,
  BULK_IMPORT_ROW_FAILED_REASON,
  BulkImportInputError,
  decodeDelimitedText,
  detectDelimiter,
  importProductsFromCsv,
  importProductsFromFile,
  isBulkAiConfigured,
  parseRawImport,
  publicImportErrorMessage,
  publicJobFailureMessage,
  BULK_IMPORT_VENDOR_NOT_ALLOWED,
} from "./vendor-bulk-import.service";

// Windows-1254 (Türkçe ANSI) baytları: Excel'in Türkçe Windows'ta "CSV"
// olarak kaydettiği dosyaların gerçek kodlaması.
const CP1254: Record<string, number> = {
  Ç: 0xc7, ç: 0xe7, Ğ: 0xd0, ğ: 0xf0, İ: 0xdd, ı: 0xfd, Ö: 0xd6, ö: 0xf6, Ş: 0xde, ş: 0xfe, Ü: 0xdc, ü: 0xfc,
};
function cp1254(text: string): Buffer {
  return Buffer.from([...text].map((char) => {
    const code = CP1254[char] ?? char.charCodeAt(0);
    if (code > 0xff) throw new Error(`cp1254 dışı karakter: ${char}`);
    return code;
  }));
}

const TURKISH_EXCEL_CSV = "Ürün Adı;Fiyat;Kategori;Stok;Açıklama\r\nŞal İpek Desenli;1.299,90;eşarp;5;Yumuşak, ışıltılı ipek\r\nÇiçekli Ğüzel Eşarp;349,50;eşarp;12;Pamuklu\r\n";

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.insert.mockImplementation(async () => ({ id: 1 }));
  mocks.fingerprints.mockImplementation(async () => new Set<string>());
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => errorSpy.mockRestore());

describe("Turkish Excel CSV (I2)", () => {
  it("detects the delimiter from the header line, ignoring quoted text", () => {
    expect(detectDelimiter("Ürün Adı;Fiyat;Kategori;Stok")).toBe(";");
    expect(detectDelimiter("name,basePrice,categorySlug")).toBe(",");
    expect(detectDelimiter("Ad\tFiyat\tKategori")).toBe("\t");
    expect(detectDelimiter('"Ad, soyad";Fiyat;Kategori')).toBe(";");
    expect(detectDelimiter("tek-sutun")).toBe(",");
  });

  it("decodes Windows-1254 bytes (Node ICU) and keeps valid UTF-8 untouched", () => {
    expect(decodeDelimitedText(cp1254("Ürün Şal İğne çğıöşü"))).toBe("Ürün Şal İğne çğıöşü");
    const utf8 = Buffer.from("\uFEFFÜrün Adı;Fiyat", "utf8");
    expect(decodeDelimitedText(utf8).replace(/^\uFEFF/, "")).toBe("Ürün Adı;Fiyat");
    expect(decodeDelimitedText(Buffer.from("plain,ascii", "utf8"))).toBe("plain,ascii");
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Ürün\tFiyat", "utf16le")]);
    expect(decodeDelimitedText(utf16).replace(/^\uFEFF/, "")).toBe("Ürün\tFiyat");
  });

  it("parses a semicolon CSV saved as Windows-1254 into separate Turkish columns", async () => {
    const parsed = await parseRawImport(cp1254(TURKISH_EXCEL_CSV), "urunler.csv");
    expect(parsed.headers).toEqual(["Ürün Adı", "Fiyat", "Kategori", "Stok", "Açıklama"]);
    expect(parsed.rows[0]).toEqual({ "Ürün Adı": "Şal İpek Desenli", Fiyat: "1.299,90", Kategori: "eşarp", Stok: "5", Açıklama: "Yumuşak, ışıltılı ipek" });
    expect(JSON.stringify(parsed)).not.toContain("\uFFFD");
  });

  it("parses the same file saved as UTF-8 with BOM", async () => {
    const parsed = await parseRawImport(Buffer.from(`\uFEFF${TURKISH_EXCEL_CSV}`, "utf8"), "urunler.csv");
    expect(parsed.headers[0]).toBe("Ürün Adı");
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[1]!["Ürün Adı"]).toBe("Çiçekli Ğüzel Eşarp");
  });

  it("previews the Windows-1254 file end to end with Turkish prices", async () => {
    const results = await importProductsFromFile(7, cp1254(TURKISH_EXCEL_CSV), "urunler.csv", true);
    expect(results).toMatchObject([
      { row: 2, name: "Şal İpek Desenli", status: "valid", changes: { basePrice: "1299.90", stock: 5 } },
      { row: 3, name: "Çiçekli Ğüzel Eşarp", status: "valid", changes: { basePrice: "349.50", stock: 12 } },
    ]);
  });

  it("parses a pasted semicolon table too", async () => {
    const results = await importProductsFromCsv(7, "Ürün Adı;Fiyat;Kategori\nİpek Fular;250;eşarp", true);
    expect(results).toMatchObject([{ name: "İpek Fular", status: "valid", changes: { basePrice: "250.00" } }]);
  });
});

describe("one bad row does not abort the import (I1)", () => {
  it("rejects an over-limit price in preview and commit with a Turkish reason", async () => {
    const quoted = "name,basePrice,categorySlug\nPahalı Şal,150.000.000,esarp\nNormal Şal,\"99.999.999,99\",esarp\n";
    for (const dryRun of [true, false]) {
      const results = await importProductsFromCsv(7, quoted, dryRun);
      expect(results[0]).toMatchObject({ row: 2, status: "skipped", reason: "Fiyat çok yüksek: en fazla 99.999.999,99 TL olabilir" });
      expect(results[1]).toMatchObject({ row: 3, status: dryRun ? "valid" : "created" });
    }
    expect(mocks.insert).toHaveBeenCalledTimes(1);
  });

  it("marks only the failing row skipped, hides the raw database error and keeps going", async () => {
    const dbError = Object.assign(new Error("Failed query: insert into \"products\" ... params: Gizli Ürün"), {
      cause: { code: "22003", message: "numeric field overflow" },
    });
    mocks.insert
      .mockImplementationOnce(async () => ({ id: 1 }))
      .mockImplementationOnce(async () => { throw dbError; })
      .mockImplementationOnce(async () => ({ id: 3 }));
    const csv = "name,basePrice,categorySlug\nBirinci Şal,10,esarp\nGizli Ürün,20,esarp\nÜçüncü Şal,30,esarp\n";
    const results = await importProductsFromCsv(7, csv, false);

    expect(results).toEqual([
      expect.objectContaining({ row: 2, status: "created" }),
      { row: 3, name: "Gizli Ürün", status: "skipped", reason: BULK_IMPORT_ROW_FAILED_REASON },
      expect.objectContaining({ row: 4, status: "created" }),
    ]);
    expect(JSON.stringify(results)).not.toContain("Failed query");
    // Sunucu günlüğüne satır numarası ve hata kodu yazılır, satır içeriği yazılmaz.
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errorSpy.mock.calls[0])).toContain("satır 3");
    expect(JSON.stringify(errorSpy.mock.calls[0])).not.toContain("Gizli");
  });

  it("stops trying after many consecutive unexpected failures and reports the rest", async () => {
    mocks.insert.mockImplementation(async () => { throw new Error("connection terminated"); });
    const rows = Array.from({ length: 30 }, (_, index) => `Ürün Numara ${index},10,esarp`).join("\n");
    const results = await importProductsFromCsv(7, `name,basePrice,categorySlug\n${rows}`, false);
    expect(results).toHaveLength(30);
    expect(results.slice(0, 25).every((row) => row.reason === BULK_IMPORT_ROW_FAILED_REASON)).toBe(true);
    expect(results.slice(25).every((row) => row.reason === BULK_IMPORT_ABORTED_REASON)).toBe(true);
    expect(mocks.insert).toHaveBeenCalledTimes(25);
  });

  it("turns unreadable JSON into a Turkish input error instead of a parser message", async () => {
    await expect(parseRawImport(Buffer.from("{ not json"), "urunler.json")).rejects.toBeInstanceOf(BulkImportInputError);
    await expect(parseRawImport(Buffer.from('{"name":"a"}\n{bad'), "urunler.jsonl")).rejects.toThrow("2. satırı");
    await expect(parseRawImport(Buffer.from("not a zip"), "urunler.xlsx")).rejects.toBeInstanceOf(BulkImportInputError);
  });

  it("only passes our own messages to sellers", () => {
    expect(publicImportErrorMessage(new BulkImportInputError("Eski .xls biçimi desteklenmiyor."))).toBe("Eski .xls biçimi desteklenmiyor.");
    expect(publicImportErrorMessage(new Error("Failed query: select 1"))).not.toContain("Failed query");
    expect(publicJobFailureMessage(BULK_IMPORT_VENDOR_NOT_ALLOWED)).toBe(BULK_IMPORT_VENDOR_NOT_ALLOWED);
    expect(publicJobFailureMessage("Failed query: insert ...")).not.toContain("Failed query");
    expect(publicJobFailureMessage(undefined)).toMatch(/tamamlanamadı/);
  });

  it("reports AI as not configured when no AI provider is enabled", () => {
    expect(isBulkAiConfigured()).toBe(false);
  });
});
