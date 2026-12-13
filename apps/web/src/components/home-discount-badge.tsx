"use client";

import { percentDativeSuffix } from "../lib/price-display";
import { useEffect, useRef, useState } from "react";

export default function HomeDiscountBadge({ percent, range }: { percent: number; range?: boolean }) {
  const badge = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(false);

  useEffect(() => {
    const element = badge.current;
    if (!element || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setSeen(true);
      observer.disconnect();
    }, { threshold: 0.5 });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return <span ref={badge} className="badge home-discount-badge" data-seen={seen}><strong>%{percent}</strong> <span>{range ? `${percentDativeSuffix(percent)} VARAN İNDİRİM` : "İNDİRİM"}</span></span>;
}
