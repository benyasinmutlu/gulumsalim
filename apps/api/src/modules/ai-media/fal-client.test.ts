import { describe, expect, it, vi } from "vitest";
import { createFalClient, extractVideoUrl, FalError, isTrustedFalMediaUrl, isTrustedFalQueueUrl } from "./fal-client";

const KEY = "test-fal-key-1234567890";
const queued = {
  request_id: "req-1",
  status_url: "https://queue.fal.run/fal-ai/magi-2/requests/req-1/status",
  response_url: "https://queue.fal.run/fal-ai/magi-2/requests/req-1",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("fal client", () => {
  it("submits to the queue with a Key header and returns the request handles", async () => {
    const fetchImpl = vi.fn(async () => json(queued));
    const client = createFalClient({ key: KEY, fetchImpl: fetchImpl as never });
    await expect(client.submit("fal-ai/magi-2/image-to-video", { prompt: "p", image_url: "https://x/y.jpg" })).resolves.toEqual({
      requestId: "req-1",
      statusUrl: queued.status_url,
      responseUrl: queued.response_url,
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://queue.fal.run/fal-ai/magi-2/image-to-video");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Key ${KEY}`);
    expect(JSON.parse(String(init.body))).toEqual({ prompt: "p", image_url: "https://x/y.jpg" });
  });

  it("refuses queue handles that point outside queue.fal.run (no key leak)", async () => {
    const fetchImpl = vi.fn(async () => json({ ...queued, status_url: "https://evil.example/status" }));
    const client = createFalClient({ key: KEY, fetchImpl: fetchImpl as never });
    await expect(client.submit("fal-ai/magi-2/image-to-video", {})).rejects.toMatchObject({ retryable: false });
    await expect(client.status("https://evil.example/status")).rejects.toBeInstanceOf(FalError);
  });

  it("classifies HTTP errors as retryable or permanent", async () => {
    const make = (status: number) => createFalClient({ key: KEY, fetchImpl: (async () => json({}, status)) as never });
    await expect(make(401).submit("a/b", {})).rejects.toMatchObject({ retryable: false, httpStatus: 401 });
    await expect(make(422).submit("a/b", {})).rejects.toMatchObject({ retryable: false });
    await expect(make(429).submit("a/b", {})).rejects.toMatchObject({ retryable: true });
    await expect(make(503).status(queued.status_url)).rejects.toMatchObject({ retryable: true });
    const network = createFalClient({ key: KEY, fetchImpl: (async () => { throw new Error("ECONNRESET"); }) as never });
    await expect(network.status(queued.status_url)).rejects.toMatchObject({ retryable: true });
  });

  it("never sends the key when downloading media and only from fal CDN hosts", async () => {
    const fetchImpl = vi.fn(async () => new Response(Buffer.from("data"), { status: 200 }));
    const client = createFalClient({ key: KEY, fetchImpl: fetchImpl as never });
    await expect(client.downloadVideo("https://v3.fal.media/files/x.mp4")).resolves.toBeInstanceOf(Buffer);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.stringify(init.headers ?? {})).not.toContain(KEY);
    await expect(client.downloadVideo("https://attacker.example/x.mp4")).rejects.toMatchObject({ retryable: false });
  });

  it("reads queue status", async () => {
    const client = createFalClient({ key: KEY, fetchImpl: (async () => json({ status: "IN_PROGRESS" })) as never });
    await expect(client.status(queued.status_url)).resolves.toBe("IN_PROGRESS");
  });
});

describe("url helpers", () => {
  it("extracts the video url from the common output shapes", () => {
    expect(extractVideoUrl({ video: { url: "https://fal.media/a.mp4" } })).toBe("https://fal.media/a.mp4");
    expect(extractVideoUrl({ video_url: "https://fal.media/b.mp4" })).toBe("https://fal.media/b.mp4");
    expect(extractVideoUrl({ videos: [{ url: "https://fal.media/c.mp4" }] })).toBe("https://fal.media/c.mp4");
    expect(extractVideoUrl({ images: [] })).toBeNull();
    expect(extractVideoUrl(null)).toBeNull();
  });

  it("trusts only https fal hosts", () => {
    expect(isTrustedFalQueueUrl("https://queue.fal.run/x")).toBe(true);
    expect(isTrustedFalQueueUrl("http://queue.fal.run/x")).toBe(false);
    expect(isTrustedFalQueueUrl("https://queue.fal.run.evil.com/x")).toBe(false);
    expect(isTrustedFalMediaUrl("https://v3b.fal.media/files/x.mp4")).toBe(true);
    expect(isTrustedFalMediaUrl("https://fal.media.evil.com/x.mp4")).toBe(false);
  });
});
