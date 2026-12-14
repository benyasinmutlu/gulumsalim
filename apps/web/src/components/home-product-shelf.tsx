"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export default function HomeProductShelf({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  const shelf = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; left: number; moved: boolean } | null>(null);
  const next = useRef<HTMLButtonElement>(null);
  const [edges, setEdges] = useState({ back: false, forward: false });

  useEffect(() => {
    const element = shelf.current;
    if (!element) return;
    function measure() {
      if (!element) return;
      const back = element.scrollLeft > 2;
      const forward = element.scrollLeft + element.clientWidth < element.scrollWidth - 2;
      if ((!forward && document.activeElement === next.current)) {
        element.focus({ preventScroll: true });
      }
      setEdges((current) => current.back === back && current.forward === forward ? current : { back, forward });
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    element.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => {
      element.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, [children]);

  function move(direction: number) {
    const element = shelf.current;
    if (!element) return;
    const first = element.children[0];
    const second = element.children[1];
    if (!first || !second) return;
    const step = second.getBoundingClientRect().left - first.getBoundingClientRect().left;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollBy({ left: direction * step, behavior: reduced ? "instant" : "smooth" });
  }

  return (
    <div className="home-railed-products">
      <div id={id} ref={shelf} role="region" aria-label={`${title} ürün rafı`}
        tabIndex={edges.back || edges.forward ? 0 : undefined} className="home-railed-track"
        onDragStart={(event) => event.preventDefault()}
        onPointerDownCapture={(event) => {
          if (event.pointerType !== "mouse" || event.button !== 0) return;
          drag.current = { x: event.clientX, left: event.currentTarget.scrollLeft, moved: false };
        }}
        onPointerMoveCapture={(event) => {
          const start = drag.current;
          if (!start || event.buttons !== 1 || Math.abs(event.clientX - start.x) < 6) return;
          start.moved = true;
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          event.currentTarget.style.scrollSnapType = "none";
          event.currentTarget.scrollLeft = start.left + start.x - event.clientX;
        }}
        onLostPointerCapture={(event) => { event.currentTarget.style.scrollSnapType = ""; }}
        onClickCapture={(event) => {
          if (drag.current?.moved && event.detail) {
            event.preventDefault();
            event.stopPropagation();
          }
          drag.current = null;
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
          event.preventDefault();
          move(event.key === "ArrowLeft" ? -1 : 1);
        }}>
        {children}
      </div>
      {edges.forward && <div className="home-rail-edge home-rail-edge-forward">
        <button ref={next} type="button" aria-label={`${title} sonraki ürün`} aria-controls={id} onClick={() => move(1)}><i className="fas fa-chevron-right" aria-hidden="true" /></button>
      </div>}
    </div>
  );
}
