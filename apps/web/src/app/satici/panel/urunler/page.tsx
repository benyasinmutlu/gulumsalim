import ProductsTable from "./products-table";

// bkz. satıcı paneli denetimi M4: panodaki "?status=active" gibi bağlantılar
// yalnız "draft" için çalışıyordu; tüm ürün durumları desteklenir.
const STATUSES = new Set(["draft", "pending", "active", "inactive", "rejected"]);

export default async function VendorProductsPage({ searchParams }: { searchParams: Promise<{ status?: string; stock?: string; q?: string }> }) {
  const query = await searchParams;
  const status = query.status && STATUSES.has(query.status) ? query.status : "";
  return <ProductsTable initialStatus={status} initialLowStock={query.stock === "low"} initialSearch={(query.q ?? "").slice(0, 100)} />;
}
