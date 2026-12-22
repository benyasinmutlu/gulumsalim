"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ClientApiError, fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorBulkStatusResult, VendorProduct, VendorProductPage } from "@/lib/types";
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

// bkz. satıcı paneli denetimi I4: liste artık sunucu tarafında sayfalı,
// aranır ve süzülür (önceden her açılışta tüm ürünler alt sorgularıyla
// indiriliyor, süzme tarayıcıda yapılıyordu).
const PAGE_SIZE = 25;

type BulkReport = { kind: "ok" | "partial"; text: string; failures: { id: number; name?: string; message?: string }[] };

export default function ProductsTable({
  initialStatus,
  initialLowStock,
  initialSearch = "",
}: {
  initialStatus: string;
  initialLowStock: boolean;
  initialSearch?: string;
}) {
  const router = useRouter();
  const duplicates = useRef(new Map<number, string>());
  const copying = useRef(false);
  const [status, setFilterStatus] = useState(initialStatus);
  const [lowStock, setLowStock] = useState(initialLowStock);
  const [search, setSearch] = useState(initialSearch);
  const [query, setQuery] = useState(initialSearch.trim());
  const [page, setPage] = useState(1);
  // Ürün değişikliğinden sonra aynı sayfayı yeniden yüklemek için.
  const [reloadKey, setReloadKey] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [data, setData] = useState<VendorProductPage | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  // bkz. olay: 2026-08-02 "ürün sil diyorum silmiyor" - setStatus/
  // removeProduct hataları hiç yakalamıyordu, istek 500/409 dönünce buton
  // sessizce "meşgul" durumdan çıkıyor ama kullanıcıya hiçbir şey
  // gösterilmiyordu (ürün de listede kalmaya devam ediyordu). Artık her
  // ikisi de hata mesajını yakalayıp gösteriyor.
  const [error, setError] = useState<string | null>(null);
  // bkz. satıcı paneli denetimi I3: çoklu seçim + toplu yayına alma/durdurma.
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkReport, setBulkReport] = useState<BulkReport | null>(null);
  // bkz. kullanıcı isteği: "bireysel satıcının paneli ... çok daha
  // kullanışlı olmalı arayüzü basit olmalı dolap gibi" - yoğun, yatay
  // kaydırmalı tablo yerine görsel öncelikli kart ızgarası.
  const isIndividual = useIsIndividualVendor();

  // Arama kutusu yazarken her tuşta istek atmasın; terim değişince ilk
  // sayfaya dönülür ve seçim temizlenir.
  const queryRef = useRef(initialSearch.trim());
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = search.trim();
      if (next === queryRef.current) return;
      queryRef.current = next;
      setQuery(next);
      setPage(1);
      setSelected(new Set());
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let current = true;
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), sort: "newest" });
    if (status) params.set("status", status);
    if (lowStock) params.set("stock", "low");
    if (query) params.set("search", query);
    fetchJson<VendorProductPage>(`/vendor/products?${params.toString()}`)
      .then((next) => {
        if (!current) return;
        setData(next);
        setLoadFailed(false);
        // Son sayfadaki son ürün silindiyse bir önceki sayfaya dön.
        if (next.items.length === 0 && next.total > 0 && page > 1) setPage(Math.max(1, Math.ceil(next.total / PAGE_SIZE)));
      })
      .catch(() => {
        if (current) setLoadFailed(true);
      });
    return () => {
      current = false;
    };
  }, [page, status, lowStock, query, reloadKey]);

  function reload() {
    setReloadKey((key) => key + 1);
  }

  function changeStatusFilter(value: string) {
    setFilterStatus(value);
    setPage(1);
    setSelected(new Set());
  }

  function changeLowStock(value: boolean) {
    setLowStock(value);
    setPage(1);
    setSelected(new Set());
  }

  async function setStatus(product: VendorProduct, nextStatus: string) {
    setBusyId(product.id);
    setError(null);
    try {
      await mutateJson(`/vendor/products/${product.id}`, "PATCH", { status: nextStatus });
      reload();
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
      setSelected((current) => {
        const next = new Set(current);
        next.delete(product.id);
        return next;
      });
      reload();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Ürün silinemedi, tekrar deneyin.");
    } finally {
      setBusyId(null);
    }
  }

  async function bulkSetStatus(nextStatus: "active" | "inactive") {
    const productIds = [...selected];
    if (productIds.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    setError(null);
    setBulkReport(null);
    try {
      const result = await mutateJson<VendorBulkStatusResult>("/vendor/products/bulk-status", "POST", { productIds, status: nextStatus });
      const verb = nextStatus === "active" ? "yayına alındı" : "durduruldu";
      const failures = result.results.filter((row) => !row.ok);
      setBulkReport({
        kind: failures.length === 0 ? "ok" : "partial",
        text: failures.length === 0
          ? `${result.updated} ürün ${verb}.`
          : `${result.updated} ürün ${verb}, ${failures.length} ürün için işlem yapılamadı:`,
        failures,
      });
      // Başarısız olanlar seçili kalır (eksikleri giderilip tekrar denenebilsin).
      setSelected(new Set(failures.map((row) => row.id)));
      reload();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Toplu işlem yapılamadı, tekrar deneyin.");
    } finally {
      setBulkBusy(false);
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

  const visibleProducts = data?.items;
  const totalPages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;
  const allOnPageSelected = Boolean(visibleProducts?.length) && (visibleProducts ?? []).every((product) => selected.has(product.id));

  function toggleOne(id: number) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function togglePage() {
    setSelected((current) => {
      const next = new Set(current);
      for (const product of visibleProducts ?? []) {
        if (allOnPageSelected) next.delete(product.id);
        else next.add(product.id);
      }
      return next;
    });
  }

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
        <label>Ürün ara<input className="fi" type="search" value={search} maxLength={100} placeholder="Ad, marka, model kodu" onChange={(e) => setSearch(e.target.value)} /></label>
        <label>Durum<select className="fi" value={status} onChange={(e) => changeStatusFilter(e.target.value)}>
          <option value="">Tümü{data ? ` (${data.counts.all})` : ""}</option>
          {Object.entries(STATUS_LABEL).map(([value, label]) => (
            <option key={value} value={value}>{label}{data ? ` (${data.counts[value as VendorProduct["status"]] ?? 0})` : ""}</option>
          ))}
        </select></label>
        {!isIndividual && <label className="vendor-stock-filter"><input type="checkbox" checked={lowStock} onChange={(e) => changeLowStock(e.target.checked)} /> Azalan stok</label>}
      </div>

      {!isIndividual && status === "draft" && (data?.total ?? 0) > 0 && (
        <p className="photo-help" style={{ margin: "0 1rem 0.75rem" }}>
          Taslak ürünler sitede görünmez. Fotoğrafı ve stoğu olan taslakları seçip <strong>Seçilenleri yayına al</strong> ile tek seferde yayına alabilirsiniz;
          eksiği olan ürünler gerekçesiyle listelenir.
        </p>
      )}

      {!isIndividual && selected.size > 0 && (
        <div className="vendor-work-actions" role="region" aria-label="Toplu işlemler" style={{ margin: "0 1rem 0.75rem", alignItems: "center" }}>
          <strong>{selected.size} ürün seçildi</strong>
          <button type="button" className="btn btn-pr btn-sm" disabled={bulkBusy} onClick={() => void bulkSetStatus("active")}>
            <i className="fas fa-eye" /> Seçilenleri yayına al
          </button>
          <button type="button" className="btn btn-sec btn-sm" disabled={bulkBusy} onClick={() => void bulkSetStatus("inactive")}>
            <i className="fas fa-eye-slash" /> Seçilenleri durdur
          </button>
          <button type="button" className="btn btn-sec btn-sm" disabled={bulkBusy} onClick={() => setSelected(new Set())}>
            Seçimi temizle
          </button>
          {bulkBusy && <span role="status">İşleniyor…</span>}
        </div>
      )}

      {bulkReport && (
        <div className={`alert ${bulkReport.kind === "ok" ? "alert-ok" : "alert-wa"}`} role="status" style={{ margin: "0 1rem 0.75rem", display: "block" }}>
          <p style={{ margin: 0 }}>{bulkReport.text}</p>
          {bulkReport.failures.length > 0 && (
            <ul style={{ margin: "0.4rem 0 0", paddingInlineStart: 18 }}>
              {bulkReport.failures.map((row) => (
                <li key={row.id}>
                  <Link href={`/satici/panel/urunler/${row.id}`}>{row.name ?? `#${row.id}`}</Link>: {row.message ?? "İşlem yapılamadı"}
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="btn btn-sec btn-sm" style={{ marginTop: 6 }} onClick={() => setBulkReport(null)}>Kapat</button>
        </div>
      )}

      {loadFailed ? (
        <div className="card-body">
          <p role="alert">Ürünler yüklenemedi.</p>
          <button type="button" className="btn btn-sec" onClick={() => {
            setLoadFailed(false);
            reload();
          }}>Tekrar dene</button>
        </div>
      ) : !visibleProducts ? (
        <div className="card-body" role="status">Yükleniyor...</div>
      ) : visibleProducts.length === 0 ? (
        <div className="empty">
          <i className="fas fa-tshirt" />
          <p>{data?.counts.all ? "Bu filtreye uyan ürün yok." : "Henüz ürün eklemediniz."}</p>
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
                <th>
                  <input type="checkbox" aria-label="Bu sayfadaki tüm ürünleri seç" checked={allOnPageSelected} onChange={togglePage} />
                </th>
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
                      <input type="checkbox" aria-label={`${p.name} ürününü seç`} checked={selected.has(p.id)} onChange={() => toggleOne(p.id)} />
                    </td>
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
                            title="Fotoğraf yok - yayına almak için en az bir fotoğraf ekleyin"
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

      {data && data.total > PAGE_SIZE && (
        <nav className="vendor-work-actions" aria-label="Sayfalar" style={{ justifyContent: "space-between", alignItems: "center", margin: "0.75rem 1rem 1rem" }}>
          <button type="button" className="btn btn-sec btn-sm" disabled={page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>
            ← Önceki
          </button>
          <span>Sayfa {page} / {totalPages} · {data.total} ürün</span>
          <button type="button" className="btn btn-sec btn-sm" disabled={page >= totalPages} onClick={() => setPage((current) => Math.min(totalPages, current + 1))}>
            Sonraki →
          </button>
        </nav>
      )}
    </div>
  );
}
