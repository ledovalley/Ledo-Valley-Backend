import zlib from "zlib";

/*
 * Compress JSON API responses (gzip, or Brotli when the browser supports it).
 * Product lists, orders and banners are mostly repeated text, so they
 * typically shrink to a fraction of their size, which helps on mobile data.
 *
 * Uses Node's built-in zlib, so no extra package is needed. Only affects
 * res.json(); files (invoices), redirects and streams are left alone.
 * Responses under 1 KB aren't worth compressing and are sent as they are.
 */
const MIN_BYTES = 1024;

export const compressJson = (req, res, next) => {
  const originalJson = res.json.bind(res);

  res.json = (body) => {
    try {
      const accept = String(req.headers["accept-encoding"] || "");
      const encoding = /\bbr\b/.test(accept) ? "br" : /\bgzip\b/.test(accept) ? "gzip" : null;

      if (!encoding || req.method === "HEAD" || res.getHeader("Content-Encoding")) {
        return originalJson(body);
      }

      const text = JSON.stringify(body);
      if (text === undefined || Buffer.byteLength(text) < MIN_BYTES) {
        return originalJson(body);
      }

      const compressed =
        encoding === "br"
          ? zlib.brotliCompressSync(text, {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
            })
          : zlib.gzipSync(text, { level: 6 });

      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Encoding", encoding);
      res.setHeader("Content-Length", compressed.length);
      res.vary("Accept-Encoding");
      return res.end(compressed);
    } catch (error) {
      console.error("COMPRESS ERROR:", error?.message || error);
      return originalJson(body);
    }
  };

  next();
};
