"use client";

import { useEffect, useState } from "react";

// Mobilde konuşma listesi ile açık konuşma aynı anda gösterilmez: konuşma
// kendi görünümünde açılır, "Konuşmalar" ile listeye dönülür.
export function useNarrowScreen(query = "(max-width: 768px)"): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return narrow;
}
