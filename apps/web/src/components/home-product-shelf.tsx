"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export default function HomeProductShelf({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  const shelf = useRef<HTMLDivElement>(null);
  const [atStart, setAtStart] = useState(true);
  const [atEnd, setAtEnd] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    const element = shelf.current;
    if (!element) return;
    const measure = () => {
      setOverflowing(element.scrollWidth > element.clientWidth + 2);
      setAtStart(element.scrollLeft < 2);
      setAtEnd(element.scrollLeft + element.clientWidth >= element.scrollWidth - 2);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, []);

  function move(direction: number) {
    const element = shelf.current;
    if (!element) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollBy({ left: direction * element.clientWidth, behavior: reduced ? "instant" : "smooth" });
  }

  return (
    <div className="home-railed-products">
      {overflowing && <div className="home-railed-controls">
        <button type="button" aria-label={`${title} önceki ürünler`} aria-controls={id} aria-disabled={atStart}
          onClick={() => { if (!atStart) move(-1); }}>←</button>
        <button type="button" aria-label={`${title} sonraki ürünler`} aria-controls={id} aria-disabled={atEnd}
          onClick={() => { if (!atEnd) move(1); }}>→</button>
      </div>}
      <div id={id} ref={shelf} role="region" aria-label={`${title} ürün rafı`} tabIndex={overflowing ? 0 : undefined} className="home-railed-track"
        onScroll={(event) => {
          const { scrollLeft, clientWidth, scrollWidth } = event.currentTarget;
          setAtStart(scrollLeft < 2);
          setAtEnd(scrollLeft + clientWidth >= scrollWidth - 2);
        }}
        onKeyDown={(event) => {
          if (!overflowing || event.target !== event.currentTarget || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
          event.preventDefault();
          move(event.key === "ArrowLeft" ? -1 : 1);
        }}>
        {children}
      </div>
    </div>
  );
}
