"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { fetchJson, mutateJson, uploadFile } from "@/lib/client-api";
import type { VendorCollection, VendorCollectionProduct, VendorProductPickerItem, VendorProfile } from "@/lib/types";
import { handleVendorApiError, slugify, slugifyDraft } from "@/app/satici/vendor-form-helpers";

export default function CollectionsManager() {
  const [collections, setCollections] = useState<VendorCollection[] | null>(null);
  // bkz. satıcı paneli denetimi I4: açılır liste hafif "picker" ucundan,
  // aranabilir (önceden tüm ürünler bütün alanlarıyla indiriliyordu).
  const [products, setProducts] = useState<VendorProductPickerItem[] | null>(null);
  const [productSearch, setProductSearch] = useState("");
  const [storeSlug, setStoreSlug] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [selected, setSelected] = useState<VendorCollection | null>(null);
  const [collectionProducts, setCollectionProducts] = useState<VendorCollectionProduct[]>([]);
  const [addProductId, setAddProductId] = useState<number | "">("");

  const [editing, setEditing] = useState<VendorCollection | null>(null);
  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editSortOrder, setEditSortOrder] = useState(0);
  const [editSeoTitle, setEditSeoTitle] = useState("");
  const [editSeoDescription, setEditSeoDescription] = useState("");
  const [uploadingImage, setUploadingImage] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const collectionRequestRef = useRef(0);

  async function load() {
    try {
      setCollections(await fetchJson<VendorCollection[]>("/vendor/collections"));
    } catch (caught) {
      setCollections([]);
      setError(handleVendorApiError(caught, "Koleksiyonlar yüklenemedi"));
    }
  }

  useEffect(() => {
    load();
    fetchJson<VendorProfile>("/vendor/auth/me").then((v) => setStoreSlug(v.storeSlug)).catch((caught) => {
      setError(handleVendorApiError(caught, "Mağaza bilgisi yüklenemedi"));
    });
  }, []);

  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ limit: "200" });
      if (productSearch.trim()) params.set("search", productSearch.trim());
      fetchJson<{ items: VendorProductPickerItem[] }>(`/vendor/products/picker?${params.toString()}`)
        .then((result) => { if (current) setProducts(result.items); })
        .catch((caught) => { if (current) setError(handleVendorApiError(caught, "Ürünler yüklenemedi")); });
    }, productSearch ? 300 : 0);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [productSearch]);

  function handleNameChange(value: string) {
    setName(value);
    if (!slugTouched) setSlug(slugify(value));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    // bkz. mağaza UI denetimi VU-14/VU-20: adres yazarken sondaki tire
    // korunur, gönderirken normalize edilir; alan adını söyleyen Türkçe
    // ön kontrol İngilizce Zod mesajlarının önüne geçer.
    const normalizedSlug = slugify(slug);
    setSlug(normalizedSlug);
    if (name.trim().length < 2) {
      setError("Koleksiyon adı en az 2 karakter olmalıdır.");
      return;
    }
    if (normalizedSlug.length < 2) {
      setError("Koleksiyon adresi en az 2 karakter olmalı; yalnızca küçük harf, rakam ve tire kullanın.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await mutateJson("/vendor/collections", "POST", { name: name.trim(), slug: normalizedSlug, description: description || undefined });
      setName("");
      setSlug("");
      setDescription("");
      setSlugTouched(false);
      await load();
    } catch (err) {
      setError(handleVendorApiError(err, "Oluşturulamadı"));
    } finally {
      setLoading(false);
    }
  }

  async function toggleActive(c: VendorCollection) {
    setError(null);
    try {
      await mutateJson(`/vendor/collections/${c.id}`, "PATCH", { isActive: !c.isActive });
      await load();
    } catch (caught) {
      setError(handleVendorApiError(caught, "Durum güncellenemedi"));
    }
  }

  async function handleDelete(id: number) {
    if (!confirm("Bu koleksiyon silinsin mi?")) return;
    setError(null);
    try {
      await mutateJson(`/vendor/collections/${id}`, "DELETE");
      if (selected?.id === id) setSelected(null);
      if (editing?.id === id) setEditing(null);
      await load();
    } catch (caught) {
      setError(handleVendorApiError(caught, "Koleksiyon silinemedi"));
    }
  }

  async function openCollection(c: VendorCollection) {
    setSelected(c);
    setCollectionProducts([]);
    setError(null);
    const requestId = ++collectionRequestRef.current;
    try {
      const rows = await fetchJson<VendorCollectionProduct[]>(`/vendor/collections/${c.id}/products`);
      if (collectionRequestRef.current === requestId) setCollectionProducts(rows);
    } catch (caught) {
      if (collectionRequestRef.current === requestId) {
        setError(handleVendorApiError(caught, "Koleksiyon ürünleri yüklenemedi"));
      }
    }
  }

  function startEdit(c: VendorCollection) {
    setEditing(c);
    setEditName(c.name);
    setEditDescription(c.description ?? "");
    setEditSortOrder(c.sortOrder);
    setEditSeoTitle(c.seoTitle ?? "");
    setEditSeoDescription(c.seoDescription ?? "");
  }

  async function saveEdit() {
    if (!editing) return;
    if (editName.trim().length < 2) {
      setError("Koleksiyon adı en az 2 karakter olmalıdır.");
      return;
    }
    setError(null);
    try {
      await mutateJson(`/vendor/collections/${editing.id}`, "PATCH", {
        name: editName,
        description: editDescription || null,
        sortOrder: editSortOrder,
        seoTitle: editSeoTitle || null,
        seoDescription: editSeoDescription || null,
      });
      setEditing(null);
      await load();
    } catch (caught) {
      setError(handleVendorApiError(caught, "Koleksiyon güncellenemedi"));
    }
  }

  async function handleImageUpload() {
    if (!editing) return;
    const file = imageInputRef.current?.files?.[0];
    if (!file) return;
    setUploadingImage(true);
    try {
      const updated = await uploadFile<VendorCollection>(`/vendor/collections/${editing.id}/image`, file);
      setEditing(updated);
      if (imageInputRef.current) imageInputRef.current.value = "";
      await load();
    } catch (err) {
      setError(handleVendorApiError(err, "Görsel yüklenemedi"));
    } finally {
      setUploadingImage(false);
    }
  }

  async function addProduct() {
    if (!selected || !addProductId) return;
    setError(null);
    try {
      await mutateJson(`/vendor/collections/${selected.id}/products`, "POST", { productId: addProductId });
      setCollectionProducts(await fetchJson<VendorCollectionProduct[]>(`/vendor/collections/${selected.id}/products`));
      setAddProductId("");
    } catch (caught) {
      setError(handleVendorApiError(caught, "Ürün eklenemedi"));
    }
  }

  async function removeProduct(productId: number) {
    if (!selected) return;
    setError(null);
    try {
      await mutateJson(`/vendor/collections/${selected.id}/products/${productId}`, "DELETE");
      setCollectionProducts(await fetchJson<VendorCollectionProduct[]>(`/vendor/collections/${selected.id}/products`));
    } catch (caught) {
      setError(handleVendorApiError(caught, "Ürün kaldırılamadı"));
    }
  }

  async function moveProduct(productId: number, direction: "up" | "down") {
    if (!selected) return;
    setError(null);
    try {
      setCollectionProducts(
        await mutateJson<VendorCollectionProduct[]>(`/vendor/collections/${selected.id}/products/${productId}/move`, "POST", { direction }),
      );
    } catch (caught) {
      setError(handleVendorApiError(caught, "Ürün sırası güncellenemedi"));
    }
  }

  return (
    <div>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="ch">
          <h3>Yeni Koleksiyon</h3>
        </div>
        <form className="fc" style={{ padding: "20px" }} onSubmit={handleSubmit}>
          {/* Ad + Adres yan yana (row2), Açıklama tam genişlik altta - eski
              row3+flex-end düzeninde textarea tek-satır inputları aşağı itip
              "Açıklama havada" görünümüne yol açıyordu (UI bug fix). */}
          <div className="row2">
            <div className="fg">
              <label>Ad</label>
              <input className="fi" required value={name} onChange={(e) => handleNameChange(e.target.value)} />
            </div>
            <div className="fg">
              <label>Adres (/{slug || "koleksiyon-adi"})</label>
              <input
                className="fi"
                required
                value={slug}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlug(slugifyDraft(e.target.value));
                }}
                onBlur={() => setSlug((current) => slugify(current))}
              />
            </div>
          </div>
          <div className="fg">
            <label>Açıklama</label>
            <textarea className="fi" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Kısa açıklama (isteğe bağlı)" />
          </div>
          {error && <p style={{ color: "var(--er)", fontSize: "0.85rem" }}>{error}</p>}
          <button className="btn btn-pr" type="submit" disabled={loading} style={{ alignSelf: "flex-start" }}>
            {loading ? "Kaydediliyor..." : "Oluştur"}
          </button>
        </form>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="ch">
          <h3>Koleksiyonlarım</h3>
        </div>
        {collections === null ? (
          <div className="card-body">Yükleniyor...</div>
        ) : collections.length === 0 ? (
          <div className="empty">
            <i className="fas fa-layer-group" />
            <p>Henüz koleksiyon oluşturmadınız.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="panel-records">
              <thead>
                <tr>
                  <th></th>
                  <th>Ad</th>
                  <th>Durum</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {collections.map((c) => (
                  <tr key={c.id}>
                    <td>
                      {c.coverImage ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={c.coverImage} alt="" style={{ width: 40, height: 40, objectFit: "cover", borderRadius: 8 }} />
                      ) : (
                        <div style={{ width: 40, height: 40, borderRadius: 8, background: "var(--s2)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                          <i className="fas fa-image" style={{ color: "var(--tx3)", fontSize: 12 }} />
                        </div>
                      )}
                    </td>
                    <td data-label="Ad">
                      <a href="#" onClick={(e) => { e.preventDefault(); openCollection(c); }}>
                        {c.name}
                      </a>
                    </td>
                    <td data-label="Durum">
                      <span className={`st ${c.isActive ? "st-success" : "st-muted"}`} style={{ cursor: "pointer" }} onClick={() => toggleActive(c)}>
                        {c.isActive ? "Aktif" : "Pasif"}
                      </span>
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
                        <button className="btn btn-pr btn-sm" onClick={() => openCollection(c)} title="Koleksiyona ürün ekle / çıkar">
                          <i className="fas fa-box-open" /> Ürünler
                        </button>
                        {storeSlug && (
                          <a
                            href={`/${storeSlug}/koleksiyon/${c.slug}`}
                            target="_blank"
                            rel="noreferrer"
                            className="btn btn-sec btn-sm"
                            title="Koleksiyon sayfasını canlı görüntüle"
                          >
                            <i className="fas fa-eye" />
                          </a>
                        )}
                        <button className="btn btn-sec btn-sm" onClick={() => startEdit(c)}>
                          Düzenle
                        </button>
                        <button className="btn btn-danger btn-sm" onClick={() => handleDelete(c.id)}>
                          Sil
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {editing && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="ch">
            <h3>&quot;{editing.name}&quot; Düzenle</h3>
          </div>
          <div className="card-body fc">
            <div className="fg">
              <label>Kapak Görseli</label>
              {editing.coverImage && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={editing.coverImage} alt="" style={{ width: "100%", maxWidth: 260, height: 120, objectFit: "cover", borderRadius: 10, marginBottom: 8 }} />
              )}
              <div className="file-drop">
                <input ref={imageInputRef} type="file" accept="image/*" disabled={uploadingImage} onChange={handleImageUpload} />
                <i className="fas fa-image" />
                <p>{uploadingImage ? "Yükleniyor..." : "Kapak görseli seç"}</p>
              </div>
            </div>
            <div className="row2">
              <div className="fg">
                <label>Ad</label>
                <input className="fi" value={editName} onChange={(e) => setEditName(e.target.value)} />
              </div>
              <div className="fg">
                <label>Sıra</label>
                <input className="fi" type="number" value={editSortOrder} onChange={(e) => setEditSortOrder(Number(e.target.value))} />
              </div>
            </div>
            <div className="fg">
              <label>Açıklama</label>
              <textarea className="fi" rows={3} value={editDescription} onChange={(e) => setEditDescription(e.target.value)} />
            </div>
            <div style={{ borderTop: "1px solid var(--br)", paddingTop: 12 }}>
              <p style={{ fontSize: 12, fontWeight: 700, color: "var(--pr)", marginBottom: 10 }}>
                <i className="fas fa-search" /> SEO Ayarları
              </p>
              <div className="fc">
                <div className="fg">
                  <label>SEO Başlığı</label>
                  <input className="fi" value={editSeoTitle} onChange={(e) => setEditSeoTitle(e.target.value)} />
                </div>
                <div className="fg">
                  <label>Meta Açıklama</label>
                  <textarea className="fi" value={editSeoDescription} onChange={(e) => setEditSeoDescription(e.target.value)} />
                </div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn btn-pr" onClick={saveEdit}>
                Kaydet
              </button>
              <button className="btn btn-sec" onClick={() => setEditing(null)}>
                Vazgeç
              </button>
            </div>
          </div>
        </div>
      )}

      {selected && (
        <div className="card">
          <div className="ch">
            <h3>&quot;{selected.name}&quot; Ürünleri</h3>
          </div>
          <div className="card-body">
            {products !== null && products.length === 0 && !productSearch.trim() ? (
              <div className="alert alert-wa" style={{ marginBottom: 16 }}>
                <i className="fas fa-circle-info" /> Koleksiyona ürün ekleyebilmek için önce{" "}
                <Link href="/satici/panel/urunler/yeni" style={{ color: "var(--pr)", fontWeight: 600 }}>
                  ürün eklemelisiniz
                </Link>
                .
              </div>
            ) : (
              <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
                <input className="fi" type="search" value={productSearch} maxLength={100} placeholder="Ürün ara" aria-label="Eklenecek ürünü ara"
                  onChange={(e) => setProductSearch(e.target.value)} style={{ flex: "1 1 160px" }} />
                <select className="fi" value={addProductId} onChange={(e) => setAddProductId(e.target.value ? Number(e.target.value) : "")} style={{ flex: "2 1 220px" }}>
                  <option value="">{products === null ? "Yükleniyor…" : "Ürün seç..."}</option>
                  {(products ?? []).filter((p) => !collectionProducts.some((item) => item.productId === p.id)).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <button className="btn btn-pr btn-sm" onClick={addProduct}>
                  Ekle
                </button>
              </div>
            )}
            {collectionProducts.length === 0 ? (
              <p style={{ fontSize: "0.85rem", color: "var(--tx3)" }}>Bu koleksiyonda henüz ürün yok.</p>
            ) : (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
                {collectionProducts.map((p, i) => (
                  <div key={p.id} style={{ width: 140 }}>
                    {p.imageUrl && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={p.imageUrl} alt="" width={140} height={140} style={{ objectFit: "cover", borderRadius: 8 }} />
                    )}
                    <div style={{ fontSize: 12, marginTop: 4 }}>{p.name}</div>
                    <div style={{ display: "flex", gap: 4, marginTop: 4 }}>
                      <button
                        className="btn btn-sec btn-sm"
                        style={{ flex: 1 }}
                        disabled={i === 0}
                        title="Yukarı taşı"
                        onClick={() => moveProduct(p.productId, "up")}
                      >
                        <i className="fas fa-arrow-up" />
                      </button>
                      <button
                        className="btn btn-sec btn-sm"
                        style={{ flex: 1 }}
                        disabled={i === collectionProducts.length - 1}
                        title="Aşağı taşı"
                        onClick={() => moveProduct(p.productId, "down")}
                      >
                        <i className="fas fa-arrow-down" />
                      </button>
                    </div>
                    <button className="btn btn-danger btn-sm" style={{ width: "100%", marginTop: 4 }} onClick={() => removeProduct(p.productId)}>
                      Kaldır
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
