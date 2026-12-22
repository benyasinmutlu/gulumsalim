// =============================================================================
// Muhasebe olayı -> Mikro belgesi eşlemesi (SAF: DB/ağ yok).
// =============================================================================
// Faz 1 kapsamı (bkz. docs/MIKRO_INTEGRATION.md): platformun KENDİ gelirleri
// satıcıya hizmet faturası olarak kesilir.
//   order_item.delivered            -> komisyon hizmet faturası (satıcıya)
//   vendor_adjustment.recorded/ai   -> yapay zekâ kullanım hizmet faturası
//   vendor_adjustment.recorded/ceza -> MIKRO_CEZA_MODU=fatura ise hizmet faturası
// Ürün satışı/iptal/iade ve satıcı ödemesi muhasebeci kararına bağlıdır;
// varsayılan "gönderme"dir. DİKKAT: siparişe bağlı bir olayı needs_review
// yapmak aynı siparişin sonraki olaylarını (komisyon faturası dahil) durdurur
// (accounting-outbox.repository ORDERING_BLOCKING_STATUSES); bu yüzden
// review yalnız gerçekten insan kararı gereken nadir durumlar içindir.
import type { AccountingOutboxEvent } from "../accounting.provider";
import type {
  OrderItemDeliveredPayload,
  VendorAdjustmentRecordedPayload,
} from "../accounting-events";
import { formatKurus, toKurus } from "../accounting-money";

export interface MikroMapperConfig {
  kdvOrani: number;
  tutarlarKdvDahil: boolean;
  hizmet: { komisyon: string; yapayZeka?: string; ceza?: string };
  cezaModu: "fatura" | "gonderme";
  urunSatisModu: "satici_keser" | "inceleme";
  odemeModu: "gonderme" | "inceleme";
}

export interface MikroAmounts {
  net: string;
  vat: string;
  gross: string;
}

export interface MikroServiceInvoicePlan {
  action: "service_invoice";
  ref: string;
  vendorId: number;
  documentDate: Date;
  hizmetKod: string;
  aciklama: string;
  amounts: MikroAmounts;
  entityType: string;
  entityId: number;
  documentKind: string;
}

// Ürün iadesi: ürün faturası satıcınındır ama kalemin komisyonu teslimde
// faturalanmış olabilir. Sağlayıcı GS-K-<kalem> belgesini arar: varsa iade
// faturası gerekir (insan), yoksa olay atlanır.
export interface MikroCommissionReversalPlan {
  action: "commission_reversal_check";
  ref: string;
  orderItemId: number;
  skipReason: string;
}

export type MikroPlan =
  | MikroServiceInvoicePlan
  | MikroCommissionReversalPlan
  | { action: "skip"; reason: string }
  | { action: "review"; reason: string };

// Mikro cha_aciklama alanı kısa: referans en fazla 20 karakter ve yalnız
// SQL'de güvenli karakterler (bkz. mikro.client.ts sqlLiteral).
export function mikroRef(kind: "K" | "A" | "C", id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Geçersiz Mikro referans kimliği");
  return `GS-${kind}-${id}`;
}

const TR_ASCII: Record<string, string> = { Ç: "C", Ğ: "G", İ: "I", I: "I", Ö: "O", Ş: "S", Ü: "U", ç: "C", ğ: "G", ı: "I", i: "I", ö: "O", ş: "S", ü: "U" };

// Muhasebecinin istediği harfli cari soneki: unvanın ilk harfi (Türkçe harf
// ASCII'ye) + satıcı no (en az 3 hane). Ferhat Taşkın #17 -> "F017". Satıcı no
// tekil olduğu için iki satıcı aynı soneki alamaz; harfi olmayan unvan "X".
export function mikroCariSuffix(legalTitle: string, vendorId: number): string {
  if (!Number.isSafeInteger(vendorId) || vendorId <= 0) throw new Error("Geçersiz satıcı kimliği");
  const first = [...legalTitle.trim()].find((char) => /\p{L}/u.test(char)) ?? "X";
  const ascii = (TR_ASCII[first] ?? first.normalize("NFD").replace(/[\u0300-\u036f]/g, "")).toUpperCase();
  const letter = /^[A-Z]$/.test(ascii) ? ascii : "X";
  return `${letter}${String(vendorId).padStart(3, "0")}`;
}

// KDV ayrıştırma tam sayı kuruşta: dahil tutardan net = round(brüt*100/(100+oran))
// (yarım kuruş yukarı), KDV = brüt - net. Hariç tutarda KDV = round(net*oran/100).
// Böylece net + KDV her zaman brüte kuruşu kuruşuna eşittir.
export function splitVat(amount: string, ratePercent: number, inclusive: boolean): MikroAmounts {
  const kurus = toKurus(amount);
  if (kurus === null) throw new Error(`Geçersiz tutar: ${amount}`);
  if (!Number.isInteger(ratePercent) || ratePercent < 0 || ratePercent > 100) throw new Error("Geçersiz KDV oranı");
  const rate = BigInt(ratePercent);
  if (inclusive) {
    const net = (kurus * 100n * 2n + (100n + rate)) / ((100n + rate) * 2n);
    return { net: formatKurus(net), vat: formatKurus(kurus - net), gross: formatKurus(kurus) };
  }
  const vat = (kurus * rate * 2n + 100n) / 200n;
  return { net: formatKurus(kurus), vat: formatKurus(vat), gross: formatKurus(kurus + vat) };
}

function positiveAmount(value: unknown): string | null {
  const kurus = typeof value === "string" ? toKurus(value) : null;
  return kurus !== null && kurus > 0n ? formatKurus(kurus) : null;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function asPayload<T>(event: AccountingOutboxEvent): Partial<T> {
  return (event.payload && typeof event.payload === "object" ? event.payload : {}) as Partial<T>;
}

const PENALTY_KINDS = new Set(["late_shipment_penalty", "deception_penalty"]);

export function planMikroEvent(event: AccountingOutboxEvent, config: MikroMapperConfig): MikroPlan {
  switch (event.eventType) {
    case "order_item.delivered": {
      const payload = asPayload<OrderItemDeliveredPayload>(event);
      const amount = positiveAmount(payload.commissionAmount);
      if (payload.commissionAmount !== undefined && toKurus(payload.commissionAmount) === 0n) {
        return { action: "skip", reason: "KOMISYON_SIFIR" };
      }
      const date = parseDate(payload.deliveredAt);
      if (!amount || !date || !payload.vendorId || !payload.orderItemId) {
        return { action: "review", reason: "KOMISYON_OLAYI_EKSIK_VERI" };
      }
      return {
        action: "service_invoice",
        ref: mikroRef("K", payload.orderItemId),
        vendorId: payload.vendorId,
        documentDate: date,
        hizmetKod: config.hizmet.komisyon,
        aciklama: `Komisyon (%${payload.commissionRate ?? "?"}) - sipariş kalemi #${payload.orderItemId}`,
        amounts: splitVat(amount, config.kdvOrani, config.tutarlarKdvDahil),
        entityType: "order_item",
        entityId: payload.orderItemId,
        documentKind: "mikro_commission_invoice",
      };
    }

    case "vendor_adjustment.recorded": {
      const payload = asPayload<VendorAdjustmentRecordedPayload>(event);
      const amount = positiveAmount(payload.amount);
      const date = parseDate(payload.recordedAt);
      if (!amount || !date || !payload.vendorId || !payload.adjustmentId || !payload.kind) {
        return { action: "review", reason: "KESINTI_OLAYI_EKSIK_VERI" };
      }
      if (payload.kind === "ai_usage") {
        if (!config.hizmet.yapayZeka) return { action: "review", reason: "MIKRO_HIZMET_YAPAY_ZEKA_TANIMSIZ" };
        return {
          action: "service_invoice",
          ref: mikroRef("A", payload.adjustmentId),
          vendorId: payload.vendorId,
          documentDate: date,
          hizmetKod: config.hizmet.yapayZeka,
          aciklama: `Yapay zekâ kullanım bedeli #${payload.adjustmentId}`,
          amounts: splitVat(amount, config.kdvOrani, config.tutarlarKdvDahil),
          entityType: "vendor_adjustment",
          entityId: payload.adjustmentId,
          documentKind: "mikro_ai_usage_invoice",
        };
      }
      if (PENALTY_KINDS.has(payload.kind)) {
        if (config.cezaModu !== "fatura") return { action: "skip", reason: "CEZA_MIKROYA_GONDERILMIYOR" };
        if (!config.hizmet.ceza) return { action: "review", reason: "MIKRO_HIZMET_CEZA_TANIMSIZ" };
        return {
          action: "service_invoice",
          ref: mikroRef("C", payload.adjustmentId),
          vendorId: payload.vendorId,
          documentDate: date,
          hizmetKod: config.hizmet.ceza,
          aciklama: `${payload.kind === "late_shipment_penalty" ? "Geç kargo cezası" : "Aldatıcı satış cezası"} #${payload.adjustmentId}`,
          amounts: splitVat(amount, config.kdvOrani, config.tutarlarKdvDahil),
          entityType: "vendor_adjustment",
          entityId: payload.adjustmentId,
          documentKind: "mikro_penalty_invoice",
        };
      }
      return { action: "review", reason: `KESINTI_TURU_${payload.kind.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}_INCELEME` };
    }

    // Faturalanmış bir kesintinin iptali iade faturası ister: Faz 1'de elle.
    case "vendor_adjustment.reversed":
      return { action: "review", reason: "KESINTI_IPTALI_IADE_FATURASI_ELLE" };

    // Aynı ücret vendor_adjustment.recorded (kind=ai_usage) olarak da yazılır;
    // fatura oradan kesilir, burada ikinci kez kesilmez.
    case "ai_usage.charged":
      return { action: "skip", reason: "AI_UCRETI_KESINTI_KAYDIYLA_FATURALANIR" };

    case "payout.paid":
      return config.odemeModu === "inceleme"
        ? { action: "review", reason: "SATICI_ODEMESI_ELLE_ISLENECEK" }
        : { action: "skip", reason: "SATICI_ODEMESI_MIKROYA_GONDERILMIYOR" };

    case "refund.completed": {
      if (config.urunSatisModu !== "satici_keser") return { action: "review", reason: "URUN_SATISI_MUHASEBECI_KARARI_BEKLIYOR" };
      const orderItemId = asPayload<{ orderItemId: number }>(event).orderItemId;
      if (!orderItemId) return { action: "review", reason: "IADE_OLAYI_EKSIK_VERI" };
      return { action: "commission_reversal_check", ref: mikroRef("K", orderItemId), orderItemId, skipReason: "URUN_FATURASINI_SATICI_KESER" };
    }

    // Ödeme sonrası iptal kargodan önce olur (kargodan sonra iptal yok):
    // teslim olmadığı için komisyon faturası da yoktur.
    case "order.paid":
    case "order_item.cancelled_after_payment":
      return config.urunSatisModu === "satici_keser"
        ? { action: "skip", reason: "URUN_FATURASINI_SATICI_KESER" }
        : { action: "review", reason: "URUN_SATISI_MUHASEBECI_KARARI_BEKLIYOR" };

    case "payment.orphaned":
      return { action: "review", reason: "GEC_ODEME_INCELEME" };

    // Sepet v2 kargo ücreti iadesi: kargo platformundur (tek PTT sözleşmesi) ve
    // bugün Mikro'da faturalanmıyor; iade belgesi muhasebeci kararıyla elle.
    case "shipping_refund.completed":
      return { action: "review", reason: "KARGO_IADESI_MUHASEBECI_KARARI" };

    default:
      return { action: "review", reason: "BILINMEYEN_OLAY_TURU" };
  }
}
