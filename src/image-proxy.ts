import { isIP } from "node:net";
import { apiError, withPartition } from "./http";
import { log } from "./log";

export const IMAGE_PROXY_PATH = "/api/image-proxy";
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 10;
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
const USER_AGENT = "Remit-Image-Proxy/1.0";

type ImageRefusalReason =
  | "Scheme"
  | "Port"
  | "Credentials"
  | "Hostname"
  | "TooManyRedirects"
  | "Upstream"
  | "MediaType"
  | "TooLarge";

class Refusal extends Error {
  constructor(
    readonly reason: ImageRefusalReason,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// The reason only: a host, a URL or an upstream error can identify the email.
const logRefusal = (reason: ImageRefusalReason): void =>
  log.warn("external image refused", { event: "image.refused", reason });

const refused = ({ reason, status, message }: Refusal): Response => {
  logRefusal(reason);
  return apiError(status, "ImageRefused", message, { "Cache-Control": "no-store" });
};

const destination = (value: string): URL => {
  const url = URL.parse(value);
  if (!url) throw new Refusal("Hostname", 400, "Provide an absolute image URL");
  if (!["http:", "https:"].includes(url.protocol))
    throw new Refusal("Scheme", 403, "Scheme refused");
  if (url.port && url.port !== "80" && url.port !== "443")
    throw new Refusal("Port", 403, "Port refused");
  if (url.username || url.password)
    throw new Refusal("Credentials", 403, "URL credentials refused");
  const host = url.hostname.replace(/\.$/, "");
  if (
    isIP(host.replace(/^\[|\]$/g, "")) ||
    !host.includes(".") ||
    /(^|\.)(localhost|local|internal|invalid|test|example|onion)$/.test(host) ||
    host.endsWith(".home.arpa") ||
    !host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    throw new Refusal("Hostname", 403, "Hostname refused");
  url.hostname = host;
  url.hash = "";
  return url;
};

// `fetch` never follows a redirect itself: each step passes `destination` first.
const fetchImage = async (url: URL, signal: AbortSignal): Promise<Response> => {
  let step = url;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    // Workers fetch enforces its own private-network boundary at connection time.
    // Do not use resolveOverride: it cannot pin arbitrary external destinations.
    const response = await fetch(step, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { "User-Agent": USER_AGENT, Accept: "image/*" },
      cache: "no-store",
    });
    if (!REDIRECT_STATUSES.includes(response.status)) return response;
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get("Location");
    const next = location === null ? null : URL.parse(location, step.href);
    if (!next) throw new Refusal("Upstream", 502, "Image upstream refused");
    step = destination(next.href);
  }
  throw new Refusal("TooManyRedirects", 403, "Too many image redirects");
};

// Pull one chunk at a time: no whole-image buffer and no unchecked Content-Length.
const limitedBody = (
  body: ReadableStream<Uint8Array>,
  abort: AbortController,
  timer: ReturnType<typeof setTimeout>,
): ReadableStream<Uint8Array> => {
  const reader = body.getReader();
  let bytes = 0;
  let cancelled = false;
  const cancelUpstream = () => {
    void reader.cancel().catch(() => undefined);
  };
  abort.signal.addEventListener("abort", cancelUpstream, { once: true });
  const cleanup = () => {
    clearTimeout(timer);
    abort.signal.removeEventListener("abort", cancelUpstream);
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        if (abort.signal.aborted) throw new Error("Image deadline exceeded");
        const chunk = await reader.read();
        if (abort.signal.aborted) throw new Error("Image deadline exceeded");
        if (chunk.done) {
          cleanup();
          controller.close();
          return;
        }
        bytes += chunk.value.byteLength;
        if (bytes > IMAGE_MAX_BYTES) throw new Refusal("TooLarge", 413, "Image exceeds size limit");
        controller.enqueue(chunk.value);
      } catch (error) {
        if (!cancelled) logRefusal(error instanceof Refusal ? error.reason : "Upstream");
        cleanup();
        abort.abort();
        await reader.cancel().catch(() => undefined);
        controller.error(new Error("Image stream refused or interrupted"));
      }
    },
    async cancel() {
      cancelled = true;
      cleanup();
      abort.abort();
      await reader.cancel();
    },
  });
};

export const serveImageProxy = async (
  request: Request,
  partitionKey: string,
): Promise<Response> => {
  if (request.method !== "POST") {
    return apiError(405, "MethodNotAllowed", "Load images with POST", {
      Allow: "POST",
      "Cache-Control": "no-store",
    });
  }
  let url: URL;
  try {
    // Invocation logs include request.url: keep the destination only in the body.
    url = destination(await request.text());
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return refused(error);
  }
  log.info("external image requested", { host: url.hostname });
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    let upstream: Response | undefined;
    try {
      upstream = await fetchImage(url, abort.signal);
      if ([408, 429, 500, 502, 503, 504].includes(upstream.status))
        throw new Error("Transient upstream failure");
      if (upstream.status !== 200 || !upstream.body)
        throw new Refusal("Upstream", 502, "Image upstream refused");
      const mime = ((upstream.headers.get("Content-Type") ?? "").split(";")[0] ?? "")
        .trim()
        .toLowerCase();
      if (!/^image\/[a-z0-9!#$&^_.+-]+$/.test(mime) || mime === "image/svg+xml") {
        throw new Refusal("MediaType", 415, "Image MIME refused");
      }
      if (Number(upstream.headers.get("Content-Length")) > IMAGE_MAX_BYTES)
        throw new Refusal("TooLarge", 413, "Image exceeds size limit");
      return withPartition(
        new Response(limitedBody(upstream.body, abort, timer), {
          headers: {
            "Content-Type": mime,
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none'",
          },
        }),
        partitionKey,
      );
    } catch (error) {
      clearTimeout(timer);
      abort.abort();
      await upstream?.body?.cancel().catch(() => undefined);
      if (error instanceof Refusal) return refused(error);
      // Fetch errors can contain the complete tracking URL: never log them.
      log.warn("external image attempt failed", { host: url.hostname, attempt });
      if (attempt === MAX_ATTEMPTS) {
        logRefusal("Upstream");
        return apiError(502, "ImageUnavailable", "Image unavailable after 10 attempts", {
          "Cache-Control": "no-store",
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** (attempt - 1)));
    }
  }
  throw new Error("Unreachable image retry state");
};
