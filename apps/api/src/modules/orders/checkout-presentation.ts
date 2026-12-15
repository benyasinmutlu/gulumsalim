// Legacy rows contain raw checkoutFormContent. Keep both provider fields together
// in the same private session field so retries never initialize a second payment.
export function checkoutPresentation(content: string, page?: string) {
  if (page) {
    try {
      const url = new URL(page);
      if (["https://cpp.iyzipay.com", "https://sandbox-cpp.iyzipay.com"].includes(url.origin)
        && !url.username && !url.password && url.searchParams.get("token")) {
        return { checkoutFormContent: content, paymentPageUrl: url.href };
      }
    } catch { /* Missing or invalid optional hosted alternative. */ }
  }
  return { checkoutFormContent: content };
}

export function readPresentation(raw: string) {
  if (!raw.startsWith("{")) return checkoutPresentation(raw);
  try {
    const data = JSON.parse(raw);
    if (typeof data?.checkoutFormContent === "string") {
      return checkoutPresentation(data.checkoutFormContent, data.paymentPageUrl);
    }
  } catch { /* Never inject a corrupt envelope as HTML. */ }
  return checkoutPresentation("");
}
