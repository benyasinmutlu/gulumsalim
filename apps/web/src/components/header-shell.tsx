"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { Category, CustomerProfile } from "../lib/types";
import SearchBox from "./search-box";
import CategoryDropdown from "./category-dropdown";
import NotificationBell from "./notification-bell";
import AccountMenu from "./account-menu";

interface Props {
  categories: Category[];
  customer: CustomerProfile | null;
  cartCount: number;
  favoriteCount?: number;
  siteName?: string;
}

// Header + kategori nav'ı birlikte "sticky" kalır, aşağı kaydırınca gizlenir,
// yukarı kaydırınca geri gelir - gulumsalim.com'daki #stickyHeaderWrap
// davranışının birebir karşılığı.
export default function HeaderShell({ categories, customer, cartCount, favoriteCount = 0, siteName }: Props) {
  const [hidden, setHidden] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const topLevel = categories.filter((category) => !category.parentId);
  const accountHref = customer ? "/hesabim" : "/giris?redirect=%2Fhesabim";
  const favoritesHref = customer ? "/hesabim/favoriler" : "/giris?redirect=%2Fhesabim%2Ffavoriler";

  useEffect(() => {
    const mobile = window.matchMedia("(max-width: 768px)");
    let lastY = window.scrollY;
    let distance = 0;
    let direction = 0;
    function onScroll() {
      const y = Math.max(0, window.scrollY);
      const delta = y - lastY;
      lastY = y;
      if (!mobile.matches) {
        setHidden(delta > 0 && y > 120);
        return;
      }
      if (y <= 8 || drawer.current?.open || root.current?.matches(":has(.header-search:focus-within, :focus-visible)")) {
        setHidden(false);
        distance = 0;
        return;
      }
      if (!delta) return;
      const nextDirection = Math.sign(delta);
      distance = direction === nextDirection ? distance + delta : delta;
      direction = nextDirection;
      if (distance <= -12) setHidden(false);
      else if (distance >= 16 && y > (root.current?.offsetHeight ?? 100)) setHidden(true);
    }
    function onResize() {
      if (!mobile.matches) drawer.current?.close();
      lastY = window.scrollY;
      distance = 0;
      setHidden(false);
    }
    window.addEventListener("scroll", onScroll, { passive: true });
    mobile.addEventListener("change", onResize);
    return () => {
      window.removeEventListener("scroll", onScroll);
      mobile.removeEventListener("change", onResize);
    };
  }, []);

  return (
    <div ref={root} className={`sticky-header-wrap${hidden ? " header-hidden" : ""}`}>
      <header className="main-header">
        <div className="container-hero header-inner">
          <button type="button" className="mobile-menu-trigger" aria-label="Kategorileri aç"
            aria-haspopup="dialog" aria-expanded={menuOpen} aria-controls="mobile-category-drawer"
            onClick={() => { setHidden(false); drawer.current?.showModal(); setMenuOpen(true); }}>
            <i className="fas fa-bars" aria-hidden="true" />
          </button>
          <Link href="/" className="logo">
            <span className="logo-text">{siteName || "Gülüm Şalım"}</span>
          </Link>

          <div className="header-search">
            <SearchBox categories={categories} />
          </div>

          <div className="header-actions">
            <Link href={accountHref} className="header-icon-labeled header-mobile-account" aria-label="Hesabım">
              <span className="header-icon-wrap"><i className="far fa-user" aria-hidden="true" /></span>
            </Link>
            <div className="header-desktop-account">
              {customer ? <><NotificationBell /><AccountMenu customer={customer} /></> : (
                <Link href={accountHref} className="header-icon-labeled" aria-label="Hesabım">
                  <span className="header-icon-wrap"><i className="far fa-user" aria-hidden="true" /></span>
                  <span>Hesabım</span>
                </Link>
              )}
            </div>
            <Link href={favoritesHref} className="header-icon-labeled header-quick-link" aria-label="Favorilerim">
              <span className="header-icon-wrap">
                <i className="far fa-heart" />
                {favoriteCount > 0 && <span className="cart-badge">{favoriteCount}</span>}
              </span>
              <span>Favorilerim</span>
            </Link>
            <Link href="/sepet" className="header-icon-labeled header-quick-link" aria-label="Sepetim">
              <span className="header-icon-wrap">
                <i className="fas fa-shopping-bag" />
                {cartCount > 0 && <span className="cart-badge">{cartCount}</span>}
              </span>
              <span>Sepetim</span>
            </Link>
          </div>
        </div>
      </header>

      <dialog ref={drawer} id="mobile-category-drawer" className="mobile-category-drawer" aria-labelledby="mobile-category-title"
        onClose={() => setMenuOpen(false)} onClick={(event) => { if (event.target === event.currentTarget) drawer.current?.close(); }}>
        <div className="mobile-category-body">
          <div className="mobile-category-head">
            <h2 id="mobile-category-title">Kategoriler</h2>
            <button autoFocus type="button" aria-label="Kapat" onClick={() => drawer.current?.close()}>×</button>
          </div>
          <nav aria-label="Mobil alışveriş kategorileri">
            <Link href="/urunler" onClick={() => drawer.current?.close()}>Tüm Ürünler</Link>
            {topLevel.map((category) => (
              <Link key={category.id} href={`/${category.slug}`} onClick={() => drawer.current?.close()}>
                {category.name}<i className="fas fa-chevron-right" aria-hidden="true" />
              </Link>
            ))}
            <Link href="/koleksiyonlar" onClick={() => drawer.current?.close()}>Koleksiyonlar</Link>
            <Link href="/urunler?saleOnly=true" onClick={() => drawer.current?.close()}>İndirimli Ürünler</Link>
          </nav>
        </div>
      </dialog>

      <nav className="main-nav" aria-label="Alışveriş kategorileri">
        <div className="container-hero">
          <ul className="nav-list">
            <li className="shop-category-menu">
              <CategoryDropdown categories={categories} />
            </li>
            {topLevel.slice(0, 4).map((category) => (
              <li key={category.id}><Link href={`/${category.slug}`}>{category.name}</Link></li>
            ))}
            <li>
              <Link href="/urunler?sort=newest">Yeni Gelenler</Link>
            </li>
            <li>
              <Link href="/urunler?secondHand=true">Vintage &amp; 2. El</Link>
            </li>
            <li>
              <Link href="/urunler?saleOnly=true" className="nav-sale">
                İndirim
              </Link>
            </li>
          </ul>
        </div>
      </nav>
    </div>
  );
}
