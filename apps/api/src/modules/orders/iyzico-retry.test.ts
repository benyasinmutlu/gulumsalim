import { afterEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  retrieve: vi.fn(),
  initialize: vi.fn(),
  refund: vi.fn(),
  refundV2: vi.fn(),
}));

vi.mock("iyzipay", () => ({
  default: class IyzipayMock {
    checkoutFormInitialize = { create: sdk.initialize };
    checkoutForm = { retrieve: sdk.retrieve };
    refund = { create: sdk.refund };
    refundV2 = { create: sdk.refundV2 };
  },
}));

import {
  classifyCheckoutFormResult,
  initializeCheckoutForm,
  IYZICO_INITIALIZE_TIMEOUT_MS,
  IYZICO_RETRIEVE_TIMEOUT_MS,
  IyzicoTimeoutError,
  retrieveCheckoutForm,
} from "./iyzico.client";

describe("iyzico retrieve network retry", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("retries a transient network failure and returns the next successful response", async () => {
    vi.useFakeTimers();
    sdk.retrieve
      .mockImplementationOnce((_request, callback) => callback(Object.assign(new Error("reset"), { code: "ECONNRESET" })))
      .mockImplementationOnce((_request, callback) => callback(null, {
        status: "success",
        paymentStatus: "SUCCESS",
        token: "token-1",
        basketId: "GS1",
        price: "100",
        paidPrice: "100",
      }));

    const resultPromise = retrieveCheckoutForm("token-1");
    await vi.advanceTimersByTimeAsync(300);

    await expect(resultPromise).resolves.toMatchObject({ paymentStatus: "SUCCESS", basketId: "GS1" });
    expect(sdk.retrieve).toHaveBeenCalledTimes(2);
  });

  it("does not retry a provider validation error", async () => {
    sdk.retrieve.mockImplementationOnce((_request, callback) => callback(Object.assign(new Error("invalid"), { code: "EINVAL" })));

    await expect(retrieveCheckoutForm("bad-token")).rejects.toThrow("invalid");
    expect(sdk.retrieve).toHaveBeenCalledTimes(1);
  });

  // bkz. satın alma denetimi PF-1/PF-4: nginx 30 sn'de keser; en fazla 2 × 10 sn.
  it("gives up after two timed-out attempts well under the nginx limit", async () => {
    vi.useFakeTimers();
    sdk.retrieve.mockImplementation(() => undefined); // hiç cevap vermeyen sağlayıcı

    const resultPromise = retrieveCheckoutForm("token-1");
    const assertion = expect(resultPromise).rejects.toBeInstanceOf(IyzicoTimeoutError);
    await vi.advanceTimersByTimeAsync(IYZICO_RETRIEVE_TIMEOUT_MS * 2 + 1_000);
    await assertion;
    expect(sdk.retrieve).toHaveBeenCalledTimes(2);
  });
});

describe("iyzico initialize timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("makes a single attempt and fails after the timeout", async () => {
    vi.useFakeTimers();
    sdk.initialize.mockImplementation(() => undefined);
    const resultPromise = initializeCheckoutForm({});
    const assertion = expect(resultPromise).rejects.toBeInstanceOf(IyzicoTimeoutError);
    await vi.advanceTimersByTimeAsync(IYZICO_INITIALIZE_TIMEOUT_MS + 1);
    await assertion;
    expect(sdk.initialize).toHaveBeenCalledTimes(1);
  });

  it("does not retry a network reset on initialize", async () => {
    sdk.initialize.mockImplementationOnce((_request, callback) => callback(Object.assign(new Error("reset"), { code: "ECONNRESET" })));
    await expect(initializeCheckoutForm({})).rejects.toThrow("reset");
    expect(sdk.initialize).toHaveBeenCalledTimes(1);
  });
});

describe("classifyCheckoutFormResult (PF-1)", () => {
  const expected = { token: "tok", basketId: "GS1" };
  it("treats only a valid FAILURE answer as definitive failure", () => {
    expect(classifyCheckoutFormResult({ status: "success", paymentStatus: "FAILURE", token: "tok", basketId: "GS1" }, expected)).toBe("failure");
    expect(classifyCheckoutFormResult({ status: "failure", paymentStatus: "FAILURE" }, expected)).toBe("unknown");
    expect(classifyCheckoutFormResult({ status: "failure", errorMessage: "Sistem hatası" }, expected)).toBe("unknown");
    expect(classifyCheckoutFormResult("<html>502</html>", expected)).toBe("unknown");
    expect(classifyCheckoutFormResult(null, expected)).toBe("unknown");
    expect(classifyCheckoutFormResult({ status: "success", paymentStatus: "CALLBACK_THREEDS" }, expected)).toBe("unknown");
  });

  it("ignores answers for another token or basket", () => {
    expect(classifyCheckoutFormResult({ status: "success", paymentStatus: "FAILURE", token: "other" }, expected)).toBe("unknown");
    expect(classifyCheckoutFormResult({ status: "success", paymentStatus: "SUCCESS", basketId: "GS2" }, expected)).toBe("unknown");
    expect(classifyCheckoutFormResult({ status: "success", paymentStatus: "SUCCESS", token: "tok" }, expected)).toBe("success");
  });
});
