import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

const QuerySchema = z.object({
  u: z.string().min(1).max(4096),
  exp: z.string().regex(/^\d{13}$/),
  sig: z.string().min(20).max(64),
  f: z.string().max(180).optional(),
});

function attachmentName(filename: string): string {
  const fallback = filename.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^[. ]+|[. ]+$/g, "") || "mediadrop-download";
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export const Route = createFileRoute("/api/public/stream")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { isSafeUpstream, sanitizeFilename, verifyMediaUrl } = await import("@/lib/media-proxy.server");
        const requestUrl = new URL(request.url);
        const parsed = QuerySchema.safeParse({
          u: requestUrl.searchParams.get("u") ?? undefined,
          exp: requestUrl.searchParams.get("exp") ?? undefined,
          sig: requestUrl.searchParams.get("sig") ?? undefined,
          f: requestUrl.searchParams.get("f") ?? undefined,
        });
        if (!parsed.success) return new Response("Invalid download link.", { status: 400 });

        const { u: upstreamUrl, exp, sig } = parsed.data;
        const filename = sanitizeFilename(parsed.data.f);
        const signingSecret = process.env["LOVABLE_API_KEY"];
        if (!signingSecret) return new Response("Downloads are temporarily unavailable.", { status: 503 });
        if (!(await verifyMediaUrl(upstreamUrl, exp, filename, sig, signingSecret))) {
          return new Response("This download link has expired or is invalid.", { status: 403 });
        }

        const safeFilename = filename ?? "mediadrop-download.bin";
        let currentUrl = upstreamUrl;
        let upstreamResponse: Response | undefined;
        const upstreamHeaders = new Headers({
          Accept: "video/*, audio/*, application/octet-stream;q=0.9, */*;q=0.8",
        });
        const range = request.headers.get("range");
        if (range && range.length <= 256 && /^bytes=\d*-\d*(?:,\d*-\d*)*$/.test(range)) {
          upstreamHeaders.set("Range", range);
        }

        try {
          for (let redirects = 0; redirects <= 4; redirects += 1) {
            const response = await fetch(currentUrl, {
              method: "GET",
              headers: upstreamHeaders,
              redirect: "manual",
              signal: request.signal,
            });
            if (response.status < 300 || response.status >= 400) {
              upstreamResponse = response;
              break;
            }
            const location = response.headers.get("location");
            if (!location) break;
            const nextUrl = new URL(location, currentUrl).toString();
            if (!isSafeUpstream(nextUrl)) break;
            currentUrl = nextUrl;
          }
        } catch (error) {
          console.warn("Media stream request failed:", error instanceof Error ? error.name : "unknown error");
          return new Response("The source couldn't provide this file. Fetch a fresh link and try again.", {
            status: 502,
            headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
          });
        }

        if (!upstreamResponse || ![200, 206, 416].includes(upstreamResponse.status)) {
          return new Response("The source couldn't provide this file. Fetch a fresh link and try again.", {
            status: 502,
            headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
          });
        }

        const headers = new Headers({
          "Content-Type": upstreamResponse.headers.get("content-type") ?? "application/octet-stream",
          "Content-Disposition": attachmentName(safeFilename),
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        });
        for (const headerName of ["content-length", "content-range", "accept-ranges"]) {
          const value = upstreamResponse.headers.get(headerName);
          if (value) headers.set(headerName, value);
        }
        return new Response(upstreamResponse.body, {
          status: upstreamResponse.status,
          headers,
        });
      },
    },
  },
});