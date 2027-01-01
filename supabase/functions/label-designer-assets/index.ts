import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { DOMParser } from "npm:@xmldom/xmldom@0.9.12";
import { isPngContainer, isJpegContainer } from "./_shared/raster-images.mjs";
import { fetchSupabase, canonicalStorageKey, extractToken, logStructured, parseRequestBody, readEnv, resolveCorrelationId, resolveTraceContext, withEdgeResponseContext } from "./_shared/mod.mjs";
import { AUTHENTICATED_BROWSER_CORS_HEADERS, resolveCorsPolicy } from "./_shared/cors.mjs";

type JsonRecord = Record<string, unknown>;

const SUPABASE_URL = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
const SUPABASE_ANON_KEY = readEnv("EDGE_SUPABASE_ANON_KEY", ["SUPABASE_ANON_KEY"]);
const SUPABASE_SERVICE_KEY = readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY", [
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERVICE_ROLE_KEY",
]);

const ASSET_BUCKET =
  (readEnv("LABEL_ASSET_BUCKET", ["LABEL_RENDER_ASSETS_BUCKET"]) || "label-render-assets").trim() ||
  "label-render-assets";
const DESIGNER_DIR = (readEnv("LABEL_DESIGNER_ASSETS_DIR", []) || "designer").trim() || "designer";

if (!SUPABASE_URL) {
  logStructured("error", "label_designer_assets.missing_env", {
    service: "label-designer-assets",
    missing_var: "SUPABASE_URL",
  });
}
if (!SUPABASE_ANON_KEY) {
  logStructured("error", "label_designer_assets.missing_env", {
    service: "label-designer-assets",
    missing_var: "SUPABASE_ANON_KEY",
  });
}

const asString = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const asBoolean = (value: unknown) => value === true;

const json = (status: number, body: JsonRecord, corsHeaders: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "content-type": "application/json" } });

const dataUrlToBase64 = (raw: string) => {
  const s = raw.trim();
  const idx = s.indexOf("base64,");
  if (idx === -1) return s;
  return s.slice(idx + "base64,".length).trim();
};

const decodeBase64 = (raw: string): Uint8Array => {
  const b64 = dataUrlToBase64(raw).replace(/\s+/g, "");
  const normalized = b64.replace(/-/g, "+").replace(/_/g, "/");
  const stripped = normalized.replace(/=+$/g, "");
  const padded = stripped + "=".repeat((4 - (stripped.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
};


const BLOCKED_SVG_ACTIVE_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "applet",
  "frame",
  "frameset",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "handler",
  "listener",
  "base",
  "meta",
  "link",
]);

const BLOCKED_SVG_FONT_ELEMENTS = new Set([
  "font",
  "font-face",
  "font-face-src",
  "font-face-uri",
]);

const SVG_URL_ATTRIBUTES = new Set([
  "href",
  "xlink:href",
  "src",
  "srcset",
  "xml:base",
  "base",
  "action",
  "formaction",
  "poster",
  "data",
  "ping",
  "background",
  "dynsrc",
  "lowsrc",
  "codebase",
  "cite",
  "longdesc",
  "profile",
  "usemap",
  "archive",
  "classid",
]);

const SVG_CSS_PRESENTATION_ATTRIBUTES = new Set([
  "style",
  "fill",
  "stroke",
  "clip-path",
  "mask",
  "filter",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
  "shape-outside",
  "offset-path",
  "background",
  "background-image",
]);

const SAFE_INLINE_RASTER_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

const stripCssCommentsOutsideStrings = (raw: string): string => {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      out += ch;
      if (ch === quote || ch === "\n" || ch === "\r" || ch === "\f") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    out += ch;
  }
  return out;
};

type SvgRejection = { reason: string; message: string };

const SVG_REJECTIONS = {
  active: {
    reason: "svg_active_content",
    message: "SVG contains active content that is not allowed.",
  },
  embeddedImage: {
    reason: "svg_embedded_image",
    message: "SVG contains an embedded image. Upload the PNG, JPEG, or WebP directly or use a vector-only SVG.",
  },
  embeddedFont: {
    reason: "svg_embedded_font",
    message: "SVG contains an embedded font. Convert text to vector paths or remove the embedded font.",
  },
  externalRef: {
    reason: "svg_external_reference",
    message: "SVG contains an external reference that is not allowed.",
  },
} as const;

const inspectSvgCssCandidate = (cleaned: string, isCssContext: boolean): SvgRejection | null => {
  if (isCssContext && cleaned.includes("\\")) return SVG_REJECTIONS.externalRef;
  if (/(?:expression\s*\(|-moz-binding|behavior\s*:|javascript\s*:|vbscript\s*:)/i.test(cleaned)) {
    return SVG_REJECTIONS.active;
  }
  if (/@font-face\b/i.test(cleaned)) return SVG_REJECTIONS.embeddedFont;
  if (/@import\b/i.test(cleaned)) return SVG_REJECTIONS.externalRef;
  if (/(?:-webkit-)?image-set\s*\(/i.test(cleaned)) return SVG_REJECTIONS.externalRef;
  if (/data\s*:\s*image\//i.test(cleaned)) {
    if (/data\s*:\s*image\/svg\+xml/i.test(cleaned)) return SVG_REJECTIONS.active;
    return SVG_REJECTIONS.embeddedImage;
  }
  if (/data\s*:/i.test(cleaned)) return SVG_REJECTIONS.active;
  for (const match of cleaned.matchAll(/url\s*\(/gi)) {
    const start = (match.index ?? 0) + match[0].length;
    const closeIdx = cleaned.indexOf(")", start);
    if (closeIdx === -1) return SVG_REJECTIONS.externalRef;
    const target = cleaned.slice(start, closeIdx).trim().replace(/^["']|["']$/g, "").trim();
    if (!target.startsWith("#")) return SVG_REJECTIONS.externalRef;
  }
  return null;
};

const inspectSvgCssOrAttrValue = (raw: string, isCssContext: boolean): SvgRejection | null => {
  const beforeComments = raw.replace(/[\x00-\x1f\x7f]/g, "");
  const beforeErr = inspectSvgCssCandidate(beforeComments, isCssContext);
  if (beforeErr || !isCssContext) return beforeErr;
  const afterOutsideStrings = stripCssCommentsOutsideStrings(raw).replace(/[\x00-\x1f\x7f]/g, "");
  if (afterOutsideStrings !== beforeComments) {
    const err = inspectSvgCssCandidate(afterOutsideStrings, true);
    if (err) return err;
  }
  const afterAllComments = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/[\x00-\x1f\x7f]/g, "");
  if (afterAllComments !== beforeComments && afterAllComments !== afterOutsideStrings) {
    return inspectSvgCssCandidate(afterAllComments, true);
  }
  return null;
};

const inspectSvgDocument = (
  doc: { doctype?: { internalSubset?: string | null } | null; childNodes?: { length: number; [index: number]: any } },
  rawSource: string,
): SvgRejection | null => {
  // Refuse DOCTYPE internal subsets (e.g., <!ATTLIST ...> defaults); plain external DOCTYPE declarations remain allowed.
  if (doc.doctype?.internalSubset && String(doc.doctype.internalSubset).trim().length > 0) {
    return SVG_REJECTIONS.active;
  }
  const rootStart = rawSource.search(/<svg\b/i);
  const prolog = rootStart > 0 ? rawSource.slice(0, rootStart) : rawSource;
  if (/<!DOCTYPE\b[^>]*\[/i.test(prolog)) {
    return SVG_REJECTIONS.active;
  }

  const stack: any[] = [];
  const rootChildren = doc.childNodes;
  if (rootChildren) {
    for (let i = 0; i < rootChildren.length; i += 1) stack.push(rootChildren[i]);
  }
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    // Refuse processing instructions such as <?xml-stylesheet ...?>.
    if (node.nodeType === 7 && String(node.target || "").toLowerCase() !== "xml") {
      return SVG_REJECTIONS.active;
    }
    if (node.nodeType === 1) {
      const localName = String(node.localName || node.nodeName || "").toLowerCase();
      if (BLOCKED_SVG_ACTIVE_ELEMENTS.has(localName)) return SVG_REJECTIONS.active;
      if (BLOCKED_SVG_FONT_ELEMENTS.has(localName)) return SVG_REJECTIONS.embeddedFont;
      if (localName === "style") {
        const cssErr = inspectSvgCssOrAttrValue(String(node.textContent || ""), true);
        if (cssErr) return cssErr;
      }
      const attrs = node.attributes;
      if (attrs) {
        for (let i = 0; i < attrs.length; i += 1) {
          const attr = attrs[i];
          const attrLocal = String(attr.localName || attr.name || "").toLowerCase();
          const attrName = String(attr.name || "").toLowerCase();
          const attrVal = String(attr.value || "");
          if (attrLocal.startsWith("on") || attrName.startsWith("on")) {
            return SVG_REJECTIONS.active;
          }
          if (attrName === "xml:base" || attrLocal === "srcset" || attrName === "srcset") {
            return SVG_REJECTIONS.externalRef;
          }
          if (SVG_URL_ATTRIBUTES.has(attrLocal) || SVG_URL_ATTRIBUTES.has(attrName)) {
            const normalizedRef = attrVal.replace(/[\x00-\x1f\x7f]/g, "").trim();
            if (!normalizedRef.startsWith("#")) {
              if (/^(?:javascript|vbscript)\s*:/i.test(normalizedRef)) return SVG_REJECTIONS.active;
              if (/^data\s*:\s*image\/svg\+xml/i.test(normalizedRef)) return SVG_REJECTIONS.active;
              if (/^data\s*:\s*image\//i.test(normalizedRef)) return SVG_REJECTIONS.embeddedImage;
              if (/^data\s*:/i.test(normalizedRef)) return SVG_REJECTIONS.active;
              return SVG_REJECTIONS.externalRef;
            }
          }
          const valErr = inspectSvgCssOrAttrValue(attrVal, SVG_CSS_PRESENTATION_ATTRIBUTES.has(attrLocal));
          if (valErr) return valErr;
        }
      }
    }
    const children = node.childNodes;
    if (children) {
      for (let i = 0; i < children.length; i += 1) stack.push(children[i]);
    }
  }
  return null;
};

let lastSvgRejection: SvgRejection | null = null;

const imageContentTypeFromBytes = (bytes: Uint8Array, contentType: string): string | null => {
  lastSvgRejection = null;
  if (isPngContainer(bytes)) return "image/png";
  if (isJpegContainer(bytes)) return "image/jpeg";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  try {
    // RFC 7303: BOM > MIME charset > XML declaration/default. Hints choose decoding, never XML validity.
    const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be"
      : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "utf-8" : null;
    let charset: string | undefined;
    for (const parameter of contentType.matchAll(/;\s*([^=;\s]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]*))/g)) {
      if (parameter[1].toLowerCase() === "charset") {
        charset = (parameter[2] ?? parameter[3]).replace(/\\(.)/g, "$1");
        break;
      }
    }
    let declaredEncoding: string | undefined;
    if (!bom && charset === undefined && String.fromCharCode(...bytes.subarray(0, 5)) === "<?xml") {
      // Scan only the leading declaration, bounded by the already-enforced 5 MiB input limit.
      const end = bytes.findIndex((value, index) => value === 0x3f && bytes[index + 1] === 0x3e);
      const declaration = new TextDecoder("windows-1252").decode(bytes.subarray(0, end < 0 ? 0 : end + 2));
      declaredEncoding = /[\t\n\r ]encoding[\t\n\r ]*=[\t\n\r ]*(["'])([^"']*)\1/.exec(declaration)?.[2];
    }
    const decoder = new TextDecoder(bom ?? charset ?? declaredEncoding ?? "utf-8", { fatal: true });
    const source = decoder.decode(bytes);
    const doc = new DOMParser({ onError: () => { throw new Error("Invalid SVG XML"); } })
      .parseFromString(source, "application/xml");
    if (doc.documentElement?.localName !== "svg" || doc.documentElement.namespaceURI !== "http://www.w3.org/2000/svg") {
      return null;
    }
    const rejection = inspectSvgDocument(doc, source);
    if (rejection) {
      lastSvgRejection = rejection;
      return null;
    }
    return `image/svg+xml${!bom && charset !== undefined ? `; charset=${decoder.encoding}` : ""}`;
  } catch {
    return null;
  }
};

const normalizeStoredMime = (raw: string): string => {
  const mime = raw.split(";", 1)[0].trim().toLowerCase();
  return mime === "image/jpg" ? "image/jpeg" : mime;
};

const readStoredContentType = async (bucketApi: any, path: string): Promise<string> => {
  try {
    if (typeof bucketApi.info === "function") {
      const { data, error } = await bucketApi.info(path);
      if (!error && data) {
        const raw = asString(data.contentType ?? data.content_type ?? data.metadata?.mimetype);
        if (raw) return normalizeStoredMime(raw);
      }
    }
  } catch {
    // Fall back to list or fail closed below.
  }
  try {
    if (typeof bucketApi.list === "function") {
      const slash = path.lastIndexOf("/");
      const folder = slash >= 0 ? path.slice(0, slash) : "";
      const fileName = slash >= 0 ? path.slice(slash + 1) : path;
      const { data, error } = await bucketApi.list(folder, { limit: 100, search: fileName });
      if (!error && Array.isArray(data)) {
        const match = data.find((entry: any) => entry?.name === fileName);
        const raw = asString(match?.metadata?.mimetype ?? match?.content_type ?? match?.contentType);
        if (raw) return normalizeStoredMime(raw);
      }
    }
  } catch {
    // Fail closed to forced attachment download.
  }
  return "";
};

const sanitizeFileName = (raw: string) => {
  const base = raw.trim();
  const last = base.split(/[\\/]/).pop() ?? "";
  const cleaned = last
    .replace(/[^\w.\- ]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 120);
};

const createUserClient = (token: string) => {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) throw new Error("missing_supabase_config");
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: { schema: "api" },
    global: { fetch: fetchSupabase, headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY } },
    accessToken: async () => token,
  });
};

const createStorageClient = (token: string) => {
  if (!SUPABASE_URL) throw new Error("missing_supabase_config");
  if (SUPABASE_SERVICE_KEY) {
    return createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
      global: { fetch: fetchSupabase },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      db: { schema: "api" },
    });
  }
  return createUserClient(token);
};

type RequestBody =
  | { mode: "list"; user_jwt: string }
  | { mode: "signed_url"; user_jwt: string; path: string; expires_seconds?: number }
  | {
    mode: "upload";
    user_jwt: string;
    file_name: string;
    content_type?: string;
    file_base64: string;
  }
  | { mode: "delete"; user_jwt: string; path: string };

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))(async (req: Request): Promise<Response> => {
  const correlationId = resolveCorrelationId(req);
  const trace = resolveTraceContext(req, correlationId);
  const cors = resolveCorsPolicy(req, {
    hostedAllowedOrigins: readEnv("API_GATEWAY_CORS_ALLOW_ORIGINS"),
    localAllowedOrigins: readEnv("PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS"),
    allowedMethods: ["POST", "OPTIONS"],
    allowedHeaders: AUTHENTICATED_BROWSER_CORS_HEADERS,
  });
  const corsHeaders: Record<string, string> = {
    ...cors.headers,
    "x-correlation-id": correlationId,
    ...(trace.traceparent ? { traceparent: trace.traceparent } : {}),
    ...(trace.tracestate ? { tracestate: trace.tracestate } : {}),
  };
  const rejectWithLog = (status: number, code: string, message: string, error: unknown) => {
    logStructured("error", "label_designer_assets.request_failed", {
      service: "label-designer-assets",
      correlation_id: correlationId,
      trace_id: trace.trace_id,
      span_id: trace.span_id,
      code,
      error,
    });
    return json(status, { ok: false, error: { code, message }, correlation_id: correlationId }, corsHeaders);
  };

  if (cors.isCorsRequest && !cors.allowed) {
    if (cors.reason === "method_not_allowed" && req.method !== "OPTIONS") {
      return json(405, { ok: false, error: { code: "method_not_allowed" }, correlation_id: correlationId }, corsHeaders);
    }
    return json(403, { ok: false, error: { code: "origin_not_allowed" }, correlation_id: correlationId }, corsHeaders);
  }
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json(405, { ok: false, error: { code: "method_not_allowed" } }, corsHeaders);

  // Gateway JWT verification is disabled for browser compatibility with the
  // current key plane. This handler validates the signed-in user's JWT through
  // the canonical API/RLS path before performing any asset operation.
  const headerToken = extractToken(req, { prefer: "authorization", allowWebhookHeader: false, allowQueryParam: false });
  if (!headerToken) {
    return json(403, { ok: false, error: { code: "auth_required", message: "Authentication required" } }, corsHeaders);
  }

  let payload: unknown;
  try {
    // Cap the request stream before parsing (5 MiB binary file ~= 6.7 MiB base64 + JSON envelope).
    payload = (await parseRequestBody(req, { maxBytes: 8 * 1024 * 1024 })).json;
  } catch (error) {
    if ((error as { status?: number })?.status === 413) {
      return json(413, { ok: false, error: { code: "payload_too_large" } }, corsHeaders);
    }
    return rejectWithLog(400, "invalid_json", "Invalid JSON payload", error);
  }

  const mode = asString((payload as any)?.mode);
  const bodyUserJwt = asString((payload as any)?.user_jwt);
  if (!mode) return json(400, { ok: false, error: { code: "mode_required" } }, corsHeaders);

  try {
    const tryWhoami = async (jwt: string) => {
      const user = createUserClient(jwt);
      return await user.rpc("label_designer_whoami").single();
    };

    const headerRes = headerToken ? await tryWhoami(headerToken) : ({ data: null, error: null } as any);
    const headerOk = !!(headerRes?.data && (headerRes.data as any).ok === true);
    const authResult = !headerOk && bodyUserJwt ? await tryWhoami(bodyUserJwt) : headerRes;
    const who = authResult?.data;
    const whoErr = authResult?.error;
    if (whoErr || !who || (who as any).ok !== true) {
      return rejectWithLog(403, "org_required", "Authentication required", whoErr ?? who?.error);
    }
    const orgId = asString((who as any).organization_id);
    if (!orgId) {
      return json(403, { ok: false, error: { code: "org_required", message: "Organization context required" } }, corsHeaders);
    }
    const canRead = asBoolean((who as any).can_read);
    const canWrite = asBoolean((who as any).can_write);
    const requiresWrite = mode === "upload" || mode === "delete";
    if (requiresWrite && !canWrite) {
      return json(
        403,
        { ok: false, error: { code: "access_denied", message: "label_design.write capability is required" } },
        corsHeaders,
      );
    }
    if (!requiresWrite && !canRead && !canWrite) {
      return json(
        403,
        { ok: false, error: { code: "access_denied", message: "label_design.read capability is required" } },
        corsHeaders,
      );
    }

    const effectiveUserJwt = headerOk ? headerToken : bodyUserJwt;
    if (!effectiveUserJwt) {
      return json(403, { ok: false, error: { code: "auth_required", message: "Authentication required" } }, corsHeaders);
    }
    const user = createUserClient(effectiveUserJwt);
    const storageClient = createStorageClient(effectiveUserJwt);

    const typed = payload as RequestBody;

    if (typed.mode === "list") {
      const prefix = `${orgId}/${DESIGNER_DIR}`;
      const { data, error } = await storageClient.storage.from(ASSET_BUCKET).list(prefix, { limit: 200 });
      if (error) return rejectWithLog(400, "list_failed", "Could not list assets", error);
      const assets = (data ?? [])
        .filter((o) => o && typeof o.name === "string" && o.name.trim().length > 0)
        .map((o) => ({ name: o.name, path: `${prefix}/${o.name}` }));
      return json(200, { ok: true, assets }, corsHeaders);
    }

    if (typed.mode === "signed_url") {
      const rawPath = typed.path;
      const expires = Number((typed as any).expires_seconds ?? 60);
      if (!rawPath) return json(400, { ok: false, error: { code: "path_required" } }, corsHeaders);
      const path = canonicalStorageKey(rawPath, orgId, { allowShared: true });
      if (!path || (path.startsWith(`${orgId}/`) && !path.startsWith(`${orgId}/${DESIGNER_DIR}/`))) {
        return json(403, { ok: false, error: { code: "forbidden_path" } }, corsHeaders);
      }
      const ttl = Number.isFinite(expires) && expires > 0 ? Math.min(600, Math.floor(expires)) : 60;
      const bucketApi = storageClient.storage.from(ASSET_BUCKET);
      // Decide forced download from stored content type (fail closed), never from the file extension alone.
      const storedMime = await readStoredContentType(bucketApi, path);
      const forceDownload = !storedMime || !SAFE_INLINE_RASTER_MIMES.has(storedMime);
      const { data, error } = forceDownload
        ? await bucketApi.createSignedUrls([path], ttl, { download: true })
        : await bucketApi.createSignedUrls([path], ttl);
      const signed = data?.[0];
      if (error || !signed?.signedUrl) {
        return rejectWithLog(400, "signed_url_failed", "Could not create a signed URL", error ?? signed?.error ?? "Missing signed URL");
      }
      return json(200, { ok: true, signed_url: signed.signedUrl }, corsHeaders);
    }

    if (typed.mode === "upload") {
      const fileNameRaw = asString((typed as any).file_name);
      const fileBase64 = asString((typed as any).file_base64);
      let contentType = asString((typed as any).content_type) || "application/octet-stream";
      if (!fileNameRaw) return json(400, { ok: false, error: { code: "file_name_required" } }, corsHeaders);
      if (!fileBase64) return json(400, { ok: false, error: { code: "file_base64_required" } }, corsHeaders);

      const safeName = sanitizeFileName(fileNameRaw);
      if (!safeName || safeName === "." || safeName === "..") {
        return json(400, { ok: false, error: { code: "invalid_file_name" } }, corsHeaders);
      }

      let bytes: Uint8Array;
      try {
        bytes = decodeBase64(fileBase64);
      } catch {
        return json(400, { ok: false, error: { code: "invalid_file_base64" } }, corsHeaders);
      }
      if (bytes.length === 0) return json(400, { ok: false, error: { code: "empty_file" } }, corsHeaders);
      if (bytes.length > 5 * 1024 * 1024) {
        return json(413, { ok: false, error: { code: "file_too_large", message: "Max 5MB" } }, corsHeaders);
      }
      const mime = contentType.split(";", 1)[0].trim().toLowerCase();
      const declaredMime = mime === "image/jpg" ? "image/jpeg" : mime;
      const detectedType = imageContentTypeFromBytes(bytes, contentType);
      const svgRejection = lastSvgRejection;
      if (!detectedType) {
        return json(
          400,
          {
            ok: false,
            error: svgRejection
              ? { code: "invalid_image", reason: svgRejection.reason, message: svgRejection.message }
              : { code: "invalid_image" },
          },
          corsHeaders,
        );
      }
      const detectedMime = detectedType.split(";", 1)[0];
      if (declaredMime !== "application/octet-stream" && detectedMime !== declaredMime) {
        return json(400, { ok: false, error: { code: "image_mime_mismatch" } }, corsHeaders);
      }
      if (detectedMime === "image/svg+xml" && /\.(png|jpe?g|webp)$/i.test(safeName)) {
        return json(
          400,
          { ok: false, error: { code: "image_mime_mismatch", message: "SVG file name cannot use a raster image extension." } },
          corsHeaders,
        );
      }
      contentType = detectedType;

      const path = `${orgId}/${DESIGNER_DIR}/${safeName}`;
      const { error } = await storageClient.storage.from(ASSET_BUCKET).upload(path, new Blob([bytes], { type: contentType }), {
        contentType,
        upsert: true,
      });
      if (error) return rejectWithLog(400, "upload_failed", "Could not upload asset", error);
      return json(200, { ok: true, path }, corsHeaders);
    }

    if (typed.mode === "delete") {
      if (!typed.path) return json(400, { ok: false, error: { code: "path_required" } }, corsHeaders);
      const path = canonicalStorageKey(typed.path, orgId, { write: true });
      if (!path?.startsWith(`${orgId}/${DESIGNER_DIR}/`)) {
        return json(403, { ok: false, error: { code: "forbidden_path" } }, corsHeaders);
      }
      const { error } = await storageClient.storage.from(ASSET_BUCKET).remove([path]);
      if (error) return rejectWithLog(400, "delete_failed", "Could not delete asset", error);
      return json(200, { ok: true }, corsHeaders);
    }

    return json(400, { ok: false, error: { code: "unknown_mode" } }, corsHeaders);
  } catch (error) {
    return rejectWithLog(500, "internal_error", "Could not complete asset request", error);
  }
}));
