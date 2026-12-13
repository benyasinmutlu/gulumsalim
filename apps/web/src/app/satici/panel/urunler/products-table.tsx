"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ClientApiError, fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorProduct } from "@/lib/types";
import { useIsIndividualVendor } from "../vendor-type-context";

const STATUS_LABEL: Record<VendorProduct["status"], string> = {
  draft: "Taslak",
  pending: "Onay Bekliyor",
  active: "Aktif",
  inactive: "Pasif",
  rejected: "Reddedildi",
};

const STATUS_CLASS: Record<VendorProduct["status"], string> = {
  draft: "muted",
  pending: "warn",
  active: "success",
  inactive: "warn",
  rejected: "danger",
};

export default function ProductsTable({ initialStatus, initialLowStock }: { initialStatus: string; initialLowStock: boolean }) {
  const router = useRouter();
  const duplicates = useRef(new Map<number, string>());
  const copying = useRef(false);
  const [status, setFilterStatus] = useState(initialStatus);
  const [lowStock, setLowStock] = useState(initialLowStock);
  const [search, setSearch] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const [products, setProducts] = useState<VendorProduct[] | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  // bkz. olay: 2026-08-02 "ürün sil diyorum silmiyor" - setStatus/
  // removeProduct hataları hiç yakalamıyordu, istek 500/409 dönünce buton
  // sessizce "meşgul" durumdan çıkıyor ama kullanıcıya hiçbir şey
  // gösterilmiyordu (ürün de listede kalmaya devam ediyordu). Artık her
  // ikisi de hata mesajını yakalayıp gösteriyor.
  const [error, setError] = useState<string | null>(null);
  // bkz. kullanıcı isteği: "bireysel satıcının paneli ... çok daha
  // kullanışlı olmalı arayüzü basit olmalı dolap gibi" - yoğun, yatay
  // kaydırmalı tablo yerine görsel öncelikli kart ızgarası.
  const isIndividual = useIsIndividualVendor();

  async function load() {
    const data = await fetchJson<VendorProduct[]>("/vendor/products");
    setProducts(data);
  }

  useEffect(() => {
    void load().catch(() => setLoadFailed(true));
  }, []);

  async function setStatus(product: VendorProduct, status: string) {
    setBusyId(product.id);
    setError(null);
    try {
      await mutateJson(`/vendor/products/${product.id}`, "PATCH", { status });
      await load();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Durum güncellenemedi, tekrar deneyin.");
    } finally {
      setBusyId(null);
    }
  }

  async function duplicateProduct(product: VendorProduct) {
    if (copying.current || !confirm("Ürün bilgileri ve varyant fiyatları bir taslağa kopyalansın mı? Fotoğraflar aktarılmaz ve stok sıfırdan başlar.")) return;
    const requestId = duplicates.current.get(product.id) ?? crypto.randomUUID();
    duplicates.current.set(product.id, requestId);
    copying.current = true;
    setBusyId(product.id);
    setError(null);
    try {
      const draft = await mutateJson<{ id: number }>(`/vendor/products/${product.id}/duplicate`, "POST", { requestId });
      router.push(`/satici/panel/urunler/${draft.id}`);
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Taslak kopyalanamadı.");
    } finally {
      copying.current = false;
      setBusyId(null);
    }
  }

  async function removeProduct(product: VendorProduct) {
    if (!confirm(`"${product.name}" silinsin mi?`)) return;
    setBusyId(product.id);
    setError(null);
    try {
      await mutateJson(`/vendor/products/${product.id}`, "DELETE");
      await load();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Ürün silinemedi, tekrar deneyin.");
    } finally {
      setBusyId(null);
    }
  }

  // bkz. olay: 2026-08-02 "bireysel satıcıların ürünleri yayınlanması için
  // onaylanması gerekiyor adminden" - bireysel satıcı taslak/reddedilmiş bir
  // ürünü artık doğrudan "aktif" yapamıyor (API 403 döner), bunun yerine
  // admin onayına gönderiyor ("pending"). Onay bekleyen bir ürün için hiç
  // aksiyon yok - sadece admin karar verebilir. "inactive"ten "active"e
  // dönmek istisna (bkz. vendor-products.routes.ts PATCH yorumu) - satıcı
  // kendi durdurduğu, zaten bir kez onaylanmış bir ürünü tekrar onaysız
  // açabilir.
  function getStatusAction(p: VendorProduct): { label: string; icon: string; onClick: () => void } | null {
    if (p.status === "pending") return null;
    // bkz. listeleme denetimi PL-6: admin reddettiyse ya da "Pasife Al" ile
    // kaldırdıysa kurumsal satıcı da "Aktif Et" yerine yeniden incelemeye
    // gönderir (API "Aktif Et"i 403 admin_takedown ile reddeder ve mesajı
    // bu butona yönlendirir - önceden kurumsal panelde böyle bir buton yoktu).
    if (p.status === "rejected" || (p.status === "inactive" && p.underAdminTakedown)) {
      return { label: "Onaya Gönder", icon: "fa-paper-plane", onClick: () => setStatus(p, "pending") };
    }
    if (p.status === "draft") {
      return isIndividual
        ? { label: "Onaya Gönder", icon: "fa-paper-plane", onClick: () => setStatus(p, "pending") }
        : { label: "Aktif Et", icon: "fa-eye", onClick: () => setStatus(p, "active") };
    }
    return p.status === "active"
      ? { label: "Pasife Al", icon: "fa-eye-slash", onClick: () => setStatus(p, "inactive") }
      : { label: "Aktif Et", icon: "fa-eye", onClick: () => setStatus(p, "active") };
  }

  const query = search.trim().toLocaleLowerCase("tr-TR");
  const visibleProducts = products?.filter((product) =>
    (!status || product.status === status) &&
    (!lowStock || (product.status === "active" && product.totalStock <= 5)) &&
    (!query || product.name.toLocaleLowerCase("tr-TR").includes(query))
  );

  return (
    <div className="card">
      <div className="ch">
        <h3>Ürünlerim</h3>
        <Link href="/satici/panel/urunler/yeni" className="btn btn-pr btn-sm">
          <i className="fas fa-plus" /> Yeni Ürün Ekle
        </Link>
      </div>
      {error && (
        <div className="alert alert-er" style={{ margin: "0 1rem" }}>
          <i className="fas fa-circle-exclamation" /> {error}
        </div>
      )}

      <div className="vendor-list-filters">
        <label>Ürün ara<input className="fi" type="search" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
        <label>Durum<select className="fi" value={status} onChange={(e) => setFilterStatus(e.target.value)}>
          <option value="">Tümü</option>
          {Object.entries(STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        {!isIndividual && <label className="vendor-stock-filter"><input type="checkbox" checked={lowStock} onChange={(e) => setLowStock(e.target.checked)} /> Azalan stok</label>}
      </div>
      {loadFailed ? (
        <div className="card-body">
          <p role="alert">Ürünler yüklenemedi.</p>
          <button type="button" className="btn btn-sec" onClick={() => {
            setLoadFailed(false);
            void load().catch(() => setLoadFailed(true));
          }}>Tekrar dene</button>
        </div>
      ) : !visibleProducts ? (
        <div className="card-body" role="status">Yükleniyor...</div>
      ) : visibleProducts.length === 0 ? (
        <div className="empty">
          <i className="fas fa-tshirt" />
          <p>{products?.length ? "Bu filtreye uyan ürün yok." : "Henüz ürün eklemediniz."}</p>
        </div>
      ) : isIndividual ? (
        <div className="vendor-product-grid">
          {visibleProducts.map((p) => {
            const action = getStatusAction(p);
            return (
              <div key={p.id} className="vpc">
                <Link href={`/satici/panel/urunler/${p.id}`} className="vpc-img">
                  {p.primaryImageUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={p.primaryImageUrl} alt={p.name} />
                  ) : (
                    <i className="fas fa-image" />
                  )}
                  <span className={`st st-${STATUS_CLASS[p.status]} vpc-status`}>{STATUS_LABEL[p.status]}</span>
                </Link>
                <div className="vpc-body">
                  <Link href={`/satici/panel/urunler/${p.id}`} className="vpc-name">
                    {p.name}
                  </Link>
                  <div className="vpc-price">{Number(p.basePrice).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</div>
                  {p.totalStock === 0 && <div className="vpc-stock st st-danger">Tükendi</div>}
                  <div className="vpc-actions">
                    <Link href={`/satici/panel/urunler/${p.id}`} className="btn btn-sec btn-sm">
                      Düzenle
                    </Link>
                    {action && (
                      <button className="btn-icon" disabled={busyId === p.id} onClick={action.onClick} title={action.label}>
                        <i className={`fas ${action.icon}`} />
                      </button>
                    )}
                    <button className="btn-icon danger" disabled={busyId === p.id} onClick={() => removeProduct(p)} title="Sil">
                      <i className="fas fa-trash" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="panel-records">
            <thead>
              <tr>
                <th></th>
                <th>Ürün</th>
                <th>Fiyat</th>
                <th>Stok</th>
                <th>Durum</th>
                <th>İlgi</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {visibleProducts.map((p) => {
                const action = getStatusAction(p);
                return (
                  <tr key={p.id}>
                    <td>
                      <Link href={`/satici/panel/urunler/${p.id}`}>
                        {p.primaryImageUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={p.primaryImageUrl}
                            alt={p.name}
                            style={{ width: 44, height: 44, objectFit: "contain", borderRadius: 6, display: "block" }}
                          />
                        ) : (
                          <div
                            style={{
                              width: 44,
                              height: 44,
                              borderRadius: 6,
                              background: "var(--bg2, #f3f3f3)",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              color: "var(--tx3)",
                            }}
                          >
                            <i className="fas fa-image" />
                          </div>
                        )}
                      </Link>
                    </td>
                    <td data-label="Ürün">
                      <Link href={`/satici/panel/urunler/${p.id}`}>{p.name}</Link>
                    </td>
                    <td data-label="Fiyat">{Number(p.basePrice).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</td>
                    <td data-label="Stok">
                      {p.totalStock === 0 ? (
                        <span className="st st-danger">Tükendi</span>
                      ) : p.totalStock <= 5 ? (
                        <span className="st st-warn">{p.totalStock} adet</span>
                      ) : (
                        <span>{p.totalStock} adet</span>
                      )}
                    </td>
                    <td data-label="Durum">
                      <span className={`st st-${STATUS_CLASS[p.status]}`}>{STATUS_LABEL[p.status]}</span>
                    </td>
                    <td data-label="İlgi">
                      {/* bkz. kullanıcı isteği: "ürünlerine kaç kişi baktı ...
                          favorideyse de göster ... sepetteyse göster" */}
                      <div style={{ display: "flex", gap: 10, fontSize: 12, color: "var(--tx3)" }}>
                        <span title="Görüntülenme"><i className="fas fa-eye" /> {p.viewCount}</span>
                        <span title="Favori"><i className="fas fa-heart" /> {p.favoriteCount}</span>
                        <span title="Sepette"><i className="fas fa-cart-shopping" /> {p.cartCount}</span>
                      </div>
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", justifyContent: "flex-end" }}>
                        <Link href={`/satici/panel/urunler/${p.id}`} className="btn btn-sec btn-sm">
                          Düzenle
                        </Link>
                        <button type="button" className="btn btn-sec btn-sm" disabled={busyId !== null} onClick={() => void duplicateProduct(p)}>
                          Taslak olarak çoğalt
                        </button>
                        {action && (
                          <button className="btn btn-sec btn-sm" disabled={busyId === p.id} onClick={action.onClick}>
                            {action.label}
                          </button>
                        )}
                        <button className="btn btn-danger btn-sm" disabled={busyId === p.id} onClick={() => removeProduct(p)}>
                          Sil
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
