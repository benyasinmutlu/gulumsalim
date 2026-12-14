import { eq } from "drizzle-orm";
import { db } from "../../db/client";
import { orders } from "../../db/schema/index";
import { maskIdentityNumber } from "./checkout.service";

// bkz. satın alma denetimi PF-8 (kalıcı veri saklayıcısı): alıcıya verilen
// sözleşme kopyası. Yeni siparişlerde checkout anında üretilip
// orders.contract_buyer_copy'ye yazılır (bireysel satıcının TCKN'si maskeli,
// ev adresi yerine il/ilçe). 0079 öncesi siparişlerde yalnız tam metin
// (contract_snapshot) vardır: kopya oradan türetilir - 11 haneli kimlik
// numarası (bireysel satıcı = TCKN) maskelenir ve hemen ardındaki satıcı
// adresi satırı gizlenir. Alıcının kendi bilgileri metinde kalır.
export const HIDDEN_SELLER_ADDRESS_TEXT = "(açık adres gizlilik nedeniyle gösterilmez; talep halinde Platform tarafından iletilir)";

const LEGACY_INDIVIDUAL_SELLER = /(Vergi No \/ MERSİS No: )(\d{11})(<\/p>\s*<p[^>]*>Adres: )([^<]*)(<\/p>)/g;

export function deriveBuyerCopyFromSnapshot(snapshot: string): string {
  return snapshot.replace(
    LEGACY_INDIVIDUAL_SELLER,
    (_match, label: string, tckn: string, between: string, _address: string, end: string) =>
      `${label}${maskIdentityNumber(tckn)}${between}${HIDDEN_SELLER_ADDRESS_TEXT}${end}`,
  );
}

export function buyerContractCopy(row: { contractBuyerCopy: string | null; contractSnapshot: string | null }): string | null {
  if (row.contractBuyerCopy) return row.contractBuyerCopy;
  if (row.contractSnapshot) return deriveBuyerCopyFromSnapshot(row.contractSnapshot);
  return null;
}

// E-postada göreli bağlantılar (/iade-sartlari ...) çalışmaz: site adresiyle
// mutlaklaştırılır.
export function absolutizeContractLinks(html: string, siteUrl: string): string {
  const base = siteUrl.replace(/\/+$/, "");
  return html.replace(/href="\//g, `href="${base}/`);
}

export async function findBuyerContractCopy(orderNumber: string): Promise<{ customerId: number; html: string | null } | null> {
  const [row] = await db
    .select({ customerId: orders.customerId, contractBuyerCopy: orders.contractBuyerCopy, contractSnapshot: orders.contractSnapshot })
    .from(orders)
    .where(eq(orders.orderNumber, orderNumber))
    .limit(1);
  if (!row) return null;
  return { customerId: row.customerId, html: buyerContractCopy(row) };
}
