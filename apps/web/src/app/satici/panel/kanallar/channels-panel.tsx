"use client";

import { useEffect, useState, type FormEvent } from "react";
import { fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorProductPickerItem, VendorProductVariant } from "@/lib/types";
import { handleVendorApiError } from "@/app/satici/vendor-form-helpers";
import ConfirmDialog from "../confirm-dialog";
import FeedSourcesPanel from "./feed-sources-panel";

type SalesChannel = "trendyol" | "ikas" | "ticimax";

interface ChannelListing {
  id: number;
  channel: SalesChannel;
  productId: number;
  variantId: number | null;
  variantSize?: string | null;
  variantColor?: string | null;
  variantSku?: string | null;
  // bkz. satıcı paneli denetimi C1: varyantlı ürünün varyant seçilmeden
  // yapılmış eşlemesi (stok gönderimi durduruldu) / ürüne ait olmayan varyant.
  needsVariant?: boolean;
  foreignVariant?: boolean;
  suggestedVariantId?: number | null;
  externalBarcode: string;
  externalProductId: string | null;
  enabled: boolean;
  lastSyncedStock: number | null;
  lastSyncedAt: string | null;
  syncStatus: "pending" | "synced" | "error";
  syncError: string | null;
  productName: string;
}
interface ChannelStatus {
  channel: SalesChannel;
  connected: boolean;
  status: string;
  lastError: string | null;
  lastCheckedAt: string | null;
}
interface IntegrationStatus {
  channels: ChannelStatus[];
}

// Kanal başına istenen API kimlik alanları (satıcı kendi hesabından girer).
// bkz. mağaza UI denetimi VU-25: gizli anahtarlar düz metin kutusunda
// görünmesin, tarayıcı otomatik doldurma/kaydetme önerisi yapmasın.
const CRED_FIELDS: Record<SalesChannel, { name: string; label: string; placeholder?: string; secret?: boolean }[]> = {
  trendyol: [
    { name: "supplierId", label: "Supplier ID (Satıcı ID)" },
    { name: "apiKey", label: "API Key", secret: true },
    { name: "apiSecret", label: "API Secret", secret: true },
  ],
  ikas: [
    { name: "clientId", label: "Client ID" },
    { name: "clientSecret", label: "Client Secret", secret: true },
    { name: "storeName", label: "Mağaza adı", placeholder: "magaza (magaza.myikas.com)" },
  ],
  ticimax: [
    { name: "siteUrl", label: "Ticimax mağaza adresi", placeholder: "https://magazaniz.com" },
    { name: "memberCode", label: "Web servis üye kodu", secret: true },
  ],
};
interface VariantMappingResult {
  created: { variantId: number; barcode: string; listingId: number }[];
  skipped: { variantId: number; label: string; reason: string }[];
}

function variantLabel(variant: { size?: string | null; color?: string | null; sku?: string | null }): string {
  return [variant.size, variant.color].filter(Boolean).join(" / ") || variant.sku || "Seçenek";
}

const CHANNEL_LABEL: Record<SalesChannel, string> = { trendyol: "Trendyol", ikas: "İkas", ticimax: "Ticimax" };
const SYNC = {
  pending: { label: "Bekliyor", bg: "#fff4e5", fg: "#9a5b00" },
  synced: { label: "Senkron", bg: "#e7f6ec", fg: "#1e7d43" },
  error: { label: "Hata", bg: "#fdeaea", fg: "#b3261e" },
} as const;

function pill(bg: string, fg: string, text: string) {
  return (
    <span style={{ background: bg, color: fg, fontSize: 12, fontWeight: 600, padding: "2px 10px", borderRadius: 999, whiteSpace: "nowrap" }}>{text}</span>
  );
}

export default function ChannelsPanel() {
  const [listings, setListings] = useState<ChannelListing[] | null>(null);
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  // bkz. satıcı paneli denetimi I4: hafif, aranabilir ürün listesi.
  const [products, setProducts] = useState<VendorProductPickerItem[]>([]);
  const [productSearch, setProductSearch] = useState("");
  const [productId, setProductId] = useState<number | "">("");
  // bkz. satıcı paneli denetimi C1: varyantlı ürün yalnız bir seçeneğe eşlenir.
  const [variants, setVariants] = useState<VendorProductVariant[] | null>(null);
  const [variantId, setVariantId] = useState<number | "">("");
  const [mappingReport, setMappingReport] = useState<VariantMappingResult | null>(null);
  const [repairVariants, setRepairVariants] = useState<Record<number, VendorProductVariant[]>>({});
  const [repairChoice, setRepairChoice] = useState<Record<number, number | "">>({});
  const [repairBusy, setRepairBusy] = useState<number | null>(null);
  const [channel, setChannel] = useState<SalesChannel>("trendyol");
  const [barcode, setBarcode] = useState("");
  const [externalProductId, setExternalProductId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function load() {
    try {
      const [l, s] = await Promise.all([
        fetchJson<ChannelListing[]>("/vendor/channel-listings"),
        fetchJson<IntegrationStatus>("/vendor/integrations/status"),
      ]);
      setListings(l);
      setStatus(s);
      setListError(null);
    } catch (err) {
      setListings((prev) => prev ?? []);
      setListError(handleVendorApiError(err, "Kanal bilgileri yüklenemedi."));
    }
  }

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ limit: "200" });
      if (productSearch.trim()) params.set("search", productSearch.trim());
      fetchJson<{ items: VendorProductPickerItem[] }>(`/vendor/products/picker?${params.toString()}`)
        .then((result) => { if (current) setProducts(result.items); })
        .catch((err) => { if (current) setError(handleVendorApiError(err, "Ürünler yüklenemedi.")); });
    }, productSearch ? 300 : 0);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [productSearch]);

  const selectedProduct = products.find((p) => p.id === productId) ?? null;

  async function chooseProduct(value: number | "") {
    setProductId(value);
    setVariantId("");
    setVariants(null);
    setMappingReport(null);
    setError(null);
    if (!value) return;
    const product = products.find((p) => p.id === value);
    if (!product?.hasVariants) return;
    try {
      setVariants(await fetchJson<VendorProductVariant[]>(`/vendor/products/${value}/variants`));
    } catch (err) {
      setError(handleVendorApiError(err, "Ürünün beden/renk seçenekleri yüklenemedi."));
    }
  }

  function chooseVariant(value: number | "") {
    setVariantId(value);
    const variant = variants?.find((v) => v.id === value);
    // Varyantın kayıtlı barkodu varsa kutu boşken öner.
    if (variant?.barcode && !barcode.trim()) setBarcode(variant.barcode);
  }

  async function mapAllVariants() {
    if (!productId || (channel !== "trendyol" && channel !== "ikas")) return;
    setSaving(true);
    setError(null);
    setMappingReport(null);
    try {
      const result = await mutateJson<VariantMappingResult>("/vendor/channel-listings/map-variants", "POST", { channel, productId: Number(productId) });
      setMappingReport(result);
      await load();
    } catch (err) {
      setError(handleVendorApiError(err, "Seçenekler eşlenemedi."));
    } finally {
      setSaving(false);
    }
  }

  async function openRepair(l: ChannelListing) {
    if (repairVariants[l.productId]) return;
    try {
      const rows = await fetchJson<VendorProductVariant[]>(`/vendor/products/${l.productId}/variants`);
      setRepairVariants((current) => ({ ...current, [l.productId]: rows }));
      setRepairChoice((current) => ({ ...current, [l.id]: l.suggestedVariantId ?? "" }));
    } catch (err) {
      setListError(handleVendorApiError(err, "Ürünün beden/renk seçenekleri yüklenemedi."));
    }
  }

  async function repairListing(l: ChannelListing) {
    const chosen = repairChoice[l.id];
    if (!chosen) return;
    setRepairBusy(l.id);
    setListError(null);
    try {
      await mutateJson(`/vendor/channel-listings/${l.id}`, "PATCH", { variantId: chosen, ...(l.enabled ? {} : { enabled: true }) });
      await load();
    } catch (err) {
      setListError(handleVendorApiError(err, "Eşleme onarılamadı."));
    } finally {
      setRepairBusy(null);
    }
  }

  async function toggle(l: ChannelListing) {
    setListError(null);
    try {
      await mutateJson(`/vendor/channel-listings/${l.id}`, "PATCH", { enabled: !l.enabled });
      await load();
    } catch (err) {
      setListError(handleVendorApiError(err, "Eşleme durumu güncellenemedi."));
    }
  }

  // --- Kanal bağlantısı (per-vendor API anahtarı) ---
  const [creds, setCreds] = useState<Record<SalesChannel, Record<string, string>>>({ trendyol: {}, ikas: {}, ticimax: {} });
  const [busyCh, setBusyCh] = useState<string | null>(null);
  const [chError, setChError] = useState<Record<string, string | null>>({});
  const [confirmDisconnect, setConfirmDisconnect] = useState<SalesChannel | null>(null);

  async function connectChannel(ch: SalesChannel) {
    setBusyCh(ch);
    setChError((e) => ({ ...e, [ch]: null }));
    try {
      await mutateJson(`/vendor/integrations/${ch}/connect`, "POST", creds[ch]);
      setCreds((c) => ({ ...c, [ch]: {} }));
      await load();
    } catch (err) {
      setChError((e) => ({ ...e, [ch]: handleVendorApiError(err, "Bağlantı doğrulanamadı.") }));
    } finally {
      setBusyCh(null);
    }
  }
  // bkz. mağaza UI denetimi VU-25: bağlantıyı kaldırma onay ister ve hatası
  // yutulmaz (önceden catch yoktu, buton sessizce yeniden açılıyordu).
  async function disconnectChannel(ch: SalesChannel) {
    setBusyCh(ch);
    setChError((e) => ({ ...e, [ch]: null }));
    try {
      await mutateJson(`/vendor/integrations/${ch}/disconnect`, "POST", {});
      await load();
    } catch (err) {
      setChError((e) => ({ ...e, [ch]: handleVendorApiError(err, "Bağlantı kaldırılamadı.") }));
    } finally {
      setBusyCh(null);
      setConfirmDisconnect(null);
    }
  }
  async function testChannel(ch: SalesChannel) {
    setBusyCh(ch);
    setChError((e) => ({ ...e, [ch]: null }));
    try {
      await mutateJson(`/vendor/integrations/${ch}/test`, "POST", {});
      await load();
    } catch (err) {
      setChError((e) => ({ ...e, [ch]: handleVendorApiError(err, "Bağlantı testi başarısız.") }));
    } finally {
      setBusyCh(null);
    }
  }

  async function addListing(e: FormEvent) {
    e.preventDefault();
    if (!productId || !barcode.trim() || (channel === "ticimax" && !externalProductId.trim())) return;
    if (selectedProduct?.hasVariants && !variantId) {
      setError("Bu ürünün beden/renk seçenekleri var: kanal barkodunun ait olduğu seçeneği seçin.");
      return;
    }
    setSaving(true);
    setError(null);
    setMappingReport(null);
    try {
      await mutateJson("/vendor/channel-listings", "POST", {
        channel,
        productId: Number(productId),
        ...(variantId ? { variantId: Number(variantId) } : {}),
        externalBarcode: barcode.trim(),
        ...(channel === "ticimax" ? { externalProductId: externalProductId.trim() } : {}),
      });
      setBarcode("");
      setExternalProductId("");
      setVariantId("");
      await load();
    } catch (err) {
      setError(handleVendorApiError(err, "Eşleme eklenemedi."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ maxWidth: 900 }}>
      <h1 style={{ fontSize: 24, fontWeight: 700, margin: "0 0 4px" }}>Kanallar</h1>
      <p style={{ color: "var(--color-text-light, #666)", margin: "0 0 20px" }}>
        Trendyol, İkas ve Ticimax hesabınızı bağlayın; merkez stok değiştikçe bağlı kanallar otomatik güncellenir. API bilgileriniz şifreli saklanır.
      </p>

      <FeedSourcesPanel />

      {/* Kanal bağlantısı — her satıcı kendi API anahtarını girer */}
      <div style={{ display: "grid", gap: 12, marginBottom: 24 }}>
        {(["trendyol", "ikas", "ticimax"] as const).map((ch) => {
          const st = status?.channels.find((c) => c.channel === ch);
          const connected = st?.connected ?? false;
          const filled = CRED_FIELDS[ch].every((f) => (creds[ch][f.name] ?? "").trim().length > 0);
          return (
            <div key={ch} style={{ border: "1px solid #eee", borderRadius: 12, padding: "14px 16px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <strong style={{ fontSize: 15 }}>{CHANNEL_LABEL[ch]}</strong>
                {connected ? pill(SYNC.synced.bg, SYNC.synced.fg, "Bağlı") : pill("#f1f1f1", "#888", "Bağlı değil")}
              </div>

              {connected ? (
                <div style={{ display: "flex", gap: 8, marginTop: 12, alignItems: "center", flexWrap: "wrap" }}>
                  <button type="button" onClick={() => testChannel(ch)} disabled={busyCh === ch}
                    style={{ fontSize: 13, padding: "7px 14px", borderRadius: 8, border: "1px solid #ddd", background: "transparent", cursor: "pointer" }}>
                    {busyCh === ch ? "…" : "Bağlantıyı Test Et"}
                  </button>
                  <button type="button" onClick={() => setConfirmDisconnect(ch)} disabled={busyCh === ch}
                    style={{ fontSize: 13, padding: "7px 14px", borderRadius: 8, border: "1px solid #f0c6c6", background: "transparent", color: "#b3261e", cursor: "pointer" }}>
                    Bağlantıyı Kaldır
                  </button>
                  {st?.status === "error" && st?.lastError && <span style={{ color: "#b3261e", fontSize: 12.5 }}>{st.lastError}</span>}
                  {chError[ch] && <span role="alert" style={{ color: "#b3261e", fontSize: 12.5 }}>{chError[ch]}</span>}
                </div>
              ) : (
                <div style={{ marginTop: 12 }}>
                  <p style={{ fontSize: 12.5, color: "#888", margin: "0 0 8px" }}>
                    Kendi {CHANNEL_LABEL[ch]} hesabınızın API bilgilerini girin.
                  </p>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
                    {CRED_FIELDS[ch].map((f) => (
                      <label key={f.name} style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12.5, color: "#555" }}>
                        {f.label}
                        <input
                          name={`${ch}-${f.name}`}
                          type={f.secret ? "password" : "text"}
                          autoComplete="off"
                          spellCheck={false}
                          value={creds[ch][f.name] ?? ""}
                          placeholder={f.placeholder}
                          onChange={(e) => setCreds((c) => ({ ...c, [ch]: { ...c[ch], [f.name]: e.target.value } }))}
                          style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", fontSize: 13 }}
                        />
                      </label>
                    ))}
                  </div>
                  {chError[ch] && <p style={{ color: "#b3261e", fontSize: 12.5, margin: "8px 0 0" }}>{chError[ch]}</p>}
                  <button type="button" onClick={() => connectChannel(ch)} disabled={busyCh === ch || !filled}
                    style={{ marginTop: 10, padding: "9px 18px", borderRadius: 8, border: "none", background: "var(--pr, #111111)", color: "#fff", fontWeight: 600, cursor: filled ? "pointer" : "default", opacity: busyCh === ch || !filled ? 0.6 : 1 }}>
                    {busyCh === ch ? "Bağlanıyor…" : "Bağlan"}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Listing tablosu */}
      {listError && (
        <p role="alert" style={{ color: "#b3261e", fontSize: 13, margin: "0 0 10px" }}>
          {listError}
        </p>
      )}
      {listings === null ? (
        <p style={{ color: "#999" }}>Yükleniyor…</p>
      ) : listings.length === 0 ? (
        <p style={{ color: "#999", padding: "16px 0" }}>Henüz kanal eşlemesi yok. Aşağıdan ekleyebilirsiniz.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="panel-records" style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
            <thead>
              <tr style={{ textAlign: "left", color: "#888", fontSize: 12 }}>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #eee" }}>Ürün</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #eee" }}>Kanal</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #eee" }}>Barkod / Kanal ID</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #eee" }}>Durum</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #eee" }}>Son Senkron</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #eee" }}></th>
              </tr>
            </thead>
            <tbody>
              {listings.map((l) => (
                <tr key={l.id} style={{ opacity: l.enabled ? 1 : 0.5 }}>
                  <td data-label="Ürün" style={{ padding: "10px", borderBottom: "1px solid #f3f3f3" }}>
                    {l.productName}
                    {l.variantId && !l.foreignVariant && <div style={{ color: "#888", fontSize: 12.5 }}>{variantLabel({ size: l.variantSize, color: l.variantColor, sku: l.variantSku })}</div>}
                    {(l.needsVariant || l.foreignVariant) && (
                      <div role="alert" style={{ marginTop: 6, padding: "8px 10px", borderRadius: 8, background: "#fdeaea", color: "#b3261e", fontSize: 12.5 }}>
                        {l.needsVariant
                          ? "Bu ürünün beden/renk seçenekleri var ama eşleme seçenek seçilmeden yapılmış. Yanlış stok gönderilmesin diye stok senkronu durduruldu."
                          : "Eşlemedeki seçenek bu ürüne ait değil; stok senkronu durduruldu."}
                        {repairVariants[l.productId] ? (
                          <div style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                            <select aria-label="Doğru seçeneği seçin" value={repairChoice[l.id] ?? ""}
                              onChange={(e) => setRepairChoice((current) => ({ ...current, [l.id]: e.target.value ? Number(e.target.value) : "" }))}
                              style={{ padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }}>
                              <option value="">Seçenek seçin…</option>
                              {repairVariants[l.productId]!.map((v) => (
                                <option key={v.id} value={v.id}>
                                  {variantLabel(v)}{v.barcode ? ` · ${v.barcode}` : ""}{v.id === l.suggestedVariantId ? " (barkod eşleşiyor)" : ""}
                                </option>
                              ))}
                            </select>
                            <button type="button" disabled={!repairChoice[l.id] || repairBusy === l.id} onClick={() => void repairListing(l)}
                              style={{ fontSize: 12, padding: "4px 10px", borderRadius: 6, border: "none", background: "var(--pr, #111111)", color: "#fff", cursor: "pointer" }}>
                              {repairBusy === l.id ? "…" : "Seçeneği kaydet"}
                            </button>
                          </div>
                        ) : (
                          <button type="button" onClick={() => void openRepair(l)}
                            style={{ display: "block", marginTop: 6, fontSize: 12, padding: "4px 10px", borderRadius: 6, border: "1px solid #f0c6c6", background: "#fff", color: "#b3261e", cursor: "pointer" }}>
                            Seçeneği seç ve düzelt
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                  <td data-label="Kanal" style={{ padding: "10px", borderBottom: "1px solid #f3f3f3" }}>{CHANNEL_LABEL[l.channel]}</td>
                  <td data-label="Barkod / Kanal ID" style={{ padding: "10px", borderBottom: "1px solid #f3f3f3", fontFamily: "monospace", fontSize: 13 }}>
                    {l.externalBarcode}{l.externalProductId ? <><br /><span style={{ color: "#888" }}>ID: {l.externalProductId}</span></> : null}
                  </td>
                  <td data-label="Durum" style={{ padding: "10px", borderBottom: "1px solid #f3f3f3" }}>
                    {pill(SYNC[l.syncStatus].bg, SYNC[l.syncStatus].fg, SYNC[l.syncStatus].label)}
                  </td>
                  <td data-label="Son Senkron" style={{ padding: "10px", borderBottom: "1px solid #f3f3f3", color: "#888" }}>
                    {l.lastSyncedAt ? new Date(l.lastSyncedAt).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" }) : "—"}
                  </td>
                  <td style={{ padding: "10px", borderBottom: "1px solid #f3f3f3", textAlign: "right" }}>
                    <button
                      type="button"
                      onClick={() => toggle(l)}
                      disabled={!l.enabled && Boolean(l.needsVariant || l.foreignVariant)}
                      title={!l.enabled && (l.needsVariant || l.foreignVariant) ? "Önce doğru seçeneği seçin" : undefined}
                      style={{ fontSize: 12, padding: "4px 10px", borderRadius: 6, border: "1px solid #ddd", background: "transparent", cursor: "pointer" }}
                    >
                      {l.enabled ? "Durdur" : "Etkinleştir"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Ekleme formu */}
      <form onSubmit={addListing} style={{ marginTop: 24, borderTop: "1px solid #eee", paddingTop: 20 }}>
        <h2 style={{ fontSize: 16, fontWeight: 700, margin: "0 0 12px" }}>Ürün-kanal eşlemesi ekle</h2>
        {error && <p style={{ color: "#b3261e", fontSize: 13, margin: "0 0 10px" }}>{error}</p>}
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, flex: "1 1 220px" }}>
            Ürün
            <input type="search" value={productSearch} onChange={(e) => setProductSearch(e.target.value)} placeholder="Ürün ara" maxLength={100}
              aria-label="Eşlenecek ürünü ara" style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd" }} />
            <select value={productId} onChange={(e) => void chooseProduct(e.target.value ? Number(e.target.value) : "")} required
              style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd" }}>
              <option value="">Seçin…</option>
              {selectedProduct === null && productId !== "" && <option value={productId}>Seçili ürün</option>}
              {products.map((p) => (
                <option key={p.id} value={p.id}>{p.name}{p.hasVariants ? " (beden/renk seçenekli)" : ""}</option>
              ))}
            </select>
          </label>
          {selectedProduct?.hasVariants && (
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, flex: "1 1 200px" }}>
              Beden / renk seçeneği
              <select value={variantId} onChange={(e) => chooseVariant(e.target.value ? Number(e.target.value) : "")} required
                style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd" }}>
                <option value="">{variants === null ? "Yükleniyor…" : "Seçin…"}</option>
                {(variants ?? []).map((v) => (
                  <option key={v.id} value={v.id}>{variantLabel(v)}{v.barcode ? ` · ${v.barcode}` : ""}</option>
                ))}
              </select>
            </label>
          )}
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, flex: "0 1 140px" }}>
            Kanal
            <select value={channel} onChange={(e) => { setChannel(e.target.value as SalesChannel); setBarcode(""); setExternalProductId(""); }}
              style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd" }}>
              <option value="trendyol">Trendyol</option>
              <option value="ikas">İkas</option>
              <option value="ticimax">Ticimax</option>
            </select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, flex: "1 1 180px" }}>
            Barkod / SKU
            <input value={barcode} onChange={(e) => setBarcode(e.target.value)} placeholder="Kanaldaki barkod" required
              style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd" }} />
          </label>
          {channel === "ticimax" && (
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, flex: "1 1 180px" }}>
              Ticimax Varyasyon ID
              <input value={externalProductId} onChange={(e) => setExternalProductId(e.target.value)} placeholder="Örn. 123456" required inputMode="numeric"
                style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd" }} />
            </label>
          )}
          <button type="submit" disabled={saving || !productId || !barcode.trim() || (channel === "ticimax" && !externalProductId.trim()) || Boolean(selectedProduct?.hasVariants && !variantId)}
            style={{ padding: "9px 18px", borderRadius: 8, border: "none", background: "var(--pr, #111111)", color: "#fff", fontWeight: 600, cursor: "pointer", opacity: saving ? 0.6 : 1 }}>
            {saving ? "Ekleniyor…" : "Ekle"}
          </button>
        </div>
        {selectedProduct?.hasVariants && (
          <div style={{ marginTop: 12, fontSize: 13, color: "#555" }}>
            <p style={{ margin: "0 0 8px" }}>
              Bu üründe beden/renk seçenekleri var: kanaldaki her barkod bir seçeneğe aittir. Tek tek eşleyebilir ya da seçeneklerde kayıtlı barkodlarla hepsini birden eşleyebilirsiniz.
            </p>
            {channel === "ticimax" ? (
              <p style={{ margin: 0, color: "#888" }}>Ticimax her seçenek için varyasyon ID istediğinden toplu eşleme kullanılamaz.</p>
            ) : (
              <button type="button" onClick={() => void mapAllVariants()} disabled={saving}
                style={{ padding: "8px 14px", borderRadius: 8, border: "1px solid #ddd", background: "transparent", cursor: "pointer" }}>
                Tüm seçenekleri barkoduyla eşle
              </button>
            )}
          </div>
        )}
        {mappingReport && (
          <div role="status" style={{ marginTop: 12, fontSize: 13 }}>
            <p style={{ margin: "0 0 4px" }}>{mappingReport.created.length} seçenek eşlendi{mappingReport.skipped.length > 0 ? `, ${mappingReport.skipped.length} seçenek atlandı:` : "."}</p>
            {mappingReport.skipped.length > 0 && (
              <ul style={{ margin: 0, paddingInlineStart: 18, color: "#9a5b00" }}>
                {mappingReport.skipped.map((row) => <li key={row.variantId}>{row.label}: {row.reason}</li>)}
              </ul>
            )}
          </div>
        )}
      </form>

      <ConfirmDialog
        open={confirmDisconnect !== null}
        title={confirmDisconnect ? `${CHANNEL_LABEL[confirmDisconnect]} bağlantısı kaldırılsın mı?` : ""}
        confirmLabel="Bağlantıyı Kaldır"
        danger
        busy={confirmDisconnect !== null && busyCh === confirmDisconnect}
        onConfirm={() => confirmDisconnect && void disconnectChannel(confirmDisconnect)}
        onClose={() => setConfirmDisconnect(null)}
      >
        <p>
          Kayıtlı API bilgileriniz silinir ve bu kanala stok senkronizasyonu durur. Yeniden bağlanmak için API bilgilerini tekrar
          girmeniz gerekir.
        </p>
      </ConfirmDialog>
    </div>
  );
}
