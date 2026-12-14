"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchJson } from "@/lib/client-api";
import ProductCard from "./product-card";
import type { ProductListItem, ProductListResponse } from "@/lib/types";
import type { ProductListingParams } from "./product-listing";

interface Props {
  initialItems: ProductListItem[];
  initialCursor: string | null;
  params: ProductListingParams;
  collection?: string;
  store?: string;
  home?: boolean;
}

const historyPages = new Map<string, { items: ProductListItem[]; cursor: string | null; y: number }>();

export default function ProductListingGrid({ initialItems, initialCursor, params, collection, store, home }: Props) {
  const [items, setItems] = useState(initialItems);
  const [cursor, setCursor] = useState(initialCursor);
  const [status, setStatus] = useState<"idle" | "loading" | "failed">("idle");
  const pending = useRef<AbortController | null>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const key = JSON.stringify([collection, store, home, params]);

  useEffect(() => {
    const saved = historyPages.get(key);
    if (saved && saved.items[0]?.id === initialItems[0]?.id) {
      historyPages.delete(key);
      setItems(saved.items);
      setCursor(saved.cursor);
      requestAnimationFrame(() => window.scrollTo({ top: saved.y, behavior: "instant" }));
    }
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [key, initialItems]);

  const load = useCallback(async () => {
    if (!cursor || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus("loading");
    const query = new URLSearchParams({ cursor });
    for (const [name, value] of Object.entries(params)) {
      if (value && name !== "pc" && name !== "cursor") query.set(name, value);
    }
    try {
      const collectionResult = collection ? await fetchJson<{products: ProductListItem[]; nextCursor: string | null}>(
        `${collection}?offset=${encodeURIComponent(cursor)}`, controller.signal) : null;
      const result = collectionResult ? { items: collectionResult.products, nextCursor: collectionResult.nextCursor } : store
        ? (await fetchJson<{ products: ProductListResponse }>(`/vendors/${encodeURIComponent(store)}?${query}`, controller.signal)).products
        : await fetchJson<ProductListResponse>(`/products?${query}&includeTotal=true`, controller.signal);
      if (controller.signal.aborted) return;
      setItems((current) => [...new Map([...current, ...result.items].map((item) => [item.id, item])).values()]);
      setCursor(result.nextCursor === cursor ? null : result.nextCursor);
      setStatus("idle");
    } catch {
      if (!controller.signal.aborted) setStatus("failed");
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }, [cursor, params, store, collection]);

  useEffect(() => {
    if (status !== "idle" || !cursor || !sentinel.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) void load();
    }, { rootMargin: "750px 0px" });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [load, cursor, status]);

  return <>
    {!items.length && <p className="empty-state">Bu filtrede ürün bulunamadı.</p>}
    <div className={collection ? "product-grid collection-products" : "product-grid"} id="productGrid" aria-busy={status === "loading"}
      onClickCapture={(event) => {
        if (!(event.target as HTMLElement).closest("a") || event.ctrlKey || event.metaKey) return;
        if (historyPages.size >= 6) historyPages.delete(historyPages.keys().next().value!);
        historyPages.set(key, { items, cursor, y: window.scrollY });
      }}>
      {items.map((item) => <ProductCard key={item.id} product={item} home={home} />)}
      {status === "loading" && [1,2,3,4].map((id) => <div key={`loading-${id}`} className="catalog-skeleton" aria-hidden />)}
    </div>
    <div ref={sentinel} className="catalog-sentinel" role="status">
      {status === "failed" ? <>Ürünler yüklenemedi. <button className="btn btn-secondary" onClick={load}>Tekrar Dene</button></>
        : <span className="sr-only">{status === "loading" ? "Yükleniyor" : `${items.length} ürün gösteriliyor`}</span>}
    </div>
  </>;
}
