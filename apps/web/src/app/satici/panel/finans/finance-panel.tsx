"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorAdjustment, VendorEarning, VendorFinanceRefund, VendorPayout, VendorWallet } from "@/lib/types";
import { DEFAULT_COMMISSION_TABLE, formatCommissionTable } from "@/lib/commission-table";
import { handleVendorApiError } from "@/app/satici/vendor-form-helpers";
import { refundStatusBadge } from "../refund-status";

const STATUS_LABEL: Record<VendorPayout["status"], string> = {
  pending: "Onay bekliyor",
  paid: "Ödendi",
  rejected: "Reddedildi",
};

const STATUS_CLASS: Record<VendorPayout["status"], string> = {
  pending: "warn",
  paid: "success",
  rejected: "danger",
};

const MIN_PAYOUT = 50;

function tl(value: string | number) {
  return Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " ₺";
}

function shortDate(value: string) {
  return new Date(value).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" });
}

function dateTime(value: string) {
  return new Date(value).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "short", timeStyle: "short" });
}

// "2026-12-A" -> "12.2026 1. dönem" (bkz. vendor-payout-cycle.ts payoutPeriodLabel).
function periodLabel(periodKey: string) {
  const [year, month, half] = periodKey.split("-");
  return `${month}.${year} ${half === "A" ? "1." : "2."} dönem`;
}

const ADJUSTMENT_STATUS: Record<VendorAdjustment["status"], { label: string; cls: string }> = {
  open: { label: "Mahsup bekliyor", cls: "warn" },
  settled: { label: "Hakedişten düşüldü", cls: "info" },
  reversed: { label: "İptal edildi", cls: "success" },
};

function earningStatus(e: VendorEarning) {
  if (e.refunded || e.escrowState === "refunded") return { cls: "danger", label: "İade edildi" };
  if (e.escrowState === "pending") return { cls: "warn", label: e.releaseAt ? `Cayma süresinde (${shortDate(e.releaseAt)} tarihinde ödenebilir)` : "Cayma süresinde" };
  if (e.escrowState === "frozen") return { cls: "danger", label: "Dondurulmuş (açık iade/şikâyet)" };
  return { cls: "success", label: "Ödenebilir bakiyeye eklendi" };
}

// Ödeme talebi formunun neden kapalı olduğu (sırayla ilk geçerli sebep).
function payoutBlocker(wallet: VendorWallet, balance: number) {
  const period = wallet.payoutPeriod;
  if (!wallet.bankIban || !wallet.bankAccountHolder) {
    return {
      kind: "bank" as const,
      text: "Ödeme alabilmek için önce Ayarlar > Ödeme & İletişim bölümünden IBAN'ınızı ve hesap sahibini kaydedin.",
    };
  }
  if (wallet.bankAccountCoolingOffUntil) {
    return {
      kind: "cooling" as const,
      text: `Banka hesabınız yakın zamanda değişti. Güvenliğiniz için yeni hesaba ödeme ${dateTime(wallet.bankAccountCoolingOffUntil)} sonrasında yapılabilir.`,
    };
  }
  if (period?.livePayout) {
    const live = period.livePayout;
    return {
      kind: "period" as const,
      text: `${period.periodLabel} ödemeniz ${shortDate(live.requestedAt)} tarihinde ${live.automatic ? "otomatik olarak" : "talebinizle"} oluşturuldu (${tl(live.amount)}, ${STATUS_LABEL[live.status].toLocaleLowerCase("tr-TR")}). Her 15 günlük dönemde tek ödeme yapılır; bundan sonra ödenebilir hâle gelen bakiyeniz ${shortDate(period.nextPeriodStartsAt)} tarihinde başlayan dönemde otomatik olarak ödemeye hazırlanır.`,
    };
  }
  if (balance < MIN_PAYOUT) {
    return {
      kind: "minimum" as const,
      text: `Ödeme için ödenebilir bakiyenizin en az ${tl(MIN_PAYOUT)} olması gerekir. Bakiyeniz bu tutara ulaştığında dönem içinde otomatik olarak ödeme talebi oluşturulur.`,
    };
  }
  return null;
}

export default function FinancePanel() {
  const [wallet, setWallet] = useState<VendorWallet | null>(null);
  const [earnings, setEarnings] = useState<VendorEarning[]>([]);
  const [payouts, setPayouts] = useState<VendorPayout[]>([]);
  const [refunds, setRefunds] = useState<VendorFinanceRefund[]>([]);
  const [adjustments, setAdjustments] = useState<VendorAdjustment[]>([]);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function load() {
    setLoadError(null);
    try {
      const [w, e, p, r, a] = await Promise.all([
        fetchJson<VendorWallet>("/vendor/wallet"),
        fetchJson<VendorEarning[]>("/vendor/earnings"),
        fetchJson<VendorPayout[]>("/vendor/payouts"),
        fetchJson<VendorFinanceRefund[]>("/vendor/finance-refunds"),
        fetchJson<VendorAdjustment[]>("/vendor/adjustments"),
      ]);
      setWallet(w);
      setEarnings(e);
      setPayouts(p);
      setRefunds(r);
      setAdjustments(a);
    } catch (err) {
      setLoadError(handleVendorApiError(err, "Finans bilgileri yüklenemedi"));
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!wallet) return;
    setError(null);
    setSuccess(null);
    const numAmount = Number(amount.replace(",", "."));
    if (!Number.isFinite(numAmount) || numAmount < MIN_PAYOUT) {
      setError(`Minimum ödeme talebi tutarı ${tl(MIN_PAYOUT)}'dir.`);
      return;
    }
    if (numAmount > Number(wallet.walletBalance)) {
      setError(`Yetersiz bakiye. Ödenebilir bakiyeniz: ${tl(wallet.walletBalance)}`);
      return;
    }
    setLoading(true);
    try {
      // Ödeme yalnız Ayarlar'da doğrulanmış hesaba yapılır; API kayıtlı hesabı
      // karşılaştırır (form bu alanları düzenletmez).
      await mutateJson("/vendor/payouts", "POST", {
        amount: numAmount,
        iban: wallet.bankIban ?? "",
        accountHolder: wallet.bankAccountHolder ?? "",
        note: note.trim() || undefined,
      });
      setSuccess(`${tl(numAmount)} tutarındaki ödeme talebiniz alındı. Yönetici onayından sonra IBAN hesabınıza aktarılacaktır.`);
      setAmount("");
      setNote("");
    } catch (err) {
      setError(handleVendorApiError(err, "Talep oluşturulamadı"));
    } finally {
      setLoading(false);
      // Talep başarısız olsa da (ör. dönemin talebi az önce otomatik oluştu)
      // güncel durum gösterilsin.
      await load();
    }
  }

  if (wallet === null) {
    return (
      <div className="card">
        <div className="card-body">
          {loadError ? (
            <div className="alert alert-er" role="alert">
              <i className="fas fa-exclamation-circle" /> {loadError}
              <button type="button" className="btn btn-sec btn-sm" onClick={() => void load()} style={{ marginLeft: 12 }}>
                Tekrar Dene
              </button>
            </div>
          ) : (
            "Yükleniyor..."
          )}
        </div>
      </div>
    );
  }

  const balance = Number(wallet.walletBalance);
  const breakdown = wallet.balance;
  const period = wallet.payoutPeriod;
  const blocker = payoutBlocker(wallet, balance);
  const commissionText = wallet.commissionOverride !== null && wallet.commissionOverride !== undefined
    ? `%${wallet.commissionOverride} (size özel)`
    : formatCommissionTable(wallet.commissionTable ?? DEFAULT_COMMISSION_TABLE);

  return (
    <div>
      {/* Satıcı komisyon ve ödeme politikası §3: teslim + 14 gün cayma süresi
          iadesiz geçince kazanç ödenebilir olur; 15 günlük her dönemde (ayın
          1-15'i / 16-sonu) tek ödeme, bakiye 50 TL'yi geçince dönem içinde
          otomatik hazırlanır (bkz. vendor-payout-cycle.ts). */}
      <div className="alert alert-wa" style={{ marginBottom: 16 }}>
        <i className="fas fa-info-circle" /> Kazancınız, ürün teslim edildikten sonra 14 günlük cayma süresi iadesiz geçince
        ödenebilir bakiyeye eklenir. PTT gönderileri teslimde otomatik işaretlenir; diğer kargolarda müşteri onaylar ya da
        kargoya verilişten 10 gün sonra otomatik teslim sayılır. Ödemeler 15 günlük dönemler hâlinde yapılır (ayın 1–15&apos;i
        ve 16&apos;sından ay sonuna kadar): ödenebilir bakiyeniz {tl(MIN_PAYOUT)}&apos;ye ulaştığında dönem içinde kesintiler
        düşülerek otomatik ödeme talebi oluşturulur ve yönetici onayından sonra IBAN hesabınıza aktarılır. Her dönemde tek
        ödeme yapılır. Açık iade/şikâyet olan kalemlerin tutarı çözülene kadar dondurulur.
      </div>
      <div className="stats-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-wallet" /> Ödenebilir Bakiye</div>
          <div className="sc-val" style={{ color: "var(--ok)" }}>{tl(wallet.walletBalance)}</div>
          <div className="sc-sub">Kesintiler düşülmüş</div>
        </div>
        {breakdown && (
          <>
            <div className="stat-card">
              <div className="sc-label"><i className="fas fa-hourglass-half" /> Cayma Süresinde</div>
              <div className="sc-val" style={{ color: "var(--wa)" }}>{tl(breakdown.pendingWithdrawalPeriod)}</div>
              <div className="sc-sub">{breakdown.nextReleaseAt ? `İlk serbest kalma: ${shortDate(breakdown.nextReleaseAt)}` : "Teslimden 14 gün sonra"}</div>
            </div>
            <div className="stat-card">
              <div className="sc-label"><i className="fas fa-snowflake" /> Dondurulmuş</div>
              <div className="sc-val" style={{ color: "var(--er)" }}>{tl(breakdown.frozen)}</div>
              <div className="sc-sub">Açık iade/şikâyet çözülene kadar</div>
            </div>
            <div className="stat-card">
              <div className="sc-label"><i className="fas fa-minus-circle" /> Kesintiler</div>
              <div className="sc-val" style={{ color: "var(--er)" }}>{tl(breakdown.openDeductions)}</div>
              <div className="sc-sub">Ceza / AI bedeli, hakedişten düşülecek</div>
            </div>
          </>
        )}
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-truck" /> Yoldaki Kazanç</div>
          <div className="sc-val" style={{ color: "var(--wa)" }}>{tl(wallet.pendingEarnings)}</div>
          <div className="sc-sub">Kargo/teslimat bekliyor (tahmini)</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-coins" /> Toplam Kazanç</div>
          <div className="sc-val" style={{ color: "var(--pr)" }}>{tl(wallet.totalNet)}</div>
          <div className="sc-sub">Tüm zamanlar, iadeler hariç</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-percent" /> Komisyon</div>
          <div className="sc-val" style={{ color: "var(--tx2)", fontSize: wallet.commissionOverride == null ? 13 : undefined }}>{commissionText}</div>
          <div className="sc-sub">Kampanya indirimi düşülmüş satış tutarından</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-check-double" /> Toplam Ödeme</div>
          <div className="sc-val" style={{ color: "var(--in)" }}>{tl(wallet.totalPaidOut)}</div>
          <div className="sc-sub">Aktarılan tutar</div>
        </div>
      </div>

      {loadError && <div className="alert alert-er" role="alert">{loadError}</div>}

      <div className="finance-layout">
        <div className="card">
          <div className="ch">
            <h3><i className="fas fa-receipt" style={{ color: "var(--pr)" }} /> Kazanç Geçmişi</h3>
          </div>
          {earnings.length === 0 ? (
            <div className="empty">
              <i className="fas fa-coins" />
              <p>Henüz kazanç kaydı yok.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="panel-records">
                <thead>
                  <tr>
                    <th>Tarih</th>
                    <th>Sipariş</th>
                    <th>Ürün</th>
                    <th>Satış</th>
                    <th>Komisyon</th>
                    <th>Net</th>
                    <th>Durum</th>
                  </tr>
                </thead>
                <tbody>
                  {earnings.map((e) => {
                    const campaign = Number(e.campaignDiscount ?? 0);
                    const status = earningStatus(e);
                    return (
                      <tr key={e.id}>
                        <td data-label="Tarih" style={{ color: "var(--tx3)", fontSize: 12, whiteSpace: "nowrap" }}>
                          {shortDate(e.createdAt)}
                        </td>
                        <td data-label="Sipariş">
                          {e.orderNumber ? (
                            <span style={{ color: "var(--pr)", fontWeight: 600 }}>#{e.orderNumber}</span>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td data-label="Ürün" style={{ fontSize: 12, color: "var(--tx2)" }}>{e.productName ?? "—"}</td>
                        {/* Satış tutarı; satıcı finansmanlı mağaza kampanyası varsa
                            indirim payı ve komisyonun alındığı brüt tutar. */}
                        <td data-label="Satış" style={{ fontSize: 12, whiteSpace: "nowrap" }}>
                          <div>{tl(e.itemTotal ?? e.grossAmount ?? e.netAmount)}</div>
                          {campaign > 0 && (
                            <div style={{ color: "var(--er)", fontSize: 11 }} title="Mağaza kampanyası indirimi: bedeli size aittir">
                              − {tl(campaign)} kampanya
                            </div>
                          )}
                          {campaign > 0 && e.grossAmount && (
                            <div style={{ color: "var(--tx3)", fontSize: 11 }}>= {tl(e.grossAmount)} brüt</div>
                          )}
                        </td>
                        <td data-label="Komisyon" style={{ fontSize: 12, whiteSpace: "nowrap", color: "var(--tx2)" }}>
                          {e.commissionRate != null ? `%${Number(e.commissionRate).toLocaleString("tr-TR")}` : "—"}
                          {e.commissionAmount ? <div style={{ fontSize: 11 }}>− {tl(e.commissionAmount)}</div> : null}
                        </td>
                        <td data-label="Net" style={{ fontWeight: 700, color: e.refunded ? "var(--tx3)" : "var(--ok)", textDecoration: e.refunded ? "line-through" : undefined, whiteSpace: "nowrap" }}>
                          {tl(e.netAmount)}
                        </td>
                        {/* Escrow durumu: cayma süresinde / dondurulmuş / ödenebilir / iade. */}
                        <td data-label="Durum">
                          <span className={`st st-${status.cls}`}>{status.label}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div>
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="ch">
              <h3><i className="fas fa-paper-plane" style={{ color: "var(--pr)" }} /> Ödeme Talebi</h3>
            </div>
            <div className="card-body fc">
              {period && (
                <div style={{ fontSize: 12, color: "var(--tx3)" }}>
                  Geçerli dönem: <strong>{period.periodLabel}</strong> · sonraki dönem {shortDate(period.nextPeriodStartsAt)} tarihinde başlar
                </div>
              )}
              {period?.rejectedPayout && !period.livePayout && (
                <div className="alert alert-er" role="status">
                  <i className="fas fa-times-circle" /> Bu dönemdeki {tl(period.rejectedPayout.amount)} tutarındaki ödeme talebiniz
                  reddedildi ve tutar bakiyenize geri eklendi.
                  {period.rejectedPayout.rejectionReason ? <> Gerekçe: <strong>{period.rejectedPayout.rejectionReason}</strong>.</> : null}{" "}
                  {period.autoPayoutPossible
                    ? "Banka hesabınız güncellendiği için ödeme bu dönem içinde otomatik olarak yeniden hazırlanacak; isterseniz aşağıdan kendiniz de talep edebilirsiniz."
                    : "Sorunu giderdikten sonra aşağıdan yeniden talep oluşturabilirsiniz."}
                </div>
              )}
              {blocker ? (
                <div className={`alert ${blocker.kind === "period" ? "alert-ok" : "alert-wa"}`} role="status">
                  <i className="fas fa-info-circle" /> {blocker.text}
                  {blocker.kind === "bank" && (
                    <>
                      {" "}
                      <Link href="/satici/panel/ayarlar" style={{ textDecoration: "underline", fontWeight: 600 }}>Ayarlara git</Link>
                    </>
                  )}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "var(--tx2)" }}>
                  Bu dönem için henüz ödeme talebi oluşmadı. Talep etmezseniz ödenebilir bakiyeniz dönem içinde otomatik olarak
                  ödemeye hazırlanır; erken almak isterseniz aşağıdan talep oluşturabilirsiniz. Her dönemde tek ödeme yapılır.
                </div>
              )}
              <form className="fc" onSubmit={handleSubmit}>
                <div className="payout-account-summary">
                  <strong>Ödeme yapılacak hesap</strong>
                  {wallet.bankIban && wallet.bankAccountHolder ? (
                    <span>
                      {wallet.bankAccountHolder} · {wallet.bankIban}
                      {wallet.bankName ? ` · ${wallet.bankName}` : ""}
                    </span>
                  ) : (
                    <span>Kayıtlı banka hesabı yok.</span>
                  )}
                  <span>Ödeme yalnız Ayarlar bölümünde doğruladığınız hesaba yapılır. Hesap değişikliklerinde 24 saat güvenlik beklemesi vardır.</span>
                  <Link href="/satici/panel/ayarlar">Banka ayarlarına git</Link>
                </div>
                <div className="fg">
                  <label htmlFor="payout-amount">Talep Tutarı (₺) <span className="req">*</span></label>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      id="payout-amount"
                      className="fi"
                      type="number"
                      inputMode="decimal"
                      required
                      min={MIN_PAYOUT}
                      max={balance}
                      step="0.01"
                      placeholder="Miktar girin"
                      value={amount}
                      disabled={Boolean(blocker)}
                      onChange={(e) => setAmount(e.target.value)}
                    />
                    <button type="button" className="btn btn-sec btn-sm" disabled={Boolean(blocker)} onClick={() => setAmount(balance.toFixed(2))}>
                      Tümü
                    </button>
                  </div>
                  <small style={{ color: "var(--tx3)", fontSize: 11 }}>Ödenebilir bakiye: {tl(wallet.walletBalance)}</small>
                </div>
                <div className="fg">
                  <label htmlFor="payout-note">Not</label>
                  <textarea id="payout-note" className="fi" rows={2} value={note} disabled={Boolean(blocker)} onChange={(e) => setNote(e.target.value)} placeholder="İsteğe bağlı not..." />
                </div>
                {error && <p role="alert" style={{ color: "var(--er)", fontSize: "0.85rem" }}>{error}</p>}
                {success && <p aria-live="polite" style={{ color: "var(--ok)", fontSize: "0.85rem" }}>{success}</p>}
                <button className="btn btn-pr" type="submit" disabled={loading || Boolean(blocker)}>
                  <i className="fas fa-paper-plane" /> {loading ? "Gönderiliyor..." : "Talep Gönder"}
                </button>
              </form>
            </div>
          </div>

          <div className="card">
            <div className="ch">
              <h3><i className="fas fa-history" style={{ color: "var(--pr)" }} /> Ödemeler</h3>
            </div>
            {payouts.length === 0 ? (
              <div className="empty" style={{ padding: 30 }}>
                <i className="fas fa-file-invoice-dollar" />
                <p>Henüz ödeme yok.</p>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column" }}>
                {payouts.map((p) => (
                  <div key={p.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "12px 16px", borderBottom: "1px solid var(--br)" }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, color: p.status === "rejected" ? "var(--tx3)" : "var(--ok)", textDecoration: p.status === "rejected" ? "line-through" : undefined }}>
                        {tl(p.amount)}
                      </div>
                      <div style={{ fontSize: 11, color: "var(--tx3)" }}>
                        {shortDate(p.requestedAt)}
                        {p.automatic ? " · Otomatik dönem hakedişi" : " · Satıcı talebi"}
                        {p.periodKey ? ` · ${periodLabel(p.periodKey)}` : ""}
                        {p.deductedAmount && Number(p.deductedAmount) > 0 ? ` · ${tl(p.deductedAmount)} kesinti düşüldü` : ""}
                        {p.status === "paid" && p.processedAt ? ` · ${shortDate(p.processedAt)} tarihinde ödendi` : ""}
                      </div>
                      {p.status === "rejected" && (
                        <div style={{ fontSize: 11, color: "var(--er)" }}>
                          Reddedildi{p.processedAt ? ` (${shortDate(p.processedAt)})` : ""}, tutar bakiyenize geri eklendi
                          {p.rejectionReason ? <> · Gerekçe: {p.rejectionReason}</> : null}
                        </div>
                      )}
                    </div>
                    <span className={`st st-${STATUS_CLASS[p.status]}`}>{STATUS_LABEL[p.status]}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card" style={{ marginTop: 16 }}>
            <div className="ch">
              <h3><i className="fas fa-minus-circle" style={{ color: "var(--er)" }} /> Kesintiler</h3>
            </div>
            {adjustments.length === 0 ? (
              <div className="empty" style={{ padding: 30 }}>
                <i className="fas fa-check-circle" />
                <p>Kesinti yok.</p>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column" }}>
                {adjustments.map((a) => (
                  <div key={a.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "12px 16px", borderBottom: "1px solid var(--br)" }}>
                    <div>
                      <div style={{ fontWeight: 700, color: a.status === "reversed" ? "var(--tx3)" : "var(--er)", textDecoration: a.status === "reversed" ? "line-through" : undefined }}>
                        {tl(a.amount)} · {a.kindLabel}
                      </div>
                      <div style={{ fontSize: 11, color: "var(--tx3)" }}>
                        {shortDate(a.createdAt)}{a.productName ? ` · ${a.productName}` : ""}
                        {a.status === "open" && Number(a.settledAmount) > 0 ? ` · ${tl(a.settledAmount)} düşüldü` : ""}
                      </div>
                      <div style={{ fontSize: 11, color: "var(--tx2)" }}>{a.reason}</div>
                    </div>
                    <span className={`st st-${ADJUSTMENT_STATUS[a.status].cls}`}>{ADJUSTMENT_STATUS[a.status].label}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card" style={{ marginTop: 16 }}>
            <div className="ch">
              <h3><i className="fas fa-undo" style={{ color: "var(--er)" }} /> İadeler</h3>
            </div>
            {refunds.length === 0 ? (
              <div className="empty" style={{ padding: 30 }}>
                <i className="fas fa-undo" />
                <p>İade kaydı yok.</p>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column" }}>
                {refunds.map((r) => {
                  const { cls, label } = refundStatusBadge(r.status);
                  return (
                    <div key={r.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px 16px", borderBottom: "1px solid var(--br)" }}>
                      <div>
                        <div style={{ fontWeight: 700, color: "var(--er)" }}>{tl(r.amount)}</div>
                        <div style={{ fontSize: 11, color: "var(--tx3)" }}>
                          {r.orderNumber ? `#${r.orderNumber}` : "—"}
                          {r.reason ? ` · ${r.reason}` : ""}
                        </div>
                      </div>
                      <span className={`st st-${cls}`}>{label}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
