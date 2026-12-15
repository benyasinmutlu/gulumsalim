"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorAdjustment, VendorEarning, VendorFinanceRefund, VendorPayout, VendorWallet } from "@/lib/types";
import { DEFAULT_COMMISSION_TABLE, formatCommissionTable } from "@/lib/commission-table";
import { handleVendorApiError } from "@/app/satici/vendor-form-helpers";
import { refundStatusBadge } from "../refund-status";

const STATUS_LABEL: Record<VendorPayout["status"], string> = {
  pending: "Bekliyor",
  paid: "Ödendi",
  rejected: "Reddedildi",
};

const STATUS_CLASS: Record<VendorPayout["status"], string> = {
  pending: "warn",
  paid: "success",
  rejected: "danger",
};

function tl(value: string) {
  return Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2 }) + " ₺";
}

function shortDate(value: string) {
  return new Date(value).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" });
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

export default function FinancePanel() {
  const [wallet, setWallet] = useState<VendorWallet | null>(null);
  const [earnings, setEarnings] = useState<VendorEarning[]>([]);
  const [payouts, setPayouts] = useState<VendorPayout[]>([]);
  const [refunds, setRefunds] = useState<VendorFinanceRefund[]>([]);
  const [adjustments, setAdjustments] = useState<VendorAdjustment[]>([]);
  const [amount, setAmount] = useState("");
  const [iban, setIban] = useState("");
  const [accountHolder, setAccountHolder] = useState("");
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
      setIban((current) => current || w.bankIban || "");
      setAccountHolder((current) => current || w.bankAccountHolder || "");
    } catch (err) {
      setLoadError(handleVendorApiError(err, "Finans bilgileri yüklenemedi"));
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    const numAmount = Number(amount);
    if (!Number.isFinite(numAmount) || numAmount < 50) {
      setError("Minimum ödeme talebi tutarı 50 ₺'dir.");
      return;
    }
    if (wallet && numAmount > Number(wallet.walletBalance)) {
      setError(`Yetersiz bakiye. Ödenebilir bakiyeniz: ${tl(wallet.walletBalance)}`);
      return;
    }
    if (accountHolder.trim().length < 2) {
      setError("Hesap sahibinin adını girin.");
      return;
    }
    setLoading(true);
    try {
      await mutateJson("/vendor/payouts", "POST", { amount: numAmount, iban, accountHolder, note: note || undefined });
      setSuccess(`${tl(String(numAmount))} tutarında ödeme talebiniz alındı. 2-3 iş günü içinde hesabınıza aktarılacaktır.`);
      setAmount("");
      setNote("");
      await load();
    } catch (err) {
      setError(handleVendorApiError(err, "Talep oluşturulamadı"));
    } finally {
      setLoading(false);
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
  const commissionText = wallet.commissionOverride !== null && wallet.commissionOverride !== undefined
    ? `%${wallet.commissionOverride} (size özel)`
    : formatCommissionTable(wallet.commissionTable ?? DEFAULT_COMMISSION_TABLE);

  return (
    <div>
      {/* Satıcı komisyon ve ödeme politikası §3: teslim + 14 gün cayma süresi
          iadesiz geçince kazanç ödenebilir olur; hakediş her ayın 1'inde ve
          16'sında otomatik hazırlanır. */}
      <div className="alert alert-wa" style={{ marginBottom: 16 }}>
        <i className="fas fa-info-circle" /> Kazancınız, ürün teslim edildikten sonra 14 günlük cayma süresi iadesiz geçince
        ödenebilir bakiyeye eklenir. PTT gönderileri teslimde otomatik işaretlenir; diğer kargolarda müşteri onaylar ya da
        kargoya verilişten 10 gün sonra otomatik teslim sayılır. Hakedişiniz her ayın 1&apos;inde ve 16&apos;sında kesintiler düşülerek otomatik hazırlanır ve
        onaydan sonra IBAN hesabınıza aktarılır. Açık iade/şikâyet olan kalemlerin tutarı çözülene kadar dondurulur.
      </div>
      <div className="stats-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-wallet" /> Ödenebilir Bakiye</div>
          <div className="sc-val" style={{ color: "var(--ok)" }}>{tl(wallet.walletBalance)}</div>
          <div className="sc-sub">Kesintiler düşülmüş, bir sonraki hakedişte</div>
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
          <div className="sc-sub">Kategoriye göre platform payı</div>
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
                    <th>Tutar</th>
                    <th>Durum</th>
                  </tr>
                </thead>
                <tbody>
                  {earnings.map((e) => (
                    <tr key={e.id}>
                      <td data-label="Tarih" style={{ color: "var(--tx3)", fontSize: 12, whiteSpace: "nowrap" }}>
                        {new Date(e.createdAt).toLocaleDateString("tr-TR")}
                      </td>
                      <td data-label="Sipariş">
                        {e.orderNumber ? (
                          <span style={{ color: "var(--pr)", fontWeight: 600 }}>#{e.orderNumber}</span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td data-label="Ürün" style={{ fontSize: 12, color: "var(--tx2)" }}>{e.productName ?? "—"}</td>
                      <td data-label="Tutar" style={{ fontWeight: 700, color: e.refunded ? "var(--tx3)" : "var(--ok)", textDecoration: e.refunded ? "line-through" : undefined }}>{tl(e.netAmount)}</td>
                      {/* Escrow durumu: cayma süresinde / dondurulmuş / ödenebilir / iade. */}
                      <td data-label="Durum">
                        <span className={`st st-${earningStatus(e).cls}`}>{earningStatus(e).label}</span>
                      </td>
                    </tr>
                  ))}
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
              {balance < 50 && (
                <div className="alert alert-wa">
                  <i className="fas fa-info-circle" /> Ödeme talebi için minimum 50 ₺ bakiyeniz olmalıdır.
                </div>
              )}
                <form className="fc" onSubmit={handleSubmit}>
                  <div className="payout-account-summary">
                    <strong>Ödeme yapılacak hesap</strong>
                    <span>Ödeme yalnız Ayarlar bölümünde şifreyle doğruladığınız hesaba yapılır. Hesap değişikliklerinde 24 saat güvenlik beklemesi vardır.</span>
                    <Link href="/satici/panel/ayarlar">Banka ayarlarına git</Link>
                  </div>
                  <div className="fg">
                    <label>Hesap Sahibi <span className="req">*</span></label>
                    <input
                      className="fi"
                      required
                      maxLength={120}
                      autoComplete="name"
                      value={accountHolder}
                      readOnly
                      placeholder="Ad Soyad / Firma Unvanı"
                    />
                  </div>
                  <div className="fg">
                    <label>Talep Tutarı (₺) <span className="req">*</span></label>
                    <input
                      className="fi"
                      type="number"
                      required
                      min={50}
                      max={balance}
                      step="0.01"
                      placeholder="Miktar girin"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                    />
                    <small style={{ color: "var(--tx3)", fontSize: 11 }}>Ödenebilir bakiye: {tl(wallet.walletBalance)} (dönemsel hakedişi beklemeden erken talep)</small>
                  </div>
                  <div className="fg">
                    <label>IBAN <span className="req">*</span></label>
                    <input className="fi" required inputMode="text" autoComplete="off" value={iban} readOnly placeholder="TR00 0000 0000 0000 0000 0000 00" />
                  </div>
                  <div className="fg">
                    <label>Not</label>
                    <textarea className="fi" rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="İsteğe bağlı not..." />
                  </div>
                  {error && <p role="alert" style={{ color: "var(--er)", fontSize: "0.85rem" }}>{error}</p>}
                  {success && <p aria-live="polite" style={{ color: "var(--ok)", fontSize: "0.85rem" }}>{success}</p>}
                  <button className="btn btn-pr" type="submit" disabled={loading || balance < 50}>
                    <i className="fas fa-paper-plane" /> {loading ? "Gönderiliyor..." : "Talep Gönder"}
                  </button>
                </form>
            </div>
          </div>

          <div className="card">
            <div className="ch">
              <h3><i className="fas fa-history" style={{ color: "var(--pr)" }} /> Ödeme Talepleri</h3>
            </div>
            {payouts.length === 0 ? (
              <div className="empty" style={{ padding: 30 }}>
                <i className="fas fa-file-invoice-dollar" />
                <p>Ödeme talebi yok.</p>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column" }}>
                {payouts.map((p) => (
                  <div key={p.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px 16px", borderBottom: "1px solid var(--br)" }}>
                    <div>
                      <div style={{ fontWeight: 700, color: "var(--ok)" }}>{tl(p.amount)}</div>
                      <div style={{ fontSize: 11, color: "var(--tx3)" }}>
                        {new Date(p.requestedAt).toLocaleDateString("tr-TR")}
                        {p.periodKey ? " · Dönemsel hakediş" : " · Erken talep"}
                        {p.deductedAmount && Number(p.deductedAmount) > 0 ? ` · ${tl(p.deductedAmount)} kesinti düşüldü` : ""}
                      </div>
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
