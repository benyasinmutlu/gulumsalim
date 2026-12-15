import { expect, it } from "vitest";
import { hostedUrl, readPresentation } from "./checkout-presentation";

const live = "https://api.iyzipay.com";
const page = "https://cpp.iyzipay.com/?token=test&lang=tr";
const sandbox = "https://sandbox-cpp.iyzipay.com/?token=test";
it("binds the exact provider origin and unique session to the configured environment", () => {
  expect(hostedUrl(page, "test", live)).toBe(page);
  expect(hostedUrl(sandbox, "test")).toBe(sandbox);
  expect(hostedUrl(sandbox,"test",live)).toBeNull();
  expect(hostedUrl(page,"test")).toBeNull();
  for(const url of [page+"&token=test",page+"#x","https://cpp.iyzipay.com.invalid/?token=test",
    "http://cpp.iyzipay.com/?token=test","https://u@cpp.iyzipay.com/?token=test","invalid"]) {
    expect(hostedUrl(url,"test",live)).toBeNull();
  }
});
it("resumes valid old envelopes but never derives an address from legacy scripts", () => {
  const raw = JSON.stringify({checkoutFormContent:"ignored", paymentPageUrl:sandbox});
  expect(readPresentation(raw,"test")).toBe(sandbox);
  expect(readPresentation(raw,"different")).toBeNull();
  expect(readPresentation("<script></script>","test")).toBeNull();
});
