import { eq } from "drizzle-orm";
import { db } from "../../db/client";
import { orderItems } from "../../db/schema/index";

// Satıcı cezalarının tabanı için kalemin satıcı finansmanlı kampanya payı
// (bkz. accounting-money.ts vendorSaleValue). Kalem yoksa "0.00".
export async function findVendorCampaignDiscount(orderItemId: number): Promise<string> {
  const [row] = await db
    .select({ campaignDiscount: orderItems.campaignDiscount })
    .from(orderItems)
    .where(eq(orderItems.id, orderItemId))
    .limit(1);
  return row?.campaignDiscount ?? "0.00";
}
