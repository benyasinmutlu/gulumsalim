"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ClientApiError, fetchJson, mutateJson } from "@/lib/client-api";
import type { AdminCampaign, AdminCategory, AdminProductRow, AdminVendorsResponse } from "@/lib/types";

type Scope = AdminCampaign["scope"];
type CampaignType = AdminCampaign["type"];

const TYPE_LABEL = { percent: "Yüzde İndirim", free_shipping: "Ücretsiz Kargo" } as const;
const SCOPE_LABEL = { all: "Tüm Site", category: "Kategori", vendor: "Mağaza", product: "Ürün" } as const;

// API ile aynı kural (bkz. admin-campaigns.schemas.ts defaultCampaignFundedBy):
// yalnız mağaza kampanyası satıcı finansmanlıdır, diğer kapsamları platform
// karşılar. Admin seçimi elle değiştirene kadar form bu varsayılanı izler.
function defaultFundedBy(scope: Scope): "vendor" | "platform" {
  return scope === "vendor" ? "vendor" : "platform";
}

function toIso(value: string): string | undefined {
  return value ? new Date(value).toISOString() : undefined;
}

function toLocalInput(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function campaignStatus(campaign: AdminCampaign) {
  if (!campaign.isActive) return { label: "Pasif", className: "admin-badge-draft" };
  const now = Date.now();
  if (campaign.startsAt && new Date(campaign.startsAt).getTime() > now) return { label: "Planlandı", className: "admin-badge-pending" };
  if (campaign.endsAt && new Date(campaign.endsAt).getTime() <= now) return { label: "Sona Erdi", className: "admin-badge-inactive" };
  return { label: "Aktif", className: "admin-badge-active" };
}

export default function CampaignsManager() {
  const [campaigns, setCampaigns] = useState<AdminCampaign[] | null>(null);
  const [categories, setCategories] = useState<AdminCategory[]>([]);
  const [vendors, setVendors] = useState<AdminVendorsResponse["vendors"]>([]);
  const [products, setProducts] = useState<AdminProductRow[]>([]);
  const [name, setName] = useState("");
  const [type, setType] = useState<CampaignType>("percent");
  const [scope, setScope] = useState<Scope>("all");
  const [scopeId, setScopeId] = useState("");
  const [value, setValue] = useState("");
  const [minimum, setMinimum] = useState("");
  const [fundedBy, setFundedBy] = useState<"vendor" | "platform">(defaultFundedBy("all"));
  const [fundedByChosen, setFundedByChosen] = useState(false);
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [productSearch, setProductSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);

  const loadCampaigns = useCallback(async () => {
    setCampaigns(await fetchJson<AdminCampaign[]>("/admin/campaigns"));
  }, []);

  useEffect(() => {
    Promise.all([
      loadCampaigns(),
      fetchJson<AdminCategory[]>("/admin/categories").then(setCategories),
      fetchJson<AdminVendorsResponse>("/admin/vendors?status=active").then((result) => setVendors(result.vendors)),
    ]).catch((caught) => setError(caught instanceof ClientApiError ? caught.message : "Kampanya verileri yüklenemedi"));
  }, [loadCampaigns]);

  async function searchProducts() {
    if (productSearch.trim().length < 2) {
      setError("Ürün aramak için en az 2 karakter yazın");
      return;
    }
    setError(null);
    try {
      const result = await fetchJson<{ items: AdminProductRow[] }>(`/admin/products?status=active&search=${encodeURIComponent(productSearch.trim())}`);
      setProducts(result.items);
    } catch (caught) {
      setProducts([]);
      setError(caught instanceof ClientApiError ? caught.message : "Ürün araması başarısız oldu");
    }
  }

  function resetTarget(nextScope: Scope, keepFunding = fundedByChosen) {
    setScope(nextScope);
    if (!keepFunding) setFundedBy(defaultFundedBy(nextScope));
    setScopeId("");
    setProducts([]);
    setProductSearch("");
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = {
        name,
        type,
        scope,
        scopeId: scope === "all" ? undefined : Number(scopeId),
        value: type === "percent" ? Number(value) : 0,
        minOrderAmount: minimum ? Number(minimum) : undefined,
        startsAt: toIso(startsAt),
        endsAt: toIso(endsAt),
        isActive: editingId ? undefined : true,
        fundedBy,
      };
      if (editingId) await mutateJson(`/admin/campaigns/${editingId}`, "PATCH", body);
      else await mutateJson("/admin/campaigns", "POST", body);
      setName("");
      setValue("");
      setMinimum("");
      setStartsAt("");
      setEndsAt("");
      setFundedByChosen(false);
      resetTarget("all", false);
      setEditingId(null);
      await loadCampaigns();
    } catch (caught) {
      setError(caught instanceof ClientApiError ? caught.message : editingId ? "Kampanya güncellenemedi" : "Kampanya oluşturulamadı");
    } finally {
      setBusy(false);
    }
  }

  function startEdit(campaign: AdminCampaign) {
    setEditingId(campaign.id);
    setName(campaign.name);
    setType(campaign.type);
    setScope(campaign.scope);
    setScopeId(campaign.scopeId == null ? "" : String(campaign.scopeId));
    setValue(campaign.type === "percent" ? String(Number(campaign.value)) : "");
    setMinimum(campaign.minOrderAmount == null ? "" : String(Number(campaign.minOrderAmount)));
    setFundedBy(campaign.fundedBy === "platform" ? "platform" : "vendor");
    // Kayıtlı kampanyanın finansmanı bilinçli bir seçimdir; kapsam değişse de korunur.
    setFundedByChosen(true);
    setStartsAt(toLocalInput(campaign.startsAt));
    setEndsAt(toLocalInput(campaign.endsAt));
    setProducts([]);
    setProductSearch("");
    setError(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function cancelEdit() {
    setEditingId(null);
    setName("");
    setValue("");
    setMinimum("");
    setStartsAt("");
    setEndsAt("");
    setFundedByChosen(false);
    resetTarget("all", false);
  }

  async function toggle(campaign: AdminCampaign) {
    setError(null);
    try {
      await mutateJson(`/admin/campaigns/${campaign.id}`, "PATCH", { isActive: !campaign.isActive });
      await loadCampaigns();
    } catch (caught) {
      setError(caught instanceof ClientApiError ? caught.message : "Kampanya güncellenemedi");
    }
  }

  async function remove(campaign: AdminCampaign) {
    if (!window.confirm(`“${campaign.name}” kampanyasını silmek istiyor musunuz?`)) return;
    setError(null);
    try {
      await mutateJson(`/admin/campaigns/${campaign.id}`, "DELETE", {});
      await loadCampaigns();
    } catch (caught) {
      setError(caught instanceof ClientApiError ? caught.message : "Kampanya silinemedi");
    }
  }

  return (
    <>
      <form className="admin-card" onSubmit={handleCreate}>
        <div className="admin-card-header"><h2>{editingId ? "Kampanyayı Düzenle" : "Yeni Kampanya"}</h2></div>
        <div className="admin-card-body admin-campaign-form">
          <div className="admin-form-group">
            <label htmlFor="campaign-name">Kampanya Adı</label>
            <input id="campaign-name" className="admin-form-control" required minLength={2} maxLength={120} value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="admin-form-group">
            <label htmlFor="campaign-type">Tür</label>
            <select id="campaign-type" className="admin-form-control" value={type} onChange={(event) => setType(event.target.value as CampaignType)}>
              <option value="percent">Yüzde İndirim</option>
              <option value="free_shipping">Ücretsiz Kargo</option>
            </select>
          </div>
          {type === "percent" && (
            <div className="admin-form-group">
              <label htmlFor="campaign-value">İndirim Oranı (%)</label>
              <input id="campaign-value" className="admin-form-control" type="number" required min={0.01} max={100} step="0.01" value={value} onChange={(event) => setValue(event.target.value)} />
            </div>
          )}
          <div className="admin-form-group">
            <label htmlFor="campaign-scope">Kapsam</label>
            <select id="campaign-scope" className="admin-form-control" value={scope} onChange={(event) => resetTarget(event.target.value as Scope)}>
              <option value="all">Tüm Site</option>
              <option value="category">Kategori</option>
              <option value="vendor">Mağaza</option>
              <option value="product">Ürün</option>
            </select>
          </div>
          {scope === "category" && (
            <div className="admin-form-group">
              <label htmlFor="campaign-category">Kategori</label>
              <select id="campaign-category" className="admin-form-control" required value={scopeId} onChange={(event) => setScopeId(event.target.value)}>
                <option value="">Seçin</option>
                {categories.filter((category) => category.isActive).map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
              </select>
            </div>
          )}
          {scope === "vendor" && (
            <div className="admin-form-group">
              <label htmlFor="campaign-vendor">Mağaza</label>
              <select id="campaign-vendor" className="admin-form-control" required value={scopeId} onChange={(event) => setScopeId(event.target.value)}>
                <option value="">Seçin</option>
                {vendors.map((vendor) => <option key={vendor.id} value={vendor.id}>{vendor.storeName} ({vendor.vendorType === "business" ? "Kurumsal" : "Bireysel"})</option>)}
              </select>
            </div>
          )}
          {scope === "product" && (
            <div className="admin-form-group admin-product-target">
              <label htmlFor="campaign-product-search">Ürün</label>
              <div className="admin-inline-search">
                <input id="campaign-product-search" className="admin-form-control" value={productSearch} onChange={(event) => setProductSearch(event.target.value)} placeholder="Ürün adıyla ara" />
                <button type="button" className="admin-btn" onClick={searchProducts}>Ara</button>
              </div>
              {products.length > 0 && (
                <select className="admin-form-control" required value={scopeId} onChange={(event) => setScopeId(event.target.value)}>
                  <option value="">Ürün seçin</option>
                  {products.map((product) => <option key={product.id} value={product.id}>{product.name} — {product.vendorStoreName}</option>)}
                </select>
              )}
            </div>
          )}
          {type === "percent" && (
            <div className="admin-form-group">
              <label htmlFor="campaign-funded-by">İndirimi Karşılayan</label>
              <select id="campaign-funded-by" className="admin-form-control" value={fundedBy} onChange={(event) => { setFundedBy(event.target.value as "vendor" | "platform"); setFundedByChosen(true); }}>
                <option value="vendor">Satıcı (mağaza anlaşması - hakediş indirimli tutardan)</option>
                <option value="platform">Platform (satıcı hakedişi etkilenmez)</option>
              </select>
            </div>
          )}
          <div className="admin-form-group">
            <label htmlFor="campaign-minimum">Minimum Sepet (TL)</label>
            <input id="campaign-minimum" className="admin-form-control" type="number" min={0.01} step="0.01" value={minimum} onChange={(event) => setMinimum(event.target.value)} placeholder="Opsiyonel" />
          </div>
          <div className="admin-form-group">
            <label htmlFor="campaign-start">Başlangıç</label>
            <input id="campaign-start" className="admin-form-control" type="datetime-local" value={startsAt} onChange={(event) => setStartsAt(event.target.value)} />
          </div>
          <div className="admin-form-group">
            <label htmlFor="campaign-end">Bitiş</label>
            <input id="campaign-end" className="admin-form-control" type="datetime-local" value={endsAt} onChange={(event) => setEndsAt(event.target.value)} />
          </div>
        </div>
        {error && <p className="error-text admin-campaign-error" role="alert">{error}</p>}
        <div className="admin-card-body admin-campaign-actions">
          <button className="admin-btn admin-btn-primary" disabled={busy || (scope !== "all" && !scopeId)}>{busy ? "Kaydediliyor…" : editingId ? "Değişiklikleri Kaydet" : "Kampanya Oluştur"}</button>
          {editingId && <button type="button" className="admin-btn" onClick={cancelEdit}>Vazgeç</button>}
        </div>
      </form>

      <div className="admin-card">
        <div className="admin-card-header"><h2>Kampanyalar</h2></div>
        {campaigns === null ? <div className="admin-card-body">Yükleniyor…</div> : campaigns.length === 0 ? (
          <div className="admin-empty"><i className="fas fa-bullhorn" /><h3>Henüz kampanya yok</h3></div>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead><tr><th>Ad</th><th>Tür</th><th>Kapsam</th><th>Değer</th><th>Tarih</th><th>Durum</th><th>İşlem</th></tr></thead>
              <tbody>{campaigns.map((campaign) => {
                const status = campaignStatus(campaign);
                return (
                <tr key={campaign.id}>
                  <td><strong>{campaign.name}</strong></td>
                  <td>{TYPE_LABEL[campaign.type]}</td>
                  <td>{SCOPE_LABEL[campaign.scope]}{campaign.scopeId ? ` #${campaign.scopeId}` : ""}</td>
                  <td>{campaign.type === "percent" ? `%${Number(campaign.value)}` : "Ücretsiz"}</td>
                  <td>{campaign.endsAt ? new Date(campaign.endsAt).toLocaleDateString("tr-TR") : "Süresiz"}</td>
                  <td><span className={`admin-badge ${status.className}`}>{status.label}</span></td>
                  <td className="admin-row-actions">
                    <button className="admin-btn admin-btn-sm" onClick={() => startEdit(campaign)}>Düzenle</button>
                    <button className="admin-btn admin-btn-sm" onClick={() => toggle(campaign)}>{campaign.isActive ? "Pasifleştir" : "Aktifleştir"}</button>
                    <button className="admin-btn admin-btn-sm" onClick={() => remove(campaign)}>Sil</button>
                  </td>
                </tr>
                );
              })}</tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
