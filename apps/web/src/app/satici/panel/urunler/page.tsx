import ProductsTable from "./products-table";

export default async function VendorProductsPage({ searchParams }: { searchParams: Promise<{ status?: string; stock?: string }> }) {
  const query = await searchParams;
  return <ProductsTable initialStatus={query.status === "draft" ? "draft" : ""} initialLowStock={query.stock === "low"} />;
}
