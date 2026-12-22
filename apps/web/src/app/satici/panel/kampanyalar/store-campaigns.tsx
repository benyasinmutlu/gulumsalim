"use client";

import { useEffect, useState } from "react";
import { fetchJson } from "@/lib/client-api";
import type { VendorCampaign } from "@/lib/types";
import { handleVendorApiError } from "@/app/satici/vendor-form-helpers";

function shortDate(value: string) {
  return new Date(value).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" });
}

function scopeText(c: VendorCampaign) {
  if (c.scope === "all") return "Tüm ürünler (site geneli)";
  if (c.scope === "vendor") return "Mağazanızın tüm ürünleri";
  if (c.scope === "category") return `Kategori: ${c.scopeLabel ?? "—"}`;
  return `Ürün: ${c.scopeLabel ?? "—"}`;
}

function discountText(c: VendorCampaign) {
  if (c.type === "free_shipping") return "Ücretsiz kargo";
  return `%${Number.isInteger(c.value) ? c.value : c.value.toLocaleString("tr-TR")} indirim`;
}

function dateRange(c: VendorCampaign) {
  if (c.startsAt && c.endsAt) return `${shortDate(c.startsAt)} – ${shortDate(c.endsAt)}`;
  if (c.endsAt) return `${shortDate(c.endsAt)} tarihine kadar`;
  if (c.startsAt) return `${shortDate(c.startsAt)} tarihinden itibaren, bitiş tarihi yok`;
  return "Süresiz";
}

// Mağazayı etkileyen indirim kampanyaları (salt okunur). Kampanyaları admin
// oluşturur; satıcı finansmanlı kampanyada indirim satıcının hakedişinden düşer
// (Finans > Kazanç Geçmişi'nde kalem bazında "kampanya" satırı).
export default function StoreCampaigns() {
  const [campaigns, setCampaigns] = useState<VendorCampaign[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setError(null);
    try {
      setCampaigns(await fetchJson<VendorCampaign[]>("/vendor/campaigns"));
    } catch (err) {
      setError(handleVendorApiError(err, "Kampanyalar yüklenemedi"));
    }
  }

  useEffect(() => {
    load();
  }, []);

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="ch">
        <h3><i className="fas fa-tags" style={{ color: "var(--pr)" }} /> Mağazanızı Etkileyen Kampanyalar</h3>
      </div>
      <div className="card-body">
        <p style={{ fontSize: "0.85rem", color: "var(--tx3)", marginTop: 0 }}>
          İndirim kampanyalarını Gülüm Şalım yönetimi sizinle anlaşarak tanımlar. &quot;Bedeli size aittir&quot; yazan
          kampanyalarda indirim tutarı satış bedelinizden düşülür ve komisyon indirimli tutar üzerinden hesaplanır.
          Kampanya için destek ekibimizle iletişime geçebilirsiniz.
        </p>
        {error ? (
          <div className="alert alert-er" role="alert">
            <i className="fas fa-exclamation-circle" /> {error}
            <button type="button" className="btn btn-sec btn-sm" onClick={() => void load()} style={{ marginLeft: 12 }}>
              Tekrar Dene
            </button>
          </div>
        ) : campaigns === null ? (
          <p role="status">Yükleniyor…</p>
        ) : campaigns.length === 0 ? (
          <div className="empty" style={{ padding: 24 }}>
            <i className="fas fa-tags" />
            <p>Şu an mağazanızı etkileyen aktif ya da yaklaşan bir kampanya yok.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="panel-records">
              <thead>
                <tr>
                  <th>Kampanya</th>
                  <th>Kapsam</th>
                  <th>İndirim</th>
                  <th>Tarih</th>
                  <th>Bedel</th>
                  <th>Durum</th>
                </tr>
              </thead>
              <tbody>
                {campaigns.map((c) => (
                  <tr key={c.id}>
                    <td data-label="Kampanya" style={{ fontWeight: 600 }}>{c.name}</td>
                    <td data-label="Kapsam" style={{ fontSize: 12 }}>
                      {scopeText(c)}
                      <div style={{ color: "var(--tx3)", fontSize: 11 }}>{c.activeProductCount} yayındaki ürününüz kapsamda</div>
                    </td>
                    <td data-label="İndirim" style={{ whiteSpace: "nowrap" }}>
                      {discountText(c)}
                      {c.minOrderAmount !== null && (
                        <div style={{ color: "var(--tx3)", fontSize: 11 }}>
                          En az {c.minOrderAmount.toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺ sepette
                        </div>
                      )}
                    </td>
                    <td data-label="Tarih" style={{ fontSize: 12 }}>{dateRange(c)}</td>
                    <td data-label="Bedel">
                      {c.fundedBy === "vendor" ? (
                        <span className="st st-warn">Bedeli size aittir</span>
                      ) : (
                        <span className="st st-info">Bedeli platforma aittir</span>
                      )}
                    </td>
                    <td data-label="Durum">
                      {c.state === "active" ? <span className="st st-success">Yürürlükte</span> : <span className="st st-muted">Yaklaşan</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
