"use client";

import { useEffect, useState } from "react";
import { fetchJson, mutateJson, uploadFile } from "@/lib/client-api";

type Target = { kind: "category" | "campaign" | "store"; value: number } | { kind: "collection" | "list" | "link"; value: string };
type Card = { editorial?:boolean; description?:string; title: string; desktop: string; mobile: string; active: boolean; startsAt: string | null; endsAt: string | null; target: Target };
type Shortcut = { categoryId: number; image: string };
type BadgeKind = "new" | "bestseller" | "low_stock";
const badgeLabels: Record<BadgeKind, string> = { new: "Yeni Ürün", bestseller: "En Çok Satan", low_stock: "Sınırlı Stok" };
type Rules = { socialMin?:number; historyDays?:number; showStretch?:boolean; newDays: number; salesDays: number; minSales: number; maxRank: number; stockBelow: number; priority: BadgeKind[]; hidden?: BadgeKind[] };
const defaults: Rules = { newDays: 14, salesDays: 30, minSales: 5, maxRank: 5, stockBelow: 5, priority: ["low_stock", "bestseller", "new"] };
type Schedule = { active: boolean; startsAt: string | null; endsAt: string | null };
type Tier = Schedule & { percent: number; image: string };
const schedule = { active: true, startsAt: null, endsAt: null };
const tierDefaults = [10, 20, 30, 40, 50].map((percent) => ({ ...schedule, percent, image: `/category-images/tier-${percent}.webp` }));
type Config = { stores?: Schedule & { manual: boolean; ids: number[] }; tiers?: Tier[]; badges?: Rules; filters?: Record<string, string[]>; cards: Card[]; shortcuts: Shortcut[] };
type Options = { requiredCategoryIds: number[]; categories: { id: number; name: string }[]; collections: { href: string; title: string }[]; campaigns: { id: number; title: string }[] };
const endpoint = "/admin/homepage-discovery";
const empty: Config = { cards: [], shortcuts: [] };

function move<T>(items: T[], index: number, offset: number) {
  const next = [...items];
  const row = next[index];
  if (row && index + offset >= 0 && index + offset < items.length) {
    next.splice(index, 1);
    next.splice(index + offset, 0, row);
  }
  return next;
}

function dateInput(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export default function DiscoveryManager() {
  const [stores, setStores] = useState<{ id: number; storeName: string }[]>([]);
  const [options, setOptions] = useState<Options | null>(null);
  const [config, setConfig] = useState<Config>(empty);
  const [status, setStatus] = useState("");
  const [filterCategory, setFilterCategory] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    fetchJson<{ id: number; storeName: string }[]>("/vendors").then((rows) => { if (current) setStores(rows); }).catch(() => setStores([]));
    fetchJson<{ options: Options; config: Config | null }>(endpoint).then((result) => {
      if (current) { setOptions(result.options); setConfig(result.config ?? empty); }
    }).catch(() => { if (current) setStatus("Vitrin yüklenemedi. Sayfayı yenileyip tekrar deneyin."); });
    return () => { current = false; };
  }, []);
  const updateCard = (index: number, change: Partial<Card>) =>
    setConfig((state) => ({ ...state, cards: state.cards.map((row, i) => i === index ? { ...row, ...change } : row) }));
  const updateShortcut = (index: number, change: Partial<Shortcut>) =>
    setConfig((state) => ({ ...state, shortcuts: state.shortcuts.map((row, i) => i === index ? { ...row, ...change } : row) }));
  if (!options) return <p role="status">{status || "Vitrin yükleniyor…"}</p>;
  const shops = config.stores ?? { ...schedule, manual: false, ids: [] as number[] };
  const tiers = config.tiers ?? tierDefaults;
  const updateTier = (index: number, patch: Partial<Tier>) => setConfig({ ...config, tiers: tiers.map((tier, i) => index === i ? { ...tier, ...patch } : tier) });
  const destinations: {label:string; target:Target}[] = [
    ...options.categories.map(c => ({label:"Kategori · "+c.name, target:{kind:"category" as const,value:c.id}})),
    ...options.collections.map(c => ({label:"Koleksiyon · "+c.title, target:{kind:"collection" as const,value:c.href}})),
    ...options.campaigns.map(c => ({label:"Kampanya · "+c.title, target:{kind:"campaign" as const,value:c.id}})),
    ...stores.map(c => ({label:"Mağaza · "+c.storeName, target:{kind:"store" as const,value:c.id}})),
    ...Object.entries({all:"Tüm Ürünler",sale:"İndirimli Ürünler",newest:"Yeni Gelenler",best:"Çok Satanlar"}).map(([value,label])=>({label,target:{kind:"list" as const,value}})),
    {label:"Filtreli liste veya site içi adres", target:{kind:"link",value:"/urunler?"}},
  ];
  const unused = options.categories.find((row) => !config.shortcuts.some((shortcut) => shortcut.categoryId === row.id));
  async function upload(file: File | undefined, update: (image: string) => void) {
    if (!file) return;
    setBusy(true);
    setStatus("");
    try { update((await uploadFile<{ image: string }>(endpoint + "/image", file)).image); }
    catch (error) { setStatus(error instanceof Error ? error.message : "Görsel yüklenemedi."); }
    finally { setBusy(false); }
  }
  const ordering = (key: "cards" | "shortcuts", index: number) => (
    <div className="discovery-editor-actions">
      <button type="button" disabled={!index} onClick={() => setConfig(key === "cards" ? { ...config, cards: move(config.cards, index, -1) } : { ...config, shortcuts: move(config.shortcuts, index, -1) })}>Yukarı taşı</button>
      <button type="button" disabled={index === config[key].length - 1} onClick={() => setConfig(key === "cards" ? { ...config, cards: move(config.cards, index, 1) } : { ...config, shortcuts: move(config.shortcuts, index, 1) })}>Aşağı taşı</button>
      {(key === "cards" || !options.requiredCategoryIds.includes(config.shortcuts[index].categoryId)) && (
        <button type="button" onClick={() => setConfig({ ...config, [key]: config[key].filter((_, i) => i !== index) })}>Kaldır</button>
      )}
    </div>
  );
  return (
    <form className="admin-card discovery-editor" onSubmit={async (event) => {
      event.preventDefault(); setBusy(true); setStatus("");
      try {
        setConfig(await mutateJson<Config>(endpoint, "PATCH", config));
        setStatus("Vitrin ve kategori kısayolları kaydedildi.");
      } catch (error) { setStatus(error instanceof Error ? error.message : "Kaydedilemedi."); }
      finally { setBusy(false); }
    }}>
      <div className="admin-card-header"><h2>Vitrin ve kategori kısayolları</h2></div>
      <div className="admin-card-body">
        <fieldset id="popular-stores"><legend>Popüler Mağazalar</legend>
          <label><input type="checkbox" checked={shops.active} onChange={e => setConfig({ ...config, stores: { ...shops, active: e.target.checked } })} /> Yayında</label>
          <label><input type="checkbox" checked={shops.manual} onChange={e => setConfig({ ...config, stores: { ...shops, manual: e.target.checked } })} /> Yalnız seçili mağazalar</label>
          {(["startsAt","endsAt"] as const).map(key => <label key={key}>{key === "startsAt" ? "Başlangıç" : "Bitiş"}<input type="datetime-local" value={dateInput(shops[key])} onChange={e => setConfig({ ...config, stores: { ...shops, [key]: e.target.value ? new Date(e.target.value).toISOString() : null } })} /></label>)}
          <select aria-label="Öne çıkarılacak mağaza" value="" onChange={e => setConfig({ ...config, stores: { ...shops, ids: [...shops.ids, Number(e.target.value)] } })}>
            <option value="" disabled>Mağaza ekle</option>
            {stores.filter(row => !shops.ids.includes(row.id)).map(row => <option key={row.id} value={row.id}>{row.storeName}</option>)}
          </select>
          {shops.ids.map((id, i) => <div key={id}>{stores.find(row => row.id === id)?.storeName}
            <button type="button" onClick={() => setConfig({ ...config, stores: { ...shops, ids: move(shops.ids,i,-1) } })}>Yukarı taşı</button>
            <button type="button" onClick={() => setConfig({ ...config, stores: { ...shops, ids: shops.ids.filter(value => value !== id) } })}>Kaldır</button>
          </div>)}
        </fieldset>
        <fieldset id="discount-tiers"><legend>İndirim oranları</legend>
          {tiers.map((tier,i) => <fieldset key={i}>
            <label>Oran (%)<input type="number" min="1" max="100" required value={tier.percent} onChange={e => updateTier(i,{percent:Number(e.target.value)})} /></label>
            <label>Görsel<input required value={tier.image} onChange={e => updateTier(i,{image:e.target.value})} /></label>
            <label><input type="checkbox" checked={tier.active} onChange={e => updateTier(i,{active:e.target.checked})} /> Yayında</label>
            {(["startsAt","endsAt"] as const).map(key => <label key={key}>{key === "startsAt" ? "Başlangıç" : "Bitiş"}<input type="datetime-local" value={dateInput(tier[key])} onChange={e => updateTier(i,{[key]:e.target.value ? new Date(e.target.value).toISOString() : null})} /></label>)}
            <button type="button" onClick={() => setConfig({...config,tiers:move(tiers,i,-1)})}>Yukarı taşı</button>
          </fieldset>)}
        </fieldset>
        <fieldset><legend>Ürün rozetleri</legend>
          {([["newDays", "Yeni ürün süresi (gün)", 1, 90], ["salesDays", "Satış dönemi (gün)", 1, 180], ["minSales", "En az net satış", 1, 10000], ["maxRank", "Son gösterilen sıra", 1, 20], ["stockBelow", "Sınırlı stok eşiği", 2, 100]] as const).map(([key, label, min, max]) => (
            <label key={key}>{label}<input type="number" min={min} max={max} required className="admin-form-control" value={(config.badges ?? defaults)[key]}
              onChange={(event) => setConfig({ ...config, badges: { ...(config.badges ?? defaults), [key]: Number(event.target.value) } })} /></label>
          ))}
          <label>Satış ve favori alt sınırı (0 kapatır)<input className="admin-form-control" type="number" min="0" max="100000" required value={config.badges?.socialMin??0} onChange={e=>setConfig({...config,badges:{...(config.badges??defaults),socialMin:Number(e.target.value)}})}/></label>
          <label>Liste fiyatı geçmişi<select className="admin-form-control" value={config.badges?.historyDays??0} onChange={e=>setConfig({...config,badges:{...(config.badges??defaults),historyDays:Number(e.target.value)}})}>
            <option value={0}>Kapalı</option><option value={14}>14 gün</option><option value={30}>30 gün</option>
          </select></label>
          <label><input type="checkbox" checked={config.badges?.showStretch??false} onChange={e=>setConfig({...config,badges:{...(config.badges??defaults),showStretch:e.target.checked}})}/> Esneklik özelliğini göster</label>
          <label>Rozet önceliği<select className="admin-form-control" value={(config.badges ?? defaults).priority.join(",")} onChange={(event) => setConfig({ ...config, badges: { ...(config.badges ?? defaults), priority: event.target.value.split(",") as Rules["priority"] } })}>
            {(["new,bestseller,low_stock", "new,low_stock,bestseller", "bestseller,new,low_stock", "bestseller,low_stock,new", "low_stock,new,bestseller", "low_stock,bestseller,new"] as const).map((value) => <option key={value} value={value}>{value.split(",").map((part) => badgeLabels[part as BadgeKind]).join(" → ")}</option>)}
          </select></label>
          {(Object.keys(badgeLabels) as BadgeKind[]).map((kind) => {
            const hidden = config.badges?.hidden ?? [];
            return <label key={kind}><input type="checkbox" checked={!hidden.includes(kind)}
              onChange={(event) => setConfig({ ...config, badges: { ...(config.badges ?? defaults),
                hidden: event.target.checked ? hidden.filter((value) => value !== kind) : [...hidden, kind],
              } })} /> {badgeLabels[kind]} göster</label>;
          })}
        </fieldset>
        <fieldset>
          <legend>Kategoriye özel ürün özellikleri</legend>
          <label>Kategori<select aria-label="Kategori" className="admin-form-control" value={filterCategory} onChange={(event) => setFilterCategory(event.target.value)}>
            <option value="">Kategori seç</option>
            {options.categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
          </select></label>
          {filterCategory && <label>Sıralı filtreler
            <input className="admin-form-control" key={filterCategory} placeholder="Fiyat, Beden, Renk, Kondisyon, İndirim, Puan, Boy, Kol, Yaka, Kalıp, Materyal, Desen"
              defaultValue={config.filters?.[filterCategory]?.join(", ") ?? ""}
              onChange={(event) => setConfig({ ...config, filters: { ...config.filters, [filterCategory]: event.target.value.split(",").map((field) => field.trim()).filter(Boolean) } })} />
          </label>}
        </fieldset>
        {config.cards.map((row, i) => (
          <fieldset key={i}>
            <legend>Vitrin kartı {i + 1}</legend>
            {([["title", "Başlık"], ["desktop", "Masaüstü görseli"], ["mobile", "Mobil görseli"]] as const).map(([key, label]) => (
              <div key={key}>
                <label>{label}<input className="admin-form-control" required value={row[key]} onChange={(e) => updateCard(i, { [key]: e.target.value })} /></label>
                {key !== "title" && <input type="file" accept="image/jpeg,image/png,image/webp,image/gif" disabled={busy}
                  aria-label={`${label} dosyası`} onChange={(event) => void upload(event.target.files?.[0], (image) => updateCard(i, { [key]: image }))} />}
              </div>
            ))}
            <label>Açıklama<input maxLength={140} value={row.description ?? ""} onChange={e=>updateCard(i,{description:e.target.value})}/></label>
            <div className="editorial-previews">
              {(["desktop","mobile"] as const).map(key=>row[key] && <figure key={key}>
                <figcaption>{key==="desktop"?"Masaüstü":"Mobil"}</figcaption>
                <div data-editorial={row[key].startsWith("/category-images/editorial-")} style={{backgroundImage:`url(${JSON.stringify(row[key])})`}}>{row.title}</div>
              </figure>)}
            </div>
            <label>Hedef<select className="admin-form-control" value={destinations.findIndex(d=>d.target.kind===row.target.kind && (row.target.kind==="link" || row.target.value===d.target.value))}
              onChange={e=>updateCard(i,{target:destinations[Number(e.target.value)].target,editorial:true})}>
              <option disabled value="-1">Hedef kullanılamıyor</option>
              {destinations.map((d,n)=><option key={n} value={n}>{d.label}</option>)}
            </select></label>
            {row.target.kind==="link" && <label>Site içi adres<input required pattern="/.*" value={row.target.value} onChange={e=>updateCard(i,{target:{kind:"link",value:e.target.value}})}/></label>}
            {([["startsAt", "Başlangıç"], ["endsAt", "Bitiş"]] as const).map(([key, label]) => (
              <label key={key}>{label}<input className="admin-form-control" type="datetime-local" value={dateInput(row[key])} onChange={(e) => updateCard(i, { [key]: e.target.value ? new Date(e.target.value).toISOString() : null })} /></label>
            ))}
            <label><input type="checkbox" checked={row.active && (row.target.kind==="campaign" || !!row.editorial)} onChange={(e) => updateCard(i, { editorial:true, active: e.target.checked })} /> Yayında</label>
            {ordering("cards", i)}
          </fieldset>
        ))}
        <button type="button" className="admin-btn" disabled={config.cards.length >= 18} onClick={() => setConfig({ ...config, cards: [...config.cards, { title: "", desktop: "", mobile: "", active: false, startsAt: null, endsAt: null, editorial:true, target: { kind: "list", value: "newest" } }] })}>Vitrin kartı ekle</button>
        {config.shortcuts.map((row, i) => (
          <fieldset key={i}>
            <legend>Kategori kısayolu {i + 1}</legend>
            <label>Kategori<select aria-label="Kategori" className="admin-form-control" value={row.categoryId} disabled={options.requiredCategoryIds.includes(row.categoryId)} onChange={(e) => updateShortcut(i, { categoryId: Number(e.target.value) })}>
              {options.categories.filter(({ id }) => id === row.categoryId || !config.shortcuts.some(({ categoryId }) => categoryId === id)).map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
            </select></label>
            <label>Kapak görseli<input className="admin-form-control" required value={row.image} onChange={(e) => updateShortcut(i, { image: e.target.value })} /></label>
            <input type="file" accept="image/jpeg,image/png,image/webp,image/gif" disabled={busy}
              aria-label="Kapak görseli dosyası" onChange={(event) => void upload(event.target.files?.[0], (image) => updateShortcut(i, { image }))} />
            {ordering("shortcuts", i)}
          </fieldset>
        ))}
        <button type="button" className="admin-btn" disabled={!unused || config.shortcuts.length >= 23} onClick={() => unused && setConfig({ ...config, shortcuts: [...config.shortcuts, { categoryId: unused.id, image: "" }] })}>Kategori kısayolu ekle</button>
        <p role="status">{status}</p>
        <button className="admin-btn admin-btn-primary" disabled={busy} type="submit">Vitrini kaydet</button>
      </div>
    </form>
  );
}
