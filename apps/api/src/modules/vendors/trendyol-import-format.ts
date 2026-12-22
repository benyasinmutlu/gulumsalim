import { slugify } from "../../lib/slugify";
import { normalizePrice, normalizeStock } from "../product-intelligence/normalize/price";
import type { MarketplaceExcelFormat } from "./marketplace-excel-formats";
import type { CanonicalField, ImportRow, ImportVariant, RawParsed } from "./vendor-bulk-import.service";
import { resolveBulkPricing } from "./vendor-bulk-import.pricing";
import { variantIdentityKey } from "./vendor-products.rules";
import { MAX_TRENDYOL_IMAGE_SLOTS, type TrendyolImage } from "./trendyol-import-media";

const CATEGORY_FALLBACK: Readonly<Record<string, string>> = {
  "alt-ust-takim": "giyim",
  bluz: "ust-giyim",
  gomlek: "ust-giyim",
  hirka: "ust-giyim",
  kazak: "ust-giyim",
  suveter: "ust-giyim",
  etek: "alt-giyim",
  jeans: "alt-giyim",
  pantolon: "alt-giyim",
  "sort-bermuda": "alt-giyim",
  ceket: "dis-giyim",
  mont: "dis-giyim",
  parka: "dis-giyim",
  yelek: "dis-giyim",
};

const FIELDS = {
  model: ["model kodu", "model no", "model numarasi", "model code", "item group id"],
  barcode: ["barkod", "barcode", "gtin", "ean"],
  color: ["urun rengi", "renk", "product color", "color"],
  size: ["beden", "boyut ebat", "size", "ebat"],
  supplier: ["tedarikci stok kodu", "satici stok kodu", "stok kodu", "supplier stock code", "merchant sku"],
} as const;

export function excelHeaderKey(value: string): string {
  return slugify(value.trim()).replace(/-/g, " ");
}

function firstMatching(headers: Map<string, string>, keys: readonly string[]): string | undefined {
  return keys.map((key) => headers.get(key)).find((header) => header !== undefined);
}

function imageSlot(header: string): number | undefined {
  const match = /^(?:(?:gorsel|resim)(?: url| linki)?|image(?: url)?) ([1-8])$/.exec(header);
  return match ? Number(match[1]) : undefined;
}

function matches(headers: string[]): boolean {
  const keys = new Map(headers.filter(Boolean).map((header) => [excelHeaderKey(header), header]));
  return Boolean(firstMatching(keys, FIELDS.model) && firstMatching(keys, FIELDS.barcode) &&
    (firstMatching(keys, FIELDS.color) || firstMatching(keys, FIELDS.size) || firstMatching(keys, FIELDS.supplier)));
}

function readRows(raw: RawParsed, mapRow: (source: Record<string, string>) => Record<CanonicalField, string>): ImportRow[] {
  const headers = new Map(raw.headers.map((header) => [excelHeaderKey(header), header]));
  const modelColumn = firstMatching(headers, FIELDS.model) ?? "";
  const barcodeColumn = firstMatching(headers, FIELDS.barcode) ?? "";
  const colorColumn = firstMatching(headers, FIELDS.color) ?? "";
  const sizeColumn = firstMatching(headers, FIELDS.size) ?? "";
  const supplierColumn = firstMatching(headers, FIELDS.supplier) ?? "";
  const imageColumns = [...headers].flatMap(([key, label]) => {
    const slot = imageSlot(key);
    return slot === undefined ? [] : [{ label, slot }];
  });
  const groups = new Map<string, {
    row: ImportRow;
    variantKeys: Map<string, ImportVariant>;
    galleries: Map<string, Map<number, TrendyolImage>>;
  }>();
  for (const [index, source] of raw.rows.entries()) {
    const cell = (column: string) => source[column] ?? "";
    const row = mapRow(source);
    const model = cell(modelColumn);
    const position = raw.rowNumbers?.[index] ?? index + 2;
    const key = model ? `model:${model}` : `row:${position}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        row: { ...row, trendyol: { model, row: position, variants: [] } },
        variantKeys: new Map(),
        galleries: new Map(),
      };
      groups.set(key, group);
    }
    const product = group.row;
    const meta = product.trendyol!;
    if (raw.unsafeIdentifierRows?.has(position)) {
      meta.problem ??= `Satır ${position}: barkod, model veya tedarikçi stok kodunu Excel'de metin olarak girin.`;
      continue;
    }
    if (!model || row.name !== product.name || row.categorySlug !== product.categorySlug) {
      meta.problem ??= `Satır ${position}: model kodu eksik veya modelin ürün adı/kategorisi tutarsız.`;
      continue;
    }

    const stock = normalizeStock(row.stock).value;
    const price = normalizePrice(resolveBulkPricing({
      price: row.basePrice, salePrice: row.salePrice, compareAtPrice: row.compareAtPrice,
    }).basePrice).value;
    if ((row.stock && stock === null) || !price || Number(price) <= 0 || Number(price) >= 100_000_000) {
      meta.problem ??= `Satır ${position}: Trendyol fiyatı veya stok adedi geçersiz.`;
      continue;
    }
    const size = row.sizes || cell(sizeColumn);
    const color = cell(colorColumn);
    const barcode = cell(barcodeColumn);
    const supplierStockCode = cell(supplierColumn);
    if (!barcode) {
      meta.problem ??= `Satır ${position}: barkod boş veya Excel'de sayısal hassasiyet kaybına uğramış.`;
      continue;
    }
    const variant: ImportVariant = {
      size: size || undefined, color: color || undefined,
      ...(barcode ? { barcode } : {}), ...(supplierStockCode ? { supplierStockCode } : {}),
      stock: stock ?? 0, priceOverride: price, sourceRow: position, stockMissing: stock === null,
    };
    const variantKey = variantIdentityKey(size, color);
    const previous = group.variantKeys.get(variantKey);
    if (!previous) {
      group.variantKeys.set(variantKey, variant);
      meta.variants.push(variant);
    } else if (previous.stock !== variant.stock || previous.stockMissing !== variant.stockMissing ||
               previous.priceOverride !== variant.priceOverride || previous.barcode !== barcode ||
               previous.supplierStockCode !== variant.supplierStockCode) {
      meta.problem ??= `Satır ${position}: aynı beden ve renge ait varyant bilgileri tutarsız.`;
    }

    let gallery = group.galleries.get(color);
    if (!gallery) {
      gallery = new Map();
      group.galleries.set(color, gallery);
    }
    for (const { label, slot } of imageColumns) {
      const sourceUrl = cell(label);
      if (!sourceUrl) continue;
      const previous = gallery.get(slot);
      if (previous && previous.source !== sourceUrl) {
        meta.problem ??= `Satır ${position}: ${color || "Renksiz"} için Görsel ${slot} bağlantısı tutarsız.`;
      } else {
        gallery.set(slot, { slot, color: color || null, source: sourceUrl });
      }
    }
  }

  let imageCount = 0;
  const products = [...groups.values()].map(({ row, galleries }) => {
    const images = [...galleries.values()].flatMap((gallery) =>
      [...gallery.values()].sort((left, right) => left.slot - right.slot),
    );
    imageCount += images.length;
    row.trendyol!.images = images;
    return row;
  });
  if (imageCount > MAX_TRENDYOL_IMAGE_SLOTS) throw new Error("En fazla 2.500 Trendyol görseli tek seferde işlenebilir. Dosyayı model koduna göre bölün.");
  return products;
}


export const trendyolExcelFormat: MarketplaceExcelFormat = {
  id: "trendyol",
  matches,
  readRows,
  imageSlot,
  isIdentifierHeader: (header) =>
    [...FIELDS.model, ...FIELDS.barcode, ...FIELDS.supplier].some((key) => key === header),
  categoryFallback: (value) => CATEGORY_FALLBACK[slugify(value)],
};
