import { matchMarketplaceExcel } from "./marketplace-excel-formats";
import { trendyolExcelFormat } from "./trendyol-import-format";
import { withMarketplaceMediaBatch } from "./marketplace-media-batches";
import { findSelectableCategoryIdByValue } from "../catalog/category-guard";
import { findProductBySlugAnyVendor, findVendorProductFingerprints, insertVendorProductWithVariants } from "./vendor-products.repository";
import { productFingerprint } from "../product-intelligence/dedupe/fingerprint";
import { slugify } from "../../lib/slugify";
import { normalizeProductInput } from "../product-intelligence/normalize/index";
import type { RawProductInput } from "../product-intelligence/types";
import { defaultProviders, enrichProduct } from "../product-intelligence/enrichment/pipeline";
import type { EnrichmentProvider } from "../product-intelligence/enrichment/providers/provider";
import { AI_BUDGET_FALLBACK_WARNING, bulkAiBudgetRedis, reserveBulkAiBudget } from "./bulk-import-ai-budget";
import { bulkProductNameProblem, resolveBulkPricing } from "./vendor-bulk-import.pricing";
import { pgErrorInfo, productSlugBase, withSlugSuffix } from "./vendor-products.rules";
import {
  discardTrendyolImages, discardUncommittedTrendyolImages, stageTrendyolImages, trendyolImageUrl,
  type TrendyolImage, type TrendyolImageError,
} from "./trendyol-import-media";

// Tek seferde işlenecek azami satır (timeout/aşırı yük koruması).
const MAX_IMPORT_ROWS = 5000;

// bkz. satıcı paneli denetimi I6: nginx istekleri 30 sn'de keser. Bu sayının
// üstündeki onaylı yüklemeler (ya da AI ile tamamlama) HTTP isteğinde değil,
// arka plan kuyruğunda işlenir; küçük yüklemeler eskisi gibi anında biter.
export const SYNC_COMMIT_ROW_LIMIT = 200;

// bkz. satıcı paneli denetimi I1: satıcıya gösterilebilecek (bizim yazdığımız,
// Türkçe) giriş hatası. Bunun dışındaki her hata (ör. Drizzle "Failed query:
// ..." metni) satıcıya HAM olarak dönmez - route genel bir mesaj gösterir.
export class BulkImportInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BulkImportInputError";
  }
}

export const BULK_IMPORT_ROW_FAILED_REASON = "Satır kaydedilemedi; değerleri kontrol edip yeniden deneyin.";
export const BULK_IMPORT_ABORTED_REASON =
  "İçe aktarma durduruldu: art arda çok sayıda satır kaydedilemedi. Bir süre sonra yeniden deneyin.";
export const BULK_IMPORT_VENDOR_NOT_ALLOWED = "Satıcı hesabının içe aktarma yetkisi bulunmuyor.";
export const BULK_IMPORT_GENERIC_FAILURE = "Dosya işlenemedi. Dosya biçimini kontrol edip yeniden deneyin.";
export const BULK_IMPORT_JOB_GENERIC_FAILURE = "Arka plan içe aktarma işi tamamlanamadı. Dosyayı yeniden yükleyebilirsiniz.";
// Art arda bu kadar satır beklenmedik hatayla düşerse (ör. veritabanı erişilemez)
// kalan binlerce satırı tek tek denemek yerine iş durdurulur.
const MAX_CONSECUTIVE_ROW_FAILURES = 25;

// Satıcıya ham hata metni sızdırmadan gösterilecek mesaj.
export function publicImportErrorMessage(error: unknown, fallback = BULK_IMPORT_GENERIC_FAILURE): string {
  return error instanceof BulkImportInputError ? error.message : fallback;
}

// Arka plan işinin failedReason'ı yalnız bilinen (bizim) mesajlardan biriyse gösterilir.
export function publicJobFailureMessage(failedReason: string | undefined | null): string {
  const known = new Set([BULK_IMPORT_VENDOR_NOT_ALLOWED]);
  return failedReason && known.has(failedReason) ? failedReason : BULK_IMPORT_JOB_GENERIC_FAILURE;
}

// Akıllı (AI) tamamlama gerçekten yapılandırılmış mı? (Canlıda AI anahtarı
// yoksa arayüz "AI ile" vaadinde bulunmasın - bkz. denetim M7.)
export function isBulkAiConfigured(): boolean {
  return defaultProviders().some((provider) => provider.name === "ai" && provider.isEnabled());
}
// Kota ayırıcı test için değiştirilebilir (varsayılan: Redis günlük sayaç).
export type AiBudgetReserver = (vendorId: number, requested: number) => Promise<number>;
let reserveAiBudget: AiBudgetReserver = (vendorId, requested) => reserveBulkAiBudget(bulkAiBudgetRedis(), vendorId, requested);
export function setBulkAiBudgetReserverForTests(fn: AiBudgetReserver | null) {
  reserveAiBudget = fn ?? ((vendorId, requested) => reserveBulkAiBudget(bulkAiBudgetRedis(), vendorId, requested));
}

// UTF-8 BOM'u (ör. Excel'in kaydettiği CSV) at - aksi halde ilk başlık
// "﻿name" gibi görünüp eşleme kaçar, Türkçe karakterler bozulur.
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// Bağımlılık eklemeden RFC4180 CSV/TSV ayrıştırıcı - TÜM metni tarar, böylece
// tırnak içi satır sonları (çok satırlı açıklama alanları) ve "" kaçışı doğru
// işlenir. Önceki hali önce \n'e bölüp satır satır parse ettiği için çok
// satırlı alanlar kaydı bozuyordu.
function parseDelimitedRecords(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === delimiter) {
      record.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      field = "";
      record = [];
    } else {
      field += char;
    }
  }
  // Dosya newline ile bitmiyorsa kalan alan/kaydı ekle.
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

export type CanonicalField =
  | "name"
  | "basePrice"
  | "categorySlug"
  | "description"
  | "brand"
  | "compareAtPrice"
  // bkz. listeleme denetimi PL-12: "indirimli fiyat" = kampanyalı SATIŞ
  // fiyatı (eski/üstü çizili fiyat değil) - bkz. vendor-bulk-import.pricing.ts.
  | "salePrice"
  | "stock"
  | "sizes";
// Kullanıcı eşlemesi: kanonik alan -> dosyadaki HAM başlık adı.
export type ColumnMapping = Partial<Record<CanonicalField, string>>;

export type ImportVariant = {
  size?: string;
  color?: string;
  barcode?: string;
  supplierStockCode?: string;
  stock: number;
  priceOverride?: string;
  sourceRow: number;
  stockMissing: boolean;
};

export type TrendyolStockOptions =
  | { mode: "draft" }
  | { mode: "bulk"; quantity: number }
  | { mode: "variant"; quantities: Record<string, number> };

export type ImportRow = Record<CanonicalField, string> & {
  trendyol?: { model: string; row: number; variants: ImportVariant[]; images?: TrendyolImage[]; problem?: string };
};

export const CANON_FIELDS: CanonicalField[] = [
  "name",
  "basePrice",
  "categorySlug",
  "description",
  "brand",
  "compareAtPrice",
  "salePrice",
  "stock",
  "sizes",
];

export interface BulkImportRowResult {
  row: number;
  name: string;
  status: "created" | "skipped" | "valid";
  reason?: string;
  // bkz. listeleme denetimi PL-12: önizlemede de görünen, satırı atlatmayan
  // düzeltmeler (ör. yok sayılan eski fiyat) - önceden sadece motor içinde
  // kalıyor, satıcı indiriminin neden düştüğünü göremiyordu.
  warnings?: string[];
  changes?: { basePrice: string; stock: number; sizes: string[]; category: string; categoryId?: number };
  modelCode?: string;
  imageErrors?: TrendyolImageError[];
  trendyolPreview?: { variants: ImportVariant[]; images: TrendyolImage[] };
}

// TR/EN takma-ad listesi - otomatik tahmin için (kullanıcı elle değiştirebilir).
const COLUMN_ALIASES: Record<CanonicalField, string[]> = {
  name: ["name", "ad", "isim", "urun", "ürün", "urun adi", "ürün adı", "ürün ismi", "ürün başlığı", "product title", "title", "product", "product name", "baslik", "başlık"],
  basePrice: ["baseprice", "base_price", "price", "fiyat", "satis fiyati", "satış fiyatı", "trendyol satış fiyatı", "tutar", "amount", "unit price"],
  categorySlug: ["categoryslug", "category_slug", "category", "kategori", "categoryname", "category name", "kategori adi", "kategori adı", "kategori ismi"],
  description: ["description", "aciklama", "açıklama", "ürün açıklaması", "desc", "detay", "detail"],
  brand: ["brand", "marka", "manufacturer"],
  // bkz. listeleme denetimi PL-12: "indirimli fiyat" buradan çıkarıldı (o
  // satış fiyatıdır, aşağıdaki salePrice'a eşlenir).
  compareAtPrice: [
    "compareatprice",
    "compare_at_price",
    "compareprice",
    "eski fiyat",
    "eskifiyat",
    "üstü çizili fiyat",
    "piyasa fiyatı",
    "list price",
    "oldprice",
    "old price",
  ],
  salePrice: [
    "saleprice",
    "sale_price",
    "sale price",
    "indirimli fiyat",
    "indirimlifiyat",
    "indirimli satış fiyatı",
    "kampanyalı fiyat",
    "kampanya fiyatı",
  ],
  stock: [
    "stock",
    "stock per size",
    "stockpersize",
    "stok",
    "adet",
    "quantity",
    "qty",
    "miktar",
    "adet stok",
    "stok adedi",
    "stok adeti",
    "beden başına stok",
    "beden basina stok",
    "bedenbasinastok",
  ],
  sizes: ["sizes", "size", "beden", "bedenler", "numara", "varyant", "varyantlar", "beden listesi"],
};

// Başlık eşleme anahtarı: Türkçe harfler ASCII'ye katlanır, ayraçlar tek
// boşluğa iner. bkz. listeleme denetimi PL-12: önceki toLowerCase() "İndirimli
// Fiyat" başlığını "i̇ndirimli" (birleşik noktalı i) yapıyor, "INDIRIMLI" ise
// hiç eşleşmiyordu - takma ad ve başlık aynı katlamadan geçer.
function normKey(k: string): string {
  return slugify(k.trim()).replace(/-/g, " ");
}

// Ham ayrıştırma sonucu: dosyadaki başlıklar + başlık->değer satırları (eşleme
// YAPILMADAN - orijinal başlık adları korunur).
export interface RawParsed {
  headers: string[];
  rows: Record<string, string>[];
  rowNumbers?: number[];
  unsafeIdentifierRows?: Set<number>;
}

function rawFromObjects(objs: Record<string, unknown>[]): RawParsed {
  const headerSet = new Set<string>();
  const rows = objs.map((o) => {
    const r: Record<string, string> = {};
    for (const [k, v] of Object.entries(o)) {
      const key = k.trim();
      headerSet.add(key);
      r[key] = v === null || v === undefined ? "" : String(v).trim();
    }
    return r;
  });
  return { headers: [...headerSet], rows };
}

// bkz. satıcı paneli denetimi I2: Türkçe Excel "CSV (virgülle ayrılmış)"
// kaydını aslında ";" ile ayırır (ondalık ayracı virgül olduğu için). Eskiden
// yalnız tab/virgül bakılıyordu ve dosya tek sütuna yığılıyordu. Başlık
// satırında (tırnak içi hariç) en sık geçen ayraç seçilir; eşitlikte
// tab > noktalı virgül > virgül.
export function detectDelimiter(headerLine: string): "\t" | ";" | "," {
  const counts = { "\t": 0, ";": 0, ",": 0 };
  let inQuotes = false;
  for (const char of headerLine) {
    if (char === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (char === "\t" || char === ";" || char === ",")) counts[char] += 1;
  }
  const order = ["\t", ";", ","] as const;
  let best: "\t" | ";" | "," = ",";
  let bestCount = 0;
  for (const candidate of order) {
    if (counts[candidate] > bestCount) {
      best = candidate;
      bestCount = counts[candidate];
    }
  }
  return best;
}

// bkz. satıcı paneli denetimi I2: Türkçe Windows'ta Excel CSV'yi çoğunlukla
// Windows-1254 (ANSI) kodlamasıyla kaydeder; UTF-8 diye okununca "Ürün" ->
// "�r�n" oluyordu. Önce katı UTF-8 denenir; geçersiz bayt dizisi varsa
// Windows-1254 ile yeniden çözülür. UTF-16 ("Unicode metin") BOM'la tanınır.
export function decodeDelimitedText(buffer: Buffer): string {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder("utf-16le").decode(buffer);
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder("utf-16be").decode(buffer);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder("windows-1254").decode(buffer);
    } catch {
      // ICU'suz bir Node derlemesinde windows-1254 yoksa en azından UTF-8 (yer tutucu karakterlerle).
      return new TextDecoder("utf-8").decode(buffer);
    }
  }
}

function parseDelimitedRaw(text: string): RawParsed {
  const clean = stripBom(text);
  const firstLine = clean.split(/\r?\n/, 1)[0] ?? "";
  const delimiter = detectDelimiter(firstLine);
  const records = parseDelimitedRecords(clean, delimiter);
  if (records.length === 0) return { headers: [], rows: [] };
  const headers = records[0]!.map((h) => h.trim());
  const rows: Record<string, string>[] = [];
  for (let i = 1; i < records.length; i++) {
    const cols = records[i]!;
    // Tamamen boş satırları atla (Excel'in bıraktığı sondaki boş satırlar).
    if (cols.length === 1 && (cols[0] ?? "").trim() === "") continue;
    const r: Record<string, string> = {};
    headers.forEach((h, idx) => {
      r[h] = (cols[idx] ?? "").trim();
    });
    rows.push(r);
  }
  return { headers, rows };
}

function coerceArray(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[];
  if (data && typeof data === "object") {
    for (const key of ["products", "items", "data", "rows"]) {
      const val = (data as Record<string, unknown>)[key];
      if (Array.isArray(val)) return val as Record<string, unknown>[];
    }
  }
  throw new BulkImportInputError("JSON bir ürün dizisi olmalı (veya { products: [...] })");
}

function parseJsonText(text: string, line?: number): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new BulkImportInputError(line
      ? `JSONL dosyasının ${line}. satırı geçerli bir JSON değil.`
      : "JSON dosyası okunamadı: geçerli bir JSON değil.");
  }
}

function cellToString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("text" in o) return String(o.text ?? "").trim();
    if ("result" in o) return String(o.result ?? "").trim();
    if ("richText" in o && Array.isArray(o.richText)) return (o.richText as { text: string }[]).map((t) => t.text).join("").trim();
    if (v instanceof Date) return v.toISOString();
    return "";
  }
  return String(v).trim();
}

async function parseXlsxRaw(buffer: Buffer): Promise<RawParsed> {
  validateXlsxArchive(buffer);
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0]);
  } catch {
    throw new BulkImportInputError("Excel dosyası okunamadı. Dosyayı Excel'de açıp .xlsx olarak yeniden kaydedin.");
  }
  const trendyolSheet = wb.worksheets.find((sheet) => {
    const values = sheet.getRow(1).values;
    return Array.isArray(values) && matchMarketplaceExcel(values.map(cellToString));
  });
  const ws = trendyolSheet ?? wb.worksheets[0];
  if (!ws) return { headers: [], rows: [] };
  const rows: Record<string, string>[] = [];
  let headers: string[] = [];
  const rowNumbers: number[] = [];
  const unsafeIdentifierRows = new Set<number>();
  let format: ReturnType<typeof matchMarketplaceExcel>;
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const values: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell, column) => {
      const header = trendyolSheet ? normKey(headers[column - 1] ?? "") : "";
      const cellValue = cell.value;
      let value = cellToString(cellValue);
      if (format?.imageSlot(header) && cell.hyperlink) value = cell.hyperlink.trim();
      if (format?.isIdentifierHeader(header)) {
        const identifier = cellValue && typeof cellValue === "object" && "result" in cellValue
          ? cellValue.result : cellValue;
        if (typeof identifier === "number") {
          // Excel sayısal hücrelerde 15 anlamlı rakam saklar. Kayıplı kimlikleri
          // kullanmak yerine satırı raporla ve metin biçiminde tekrar iste.
          if (!Number.isSafeInteger(identifier) || identifier < 0 || identifier > 999_999_999_999_999) {
            unsafeIdentifierRows.add(rowNumber);
          } else if (/^0+$/.test(cell.numFmt ?? "")) {
            value = value.padStart(cell.numFmt.length, "0");
          }
        }
      }
      values.push(value);
    });
    if (rowNumber === 1) {
      headers = values;
      format = matchMarketplaceExcel(values);
      return;
    }
    const r: Record<string, string> = {};
    headers.forEach((h, idx) => {
      r[h] = values[idx] ?? "";
    });
    if (values.some(Boolean)) {
      rows.push(r);
      rowNumbers.push(rowNumber);
    }
  });
  return { headers, rows, rowNumbers, unsafeIdentifierRows };
}

const MAX_XLSX_ENTRIES = 2_000;
const MAX_XLSX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_XLSX_ENTRY_BYTES = 32 * 1024 * 1024;

// XLSX aslında ZIP arşividir. ExcelJS arşivi açmadan önce merkezi dizindeki
// boyutları sınırlandırmak, 10 MB görünen ama GB'larca açılan zip-bombaların
// API belleğini tüketmesini engeller. Zip64 bu ürün içe-aktarma ölçeğinde
// gerekli değildir; belirsiz/taşan boyut alanları fail-closed reddedilir.
export function validateXlsxArchive(buffer: Buffer) {
  const minEocdSize = 22;
  const searchStart = Math.max(0, buffer.length - minEocdSize - 0xffff);
  let eocdOffset = -1;
  for (let offset = buffer.length - minEocdSize; offset >= searchStart; offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) throw new BulkImportInputError("Geçersiz XLSX: ZIP merkezi dizini bulunamadı");

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const directorySize = buffer.readUInt32LE(eocdOffset + 12);
  const directoryOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new BulkImportInputError("Zip64 XLSX dosyaları desteklenmiyor");
  }
  if (entryCount < 1 || entryCount > MAX_XLSX_ENTRIES) throw new BulkImportInputError("XLSX içinde çok fazla dosya var");
  if (directoryOffset + directorySize > buffer.length || directoryOffset >= eocdOffset) {
    throw new BulkImportInputError("Geçersiz XLSX merkezi dizin sınırları");
  }

  let cursor = directoryOffset;
  let totalCompressed = 0;
  let totalUncompressed = 0;
  let hasContentTypes = false;
  let hasWorkbook = false;
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new BulkImportInputError("Geçersiz XLSX merkezi dizin kaydı");
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const recordEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > buffer.length || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new BulkImportInputError("Geçersiz XLSX dosya boyutu");
    }
    if ((flags & 0x1) !== 0) throw new BulkImportInputError("Şifreli XLSX dosyaları desteklenmiyor");
    if (![0, 8].includes(compressionMethod)) throw new BulkImportInputError("XLSX içinde desteklenmeyen sıkıştırma yöntemi var");
    if (uncompressedSize > MAX_XLSX_ENTRY_BYTES) throw new BulkImportInputError("XLSX içindeki bir dosya izin verilen boyutu aşıyor");

    const name = buffer.toString((flags & 0x800) !== 0 ? "utf8" : "latin1", cursor + 46, cursor + 46 + nameLength);
    const normalizedName = name.replaceAll("\\", "/");
    if (!normalizedName || normalizedName.includes("\0") || normalizedName.startsWith("/") || normalizedName.split("/").includes("..")) {
      throw new BulkImportInputError("XLSX içinde güvensiz dosya yolu var");
    }
    hasContentTypes ||= normalizedName === "[Content_Types].xml";
    hasWorkbook ||= normalizedName === "xl/workbook.xml";
    totalCompressed += compressedSize;
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_XLSX_UNCOMPRESSED_BYTES) throw new BulkImportInputError("XLSX açılmış boyutu 64 MB sınırını aşıyor");
    cursor = recordEnd;
  }

  if (cursor !== directoryOffset + directorySize) throw new BulkImportInputError("Geçersiz XLSX merkezi dizin uzunluğu");
  if (!hasContentTypes || !hasWorkbook) throw new BulkImportInputError("Dosya geçerli bir XLSX çalışma kitabı değil");
  if (totalCompressed > 0 && totalUncompressed > 10 * 1024 * 1024 && totalUncompressed / totalCompressed > 100) {
    throw new BulkImportInputError("XLSX şüpheli sıkıştırma oranı nedeniyle reddedildi");
  }
}

// Dosya adına (uzantı) göre biçim tespiti + HAM satırlara dönüştürme.
export async function parseRawImport(buffer: Buffer, filename: string): Promise<RawParsed> {
  const ext = (filename.toLowerCase().split(".").pop() ?? "").trim();
  if (ext === "json") return rawFromObjects(coerceArray(parseJsonText(stripBom(buffer.toString("utf-8")))));
  if (ext === "jsonl" || ext === "ndjson")
    return rawFromObjects(
      stripBom(buffer.toString("utf-8"))
        .split(/\r?\n/)
        .map((l, index) => ({ l, line: index + 1 }))
        .filter(({ l }) => l.trim().length > 0)
        .map(({ l, line }) => parseJsonText(l, line) as Record<string, unknown>),
    );
  // exceljs yalnızca .xlsx (OOXML) okuyabilir - eski ikili .xls'i açamaz, o
  // yüzden yanıltıcı bir parse hatası yerine net bir yönerge ver.
  if (ext === "xls")
    throw new BulkImportInputError("Eski .xls biçimi desteklenmiyor. Excel'de 'Farklı Kaydet → .xlsx (veya CSV)' ile kaydedip tekrar yükleyin.");
  if (ext === "xlsx") return parseXlsxRaw(buffer);
  if (ext === "csv" || ext === "tsv") return parseDelimitedRaw(decodeDelimitedText(buffer));
  throw new BulkImportInputError("Desteklenmeyen dosya biçimi. CSV, TSV, XLSX, JSON veya JSONL yükleyin.");
}

// Başlıkları takma-adlarla kanonik alanlara otomatik eşle (ilk eşleşen kazanır).
export function autoMapHeaders(headers: string[]): ColumnMapping {
  const lowerToOrig = new Map<string, string>();
  for (const h of headers) if (!lowerToOrig.has(normKey(h))) lowerToOrig.set(normKey(h), h);
  const m: ColumnMapping = {};
  for (const canon of CANON_FIELDS) {
    for (const alias of COLUMN_ALIASES[canon]) {
      const orig = lowerToOrig.get(normKey(alias));
      if (orig) {
        m[canon] = orig;
        break;
      }
    }
  }
  return m;
}

// Ham satırı, eşlemeye göre kanonik alanlara çevir.
function mapRow(raw: Record<string, string>, mapping: ColumnMapping): Record<CanonicalField, string> {
  const out = {} as Record<CanonicalField, string>;
  for (const canon of CANON_FIELDS) {
    const header = mapping[canon];
    out[canon] = header ? (raw[header] ?? "").trim() : "";
  }
  return out;
}

// Frontend'in eşleme ekranı için: dosyadaki ham başlıklar + otomatik tahmin +
// örnek satırlar. Hiçbir ürün eklenmez.
export async function detectImportColumns(
  buffer: Buffer,
  filename: string,
): Promise<{ columns: string[]; autoMap: ColumnMapping; sample: Record<string, string>[]; rowCount: number; trendyol: boolean; aiEnabled: boolean }> {
  const { headers, rows } = await parseRawImport(buffer, filename);
  return {
    columns: headers, autoMap: autoMapHeaders(headers), sample: rows.slice(0, 3), rowCount: rows.length,
    trendyol: filename.toLowerCase().trim().endsWith(".xlsx") && matchMarketplaceExcel(headers)?.id === "trendyol",
    aiEnabled: isBulkAiConfigured(),
  };
}

// bkz. listeleme denetimi PL-8: yalnız aktif kategoriler + 0076 eski
// adlarının hedefleri ("Elbiseler" -> elbise). Önceden isActive bakılmadığı
// için eski tablolar ürünleri pasif kategorilere (vitrinde 404) düşürüyordu.
async function resolveCategoryId(value: string): Promise<number | null> {
  return findSelectableCategoryIdByValue(value);
}

// Kanonik satırları içe aktarır (dryRun=true -> yalnızca doğrulama).
function mapFileRows(raw: RawParsed, map: ColumnMapping, filename: string): ImportRow[] {
  const format = filename.toLowerCase().trim().endsWith(".xlsx") ? matchMarketplaceExcel(raw.headers) : undefined;
  const mapColumns = (source: Record<string, string>) => mapRow(source, map);
  return format ? format.readRows(raw, mapColumns) : raw.rows.map(mapColumns);
}

export function applyTrendyolStock(rows: ImportRow[], options: TrendyolStockOptions): void {
  const missing = rows.flatMap((row) => row.trendyol?.variants ?? []).filter((variant) => variant.stockMissing);
  if (options.mode === "variant") {
    const allowed = new Set(missing.map((variant) => String(variant.sourceRow)));
    if (Object.keys(options.quantities).some((key) => !allowed.has(key))) {
      throw new BulkImportInputError("Varyant stok satırları dosyayla eşleşmiyor. Önizlemeyi yenileyin.");
    }
  }
  for (const variant of missing) {
    variant.stock = options.mode === "bulk" ? options.quantity
      : options.mode === "variant" ? options.quantities[String(variant.sourceRow)] ?? 0
      : 0;
  }
}

async function importNormalizedRows(
  vendorId: number,
  rows: ImportRow[],
  dryRun: boolean,
  enrichMissing: boolean,
  onProgress?: (processed: number) => Promise<void>,
): Promise<BulkImportRowResult[]> {
  // Akıllı tamamlama kotası: AI yalnız yapılandırılmışsa ve yalnız ilk
  // "granted" satır için çağrılır; kalan satırlar AI'sız (ML/kural) katmanlarla
  // tamamlanır ve satırda uyarı gösterilir.
  const providers = defaultProviders();
  const aiConfigured = providers.some((provider) => provider.name === "ai" && provider.isEnabled());
  const nonAiProviders: EnrichmentProvider[] = providers.filter((provider) => provider.name !== "ai");
  const aiGranted = enrichMissing && aiConfigured && !dryRun ? await reserveAiBudget(vendorId, rows.length) : 0;
  const results: BulkImportRowResult[] = [];
  // Kategori aramalarını önbelleğe al - aynı kategoriden yüzlerce ürün
  // olan dosyalarda satır başına DB sorgusu yapmamak için (perf).
  const catCache = new Map<string, number | null>();
  const resolveCategoryCached = async (value: string): Promise<number | null> => {
    const key = value.trim().toLowerCase();
    const cached = catCache.get(key);
    if (cached !== undefined) return cached;
    const id = await resolveCategoryId(value);
    catCache.set(key, id);
    return id;
  };

  // Kopya tespiti: satıcının mevcut ürün parmak izleri (tek sorgu) + bu dosyada
  // görülenler. Aynı ürünü tekrar (ör. dosyayı iki kez) yüklemeyi yakalar.
  const existingFingerprints = await findVendorProductFingerprints(vendorId);
  const seenFingerprints = new Set<string>();

  // bkz. satıcı paneli denetimi I1: tek bir bozuk satır (ör. veritabanının
  // reddettiği bir değer) eskiden bütün yüklemeyi durduruyor, satıcıya ham SQL
  // metni gösteriyordu ve o ana kadar kaydedilen satırlar raporsuz kalıyordu.
  // Artık beklenmedik hata yalnız o satırı "atlandı" yapar; gerçek hata sunucu
  // günlüğüne (satır içeriği olmadan) yazılır, yükleme devam eder.
  let consecutiveFailures = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const rowNum = row.trendyol?.row ?? i + 2;
    const modelResult = row.trendyol ? { modelCode: row.trendyol.model } : {};
    const before = results.length;
    try {
      if (consecutiveFailures >= MAX_CONSECUTIVE_ROW_FAILURES) {
        results.push({ ...modelResult, row: rowNum, name: row.name, status: "skipped", reason: BULK_IMPORT_ABORTED_REASON });
        continue;
      }
      await importRow(row, i);
      consecutiveFailures = 0;
    } catch (error) {
      consecutiveFailures += 1;
      const { code } = pgErrorInfo(error);
      console.error(`[bulk-import] satıcı ${vendorId}, satır ${rowNum} kaydedilemedi:`, error instanceof Error ? error.name : "Error", code ?? "");
      if (results.length === before) {
        results.push({ ...modelResult, row: rowNum, name: row.name, status: "skipped", reason: BULK_IMPORT_ROW_FAILED_REASON });
      }
    } finally {
      await onProgress?.(i + 1);
    }
  }
  return results;

  async function importRow(r: ImportRow, i: number): Promise<void> {
    const trendyol = r.trendyol;
    const modelResult = trendyol ? { modelCode: trendyol.model } : {};
    const rowNum = trendyol?.row ?? i + 2;
    if (trendyol?.problem) {
      results.push({ ...modelResult, row: rowNum, name: r.name, status: "skipped", reason: trendyol.problem });
      return;
    }
    // bkz. listeleme denetimi PL-12: "indirimli fiyat" sütunu satış fiyatıdır;
    // Fiyat sütunuyla birlikte yorumlanıp satış/eski fiyata çevrilir. Kuyrukta
    // bekleyen eski async işlerin satırlarında salePrice alanı olmayabilir.
    const pricing = resolveBulkPricing({ price: r.basePrice, salePrice: r.salePrice ?? "", compareAtPrice: r.compareAtPrice });
    // Tek doğruluk kaynağı motoruyla normalize + validasyon (tekli girişle
    // AYNI kurallar). Kategori cache'li resolver enjekte edilir -> perf korunur.
    const raw: RawProductInput = {
      name: r.name,
      basePrice: pricing.basePrice,
      compareAtPrice: pricing.compareAtPrice,
      category: r.categorySlug,
      description: r.description,
      brand: r.brand,
      stock: r.stock,
      sizes: trendyol ? undefined : r.sizes,
    };
    let categoryLabel = raw.category;
    const norm = await normalizeProductInput(raw, {
      resolveCategory: async (value) => {
        const exact = await resolveCategoryCached(value);
        const fallback = trendyol && trendyolExcelFormat.categoryFallback(value);
        if (exact || !fallback) return exact;
        categoryLabel = fallback;
        return resolveCategoryCached(fallback);
      },
      defaultStock: 0,
    });
    const aiAllowedForRow = i < aiGranted;
    const aiCapped = enrichMissing && aiConfigured && !dryRun && !aiAllowedForRow;
    const enrichment = enrichMissing
      ? await enrichProduct(norm, { vendorId, resolveCategory: resolveCategoryCached }, aiAllowedForRow ? {} : { providers: nonAiProviders })
      : null;

    // Bloklayan hata (ad/fiyat/kategori) -> satırı atla (ilk hata mesajıyla).
    const blocking = norm.issues.find((issue) => issue.level === "error" && !(issue.field === "category" && enrichment?.category?.value));
    if (blocking) {
      results.push({ ...modelResult, row: rowNum, name: norm.name.value ?? "?", status: "skipped", reason: blocking.message });
      return;
    }
    // Parity: geçersiz stok metni girildiyse satırı atla (motor burada uyarı
    // üretip varsayılana çeker; toplu içe-aktarmada eski davranış "atla" idi).
    if (norm.issues.some((x) => x.field === "stock" && x.level === "warn")) {
      results.push({ ...modelResult, row: rowNum, name: norm.name.value ?? "?", status: "skipped", reason: `stok geçersiz: ${(r.stock ?? "").trim()}` });
      return;
    }

    const name = norm.name.value!;
    // bkz. listeleme denetimi PL-15: tekli girişle aynı ad kuralları.
    const nameProblem = bulkProductNameProblem(name);
    if (nameProblem) {
      results.push({ ...modelResult, row: rowNum, name, status: "skipped", reason: nameProblem });
      return;
    }
    const categoryId = norm.categoryId.value ?? enrichment?.category?.value;
    if (!categoryId) {
      results.push({ ...modelResult, row: rowNum, name, status: "skipped", reason: "kategori önerilemedi" });
      return;
    }
    // Satırı atlatmayan düzeltmeler önizlemede de görünsün (PL-12).
    const warnings = [
      ...pricing.warnings,
      ...norm.issues.filter((issue) => issue.level === "warn" && issue.field !== "stock").map((issue) => issue.message),
      ...(aiCapped ? [AI_BUDGET_FALLBACK_WARNING] : []),
    ];
    const rowWarnings = warnings.length > 0 ? { warnings } : {};
    const basePrice = norm.basePrice.value!;
    const stock = norm.stock.value ?? 0;
    const sizes = trendyol
      ? [...new Set(trendyol.variants.flatMap((variant) => variant.size ? [variant.size] : []))]
      : norm.sizes;
    const variants = trendyol
      ? trendyol.variants.map(({ size, color, barcode, supplierStockCode, stock, priceOverride }) => ({
        size, color, stock, priceOverride: priceOverride === basePrice ? undefined : priceOverride,
        ...(barcode ? { barcode } : {}), ...(supplierStockCode ? { supplierStockCode } : {}),
      }))
      : sizes.map((size) => ({ size, stock }));

    // Kopya tespiti (satıcı-içi): aynı ad + kategori zaten varsa ya da bu
    // dosyada tekrar geçtiyse satırı atla (kaza eseri çift yüklemeyi önler).
    const fingerprint = productFingerprint(vendorId, name, { category: String(categoryId) });
    const modelFingerprint = trendyol ? productFingerprint(vendorId, "Trendyol", { model: trendyol.model }) : null;
    const importFingerprint = modelFingerprint ?? fingerprint;
    if (existingFingerprints.has(fingerprint) || existingFingerprints.has(importFingerprint) || seenFingerprints.has(importFingerprint)) {
      results.push({ ...modelResult, row: rowNum, name, status: "skipped", reason: "olası kopya (aynı ürün zaten var)" });
      return;
    }
    seenFingerprints.add(importFingerprint);

    const invalidImages = (trendyol?.images ?? [])
      .filter((image) => !trendyolImageUrl(image.source))
      .map(({ color, slot }) => ({ color, slot, message: "Trendyol CDN görsel bağlantısı geçersiz." }));
    if (invalidImages.length > 0) {
      results.push({
        ...modelResult, row: rowNum, name, status: "skipped",
        reason: "Geçersiz görsel bağlantıları düzeltildikten sonra yeniden yükleyin.", imageErrors: invalidImages,
      });
      return;
    }

    if (dryRun) {
      results.push({
        ...modelResult, row: rowNum, name, status: "valid", ...rowWarnings,
        changes: {
          basePrice, stock, sizes, category: categoryLabel || String(categoryId),
          ...(trendyol ? { categoryId } : {}),
        },
        ...(trendyol ? {
          trendyolPreview: {
            variants: trendyol.variants,
            images: trendyol.images ?? [],
          },
        } : {}),
      });
      return;
    }

    // Sahte/geçersiz indirim (eski fiyat <= satış ya da 5x tavanın üstü, bkz.
    // normalize/discount.ts) motorca uyarılır; eski fiyat düşülür, satır kalır.
    const badDiscount = norm.issues.some((x) => x.field === "compareAtPrice" && x.level === "warn");
    const compareAtPrice = badDiscount ? undefined : (norm.compareAtPrice.value ?? undefined);
    const description = norm.description.value ?? enrichment?.description?.value ?? undefined;
    const attributes = enrichment?.attributes ?? undefined;
    const brand = norm.brand.value ?? undefined;

    // Slug çakışmasında (nadir) atlamak yerine birkaç kez yeni son ek dene.
    // (Tekli girişle aynı son ek üreticisi - bkz. listeleme denetimi PL-10.)
    const images = trendyol?.images ?? [];
    if (images.length > 0) {
      await withMarketplaceMediaBatch(vendorId, images.map((image) => image.source), (keys) => writeProduct(keys, categoryId));
    } else {
      await writeProduct(new Map(), categoryId);
    }

    async function writeProduct(keys: ReadonlyMap<string, string>, categoryId: number) {
      const staged = images.length > 0 ? await stageTrendyolImages(vendorId, images, keys) : null;
      if (staged?.errors.length) {
        await discardTrendyolImages(staged.images);
        results.push({
          ...modelResult, row: rowNum, name, status: "skipped",
          reason: "Görseller tamamlanamadı. Model yeniden yüklenebilir.", imageErrors: staged.errors,
        });
        return;
      }

      let created: { id: number } | null = null;
      try {
        for (let attempt = 0; attempt < 5 && !created; attempt++) {
          const slug = withSlugSuffix(productSlugBase(null, name));
          if (await findProductBySlugAnyVendor(slug)) continue;
          created = await insertVendorProductWithVariants(vendorId, {
            categoryId,
            name,
            slug,
            description,
            attributes,
            brand,
            basePrice,
            compareAtPrice,
            fingerprint: importFingerprint,
            ...(trendyol ? { trendyolModelCode: trendyol.model, status: "draft" as const } : {}),
            // bkz. listeleme denetimi PL-15: tekli girişte ürün durumu zorunlu;
            // toplu yükleme yalnız kurumsal satıcılara açık (yeni ürün satışı),
            // bu yüzden varsayılan "Yeni / Etiketli" - satıcı düzenlemede değiştirebilir.
            // Önceden null kalıyor ve düzenleme formu durum seçilmeden kaydetmiyordu.
            condition: "new_with_tags",
            // Beden varyantı varsa ürün stoğu varyant toplamından gelir (0 bırakılır);
            // beden yoksa varyantsız ürün doğrudan products.stock kullanır -> stok>0
            // ise ürün satılabilir olur (önceden hep 0'dı, hiç satılamıyordu).
            stock: variants.length > 0 ? 0 : stock,
          }, variants, Boolean(trendyol), ...(staged ? [staged.images] as const : []));
          if (!created && trendyol) break;
        }
      } catch (error) {
        // Bağlantı COMMIT yanıtı sırasında kesilmiş olabilir. Depoyu yalnız
        // veritabanında referansı bulunmayan görseller için temizle.
        if (staged) await discardUncommittedTrendyolImages(vendorId, staged.images).catch(() => undefined);
        throw error;
      }
      if (!created) {
        if (staged) await discardTrendyolImages(staged.images);
        results.push({ ...modelResult, row: rowNum, name, status: "skipped", reason: trendyol ? "Ürün zaten var veya benzersiz adres üretilemedi." : "benzersiz adres üretilemedi, tekrar deneyin" });
        return;
      }

      results.push({ ...modelResult, row: rowNum, name, status: "created", ...rowWarnings });
    }
  }
}

// Ham ayrıştırılmış içeriği + eşlemeyi (verilmezse otomatik) içe aktar.
function resolveMapping(headers: string[], mapping?: ColumnMapping): ColumnMapping {
  return mapping && Object.keys(mapping).length > 0 ? mapping : autoMapHeaders(headers);
}

// Dosya tabanlı (çok-format) içe aktarma - opsiyonel kullanıcı eşlemesiyle.
export async function importProductsFromFile(
  vendorId: number,
  buffer: Buffer,
  filename: string,
  dryRun = false,
  mapping?: ColumnMapping,
  enrichMissing = false,
): Promise<BulkImportRowResult[]> {
  const raw = await parseRawImport(buffer, filename);
  if (raw.rows.length > MAX_IMPORT_ROWS)
    throw new BulkImportInputError(`Tek seferde en fazla ${MAX_IMPORT_ROWS} satır yüklenebilir (dosyada ${raw.rows.length}). Lütfen dosyayı parçalara bölün.`);
  const map = resolveMapping(raw.headers, mapping);
  const rows = mapFileRows(raw, map, filename);
  if (!dryRun && rows.some((row) => row.trendyol)) {
    throw new BulkImportInputError("Trendyol dosyaları arka plan yükleme kuyruğuyla işlenir.");
  }
  return importNormalizedRows(vendorId, rows, dryRun, enrichMissing);
}

// Yapıştırılan (ham CSV/TSV) metni kanonik satırlara çevirir ama İÇE AKTARMAZ
// - route küçük yüklemeyi hemen, büyüğünü kuyrukta işler (bkz. denetim I6).
export function parsePastedRows(csvText: string, mapping?: ColumnMapping): ImportRow[] {
  const raw = parseDelimitedRaw(csvText);
  if (raw.rows.length > MAX_IMPORT_ROWS)
    throw new BulkImportInputError(`Tek seferde en fazla ${MAX_IMPORT_ROWS} satır yüklenebilir (${raw.rows.length} bulundu). Lütfen parçalara bölün.`);
  const map = resolveMapping(raw.headers, mapping);
  return raw.rows.map((r) => mapRow(r, map));
}

// Yapıştırma (ham CSV/TSV metni) - opsiyonel kullanıcı eşlemesiyle.
export async function importProductsFromCsv(
  vendorId: number,
  csvText: string,
  dryRun = false,
  mapping?: ColumnMapping,
  enrichMissing = false,
): Promise<BulkImportRowResult[]> {
  return importNormalizedRows(vendorId, parsePastedRows(csvText, mapping), dryRun, enrichMissing);
}

// --- ASYNC (BullMQ kuyruk) yolu ---
// Async'te tek seferde çok daha fazla satıra izin verilir (istek bloklanmaz).
export const MAX_ASYNC_IMPORT_ROWS = 5000;

// Dosyayı kanonik satırlara çevirir ama İÇE AKTARMAZ - route bunları kuyruğa
// koyar, worker importRows ile işler (büyük dosya HTTP isteğini bloklamaz).
export async function parseFileToRows(
  buffer: Buffer,
  filename: string,
  mapping?: ColumnMapping,
): Promise<ImportRow[]> {
  const raw = await parseRawImport(buffer, filename);
  if (raw.rows.length > MAX_ASYNC_IMPORT_ROWS)
    throw new BulkImportInputError(`En fazla ${MAX_ASYNC_IMPORT_ROWS} satır yüklenebilir (dosyada ${raw.rows.length}).`);
  return mapFileRows(raw, resolveMapping(raw.headers, mapping), filename);
}

// Worker giriş noktası: kanonik satırları içe aktarır (dryRun=false).
export async function importRows(
  vendorId: number,
  rows: ImportRow[],
  enrichMissing = false,
  onProgress?: (processed: number) => Promise<void>,
): Promise<BulkImportRowResult[]> {
  return importNormalizedRows(vendorId, rows, false, enrichMissing, onProgress);
}
