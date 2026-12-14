"use client";

import { useTransition, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Category, PublicVendorListItem } from "@/lib/types";
import { PRODUCT_CONDITIONS } from "@/lib/product-condition";

const swatches: Record<string, string> = {
  kırmızı: "#c62437", mavi: "#337cdc", siyah: "#111", beyaz: "#fff", yeşil: "#28784f",
  gri: "#999", pembe: "#f49dc0", sarı: "#ffd552", lacivert: "#152852", mor: "#8551b9", bej: "#decaaa",
};

interface FiltersInitial {
  category?: string;
  search?: string;
  saleOnly?: string;
  secondHand?: string;
  size?: string;
  fitToMe?: string;
  color?: string;
  features?: string;
  brand?: string;
  vendor?: string;
  minPrice?: string;
  minRating?: string;
  maxPrice?: string;
  minDiscountPercent?: string;
  sort?: string;
  condition?: string;
  campaignId?: string;
  photoReviews?: string;
  freeShipping?: string;
  vendorType?: string;
}

function readFeatures(value?: string): Record<string, string[]> {
  try {
    const data: unknown = JSON.parse(value ?? "{}");
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    return Object.fromEntries(Object.entries(data).filter(([, values]) =>
      Array.isArray(values) && values.every((entry) => typeof entry === "string")));
  } catch { return {}; }
}

// bkz. denetim raporu madde 12: "En çok satan / En çok beğenilen / En
// yüksek indirim" - backend'de zaten hazırdı (bkz. catalog.search.ts
// SORT_MAP), sadece bu listeye hiç eklenmemişti.
const SORT_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Önerilen Sıralama" },
  { value: "newest", label: "En Yeniler" },
  { value: "price-asc", label: "En Düşük Fiyat" },
  { value: "price-desc", label: "En Yüksek Fiyat" },
  { value: "best_selling", label: "En Çok Satan" },
  { value: "most_favorited", label: "En Çok Favorilenen" },
  { value: "most_reviewed", label: "En Çok Değerlendirilen" },
  { value: "popular", label: "En Yüksek Puan" },
  { value: "highest_discount", label: "En Yüksek İndirim" },
];

export default function ProductToolbar({
  categories,
  vendors,
  campaigns, counts, priceRange,
  brands = [],
  colors = [],
  initial,
  basePath = "/urunler",
  lockedCategorySlug,
  heading,
  resultCount,
  sizes = [],
  featureOptions = [],
  filterOrder, conditions, hasDiscounts, hasRatings, hasPhotos,
  children,
}: {
  categories: Category[];
  vendors: PublicVendorListItem[];
  // bkz. denetim raporu madde 11: "Marka" filtresi ve "Renk" filtresinin
  // dropdown'a çevrilmesi - sabit değil, mevcut sonuçlara göre gerçek
  // facet listesi (bkz. product-listing.tsx getFacets).
  campaigns: {id:number; name:string}[];
  counts?: Record<string, Record<string, number>>;
  priceRange?: { min: number; max: number };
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
  heading: string;
  resultCount: number;
  sizes?: string[];
  featureOptions?: { key: string; values: string[] }[];
  filterOrder?: string[];
  conditions?: string[];
  hasDiscounts?: boolean;
  hasPhotos?:boolean;
  hasRatings?: boolean;
  children: ReactNode;
}) {
  const router = useRouter();
  const [pending, transition] = useTransition();
  const saleScope = initial.saleOnly === "true";
  const [features, setFeatures] = useState(initial.features);
  const [size, setSize] = useState(initial.size ?? "");
  const [color, setColor] = useState(initial.color ?? "");
  const [brand, setBrand] = useState(initial.brand ?? "");
  const [vendor, setVendor] = useState(initial.vendor ?? "");
  const [minRating, setMinRating] = useState(initial.minRating ?? "");
  const [minPrice, setMinPrice] = useState(initial.minPrice ?? "");
  const [maxPrice, setMaxPrice] = useState(initial.maxPrice ?? "");
  const [fitToMe, setFitToMe] = useState(initial.fitToMe === "true");
  const [saleOnly, setSaleOnly] = useState(initial.saleOnly === "true");
  const [secondHand, setSecondHand] = useState(initial.secondHand === "true");
  const [campaignId, setCampaignId] = useState(initial.campaignId ?? "");
  const [photoReviews,setPhotos] = useState(initial.photoReviews === "true");
  const [freeShipping, setFreeShipping] = useState(initial.freeShipping === "true");
  const [condition, setCondition] = useState(initial.condition ?? "");
  const [vendorType, setVendorType] = useState(initial.vendorType ?? "");
  const [panel, setPanel] = useState<"filters" | "sort" | null>(null);
  const desktopSort = useRef<HTMLDetailsElement>(null);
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

  function selectedFilters(overrides: Partial<FiltersInitial> = {}) {
    const next: FiltersInitial = {
      category: lockedCategorySlug ? undefined : initial.category,
      search: initial.search,
      saleOnly: saleOnly ? "true" : undefined,
      secondHand: secondHand ? "true" : undefined,
      size,
      fitToMe: fitToMe ? "true" : undefined,
      color,
      features,
      brand,
      vendor,
      minPrice,
      minRating,
      maxPrice,
      minDiscountPercent: initial.minDiscountPercent,
      sort: initial.sort,
      condition: condition || undefined,
      campaignId, photoReviews:photoReviews?"true":undefined, freeShipping: freeShipping ? "true" : undefined,
      vendorType: vendorType || undefined,
      ...overrides,
    };
    if (saleScope) next.saleOnly = "true";
    return next;
  }

  function applyFilters(overrides: Partial<FiltersInitial> = {}) {
    navigate(basePath, selectedFilters(overrides));
  }

  const filterUrl = listingHref(basePath, selectedFilters());
  const [previewCount, setPreviewCount] = useState<number | null>(null);
  const [instant, setInstant] = useState(false);
  useEffect(() => {
    if (!instant) return;
    setInstant(false);
    transition(() => router.push(filterUrl, { scroll: false }));
  }, [instant, filterUrl, router]);

  useEffect(() => {
    if (panel !== "filters") return;
    const controller = new AbortController();
    const url = new URL(filterUrl, location.origin);
    const params = url.searchParams;
    if (lockedCategorySlug) params.set("category", lockedCategorySlug);
    params.set("limit", "1");
    params.set("includeTotal", "true");
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch("/api/products?" + params, { signal: controller.signal });
        const data = await response.json();
        if (!controller.signal.aborted) setPreviewCount(data.total ?? null);
      } catch {
        if (!controller.signal.aborted) setPreviewCount(null);
      }
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [panel, filterUrl, lockedCategorySlug]);

  function navigate(path: string, values: FiltersInitial) {
    transition(() => router.push(listingHref(path, values), { scroll: false }));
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

  const [brandQuery, setBrandQuery] = useState("");
  const [sizeQuery, setSizeQuery] = useState("");
  const [shopQuery, setShopQuery] = useState("");
  const [categoryQuery, setCategoryQuery] = useState("");
  const visibleCategories = categories.filter((category) =>
    category.name.toLocaleLowerCase("tr-TR").includes(categoryQuery.trim().toLocaleLowerCase("tr-TR")));

  function categoryHref(slug?: string) {
    const values = appliedFilters();
    if (slug !== initial.category) delete values.features;
    if (initial.search) return listingHref(basePath, { ...values, category: slug });
    delete values.category;
    return listingHref(slug ? `/${slug}` : "/urunler", values);
  }

  function appliedFilters(): FiltersInitial {
    const { category, search, saleOnly, secondHand, size, fitToMe, color, features, brand, vendor,
      minPrice, maxPrice, minRating, minDiscountPercent, sort, condition, campaignId, photoReviews, freeShipping, vendorType } = initial;
    return { category, search, saleOnly, secondHand, size, fitToMe, color, features, brand, vendor,
      minPrice, maxPrice, minRating, minDiscountPercent, sort, condition, campaignId, photoReviews, freeShipping, vendorType };
  }

  function filterChips(values: FiltersInitial): { label: string; remove?: Partial<FiltersInitial> }[] {
    const active: ReturnType<typeof filterChips> = [];
    const features = readFeatures(values.features);
    for (const [key, options] of Object.entries(features)) {
      for (const option of options) {
        const next = { ...features, [key]: options.filter((item) => item !== option) };
        if (!next[key]?.length) delete next[key];
        active.push({ label: `${key}: ${option}`, remove: { features: Object.keys(next).length ? JSON.stringify(next) : undefined } });
      }
    }
    for (const [key, title] of [["size", "Beden"], ["color", "Renk"], ["brand", "Marka"], ["vendor", "Mağaza"]] as const) {
      const options = values[key]?.split(",").filter(Boolean) ?? [];
      for (const option of options) active.push({
        label: `${title}: ${key === "vendor" ? vendors.find(v => v.storeSlug === option)?.storeName ?? option : option}`, remove: { [key]: options.filter((item) => item !== option).join(",") },
      });
    }
    const singles: [keyof FiltersInitial, string | undefined][] = [
      ["minRating", values.minRating && `En az ${values.minRating} puan`],

      ["minPrice", values.minPrice && `En az ${values.minPrice} ₺`],
      ["maxPrice", values.maxPrice && `En çok ${values.maxPrice} ₺`],
      ["secondHand", values.secondHand === "true" ? "İkinci el" : undefined],
      ["campaignId", values.campaignId && (campaigns.find(c => String(c.id) === values.campaignId)?.name ?? "Kampanya")],
      ["photoReviews",values.photoReviews==="true"?"Fotoğraflı Yorumlar":undefined],
      ["freeShipping", values.freeShipping === "true" ? "Ücretsiz kargo" : undefined],
      ["fitToMe", values.fitToMe === "true" ? "Bedenime uygun" : undefined],
      ["condition", PRODUCT_CONDITIONS.find((entry) => entry.value === values.condition)?.label],
      ["vendorType", values.vendorType && (values.vendorType === "individual" ? "Bireysel satıcı" : "Kurumsal satıcı")],
      ["minDiscountPercent", values.minDiscountPercent && `En az %${values.minDiscountPercent} indirim`],
    ];
    for (const [key, label] of singles) if (label) active.push({ label, remove: { [key]: undefined } });
    if (!saleScope && values.saleOnly === "true") active.push({ label: "İndirimli", remove: saleScope ? undefined : { saleOnly: undefined } });
    return active;
  }

  const activeFilters = filterChips(initial);
  const draftFilters = filterChips({
    size, color, features, brand, vendor, minRating, minPrice, maxPrice, condition, vendorType,
    saleOnly: saleOnly ? "true" : undefined, secondHand: secondHand ? "true" : undefined,
    campaignId, photoReviews:photoReviews?"true":undefined, freeShipping: freeShipping ? "true" : undefined, fitToMe: fitToMe ? "true" : undefined,
    minDiscountPercent: initial.minDiscountPercent,
  });

  const selectedCount = (value: string) => value.split(",").filter(Boolean).length;
  const selections: Record<string, number> = {
    Kategori: Number(Boolean(initial.category)), Beden: selectedCount(size), Renk: selectedCount(color),
    Marka: selectedCount(brand), Mağaza: selectedCount(vendor), Fiyat: [minPrice,maxPrice].filter(Boolean).length,
    Kondisyon: Number(Boolean(condition)), Puan: Number(Boolean(minRating)), İndirim: Number(!saleScope && saleOnly),
    "Satıcı Tipi": Number(Boolean(vendorType)), "Alışveriş seçenekleri": [fitToMe,secondHand,freeShipping,photoReviews].filter(Boolean).length,
  };
  function chips(items: ReturnType<typeof filterChips>, applied = false) {
    return items.length > 0 && (
      <div className={`pt-active-chips${applied ? " catalog-active-chips" : ""}`} aria-label="Seçilen filtreler">
        {items.map(({ label, remove }) => applied && remove ? (
          <button className="catalog-remove-chip" type="button" aria-label={`${label} filtresini kaldır`} key={label}
            onClick={() => {
              const values = { ...appliedFilters(), ...remove };
              if (lockedCategorySlug) delete values.category;
              navigate(basePath, values);
            }}>{label} <span aria-hidden="true">×</span></button>
        ) : <span key={label}>{label}</span>)}
        {applied && items.length > 1 && <button type="button" className="catalog-remove-chip desktop-clear" onClick={clearFilters}>Filtreleri Temizle</button>}
      </div>
    );
  }

  function resetDraft() {
    setFeatures(initial.features);
    setMinRating(initial.minRating ?? "");
    setSize(initial.size ?? ""); setColor(initial.color ?? ""); setBrand(initial.brand ?? "");
    setVendor(initial.vendor ?? ""); setMinPrice(initial.minPrice ?? ""); setMaxPrice(initial.maxPrice ?? "");
    setCondition(initial.condition ?? ""); setVendorType(initial.vendorType ?? "");
    setFitToMe(initial.fitToMe === "true"); setSaleOnly(saleScope);
    setPhotos(initial.photoReviews==="true");
    setCampaignId(initial.campaignId ?? "");
    setSecondHand(initial.secondHand === "true"); setFreeShipping(initial.freeShipping === "true");
  }

  const currentDraftKey = JSON.stringify([
    initial.minRating, initial.features, initial.size, initial.color, initial.brand, initial.vendor, initial.minPrice, initial.maxPrice,
    initial.condition, initial.vendorType, initial.fitToMe, initial.saleOnly, initial.secondHand, initial.campaignId, initial.photoReviews, initial.freeShipping,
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
    setPhotos(false); setCampaignId(""); setFeatures(undefined); setMinRating(""); setSize(""); setColor(""); setBrand(""); setVendor("");
    setMinPrice(""); setMaxPrice(""); setCondition(""); setVendorType("");
    setFitToMe(false); setSaleOnly(saleScope); setSecondHand(false); setFreeShipping(false);
    applyFilters({
      size: undefined, color: undefined, features: undefined, brand: undefined, vendor: undefined,
      minRating: undefined, minPrice: undefined, maxPrice: undefined, condition: undefined, vendorType: undefined,
      fitToMe: undefined, saleOnly: undefined, secondHand: undefined, campaignId: undefined, photoReviews: undefined, freeShipping: undefined,
      minDiscountPercent: undefined,
    });
  }

  useEffect(() => {
    const menu = desktopSort.current;
    if (!menu) return;
    const sidebar = document.querySelector<HTMLElement>(".filter-sidebar-desktop");
    const fitPanel = () => {
      if (!sidebar || !sidebar.offsetWidth) return;
      const header = document.querySelector(".sticky-header-wrap")?.getBoundingClientRect().bottom ?? 0;
      const top = Math.max(header,sidebar.getBoundingClientRect().top);
      sidebar.style.maxHeight = Math.max(0,innerHeight-top) + "px";
    };
    const observer = new ResizeObserver(fitPanel);
    const header = document.querySelector(".sticky-header-wrap");
    if (header) observer.observe(header);
    fitPanel();
    const outside = (e: PointerEvent) => { if (!menu.contains(e.target as Node)) menu.open = false; };
    const place = () => {
      fitPanel();
      if (!menu.open) return;
      const rect = menu.getBoundingClientRect();
      const below = innerHeight - rect.bottom - 12;
      const above = rect.top - (document.querySelector(".sticky-header-wrap")?.getBoundingClientRect().bottom ?? 0) - 12;
      menu.toggleAttribute("data-above", below < 300 && above > below);
      menu.style.setProperty("--sort-room", Math.max(0, above > below && below < 300 ? above : below) + "px");
    };
    menu.addEventListener("toggle", place);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, { passive:true });
    return () => {
      observer.disconnect();
      menu.removeEventListener("toggle", place);
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place);
    };
  }, []);

  function sortOptions(desktop = false) {
    return SORT_OPTIONS.map((option) => (
      <button type="button" key={option.value} aria-pressed={(initial.sort ?? "") === option.value}
        onClick={() => { if (desktop) closeDesktopSort(); changeSort(option.value); }}>{option.label}</button>
    ));
  }

  function closeDesktopSort() {
    if (!desktopSort.current) return;
    desktopSort.current.open = false;
    desktopSort.current.querySelector("summary")?.focus();
  }

  function renderSidebarBody(idSuffix: string) {
    const groups: Record<string, ReactNode> = {
      Fiyat: (<div className="filter-section">
          <div className="pt-price-row" onKeyDown={(event) => {
            if (event.key === "Enter" && idSuffix === "desktop") applyFilters();
          }}>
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
            {idSuffix === "desktop" && <button type="button" aria-label="Fiyatı uygula" onClick={() => applyFilters()}><i className="fas fa-search" /></button>}
          </div>
          {priceRange && priceRange.max - priceRange.min > 3 && [0,1,2].map(i => {
            const step = Math.ceil((priceRange.max - priceRange.min) / 3);
            const low = Math.floor(priceRange.min) + i * step;
            const high = low + step;
            return <button type="button" className="price-range-choice" key={low} onClick={() => {
              setMinPrice(String(low)); setMaxPrice(String(high));
              if (idSuffix === "desktop") applyFilters({ minPrice: String(low), maxPrice: String(high) });
            }}>{low} – {high} ₺</button>;
          })}
        </div>),
      Beden: ((sizes.length > 0 || size) && (
        <div className="filter-section">
          <input className="form-control" aria-label="Beden ara" placeholder="Beden ara" value={sizeQuery} onChange={e => setSizeQuery(e.target.value)} />
          <div className="pt-size-list">
            {[...new Set([...sizes, ...size.split(",").filter(Boolean)])].filter(item => item.toLowerCase().includes(sizeQuery.toLowerCase())).map((s) => (
              <label key={s} className="pt-size-chip">
                <input
                  type="checkbox"
                  name={`size-${idSuffix}`}
                  checked={size.split(",").includes(s)}
                  onChange={() => setSize((current) => current.split(",").includes(s)
                    ? current.split(",").filter((value) => value !== s).join(",")
                    : [...current.split(",").filter(Boolean), s].join(","))}
                />
                <span>{s} {counts?.sizes?.[s] && `(${counts.sizes[s]})`}</span>
              </label>
            ))}
          </div>
        </div>
        )),
      Renk: ((colors.length > 0 || color) && <fieldset className="filter-section catalog-feature-filter color-options">
          <legend className="sr-only">Renk</legend>
          {[...new Set([...colors, ...color.split(",").filter(Boolean)])].map((value) => (
            <label key={value}>
              <i aria-hidden style={{ background: swatches[value.toLocaleLowerCase("tr-TR")] ?? "#eee" }} />
              <input type="checkbox" checked={color.split(",").includes(value)} onChange={(event) =>
                setColor((current) => event.target.checked ? [...current.split(",").filter(Boolean), value].join(",")
                  : current.split(",").filter((entry) => entry !== value).join(","))} /> {value}
            </label>
          ))}
        </fieldset>),
      Kondisyon: (!conditions || conditions.length > 0 || condition) ? (<div className="filter-section">
          <select aria-label="Ürün durumu" className="form-control" value={condition} onChange={(e) => setCondition(e.target.value)}>
            <option value="">Tümü</option>
            {PRODUCT_CONDITIONS.filter((choice) => !conditions || conditions.includes(choice.value) || choice.value === condition).map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </div>) : null,
      İndirim: (!saleScope && (hasDiscounts !== false || saleOnly) && <label className="pt-panel-checkbox">
            <input type="checkbox" checked={saleOnly} onChange={(e) => setSaleOnly(e.target.checked)} />
            <i className="fas fa-tag" /> Yalnızca İndirimli Ürünler
          </label>),
      Puan: (hasRatings || minRating) ? <label className="filter-section">En az puan
        <select className="form-control" value={minRating} onChange={(event) => setMinRating(event.target.value)}>
          <option value="">Tümü</option><option value="3">3 ve üzeri</option><option value="4">4 ve üzeri</option><option value="5">5</option>
        </select>
      </label> : null,
    };
    for (const { key, values } of featureOptions) groups[key] = (
      <fieldset className="filter-section catalog-feature-filter" key={key}>
            <legend className="sr-only">{key}</legend>
            {[...new Set([...values, ...(readFeatures(features)[key] ?? [])])].map((value) => (
              <label key={value}>
                <input type="checkbox" checked={readFeatures(features)[key]?.includes(value) ?? false}
                  onChange={(event) => {
                    const next = readFeatures(features);
                    const selected = next[key] ?? [];
                    next[key] = event.target.checked ? [...selected, value] : selected.filter((item) => item !== value);
                    if (!next[key].length) delete next[key];
                    setFeatures(Object.keys(next).length ? JSON.stringify(next) : undefined);
                  }} /> {value}
              </label>
            ))}
          </fieldset>
    );
    const order = filterOrder?.length ? filterOrder : ["Fiyat", "Beden", "Renk", "Kondisyon", "İndirim", "Puan", ...featureOptions.map(({ key }) => key)];

    return (
      <>
        {idSuffix === "mobile" && <div className="pt-panel-head">
          <h2>Filtreler</h2>
          {idSuffix === "mobile" && <button type="button" className="pt-panel-close" aria-label="Kapat" onClick={() => setPanel(null)}>×</button>}
        </div>}
        {idSuffix === "mobile" && chips(draftFilters)}
        <FilterGroup count={selections["Kategori"]} title="Kategori" initiallyOpen>
          <input className="form-control" aria-label="Kategorilerde ara" placeholder="Kategori ara" value={categoryQuery} onChange={(event) => setCategoryQuery(event.target.value)} />
          <ul className="sidebar-category-list">
            <li><Link className={!initial.category ? "active" : ""} aria-current={!initial.category ? "page" : undefined}
              href={categoryHref()} onClick={() => setPanel(null)}>Tüm Kategoriler</Link></li>
            {visibleCategories.map((category) => (
              <li key={category.id}>
                <Link className={initial.category === category.slug ? "active" : ""}
                  aria-current={initial.category === category.slug ? "page" : undefined}
                  href={categoryHref(category.slug)} onClick={() => setPanel(null)}>{category.name}</Link>
              </li>
            ))}
          </ul>
        </FilterGroup>

        {order.map((key) => groups[key] && (
          <FilterGroup count={selections[key] ?? readFeatures(features)[key]?.length} key={key} title={key} initiallyOpen={Boolean(readFeatures(initial.features)[key])}>{groups[key]}</FilterGroup>
        ))}

        <FilterGroup count={selections["Alışveriş seçenekleri"]} title="Alışveriş seçenekleri">
          <button type="button" aria-pressed={fitToMe} className={`pt-chip${fitToMe ? " active" : ""}`} onClick={toggleFitToMe}>
            Bedenime Uygun
          </button>
          <label className="pt-panel-checkbox"><input type="checkbox" checked={secondHand}
            onChange={(event) => setSecondHand(event.target.checked)} /> Yalnızca 2. El Ürünler</label>
          {(hasPhotos || photoReviews) && <label className="pt-panel-checkbox"><input type="checkbox" checked={photoReviews} onChange={e=>setPhotos(e.target.checked)}/> Fotoğraflı Yorumlar</label>}
          <label className="pt-panel-checkbox"><input type="checkbox" checked={freeShipping}
            onChange={(event) => setFreeShipping(event.target.checked)} /> Ücretsiz Kargo</label>
        </FilterGroup>

        {(brands.length > 0 || brand) && <FilterGroup count={selections["Marka"]} title="Marka">
          <input type="search" className="form-control" aria-label="Marka ara" placeholder="Marka ara" value={brandQuery} onChange={e => setBrandQuery(e.target.value)} />
          <div className="catalog-feature-filter">
            {[...new Set([...brands, ...brand.split(",").filter(Boolean)])].filter(item => item.toLocaleLowerCase("tr").includes(brandQuery.toLocaleLowerCase("tr"))).map(item => (
              <label key={item}><input type="checkbox" checked={brand.split(",").includes(item)} onChange={e => {
                const selected = brand.split(",").filter(Boolean);
                setBrand((e.target.checked ? [...selected,item] : selected.filter(value => value !== item)).join(","));
              }} /> {item} {counts?.brands?.[item] && `(${counts.brands[item]})`}</label>
            ))}
          </div>
        </FilterGroup>}
        {(campaigns.length > 0 || campaignId) && <FilterGroup title="Kampanya" count={Number(!!campaignId)}>
          <select className="form-control" aria-label="Kampanya" value={campaignId} onChange={e => setCampaignId(e.target.value)}>
            <option value="">Tüm ürünler</option>
            {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </FilterGroup>}
        <FilterGroup count={selections["Satıcı Tipi"]} title="Satıcı Tipi">
          <select aria-label="Satıcı Tipi" className="form-control" value={vendorType} onChange={(event) => setVendorType(event.target.value)}>
            <option value="">Tümü</option>
            <option value="individual">Bireysel Satıcı</option>
            <option value="business">Kurumsal Satıcı</option>
          </select>
        </FilterGroup>
        {vendors.length > 0 && <FilterGroup count={selections["Mağaza"]} title="Mağaza">
          <input className="form-control" aria-label="Mağaza ara" placeholder="Mağaza ara" value={shopQuery} onChange={e => setShopQuery(e.target.value)} />
          <div className="catalog-feature-filter">{vendors.filter(item => item.storeName.toLocaleLowerCase("tr").includes(shopQuery.toLocaleLowerCase("tr"))).map(item => {
            const chosen = vendor.split(",").filter(Boolean);
            return <label key={item.id}><input type="checkbox" checked={chosen.includes(item.storeSlug)}
              onChange={e => setVendor((e.target.checked ? [...chosen,item.storeSlug] : chosen.filter(v => v !== item.storeSlug)).join(","))} /> {item.storeName}</label>;
          })}</div>
        </FilterGroup>}

        <div className="pt-panel-actions">
          {idSuffix === "mobile" && draftFilters.length > 0 && <button type="button" className="btn btn-secondary" onClick={clearFilters}>Filtreleri Temizle</button>}
          {idSuffix === "mobile" && <button type="button" className="btn btn-primary btn-block" onClick={() => applyFilters()}>
            Sonuçları Göster {previewCount !== null && `(${previewCount})`}
          </button>}
        </div>
      </>
    );
  }

  return (
    <>
      <aside className="filter-sidebar filter-sidebar-desktop" aria-label="Filtreler" tabIndex={0}
        onChange={(event) => {
          const target = event.target;
          if (target instanceof HTMLSelectElement || (target instanceof HTMLInputElement && target.type === "checkbox")) setInstant(true);
        }}>{renderSidebarBody("desktop")}</aside>
      <div className="catalog-results" aria-busy={pending}>
        <div className="catalog-sticky-toolbar">
          <div className="products-count-row">
            <div className="catalog-results-label">
              <h1>{heading}</h1>
              <p className="products-count" aria-live="polite">{resultCount < 0 ? "Bağlantı hatası" : `${resultCount} adet ürün bulundu.`}</p>
            </div>
            <details className="catalog-sort-desktop" ref={desktopSort}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && event.currentTarget.open) {
                  event.preventDefault();
                  closeDesktopSort();
                }
              }}>
              <summary aria-label="Sıralama">
                {SORT_OPTIONS.find(({ value }) => value === (initial.sort ?? ""))?.label ?? SORT_OPTIONS[0].label}
                <i className="fas fa-chevron-down" aria-hidden="true" />
              </summary>
              <div className="catalog-sort-options">{sortOptions(true)}</div>
            </details>
            <div className="catalog-mobile-actions">
              <button type="button" ref={filterTrigger} className="pt-filter-btn" aria-haspopup="dialog" aria-expanded={panel === "filters"}
                onClick={() => { resetDraft(); setPanel("filters"); }}>Filtrele{activeFilters.length ? ` (${activeFilters.length})` : ""}</button>
              <button type="button" ref={sortTrigger} className="pt-filter-btn" aria-haspopup="dialog" aria-expanded={panel === "sort"}
                onClick={() => setPanel("sort")}>Sırala</button>
            </div>
          </div>
          {chips(activeFilters, true)}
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
                    {sortOptions()}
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


function FilterGroup({ title, children, count, initiallyOpen = false }: { count?: number; title: string; children: ReactNode; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details className="catalog-filter-group" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary><span>{title}{!!count && <b className="selection-count" key={count} aria-label={`${count} seçim`}>{count}</b>}</span><i className="fas fa-chevron-down" aria-hidden="true" /></summary>
      <div className="catalog-filter-content">{children}</div>
    </details>
  );
}
