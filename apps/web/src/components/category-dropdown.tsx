"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import type { Category } from "../lib/types";

// Arama kutusunun yanındaki "Kategoriler" açılır menüsü - Faz 0'da kurulan
// üst/alt kategori hiyerarşisini (bkz. categories.parentId) kullanır, alt
// kategorisi olan üst kategoriler hover'da yan panelde alt kategorilerini
// gösterir (mockup'taki gibi).
export default function CategoryDropdown({ categories }: { categories: Category[] }) {
  const [open, setOpen] = useState(false);
  const [activeParentId, setActiveParentId] = useState<number | null>(null);
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const topLevel = categories.filter((c) => !c.parentId);
  const childrenByParent = new Map<number, Category[]>();
  for (const c of categories) {
    if (c.parentId) {
      const list = childrenByParent.get(c.parentId) ?? [];
      list.push(c);
      childrenByParent.set(c.parentId, list);
    }
  }

  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, []);

  return (
    <div className="header-cat-wrap" ref={wrapRef} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }} onKeyDown={(event) => {
      if (event.key === "Escape" && open) {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }
    }}>
      <button ref={buttonRef} type="button" className="header-cat-btn" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => { setActiveParentId(null); setOpen(!open); }}>
        Kategoriler <i className="fas fa-chevron-down header-cat-btn-caret" aria-hidden="true" />
      </button>

      {open && (
        <div className="header-cat-panel" id={panelId}>
          <ul className="header-cat-list">
            {topLevel.map((c) => {
              const children = childrenByParent.get(c.id) ?? [];
              return (
                <li
                  key={c.id}
                  className={activeParentId === c.id ? "is-active" : ""}
                  onMouseEnter={() => setActiveParentId(c.id)}
                >
                  <Link href={`/${c.slug}`} onFocus={() => setActiveParentId(c.id)} onClick={() => setOpen(false)}>
                    {c.name}
                    {children.length > 0 && <i className="fas fa-chevron-right header-cat-caret" aria-hidden="true" />}
                  </Link>
                  {children.length > 0 && activeParentId === c.id && (
                    <ul className="header-cat-sub" aria-label={`${c.name} alt kategorileri`}>
                      {children.map((child) => (
                        <li key={child.id}>
                          <Link href={`/${child.slug}`} onClick={() => setOpen(false)}>{child.name}</Link>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
