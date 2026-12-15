import { expect, it } from "vitest";
import { checkoutPresentation, readPresentation } from "./checkout-presentation";

it("preserves the same provider page on resume and supports legacy rows", () => {
  const content = "<script></script>";
  const paymentPageUrl = "https://cpp.iyzipay.com/?token=test";
  expect(readPresentation(content)).toEqual({ checkoutFormContent: content });
  expect(readPresentation(JSON.stringify(checkoutPresentation(content,paymentPageUrl))))
    .toEqual({ checkoutFormContent: content, paymentPageUrl });
});
it("drops foreign or malformed checkout links", () => {
  for (const url of ["https://cpp.iyzipay.com.invalid/?token=test", "http://cpp.iyzipay.com/?token=test","invalid"]) {
    expect(checkoutPresentation("form", url)).not.toHaveProperty("paymentPageUrl");
  }
});
