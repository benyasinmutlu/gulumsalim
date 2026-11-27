import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./reviews.repository", () => ({
  deleteReview: vi.fn(),
  findReviewableOrderItem: vi.fn(),
  insertReview: vi.fn(),
  notifyVendorOfApprovedReview: vi.fn(() => Promise.resolve()),
  updateReviewStatus: vi.fn(),
}));
vi.mock("../catalog/search-index.service", () => ({ syncProductToIndexInBackground: vi.fn() }));

import { syncProductToIndexInBackground } from "../catalog/search-index.service";
import { deleteReview, notifyVendorOfApprovedReview, updateReviewStatus } from "./reviews.repository";
import { moderateProductReview, removeProductReview } from "./reviews.service";

beforeEach(() => {
  vi.clearAllMocks();
});

// bkz. mağaza denetimi VU-23 + listeleme denetimi PL-7.
describe("moderateProductReview", () => {
  it("resyncs the product and notifies the vendor when a review becomes approved", async () => {
    vi.mocked(updateReviewStatus).mockResolvedValue({ id: 1, productId: 42, changed: true });
    await expect(moderateProductReview(1, "approved")).resolves.toMatchObject({ productId: 42 });
    expect(syncProductToIndexInBackground).toHaveBeenCalledWith(42, "review moderation");
    expect(notifyVendorOfApprovedReview).toHaveBeenCalledWith(42);
  });

  it("resyncs but does not notify on reject / unapprove", async () => {
    vi.mocked(updateReviewStatus).mockResolvedValue({ id: 1, productId: 42, changed: true });
    await moderateProductReview(1, "pending");
    expect(syncProductToIndexInBackground).toHaveBeenCalledOnce();
    expect(notifyVendorOfApprovedReview).not.toHaveBeenCalled();
  });

  it("does nothing extra when the status did not change, and returns null for a missing review", async () => {
    vi.mocked(updateReviewStatus).mockResolvedValue({ id: 1, productId: 42, changed: false });
    await moderateProductReview(1, "approved");
    vi.mocked(updateReviewStatus).mockResolvedValue(null);
    await expect(moderateProductReview(2, "approved")).resolves.toBeNull();
    expect(syncProductToIndexInBackground).not.toHaveBeenCalled();
    expect(notifyVendorOfApprovedReview).not.toHaveBeenCalled();
  });
});

describe("removeProductReview", () => {
  it("resyncs the product only when an approved review is deleted", async () => {
    vi.mocked(deleteReview).mockResolvedValue({ id: 1, productId: 42, status: "approved" });
    await expect(removeProductReview(1)).resolves.toBe(true);
    vi.mocked(deleteReview).mockResolvedValue({ id: 2, productId: 43, status: "pending" });
    await expect(removeProductReview(2)).resolves.toBe(true);
    vi.mocked(deleteReview).mockResolvedValue(null);
    await expect(removeProductReview(3)).resolves.toBe(false);
    expect(syncProductToIndexInBackground).toHaveBeenCalledTimes(1);
    expect(syncProductToIndexInBackground).toHaveBeenCalledWith(42, "review deletion");
  });
});
