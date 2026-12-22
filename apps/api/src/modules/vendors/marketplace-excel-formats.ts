import { trendyolExcelFormat } from "./trendyol-import-format";
import type { CanonicalField, ImportRow, RawParsed } from "./vendor-bulk-import.service";

export interface MarketplaceExcelFormat {
  id: string;
  matches(headers: string[]): boolean;
  readRows(raw: RawParsed, mapRow: (source: Record<string, string>) => Record<CanonicalField, string>): ImportRow[];
  imageSlot(header: string): number | undefined;
  isIdentifierHeader(header: string): boolean;
  categoryFallback(value: string): string | undefined;
}

const formats: readonly MarketplaceExcelFormat[] = [trendyolExcelFormat];

export function matchMarketplaceExcel(headers: string[]): MarketplaceExcelFormat | undefined {
  return formats.find((format) => format.matches(headers));
}
