import { defineHandler } from "void";
import { storage } from "void/storage";

const ALLOWED_EXT: Record<string, string> = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
};

function contentTypeFor(key: string): string | null {
  for (const [ext, ct] of Object.entries(ALLOWED_EXT)) {
    if (key.endsWith(ext)) {
      return ct;
    }
  }
  return null;
}

export const GET = defineHandler(async (c) => {
  const url = new URL(c.req.url);
  const key = url.pathname.replace(/^\/media\/+/, "");
  const contentType = contentTypeFor(key);
  if (!key || key.includes("..") || !contentType) {
    return c.notFound();
  }

  const rangeHeader = c.req.header("range");
  const rangeMatch = rangeHeader ? /^bytes=(\d+)-(\d*)$/.exec(rangeHeader) : null;
  const rangeStart = rangeMatch?.[1] ? Number(rangeMatch[1]) : null;
  const rangeEnd = rangeMatch?.[2] ? Number(rangeMatch[2]) : null;

  const object =
    rangeStart !== null
      ? await storage.get(key, {
          range:
            rangeEnd !== null
              ? { offset: rangeStart, length: rangeEnd - rangeStart + 1 }
              : { offset: rangeStart },
        })
      : await storage.get(key);

  if (!object) {
    return c.notFound();
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("content-type", contentType);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "public, max-age=300");
  headers.set("x-content-type-options", "nosniff");
  headers.set("access-control-allow-origin", "*");

  if (rangeStart !== null && object.size > 0) {
    const end = rangeEnd !== null ? Math.min(rangeEnd, object.size - 1) : object.size - 1;
    headers.set("content-range", `bytes ${rangeStart}-${end}/${object.size}`);
    headers.set("content-length", String(end - rangeStart + 1));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set("content-length", String(object.size));
  return new Response(object.body, { status: 200, headers });
});
