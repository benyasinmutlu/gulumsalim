import Link from "next/link";

// bkz. kullanıcı isteği (2026-08-02): trendyol.com'daki "İndirim Oranlarına
// Göre Avantajları Keşfet" kartlarının karşılığı - backend'de yeni eklenen
// minDiscountPercent filtresini kullanır (bkz. catalog.repository.ts),
// GERÇEK fiyat farkından hesaplanır (bkz. kullanıcı isteği: "kullanıcıların
// şikayet ettiklerini araştır" - araştırma şişirilmiş/sahte indirim
// yüzdesinin en yaygın pazaryeri şikayeti olduğunu gösterdi, bu yüzden
// burada gösterilen oranlar tamamen gerçek).
const TIERS = [10, 20, 30, 50];

export default function DiscountTiers() {
  return (
    <section className="discount-tiers-section">
      <div className="container-hero">
        <h2 className="section-title" style={{ marginBottom: 16 }}>
          İndirim Oranına Göre Keşfet
        </h2>
        <div className="discount-tiers-grid">
          {TIERS.map((percent) => (
            <Link key={percent} href={`/urunler?minDiscountPercent=${percent}`} className="discount-tier-card">
              <span className="discount-tier-percent">%{percent}</span>
              <span className="discount-tier-label">ve üzeri indirim</span>
            </Link>
          ))}
        </div>
      </div>
    </section>
  );
}
