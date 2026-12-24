import crypto from "node:crypto";

const MAX_ITEM_ID_LEN = 64;

const ITEM_ID_PREFIX_BY_TYPE = new Map([
  ["function_call", "fc_"],
  ["custom_tool_call", "ctc_"],
]);

function shortDigest(value) {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function withSuffix(id, suffix) {
  return `${id.slice(0, MAX_ITEM_ID_LEN - suffix.length - 1)}_${suffix}`;
}

export function normalizeResponsesItemId(type, rawId) {
  const prefix = ITEM_ID_PREFIX_BY_TYPE.get(type);
  if (!prefix || typeof rawId !== "string") return rawId;

  const trimmed = rawId.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith(prefix) && trimmed.length > prefix.length &&
      trimmed.length <= MAX_ITEM_ID_LEN && /^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return trimmed;
  }
  const stripped = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed.replace(/^call_/, "");
  const cleaned = stripped.replace(/[^A-Za-z0-9_-]/g, "_");
  const candidate = prefix + (cleaned || shortDigest(trimmed));
  return candidate.length <= MAX_ITEM_ID_LEN ? candidate : withSuffix(candidate, shortDigest(trimmed));
}

export function sanitizeResponsesBody(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.input)) {
    return { body, changed: 0 };
  }

  const reserved = new Set();
  const pending = [];
  const counts = new Map();
  for (const item of body.input) {
    if (typeof item?.id !== "string") continue;
    const normalized = normalizeResponsesItemId(item.type, item.id);
    if (normalized === item.id) {
      reserved.add(item.id);
      continue;
    }
    pending.push({ item, normalized });
    counts.set(normalized, (counts.get(normalized) || 0) + 1);
  }
  for (const { item, normalized } of pending) {
    if (normalized === undefined) {
      delete item.id;
      continue;
    }
    let id = normalized;
    if (reserved.has(id) || counts.get(id) > 1) {
      const seed = JSON.stringify([item.id, item.call_id]);
      let attempt = 0;
      do {
        id = withSuffix(normalized, shortDigest(`${seed}:${attempt++}`));
      } while (reserved.has(id) || counts.has(id));
    }
    item.id = id;
    reserved.add(id);
  }

  return { body, changed: pending.length };
}

export function onRequest(body, ctx) {
  try {
    const { body: next, changed } = sanitizeResponsesBody(body);
    if (changed === 0) return undefined;
    try {
      ctx?.report?.("ready", Math.min(changed, 32768));
    } catch {}
    return next;
  } catch {
    return undefined;
  }
}
