"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Category, PublicVendorListItem } from "@/lib/types";
import { PRODUCT_CONDITIONS } from "@/lib/product-condition";

interface FiltersInitial {
  category?: string;
  search?: string;
  saleOnly?: string;
  secondHand?: string;
  size?: string;
  fitToMe?: string;
  color?: string;
  brand?: string;
  vendor?: string;
  minPrice?: string;
  maxPrice?: string;
  minDiscountPercent?: string;
  sort?: string;
  condition?: string;
  freeShipping?: string;
  vendorType?: string;
}

const SIZES = ["XS", "S", "M", "L", "XL", "XXL"];

// bkz. denetim raporu madde 12: "En çok satan / En çok beğenilen / En
// yüksek indirim" - backend'de zaten hazırdı (bkz. catalog.search.ts
// SORT_MAP), sadece bu listeye hiç eklenmemişti.
const SORT_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Önerilen" },
  { value: "newest", label: "En Yeniler" },
  { value: "price-asc", label: "Fiyat: Düşükten Yükseğe" },
  { value: "price-desc", label: "Fiyat: Yüksekten Düşüğe" },
  { value: "best_selling", label: "En Çok Satan" },
  { value: "most_favorited", label: "En Çok Beğenilen" },
  { value: "highest_discount", label: "En Yüksek İndirim" },
];

export default function ProductToolbar({
  categories,
  vendors,
  brands = [],
  colors = [],
  initial,
  basePath = "/urunler",
  lockedCategorySlug,
  resultCount,
  children,
}: {
  categories: Category[];
  vendors: PublicVendorListItem[];
  // bkz. denetim raporu madde 11: "Marka" filtresi ve "Renk" filtresinin
  // dropdown'a çevrilmesi - sabit değil, mevcut sonuçlara göre gerçek
  // facet listesi (bkz. product-listing.tsx getFacets).
  brands?: string[];
  colors?: string[];
  initial: FiltersInitial;
  // /aksesuar gibi temiz bir kategori URL'inden render edilirken bu path
  // filtre/sıralama değiştiğinde kalınacak adres olur (category query
  // parametresi eklenmez, zaten yoldan belli) - normal /urunler'de
  // varsayılan olarak kendisi kullanılır.
  basePath?: string;
  // Set edilmişse kategori zaten URL yolundan belli demektir (ör.
  // /aksesuar) - "Tüm Kategoriler" /urunler'e, diğer kategori çipleri
  // kendi temiz yoluna (/bluzlar gibi) gider.
  lockedCategorySlug?: string;
  resultCount: number;
  children: ReactNode;
}) {
  const router = useRouter();
  const saleScope = initial.saleOnly === "true";
  const [size, setSize] = useState(initial.size ?? "");
  const [color, setColor] = useState(initial.color ?? "");
  const [brand, setBrand] = useState(initial.brand ?? "");
  const [vendor, setVendor] = useState(initial.vendor ?? "");
  const [minPrice, setMinPrice] = useState(initial.minPrice ?? "");
  const [maxPrice, setMaxPrice] = useState(initial.maxPrice ?? "");
  const [fitToMe, setFitToMe] = useState(initial.fitToMe === "true");
  const [saleOnly, setSaleOnly] = useState(initial.saleOnly === "true");
  const [secondHand, setSecondHand] = useState(initial.secondHand === "true");
  const [freeShipping, setFreeShipping] = useState(initial.freeShipping === "true");
  const [condition, setCondition] = useState(initial.condition ?? "");
  const [vendorType, setVendorType] = useState(initial.vendorType ?? "");
  const [panel, setPanel] = useState<"filters" | "sort" | null>(null);
  const [categoryOpen, setCategoryOpen] = useState(true);
  // Mobil çekmece document.body'ye portal'lanıyor (bkz. render fonksiyonu
  // altındaki not) - SSR'da document yok, bu yüzden portal sadece
  // mount'tan sonra render edilir.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const filterTrigger = useRef<HTMLButtonElement>(null);
  const sortTrigger = useRef<HTMLButtonElement>(null);
  const filterPanel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!panel) return;
    const drawer = filterPanel.current;
    const trigger = panel === "filters" ? filterTrigger.current : sortTrigger.current;
    const frame = requestAnimationFrame(() => {
      drawer?.querySelector<HTMLButtonElement>(".pt-panel-close")?.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      trigger?.focus({ preventScroll: true });
    };
  }, [panel]);

  function applyFilters(overrides: Partial<FiltersInitial> = {}) {
    const next: FiltersInitial = {
      category: lockedCategorySlug ? undefined : initial.category,
      search: initial.search,
      saleOnly: saleOnly ? "true" : undefined,
      secondHand: secondHand ? "true" : undefined,
      size,
      fitToMe: fitToMe ? "true" : undefined,
      color,
      brand,
      vendor,
      minPrice,
      maxPrice,
      minDiscountPercent: initial.minDiscountPercent,
      sort: initial.sort,
      condition: condition || undefined,
      freeShipping: freeShipping ? "true" : undefined,
      vendorType: vendorType || undefined,
      ...overrides,
    };
    if (saleScope) next.saleOnly = "true";
    navigate(basePath, next);
  }

  function navigate(path: string, values: FiltersInitial) {
    router.push(listingHref(path, values));
    setPanel(null);
  }

  function listingHref(path: string, values: FiltersInitial) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) {
      if (value) params.set(key, value);
    }
    return params.size ? `${path}?${params}` : path;
  }

  // "Bedenime Uygun": açınca sunucu profildeki bedenleri (+ ±1 komşu, stokta)
  // uygular. Giriş yoksa/beden yoksa sonuç normal gözatma gibi döner (zararsız).
  function toggleFitToMe() {
    const nv = !fitToMe;
    setFitToMe(nv);
    applyFilters({ fitToMe: nv ? "true" : undefined });
  }

  function categoryHref(slug?: string) {
    const values = appliedFilters();
    if (initial.search) return listingHref(basePath, { ...values, category: slug });
    delete values.category;
    return listingHref(slug ? `/${slug}` : "/urunler", values);
  }

  function appliedFilters(): FiltersInitial {
    const { category, search, saleOnly, secondHand, size, fitToMe, color, brand, vendor,
      minPrice, maxPrice, minDiscountPercent, sort, condition, freeShipping, vendorType } = initial;
    return { category, search, saleOnly, secondHand, size, fitToMe, color, brand, vendor,
      minPrice, maxPrice, minDiscountPercent, sort, condition, freeShipping, vendorType };
  }

  function filterLabels(values: FiltersInitial) {
    return [
      values.size && `Beden: ${values.size}`, values.color && `Renk: ${values.color}`, values.brand && `Marka: ${values.brand}`,
      values.vendor && (vendors.find((entry) => entry.storeSlug === values.vendor)?.storeName ?? values.vendor),
      values.minPrice && `En az ${values.minPrice} ₺`, values.maxPrice && `En çok ${values.maxPrice} ₺`,
      values.saleOnly === "true" && "İndirimli", values.secondHand === "true" && "İkinci el",
      values.freeShipping === "true" && "Ücretsiz kargo", values.fitToMe === "true" && "Bedenime uygun",
      values.condition && PRODUCT_CONDITIONS.find((entry) => entry.value === values.condition)?.label,
      values.vendorType && (values.vendorType === "individual" ? "Bireysel satıcı" : "Kurumsal satıcı"),
      values.minDiscountPercent && `En az %${values.minDiscountPercent} indirim`,
    ].filter((label): label is string => Boolean(label));
  }

  const activeFilters = filterLabels(initial);
  const draftFilters = filterLabels({
    size, color, brand, vendor, minPrice, maxPrice, condition, vendorType,
    saleOnly: saleOnly ? "true" : undefined, secondHand: secondHand ? "true" : undefined,
    freeShipping: freeShipping ? "true" : undefined, fitToMe: fitToMe ? "true" : undefined,
    minDiscountPercent: initial.minDiscountPercent,
  });

  function chips(labels: string[], className = "pt-active-chips") {
    return labels.length > 0 && (
      <div className={className} aria-label="Seçilen filtreler">
        {labels.map((label) => <span key={label}>{label}</span>)}
      </div>
    );
  }

  function resetDraft() {
    setSize(initial.size ?? ""); setColor(initial.color ?? ""); setBrand(initial.brand ?? "");
    setVendor(initial.vendor ?? ""); setMinPrice(initial.minPrice ?? ""); setMaxPrice(initial.maxPrice ?? "");
    setCondition(initial.condition ?? ""); setVendorType(initial.vendorType ?? "");
    setFitToMe(initial.fitToMe === "true"); setSaleOnly(saleScope);
    setSecondHand(initial.secondHand === "true"); setFreeShipping(initial.freeShipping === "true");
  }

  const currentDraftKey = JSON.stringify([
    initial.size, initial.color, initial.brand, initial.vendor, initial.minPrice, initial.maxPrice,
    initial.condition, initial.vendorType, initial.fitToMe, initial.saleOnly, initial.secondHand, initial.freeShipping,
  ]);
  const [draftKey, setDraftKey] = useState(currentDraftKey);
  if (draftKey !== currentDraftKey) {
    setDraftKey(currentDraftKey);
    resetDraft();
  }

  function changeSort(sort: string) {
    const values = appliedFilters();
    if (lockedCategorySlug) delete values.category;
    navigate(basePath, { ...values, sort });
  }

  function clearFilters() {
    setSize(""); setColor(""); setBrand(""); setVendor("");
    setMinPrice(""); setMaxPrice(""); setCondition(""); setVendorType("");
    setFitToMe(false); setSaleOnly(saleScope); setSecondHand(false); setFreeShipping(false);
    applyFilters({
      size: undefined, color: undefined, brand: undefined, vendor: undefined,
      minPrice: undefined, maxPrice: undefined, condition: undefined, vendorType: undefined,
      fitToMe: undefined, saleOnly: undefined, secondHand: undefined, freeShipping: undefined,
      minDiscountPercent: undefined,
    });
  }

  function renderSidebarBody(idSuffix: string) {
    return (
      <>
        <div className="pt-panel-head">
          <h2>Filtreler</h2>
          {idSuffix === "mobile" && <button type="button" className="pt-panel-close" aria-label="Kapat" onClick={() => setPanel(null)}>×</button>}
        </div>
        {idSuffix === "mobile" && chips(draftFilters)}
        <div className="filter-section">
          <button
            type="button"
            className="filter-title filter-title-toggle"
            aria-expanded={categoryOpen}
            onClick={() => setCategoryOpen((v) => !v)}
          >
            Kategori
            <i className={`fas fa-chevron-${categoryOpen ? "up" : "down"}`} aria-hidden />
          </button>
          {categoryOpen && (
            <ul className="sidebar-category-list">
              <li>
                <Link className={!initial.category ? "active" : ""} href={categoryHref()} onClick={() => setPanel(null)}>
                  Tüm Kategoriler
                </Link>
              </li>
              {categories.map((c) => (
                <li key={c.id}>
                  <Link className={initial.category === c.slug ? "active" : ""} href={categoryHref(c.slug)} onClick={() => setPanel(null)}>
                    {c.name}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="filter-section">
          <button type="button" aria-pressed={fitToMe} className={`pt-chip${fitToMe ? " active" : ""}`} onClick={toggleFitToMe}>
            <i className="fas fa-ruler" aria-hidden="true" /> Bedenime Uygun
          </button>
        </div>

        <div className="filter-section">
          <label className="pt-panel-label">
            <i className="fas fa-tag" /> Fiyat Aralığı
          </label>
          <div className="pt-price-row">
            <input
              type="number"
              min="0"
              className="form-control"
              placeholder="En az"
              aria-label="En düşük fiyat"
              value={minPrice}
              onChange={(e) => setMinPrice(e.target.value)}
            />
            <span className="pt-price-sep">—</span>
            <input
              type="number"
              min="0"
              className="form-control"
              placeholder="En çok"
              aria-label="En yüksek fiyat"
              value={maxPrice}
              onChange={(e) => setMaxPrice(e.target.value)}
            />
          </div>
        </div>

        <div className="filter-section">
          <label className="pt-panel-label">
            <i className="fas fa-ruler" /> Beden
          </label>
          <div className="pt-size-list">
            {SIZES.map((s) => (
              <label key={s} className="pt-size-chip">
                <input
                  type="radio"
                  name={`size-${idSuffix}`}
                  checked={size === s}
                  onChange={() => setSize(size === s ? "" : s)}
                />
                <span>{s}</span>
              </label>
            ))}
          </div>
        </div>

        <div className="filter-section">
          <label className="pt-panel-label">
            <i className="fas fa-palette" /> Renk
          </label>
          {colors.length > 0 ? (
            <select className="form-control" value={color} onChange={(e) => setColor(e.target.value)}>
              <option value="">Tüm Renkler</option>
              {colors.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              className="form-control"
              placeholder="ör. Kırmızı"
              value={color}
              onChange={(e) => setColor(e.target.value)}
            />
          )}
        </div>

        {brands.length > 0 && (
          <div className="filter-section">
            <label className="pt-panel-label">
              <i className="fas fa-tags" /> Marka
            </label>
            <select className="form-control" value={brand} onChange={(e) => setBrand(e.target.value)}>
              <option value="">Tüm Markalar</option>
              {brands.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="filter-section">
          <label className="pt-panel-label">
            <i className="fas fa-certificate" /> Ürün Durumu
          </label>
          <select className="form-control" value={condition} onChange={(e) => setCondition(e.target.value)}>
            <option value="">Tümü</option>
            {PRODUCT_CONDITIONS.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </div>

        <div className="filter-section">
          <label className="pt-panel-label">
            <i className="fas fa-store" /> Satıcı Tipi
          </label>
          <select className="form-control" value={vendorType} onChange={(e) => setVendorType(e.target.value)}>
            <option value="">Tümü</option>
            <option value="individual">Bireysel Satıcı</option>
            <option value="business">Kurumsal Satıcı</option>
          </select>
        </div>

        <div className="filter-section">
          {!saleScope && <label className="pt-panel-checkbox">
            <input type="checkbox" checked={saleOnly} onChange={(e) => setSaleOnly(e.target.checked)} />
            <i className="fas fa-tag" /> Yalnızca İndirimli Ürünler
          </label>}
          <label className="pt-panel-checkbox">
            <input type="checkbox" checked={secondHand} onChange={(e) => setSecondHand(e.target.checked)} />
            <i className="fas fa-recycle" /> Yalnızca 2. El Ürünler
          </label>
          <label className="pt-panel-checkbox">
            <input type="checkbox" checked={freeShipping} onChange={(e) => setFreeShipping(e.target.checked)} />
            <i className="fas fa-truck" /> Ücretsiz Kargo
          </label>
        </div>

        {vendors.length > 0 && (
          <div className="filter-section">
            <label className="pt-panel-label">
              <i className="fas fa-store" /> Mağaza
            </label>
            <select className="form-control" value={vendor} onChange={(e) => setVendor(e.target.value)}>
              <option value="">Tüm Mağazalar</option>
              {vendors.map((v) => (
                <option key={v.storeSlug} value={v.storeSlug}>
                  {v.storeName}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="pt-panel-actions">
          {draftFilters.some((label) => !saleScope || label !== "İndirimli") && <button type="button" className="btn btn-secondary" onClick={clearFilters}>Temizle</button>}
          <button type="button" className="btn btn-primary btn-block" onClick={() => applyFilters()}>
            Sonuçları Göster
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <aside className="filter-sidebar filter-sidebar-desktop" aria-label="Filtreler" tabIndex={0}>{renderSidebarBody("desktop")}</aside>
      <div className="catalog-results">
        <div className="catalog-sticky-toolbar">
          <div className="products-count-row">
            <div className="products-count" aria-live="polite">{resultCount} adet ürün bulundu.</div>
            <label className="catalog-sort-desktop">
              <span>Sıralama</span>
              <select className="form-control" value={initial.sort ?? ""} onChange={(event) => changeSort(event.target.value)}>
                {SORT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <div className="catalog-mobile-actions">
              <button type="button" ref={filterTrigger} className="pt-filter-btn" aria-haspopup="dialog" aria-expanded={panel === "filters"}
                onClick={() => { resetDraft(); setPanel("filters"); }}>Filtrele</button>
              <button type="button" ref={sortTrigger} className="pt-filter-btn" aria-haspopup="dialog" aria-expanded={panel === "sort"}
                onClick={() => setPanel("sort")}>Sırala</button>
            </div>
          </div>
          {chips(activeFilters, "pt-active-chips catalog-active-chips")}
        </div>
        {children}
      </div>

      {mounted && panel &&
        createPortal(
          <>
            <div className="filter-overlay active" onClick={() => setPanel(null)} />
            <aside
              className="filter-sidebar filter-sidebar-mobile pt-mobile-open"
              id="productFilterPanelMobile"
              ref={filterPanel}
              role="dialog"
              aria-label={panel === "filters" ? "Ürün filtreleri" : "Ürün sıralaması"}
              aria-modal="true"
              onKeyDown={(event) => {
                if (event.key === "Escape") setPanel(null);
                if (event.key !== "Tab") return;
                const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(
                  "button:not(:disabled), select:not(:disabled), input:not(:disabled), a[href]",
                )].filter((control) => control.getClientRects().length > 0);
                const first = controls[0];
                const last = controls.at(-1);
                if (event.shiftKey && document.activeElement === first) {
                  event.preventDefault();
                  last?.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                  event.preventDefault();
                  first?.focus();
                }
              }}
            >
              {panel === "filters" ? renderSidebarBody("mobile") : (
                <>
                  <div className="pt-panel-head">
                    <h2>Sırala</h2>
                    <button type="button" className="pt-panel-close" aria-label="Kapat" onClick={() => setPanel(null)}>×</button>
                  </div>
                  <div className="catalog-sort-options">
                    {SORT_OPTIONS.map((option) => (
                      <button type="button" key={option.value} aria-pressed={(initial.sort ?? "") === option.value}
                        onClick={() => changeSort(option.value)}>{option.label}</button>
                    ))}
                  </div>
                </>
              )}
            </aside>
          </>,
          document.body,
        )}
    </>
  );
}
