// HuggingFace Inference Providers router — returns binary image
//
// The router is a switchboard in front of many inference providers, addressed as
// `<baseUrl>/<provider>/<providerModelId>`. `providerModelId` is the id the *provider*
// uses — not the Hub model id — so it is resolved through `imageConfig.modelMap`.
//
// The legacy `api-inference.huggingface.co` host is retired (DNS ENOTFOUND) and must not
// be referenced here.
import { nowSec, urlToBase64 } from "./_base.js";
import { PROVIDER_MEDIA } from "../../providers/index.js";

const imageConfig = () => PROVIDER_MEDIA["huggingface"]?.imageConfig || {};
const BASE_URL = imageConfig().baseUrl;
const MODEL_MAP = imageConfig().modelMap || {};

// A plain-object lookup returns inherited truthy values for keys like "toString" or
// "constructor", which would build nonsense URLs. Resolve own keys only.
const lookup = (model) => (Object.hasOwn(MODEL_MAP, model) ? MODEL_MAP[model] : undefined);

// modelMap values are either a bare path (text-to-image) or { path, task, imageField }.
const mappingPath = (entry) => (typeof entry === "string" ? entry : entry.path);
const mappingTask = (entry) => (typeof entry === "string" ? "text-to-image" : entry.task || "text-to-image");
const mappingImageField = (entry) => (typeof entry === "object" && entry.imageField) || "image_urls";
const isFalPath = (entry) => String(mappingPath(entry) || "").startsWith("fal-ai/");

// A connection may point at its own endpoint (self-hosted TGI container). That endpoint
// knows its own model ids, so the router mapping does not apply and the Hub id passes through.
function customBaseUrl(creds) {
  const url = creds?.providerSpecificData?.baseUrl;
  return typeof url === "string" && url.trim() ? url.trim().replace(/\/+$/, "") : null;
}

const customRequests = new WeakSet();

function sourceRefs(body) {
  const refs = []
    .concat(body?.image ?? [])
    .concat(Array.isArray(body?.images) ? body.images : []);
  return refs.filter((ref) => typeof ref === "string" && ref.trim()).map((ref) => ref.trim());
}

async function rawBase64(value) {
  if (/^https?:\/\//i.test(value)) return await urlToBase64(value);
  const match = /^data:image\/[^;]+;base64,(.+)$/i.exec(value);
  return match ? match[1] : value;
}

function falImageRef(value) {
  if (/^https?:\/\//i.test(value) || /^data:/i.test(value)) return value;
  return `data:image/png;base64,${value}`;
}

function falImageSize(size) {
  const match = /^(\d{2,5})x(\d{2,5})$/.exec(String(size || "").trim());
  return match ? { width: Number(match[1]), height: Number(match[2]) } : undefined;
}

function missingImage(model) {
  return new Error(
    `HuggingFace: model "${model}" requires a source image. ` +
      `Send it as "image" (or "images") in the request body.`
  );
}

async function falImageToBase64(image) {
  const url = typeof image === "string" ? image : image?.url;
  if (typeof url !== "string" || !url) return null;
  const match = /^data:[^;]+;base64,(.+)$/i.exec(url);
  if (match) return match[1];
  if (/^https?:\/\//i.test(url)) return await urlToBase64(url);
  return null;
}

export default {
  buildUrl: (model, creds, body) => {
    const override = customBaseUrl(creds);
    if (override) {
      // The model id is client-controlled; on a custom endpoint it lands in a URL path
      // verbatim, so reject traversal/query injection (mirrors sttCore's guard).
      if (model.includes("..") || model.includes("//") || /[?#]/.test(model)) {
        throw new Error(`HuggingFace: invalid model ID "${model}"`);
      }
      if (body && typeof body === "object") customRequests.add(body);
      return `${override}/${model}`;
    }

    const entry = lookup(model);
    if (!entry) {
      throw new Error(
        `HuggingFace: no HuggingFace router mapping for model "${model}". ` +
          `Add it to imageConfig.modelMap in open-sse/providers/registry/huggingface.js, ` +
          `or set a custom base URL on the connection.`
      );
    }
    return `${BASE_URL}/${mappingPath(entry)}`;
  },
  buildHeaders: (creds) => {
    const headers = { "Content-Type": "application/json" };
    const key = creds?.apiKey || creds?.accessToken;
    if (key) headers["Authorization"] = `Bearer ${key}`;
    return headers;
  },
  buildBody: async (model, body) => {
    const entry = lookup(model);
    const task = mappingTask(entry || "");
    const refs = sourceRefs(body);

    if (!entry || !isFalPath(entry) || customRequests.has(body)) {
      if (task === "image-to-image") {
        if (refs.length === 0) throw missingImage(model);
        return { inputs: await rawBase64(refs[0]), parameters: { prompt: body.prompt } };
      }
      return { inputs: body.prompt };
    }

    const req = { prompt: body.prompt, sync_mode: true };
    const n = Number(body.n);
    if (Number.isInteger(n) && n > 1) req.num_images = n;
    const imageSize = falImageSize(body.size);
    if (imageSize) req.image_size = imageSize;
    if (task === "image-to-image") {
      if (refs.length === 0) throw missingImage(model);
      const field = mappingImageField(entry);
      if (field === "image_url") req.image_url = falImageRef(refs[0]);
      else req[field] = refs.map(falImageRef);
    }
    return req;
  },
  // fal paths answer JSON ({ images: [{ url }] }); self-hosted endpoints answer raw image bytes.
  async parseResponse(response) {
    const type = response.headers?.get?.("content-type") || "";
    if (type.includes("application/json")) {
      const json = await response.json();
      const images = Array.isArray(json.images) ? json.images : json.image ? [json.image] : [];
      const data = [];
      for (const image of images) {
        const b64 = await falImageToBase64(image);
        if (b64) data.push({ b64_json: b64 });
      }
      if (data.length === 0) throw new Error("HuggingFace: provider returned no image");
      return { created: nowSec(), data };
    }
    const buf = await response.arrayBuffer();
    const base64 = Buffer.from(buf).toString("base64");
    return { created: nowSec(), data: [{ b64_json: base64 }] };
  },
  normalize: (responseBody) => responseBody,
};
