"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";

// vendor/boot.php'deki hamburger + overlay mobil menü açma/kapama
// davranışının karşılığı - .hamburger ve .overlay sınıfları CSS'te vardı
// ama hiçbir yerde render edilmiyordu, bu yüzden mobilde sidebar hiç
// açılamıyordu (bkz. re-audit bulgusu).
export default function VendorSidebarToggle() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const [lastPathname, setLastPathname] = useState(pathname);

  // bkz. mağaza UI denetimi VU-21: layout gezinmeler arasında kalıcı olduğu
  // için menü bir linke basıldıktan sonra açık kalıyordu. Yol değişince
  // (geri/ileri dahil) kapanır.
  if (pathname !== lastPathname) {
    setLastPathname(pathname);
    setOpen(false);
  }

  useEffect(() => {
    const sidebar = document.getElementById("vendorSidebar");
    sidebar?.classList.toggle("open", open);
    if (!open || !sidebar) return;
    // Aynı sayfanın linkine basılsa da (yol değişmeden) menü kapansın.
    function onClick(e: MouseEvent) {
      if ((e.target as Element | null)?.closest("a")) setOpen(false);
    }
    sidebar.addEventListener("click", onClick);
    return () => sidebar.removeEventListener("click", onClick);
  }, [open]);

  function toggle(next: boolean) {
    setOpen(next);
  }

  return (
    <>
      <button className="hamburger" onClick={() => toggle(!open)} aria-label="Menü">
        <i className="fas fa-bars" />
      </button>
      {open && <div className="overlay open" onClick={() => toggle(false)} />}
    </>
  );
}
