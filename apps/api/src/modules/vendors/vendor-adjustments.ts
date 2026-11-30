import type { db } from "../../db/client";

// =============================================================================
// TODO(merge): YER TUTUCU. Bu dosya "money rules" kolunun (codex/money-rules-
// 20261130) gerçek satıcı kesinti defteriyle (vendor_adjustments) birleştirmede
// DEĞİŞTİRİLECEK. Aynı ad ve imza korunmalıdır; yapay zekâ ücreti
// (modules/ai-media) bu fonksiyonu başarılı üretimin transaction'ı içinde çağırır.
// Yer tutucu hiçbir şey yazmaz: o zamana kadar tahsil edilecek tutarın tek
// doğruluk kaynağı ai_generation_jobs.charge_try'dır (admin "Yapay Zekâ"
// ekranında satıcı bazında listelenir).
// =============================================================================

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type VendorAdjustmentKind = "ai_usage";

export interface VendorAdjustmentInput {
  vendorId: number;
  kind: VendorAdjustmentKind;
  // Satıcıdan kesilecek pozitif TL tutarı, 2 haneli kesin string ("75.00").
  amount: string;
  refType: string;
  refId: string;
  reason: string;
}

export const VENDOR_ADJUSTMENTS_LEDGER_IS_PLACEHOLDER = true;

export async function recordVendorAdjustmentTx(tx: Tx, input: VendorAdjustmentInput): Promise<void> {
  void tx;
  void input;
}
