import { apiFetchJson } from "@/lib/api";
import type { VendorProfile } from "@/lib/types";
import NewProductForm from "./new-product-form";

export default async function NewProductPage() {
  const vendor = await apiFetchJson<VendorProfile>("/vendor/auth/me");
  return <NewProductForm vendorId={vendor.id} />;
}
