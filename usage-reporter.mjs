import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_GATEWAY_ORIGIN = "http://127.0.0.1:3425";
export const USAGE_ENDPOINT_PATH = "/v1/magpie/usage/requests";
export const DEFAULT_BATCH_SIZE = 100;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_DEBOUNCE_MS = 800;
export const DEFAULT_POLL_INTERVAL_MS = 3_000;
export const DEFAULT_INITIAL_DELAY_MS = 1_500;
export const PENDING_GEN_METADATA_GRACE_MS = 10_000;

export const CONVERSATION_APP_DIRS = [
  "antigravity-cli",
  "antigravity",
  "antigravity-ide",
  "antigravity-idea",
];

export const KNOWN_MODEL_ENUMS = {
  246: "gemini-2.5-pro",
  281: "claude-4-sonnet",
  282: "claude-4-sonnet-thinking",
  290: "claude-4-opus",
  291: "claude-4-opus-thinking",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5-thinking",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5-thinking",
  342: "gpt-oss-120b-medium",
};

export const PLACEHOLDER_MODELS = {
  MODEL_PLACEHOLDER_M532: "gemini-4-neon",
  MODEL_PLACEHOLDER_M534: "gemini-4-neon",
  MODEL_PLACEHOLDER_M535: "gemini-4-neon",
  MODEL_PLACEHOLDER_M537: "gemini-4-neon",
  MODEL_PLACEHOLDER_M525: "gemini-4-hydrogen",
  MODEL_PLACEHOLDER_M528: "gemini-4-hydrogen",
  MODEL_PLACEHOLDER_M530: "gemini-4-hydrogen",
  MODEL_PLACEHOLDER_M427: "gemini-4-carbon",
  MODEL_PLACEHOLDER_M417: "gemini-4-argon",
  MODEL_PLACEHOLDER_M418: "gemini-4-argon",
  MODEL_PLACEHOLDER_M419: "gemini-4-argon",
  MODEL_PLACEHOLDER_M681: "gemini-4-argon",
  MODEL_PLACEHOLDER_M318: "gemini-3.8-flash",
  MODEL_PLACEHOLDER_M320: "gemini-3.8-flash",
  MODEL_PLACEHOLDER_M322: "gemini-3.8-flash",
  MODEL_PLACEHOLDER_M406: "claude-opus-5-5-max",
  MODEL_PLACEHOLDER_M402: "claude-opus-5-5-high",
  MODEL_PLACEHOLDER_M401: "claude-opus-5-5-medium",
  MODEL_PLACEHOLDER_M400: "claude-opus-5-5-low",
  MODEL_PLACEHOLDER_M368: "claude-opus-5-5",
  MODEL_PLACEHOLDER_M407: "claude-sonnet-5-5-max",
  MODEL_PLACEHOLDER_M405: "claude-sonnet-5-5-high",
  MODEL_PLACEHOLDER_M404: "claude-sonnet-5-5-medium",
  MODEL_PLACEHOLDER_M403: "claude-sonnet-5-5-low",
  MODEL_PLACEHOLDER_M26: "claude-opus-4-6-thinking",
  MODEL_PLACEHOLDER_M35: "claude-sonnet-4-6",
  MODEL_PLACEHOLDER_M12: "claude-opus-4-5-thinking",
  MODEL_PLACEHOLDER_M11: "claude-opus-4-5",
  MODEL_PLACEHOLDER_M37: "gemini-3.1-pro",
  MODEL_PLACEHOLDER_M36: "gemini-3.1-pro",
  MODEL_PLACEHOLDER_M50: "gemini-3.1-flash-lite",
  MODEL_PLACEHOLDER_M47: "gemini-3-flash",
  MODEL_PLACEHOLDER_M18: "gemini-3-flash",
  MODEL_GOOGLE_GEMINI_2_5_PRO: "gemini-2.5-pro",
  MODEL_GOOGLE_GEMINI_2_5_FLASH: "gemini-2.5-flash",
  MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING: "gemini-2.5-flash",
  MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE: "gemini-2.5-flash-lite",
  MODEL_OPENAI_GPT_OSS_120B_MEDIUM: "gpt-oss-120b-medium",
};

const SENTINEL_MODELS = new Set([
  "none",
  "null",
  "undefined",
  "unspecified",
  "model_unspecified",
]);

const EFFORT_SUFFIX_RE = /^(.*?)-(xhigh|high|medium|low|minimal|max|ultra)$/i;
const PLACEHOLDER_ENUM_RE = /^MODEL_[A-Z0-9_]+$/i;
const DATE_SUFFIX_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const SQLITE_MAGIC = "SQLite format 3\0";
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function toBytes(raw) {
  if (raw == null) return null;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  const len = buf.length;
  while (pos < len) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, pos };
    }
    shift += 7n;
    if (shift > 70n) return null;
  }
  return null;
}

function toSigned64(val) {
  const masked = val & 0xffffffffffffffffn;
  return masked >= 0x8000000000000000n ? masked - 0x10000000000000000n : masked;
}

function toSigned32(val) {
  const masked = val & 0xffffffffn;
  const signed = masked >= 0x80000000n ? masked - 0x100000000n : masked;
  return Number(signed);
}

function toSafeNonNegInt(val) {
  if (val < 0n) return 0;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : 0;
}

function iterProtoFields(buf, onField) {
  if (!buf || buf.length === 0) return;
  let pos = 0;
  const len = buf.length;
  while (pos < len) {
    const tagRes = readVarint(buf, pos);
    if (!tagRes) return;
    pos = tagRes.pos;
    const fnBig = tagRes.value >> 3n;
    if (fnBig <= 0n || fnBig > 0x1fffffffn) return;
    const fn = Number(fnBig);
    const wt = Number(tagRes.value & 0x07n);
    if (wt === 0) {
      const valRes = readVarint(buf, pos);
      if (!valRes) return;
      pos = valRes.pos;
      onField(fn, wt, valRes.value);
    } else if (wt === 1) {
      if (pos + 8 > len) return;
      onField(fn, wt, buf.subarray(pos, pos + 8));
      pos += 8;
    } else if (wt === 2) {
      const lenRes = readVarint(buf, pos);
      if (!lenRes) return;
      pos = lenRes.pos;
      const size = Number(lenRes.value);
      if (!Number.isSafeInteger(size) || size < 0 || pos + size > len) return;
      onField(fn, wt, buf.subarray(pos, pos + size));
      pos += size;
    } else if (wt === 5) {
      if (pos + 4 > len) return;
      onField(fn, wt, buf.subarray(pos, pos + 4));
      pos += 4;
    } else {
      return;
    }
  }
}

function decodeUtf8(bytes) {
  return utf8Decoder.decode(bytes);
}

function decodeTimestampMs(buf) {
  let seconds = 0n;
  let nanos = 0;
  let saw = false;
  iterProtoFields(buf, (fn, wt, val) => {
    if (fn === 1 && wt === 0) {
      seconds = toSigned64(val);
      saw = true;
    } else if (fn === 2 && wt === 0) {
      nanos = toSigned32(val);
      saw = true;
    }
  });
  if (!saw) return null;
  const ms = Number(seconds) * 1000 + Math.round(nanos / 1_000_000);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function decodeDurationMs(buf) {
  let seconds = 0n;
  let nanos = 0;
  let saw = false;
  iterProtoFields(buf, (fn, wt, val) => {
    if (fn === 1 && wt === 0) {
      seconds = toSigned64(val);
      saw = true;
    } else if (fn === 2 && wt === 0) {
      nanos = toSigned32(val);
      saw = true;
    }
  });
  if (!saw) return null;
  const ms = Number(seconds) * 1000 + Math.round(nanos / 1_000_000);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

export function decodeModelEnum(raw) {
  if (raw == null) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (/^\d+$/.test(trimmed)) {
      return decodeModelEnum(Number(trimmed));
    }
    return PLACEHOLDER_MODELS[trimmed] ?? trimmed;
  }
  const num = typeof raw === "bigint" ? Number(raw) : Number(raw);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (KNOWN_MODEL_ENUMS[num]) return KNOWN_MODEL_ENUMS[num];
  const key = num >= 1000 ? `MODEL_PLACEHOLDER_M${num - 1000}` : `MODEL_PLACEHOLDER_M${num}`;
  return PLACEHOLDER_MODELS[key] ?? key;
}

function rawModelEnum(raw) {
  if (raw == null) return "";
  if (typeof raw === "string" && !/^\d+$/.test(raw.trim())) return raw.trim();
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (KNOWN_MODEL_ENUMS[num]) return `MODEL_ENUM_${num}`;
  return `MODEL_PLACEHOLDER_M${num >= 1000 ? num - 1000 : num}`;
}

function isSentinelModel(name) {
  if (!name || typeof name !== "string") return true;
  const lower = name.trim().toLowerCase();
  return !lower || SENTINEL_MODELS.has(lower);
}

export function isPlaceholderModel(name) {
  if (!name || typeof name !== "string") return true;
  const trimmed = name.trim();
  if (!trimmed || isSentinelModel(trimmed)) return true;
  if (trimmed.toUpperCase().startsWith("MODEL_PLACEHOLDER_")) return true;
  return PLACEHOLDER_ENUM_RE.test(trimmed);
}

function isConcreteModel(name) {
  return Boolean(name && typeof name === "string" && name.trim() && !isPlaceholderModel(name));
}

export function normalizeModel(name) {
  if (!name || typeof name !== "string") return "";
  let clean = name.trim().toLowerCase();
  if (!clean || SENTINEL_MODELS.has(clean)) return "";
  if (clean.includes("/")) {
    const parts = clean.split("/").filter(Boolean);
    if (parts.length > 0) clean = parts[parts.length - 1];
  }
  clean = clean.replace(DATE_SUFFIX_RE, "");
  return clean;
}

function displayEffort(name) {
  return /\((xhigh|high|medium|low|minimal|max|ultra)\)\s*$/i.exec(name)?.[1]?.toLowerCase();
}

function withDisplayEffort(model, displayName) {
  const effort = displayEffort(displayName);
  const normalized = normalizeModel(model);
  if (!normalized || !effort) return normalized;
  return `${splitModelEffort(normalized).baseModel}-${effort}`;
}

function responseModelName(model, displayName) {
  const normalized = normalizeModel(model);
  return splitModelEffort(normalized).effort ? normalized : withDisplayEffort(normalized, displayName);
}

function normalizeDisplayName(name) {
  if (!name || typeof name !== "string") return "";
  const cleaned = name
    .trim()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return withDisplayEffort(cleaned, name);
}

function displayKey(name) {
  return `display:${name.trim().toLowerCase()}`;
}

function learnedName(map, key) {
  const value = map?.get(key);
  return typeof value === "string" ? value : value?.model || "";
}

function lookupPlaceholder(key) {
  if (!key || typeof key !== "string") return "";
  const trimmed = key.trim();
  if (!trimmed || isSentinelModel(trimmed)) return "";
  const upper = trimmed.toUpperCase();
  const stat = PLACEHOLDER_MODELS[trimmed] || PLACEHOLDER_MODELS[upper];
  if (stat) return normalizeModel(stat);
  const knownEnum = /^MODEL_ENUM_(\d+)$/i.exec(trimmed);
  if (knownEnum) return normalizeModel(decodeModelEnum(Number(knownEnum[1])));
  if (/^\d+$/.test(trimmed)) {
    const decoded = decodeModelEnum(Number(trimmed));
    if (decoded && isConcreteModel(decoded)) return normalizeModel(decoded);
  }
  return "";
}

export function resolveAgyModelName({
  responseModel = "",
  model = "",
  extraModelEnum = "",
  displayName = "",
  placeholderMap = null,
} = {}) {
  if (isConcreteModel(responseModel)) {
    return responseModelName(responseModel, displayName);
  }
  if (displayName) {
    const dynamic = learnedName(placeholderMap, displayKey(displayName));
    if (isConcreteModel(dynamic)) return withDisplayEffort(dynamic, displayName);
  }
  const candidates = [model, extraModelEnum, responseModel].filter((key) => !isSentinelModel(key));
  for (const candidate of candidates) {
    const key = candidate.trim();
    const dynamic = learnedName(placeholderMap, key) || learnedName(placeholderMap, key.toUpperCase());
    if (isConcreteModel(dynamic)) return withDisplayEffort(dynamic, displayName);
  }
  for (const candidate of candidates) {
    const mapped = lookupPlaceholder(candidate);
    if (mapped) return withDisplayEffort(mapped, displayName);
    if (isConcreteModel(candidate)) return withDisplayEffort(candidate, displayName);
  }
  const normDisplay = normalizeDisplayName(displayName);
  if (normDisplay && isConcreteModel(normDisplay)) {
    return normDisplay;
  }
  return "";
}

export function splitModelEffort(rawModel) {
  const clean = typeof rawModel === "string" ? rawModel.trim() : "";
  const m = EFFORT_SUFFIX_RE.exec(clean);
  if (m && m[1]) {
    return { baseModel: m[1], effort: m[2].toLowerCase() };
  }
  return { baseModel: clean, effort: null };
}

function decodeModelUsage(buf) {
  let model = "";
  let rawModel = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let requestId = "";
  iterProtoFields(buf, (fn, wt, val) => {
    if (fn === 1 && wt === 0) {
      model = decodeModelEnum(val);
      rawModel = rawModelEnum(val);
    } else if (fn === 1 && wt === 2) {
      const s = decodeUtf8(val).trim();
      if (s) {
        model = decodeModelEnum(s);
        rawModel = rawModelEnum(s);
      }
    } else if (fn === 2 && wt === 0) {
      inputTokens = toSafeNonNegInt(val);
    } else if (fn === 3 && wt === 0) {
      outputTokens = toSafeNonNegInt(val);
    } else if (fn === 5 && wt === 0) {
      cacheReadTokens = toSafeNonNegInt(val);
    } else if ((fn === 7 || fn === 11) && wt === 2) {
      const s = decodeUtf8(val).trim();
      if (s) requestId = s;
    }
  });
  return { model, rawModel, inputTokens, outputTokens, cacheReadTokens, requestId };
}

export function decodeAgyStepMetadata(raw, fallbackIdx = null) {
  const buf = toBytes(raw);
  if (!buf) return null;
  let createdAtMs = null;
  let finishedGeneratingAtMs = null;
  let completedAtMs = null;
  let modelUsage = null;
  let generatorModel = "";
  let rawGeneratorModel = "";
  let stepIndex = fallbackIdx;
  let genMetadataIdx = null;
  let originCascadeId = "";

  iterProtoFields(buf, (fn, wt, val) => {
    if (fn === 1 && wt === 2) {
      createdAtMs = decodeTimestampMs(val);
    } else if (fn === 7 && wt === 2) {
      finishedGeneratingAtMs = decodeTimestampMs(val);
    } else if (fn === 8 && wt === 2) {
      completedAtMs = decodeTimestampMs(val);
    } else if (fn === 9 && wt === 2) {
      modelUsage = decodeModelUsage(val);
    } else if (fn === 11 && wt === 0) {
      generatorModel = decodeModelEnum(val);
      rawGeneratorModel = rawModelEnum(val);
    } else if (fn === 20 && wt === 2) {
      iterProtoFields(val, (sFn, sWt, sVal) => {
        if (sFn === 2 && sWt === 0) {
          stepIndex = toSafeNonNegInt(sVal);
        } else if (sFn === 3 && sWt === 0) {
          genMetadataIdx = toSafeNonNegInt(sVal);
        } else if (sFn === 4 && sWt === 2) {
          const s = decodeUtf8(sVal).trim().toLowerCase();
          if (s) originCascadeId = s;
        }
      });
    }
  });

  return {
    createdAtMs,
    finishedGeneratingAtMs,
    completedAtMs,
    modelUsage,
    generatorModel,
    rawGeneratorModel,
    stepIndex,
    genMetadataIdx,
    originCascadeId,
  };
}

function decodeStringMapEntry(buf) {
  let key = "";
  let value = "";
  iterProtoFields(buf, (fn, wt, val) => {
    if (fn === 1 && wt === 2) key = decodeUtf8(val);
    else if (fn === 2 && wt === 2) value = decodeUtf8(val);
  });
  return { key, value };
}

export function decodeAgyGenMetadata(raw) {
  const buf = toBytes(raw);
  if (!buf) return null;
  let model = "";
  let rawModel = "";
  let usage = null;
  let ttftMs = null;
  let streamingDurationMs = null;
  let responseModel = "";
  let modelDisplayName = "";
  let extraModelEnum = "";
  let rawExtraModelEnum = "";

  iterProtoFields(buf, (fn, wt, val) => {
    if (fn !== 1 || wt !== 2) return;
    iterProtoFields(val, (cFn, cWt, cVal) => {
      if (cFn === 3 && cWt === 0) {
        model = decodeModelEnum(cVal);
        rawModel = rawModelEnum(cVal);
      } else if (cFn === 4 && cWt === 2) {
        usage = decodeModelUsage(cVal);
      } else if (cFn === 11 && cWt === 2) {
        ttftMs = decodeDurationMs(cVal);
      } else if (cFn === 12 && cWt === 2) {
        streamingDurationMs = decodeDurationMs(cVal);
      } else if (cFn === 19 && cWt === 2) {
        responseModel = decodeUtf8(cVal).trim();
      } else if (cFn === 20 && cWt === 2) {
        const entry = decodeStringMapEntry(cVal);
        const k = entry.key.trim().toLowerCase();
        if (k === "model_enum" || k === "model" || k === "model_id") {
          const decoded = decodeModelEnum(entry.value);
          if (decoded) extraModelEnum = decoded;
          rawExtraModelEnum = rawModelEnum(entry.value);
        }
      } else if (cFn === 21 && cWt === 2) {
        modelDisplayName = decodeUtf8(cVal).trim();
      }
    });
  });

  if (!model && !usage && ttftMs == null && streamingDurationMs == null && !responseModel && !modelDisplayName) {
    return null;
  }

  return {
    model,
    rawModel,
    usage,
    ttftMs,
    streamingDurationMs,
    responseModel,
    modelDisplayName,
    extraModelEnum,
    rawExtraModelEnum,
  };
}

function mergeGenPlaceholder(placeholderMap, gm, atMs, fromStep = false) {
  if (!gm || !isConcreteModel(gm.responseModel)) return;
  const resolved = responseModelName(gm.responseModel, gm.modelDisplayName);
  if (!resolved) return;
  const keys = [gm.rawModel, gm.rawExtraModelEnum, gm.usage?.rawModel];
  if (gm.modelDisplayName) keys.push(displayKey(gm.modelDisplayName));
  for (const key of keys) {
    if (!key) continue;
    const trimmed = key.trim();
    if (!trimmed.startsWith("display:") && (!isPlaceholderModel(trimmed) || isSentinelModel(trimmed))) continue;
    const normalizedKey = trimmed.startsWith("display:") ? trimmed : trimmed.toUpperCase();
    const current = placeholderMap.get(normalizedKey);
    if (current) {
      const trusted = current.fromStep === true;
      if (trusted && !fromStep) continue;
      if (trusted === fromStep && current.atMs > atMs) continue;
      if (trusted === fromStep && current.atMs === atMs && current.model >= resolved) continue;
    }
    placeholderMap.set(normalizedKey, { model: resolved, atMs, fromStep });
  }
}

export function matchesAgyStepGenMetadata(stepUsage, gmUsage) {
  if (!stepUsage || !gmUsage) return false;
  const sReq = typeof stepUsage.requestId === "string" ? stepUsage.requestId.trim() : "";
  const gReq = typeof gmUsage.requestId === "string" ? gmUsage.requestId.trim() : "";
  if (sReq && gReq) {
    return sReq === gReq;
  }
  const sIn = stepUsage.inputTokens || 0;
  const sOut = stepUsage.outputTokens || 0;
  const sCache = stepUsage.cacheReadTokens || 0;
  const gIn = gmUsage.inputTokens || 0;
  const gOut = gmUsage.outputTokens || 0;
  const gCache = gmUsage.cacheReadTokens || 0;
  const sNonZero = sIn > 0 || sOut > 0 || sCache > 0;
  const gNonZero = gIn > 0 || gOut > 0 || gCache > 0;
  return sNonZero && gNonZero && sIn === gIn && sOut === gOut && sCache === gCache;
}

export function matchAgyStepGenMetadata(meta, genMap) {
  if (!meta?.modelUsage || !genMap) return null;
  const idx = meta.genMetadataIdx ?? 0;
  const gm = genMap.get(idx);
  if (!gm?.usage) return null;
  return matchesAgyStepGenMetadata(meta.modelUsage, gm.usage) ? gm : null;
}

function hasValidWalHeader(walPath) {
  let fd = null;
  try {
    const st = fs.statSync(walPath);
    if (!st.isFile() || st.size < 32) return false;
    const buf = Buffer.alloc(4);
    fd = fs.openSync(walPath, "r");
    const n = fs.readSync(fd, buf, 0, 4, 0);
    if (n < 4) return false;
    const magic = buf.readUInt32BE(0);
    return magic === 0x377f0682 || magic === 0x377f0683;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function isSqliteReadyForRead(dbPath) {
  let fd = null;
  try {
    const st = fs.statSync(dbPath);
    if (!st.isFile() || st.size < 4096) return false;
    try {
      const jst = fs.statSync(`${dbPath}-journal`);
      if (jst.isFile() && jst.size > 0) return false;
    } catch {}
    const header = Buffer.alloc(100);
    fd = fs.openSync(dbPath, "r");
    const n = fs.readSync(fd, header, 0, 100, 0);
    if (n < 100) return false;
    if (header.subarray(0, 16).toString("ascii") !== SQLITE_MAGIC) return false;
    const pageCount = header.readUInt32BE(28);
    const schemaCookie = header.readUInt32BE(40);
    if (pageCount >= 2 && schemaCookie > 0) return true;
    return hasValidWalHeader(`${dbPath}-wal`);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function toImmutableFileUri(dbPath) {
  const normalized = String(dbPath).replace(/\\/g, "/");
  const isWinDrive = /^[A-Za-z]:\//.test(normalized);
  const parts = normalized.split("/");
  const encoded = parts
    .map((seg, i) => {
      if (i === 0 && isWinDrive && /^[A-Za-z]:$/.test(seg)) return seg;
      return encodeURIComponent(seg);
    })
    .join("/");
  const prefix = isWinDrive ? "file:///" : "file://";
  return `${prefix}${encoded}?mode=ro&immutable=1`;
}

export function openReadOnlyDb(dbPath) {
  let primary = null;
  try {
    primary = new Database(dbPath, { readonly: true });
    primary.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return primary;
  } catch {
    if (primary) {
      try {
        primary.close();
      } catch {}
    }
  }

  let walEmptyOrMissing = false;
  try {
    const walPath = `${dbPath}-wal`;
    if (!fs.existsSync(walPath)) {
      walEmptyOrMissing = true;
    } else {
      walEmptyOrMissing = fs.statSync(walPath).size === 0;
    }
  } catch {
    walEmptyOrMissing = false;
  }

  if (!walEmptyOrMissing) return null;

  let fallback = null;
  try {
    fallback = new Database(toImmutableFileUri(dbPath), { readonly: true });
    fallback.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return fallback;
  } catch {
    if (fallback) {
      try {
        fallback.close();
      } catch {}
    }
    return null;
  }
}

function applyTiming(payload, ttftMs, streamMs) {
  if (ttftMs != null && ttftMs > 0) {
    const tMs = Math.trunc(ttftMs);
    const sMs = streamMs != null && streamMs >= 0 ? Math.trunc(streamMs) : 0;
    payload.ttft_ms = tMs;
    payload.ms = tMs + sMs;
    if (sMs > 0) payload.flow_ms = sMs;
  } else if (streamMs != null && streamMs > 0) {
    const sMs = Math.trunc(streamMs);
    payload.ms = sMs;
    payload.flow_ms = sMs;
  }
}

function pickBetterStepEntry(prev, next) {
  if (!prev) return next;
  const prevHasTiming = prev.payload.ttft_ms != null || prev.payload.ms != null ? 1 : 0;
  const nextHasTiming = next.payload.ttft_ms != null || next.payload.ms != null ? 1 : 0;
  if (nextHasTiming !== prevHasTiming) return nextHasTiming > prevHasTiming ? next : prev;
  const prevConcrete = isConcreteModel(prev.payload.model) ? 1 : 0;
  const nextConcrete = isConcreteModel(next.payload.model) ? 1 : 0;
  if (nextConcrete !== prevConcrete) return nextConcrete > prevConcrete ? next : prev;
  if (next.atMs !== prev.atMs) return next.atMs > prev.atMs ? next : prev;
  const prevTokens = (prev.payload.in || 0) + (prev.payload.out || 0) + (prev.payload.cache_read || 0);
  const nextTokens = (next.payload.in || 0) + (next.payload.out || 0) + (next.payload.cache_read || 0);
  return nextTokens >= prevTokens ? next : prev;
}

export function readConversationUsage(dbPath, agentId, sessionId, fallbackAtMs = 0, nowMs = Date.now(), learnedModels = null) {
  if (!isSqliteReadyForRead(dbPath)) {
    return { records: [], pendingCount: 0, readable: false };
  }
  const db = openReadOnlyDb(dbPath);
  if (!db) {
    return { records: [], pendingCount: 0, readable: false };
  }

  const normCid = String(sessionId || "").trim().toLowerCase();
  const genMap = new Map();
  const placeholderMap = learnedModels || new Map();
  let pendingCount = 0;

  try {
    try {
      const genRows = db.query("SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC").all();
      for (const row of genRows) {
        const gm = decodeAgyGenMetadata(row.data);
        if (!gm) continue;
        genMap.set(Number(row.idx), gm);
      }
    } catch {}

    let stepRows = [];
    try {
      stepRows = db.query("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC").all();
    } catch {
      return { records: [], pendingCount: 0, readable: false };
    }

    const steps = learnedModels ? decodeSteps(stepRows) : Array.from(decodeSteps(stepRows));
    if (!learnedModels) learnFromSteps(genMap, steps, normCid, fallbackAtMs, placeholderMap);
    const candidates = [];
    for (const meta of steps) {
      if (!meta) continue;
      if (meta.originCascadeId && meta.originCascadeId !== normCid) continue;
      const usage = meta.modelUsage;
      if (!usage) continue;
      const total = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens;
      if (total <= 0) continue;

      const atMs = meta.completedAtMs ?? meta.finishedGeneratingAtMs ?? meta.createdAtMs ?? fallbackAtMs;
      if (!atMs || !Number.isFinite(atMs) || atMs <= 0) continue;

      const matchedGm = matchAgyStepGenMetadata(meta, genMap);
      if (
        !matchedGm &&
        meta.genMetadataIdx !== null &&
        !genMap.has(meta.genMetadataIdx) &&
        Math.abs(nowMs - atMs) < PENDING_GEN_METADATA_GRACE_MS
      ) {
        pendingCount += 1;
        continue;
      }

      const rawModelResolved = resolveAgyModelName({
        responseModel: matchedGm?.responseModel || "",
        model: matchedGm?.rawModel || usage.rawModel || meta.rawGeneratorModel || "",
        extraModelEnum: matchedGm?.rawExtraModelEnum || "",
        displayName: matchedGm?.modelDisplayName || "",
        placeholderMap,
      });

      candidates.push({
        stepIndex: meta.stepIndex,
        atMs,
        usage,
        matchedGm,
        resolvedModel: rawModelResolved,
      });
    }

    for (let i = 0; i < candidates.length; i += 1) {
      if (isConcreteModel(candidates[i].resolvedModel)) continue;
      let inferred = "";
      for (let j = i - 1; j >= 0; j -= 1) {
        if (isConcreteModel(candidates[j].resolvedModel)) {
          inferred = candidates[j].resolvedModel;
          break;
        }
      }
      if (!inferred) {
        for (let j = i + 1; j < candidates.length; j += 1) {
          if (isConcreteModel(candidates[j].resolvedModel)) {
            inferred = candidates[j].resolvedModel;
            break;
          }
        }
      }
      if (inferred) {
        candidates[i].resolvedModel = inferred;
      }
    }

    const deduped = new Map();
    for (const item of candidates) {
      const key = `antigravity:${normCid}:${item.stepIndex}`;
      const rawModelClean = String(item.resolvedModel || "unknown").trim() || "unknown";
      const { baseModel, effort } = splitModelEffort(rawModelClean);

      const payload = {
        t: new Date(item.atMs).toISOString(),
        agent: "kettu",
        provider: "antigravity",
        providerAccount: String(agentId),
        model: baseModel,
        req: rawModelClean,
        served: baseModel,
        in: item.usage.inputTokens,
        out: item.usage.outputTokens,
        cache_read: item.usage.cacheReadTokens,
        cache_write: 0,
        status: 200,
        rid: `kettu-agy:${key}`,
        session: normCid,
      };
      if (effort) {
        payload.effort = effort;
      }
      if (item.matchedGm) {
        applyTiming(payload, item.matchedGm.ttftMs, item.matchedGm.streamingDurationMs);
      }

      const entry = { key, atMs: item.atMs, payload };
      deduped.set(key, pickBetterStepEntry(deduped.get(key), entry));
    }

    const records = Array.from(deduped.values()).sort((a, b) => {
      if (a.atMs !== b.atMs) return a.atMs - b.atMs;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });

    return { records, pendingCount, readable: true };
  } finally {
    try {
      db.close();
    } catch {}
  }
}

function* decodeSteps(rows) {
  for (const row of rows) {
    yield decodeAgyStepMetadata(row.metadata, Number(row.idx));
  }
}

function learnFromSteps(genMap, steps, sessionId, fallbackAtMs, learnedModels) {
  const foreign = new Set();
  const localTimes = new Map();
  for (const meta of steps) {
    if (!matchAgyStepGenMetadata(meta, genMap)) continue;
    const idx = meta.genMetadataIdx ?? 0;
    if (meta.originCascadeId && meta.originCascadeId !== sessionId) {
      foreign.add(idx);
      continue;
    }
    const time = meta.completedAtMs ?? meta.finishedGeneratingAtMs ?? meta.createdAtMs ?? 0;
    localTimes.set(idx, Math.max(localTimes.get(idx) || 0, time));
  }
  for (const [idx, gm] of genMap) {
    if (foreign.has(idx) && !localTimes.has(idx)) continue;
    const time = localTimes.get(idx);
    mergeGenPlaceholder(learnedModels, gm, time || fallbackAtMs, time > 0);
  }
}

function learnConversationModels(dbPath, sessionId, fallbackAtMs, learnedModels) {
  if (!isSqliteReadyForRead(dbPath)) return;
  const db = openReadOnlyDb(dbPath);
  if (!db) return;
  try {
    const genMap = new Map();
    for (const row of db.query("SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC").all()) {
      const gm = decodeAgyGenMetadata(row.data);
      if (gm) genMap.set(Number(row.idx), gm);
    }
    const rows = db.query("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC").all();
    learnFromSteps(genMap, decodeSteps(rows), sessionId.toLowerCase(), fallbackAtMs, learnedModels);
  } catch {
  } finally {
    try {
      db.close();
    } catch {}
  }
}

function validateLoopbackOrigin(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:") return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return parsed.origin;
}

export function resolveGatewayOrigin({
  home = os.homedir(),
  env = process.env,
  gatewayUrl = "",
} = {}) {
  const fromArg = validateLoopbackOrigin(gatewayUrl);
  if (fromArg) return fromArg;

  const fromEnv = validateLoopbackOrigin(env?.MAGPIE_GATEWAY);
  if (fromEnv) return fromEnv;

  try {
    const settingsPath = path.join(home, ".kettu", "claude-config", "settings.json");
    if (fs.existsSync(settingsPath)) {
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      const fromSettings = validateLoopbackOrigin(settings?.env?.ANTHROPIC_BASE_URL);
      if (fromSettings) return fromSettings;
    }
  } catch {}

  return DEFAULT_GATEWAY_ORIGIN;
}

export function discoverConversationDbs(agentsDir) {
  const results = [];
  let agentEntries = [];
  try {
    agentEntries = fs.readdirSync(agentsDir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of agentEntries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const agentId = entry.name;
    if (!agentId.startsWith("antigravity~")) continue;

    for (const appDir of CONVERSATION_APP_DIRS) {
      const convDir = path.join(agentsDir, agentId, ".gemini", appDir, "conversations");
      let convEntries = [];
      try {
        convEntries = fs.readdirSync(convDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of convEntries) {
        if (!f.name.endsWith(".db")) continue;
        if (!f.isFile() && !f.isSymbolicLink()) continue;
        const dbPath = path.join(convDir, f.name);
        const sessionId = f.name.slice(0, -3);
        if (!sessionId) continue;
        results.push({ agentId, sessionId, dbPath, convDir });
      }
    }
  }
  return results;
}

export function statSigOf(dbPath) {
  let mainSig = "missing";
  let walSig = "missing";
  let mtimeMs = 0;
  try {
    const st = fs.statSync(dbPath);
    mainSig = `${st.size}:${st.mtimeMs}`;
    mtimeMs = st.mtimeMs;
  } catch {}
  try {
    const wst = fs.statSync(`${dbPath}-wal`);
    walSig = `${wst.size}:${wst.mtimeMs}`;
    if (wst.mtimeMs > mtimeMs) mtimeMs = wst.mtimeMs;
  } catch {}
  return { sig: `${mainSig}|${walSig}`, mtimeMs };
}

export function loadReportedKeys(statePath) {
  try {
    if (!fs.existsSync(statePath)) return new Set();
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!parsed || !Array.isArray(parsed.reported_keys)) return new Set();
    return new Set(parsed.reported_keys.filter((k) => typeof k === "string"));
  } catch {
    return new Set();
  }
}

function loadLearnedModels(statePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return new Map(Object.entries(parsed.learned_models || {}).filter(([key, value]) =>
      (key.startsWith("MODEL_") || key.startsWith("display:")) &&
      value && isConcreteModel(value.model) && Number.isFinite(value.atMs) && value.atMs >= 0
    ));
  } catch {
    return new Map();
  }
}

export function saveReportedKeys(statePath, keysSet, learnedModels = loadLearnedModels(statePath)) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(statePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const content = JSON.stringify({ reported_keys: Array.from(keysSet).sort(), learned_models: Object.fromEntries(learnedModels) }, null, 2) + "\n";
  const retryDelays = [20, 50, 100];
  const retryCodes = new Set(["EPERM", "EBUSY", "EACCES"]);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, 0o600);
    }
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      try {
        fs.renameSync(tmpPath, statePath);
        break;
      } catch (renameErr) {
        if (!retryCodes.has(renameErr?.code) || attempt >= retryDelays.length) {
          throw renameErr;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelays[attempt]);
      }
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function persistUsageState(ctx, statePath) {
  try {
    saveReportedKeys(statePath, ctx.reportedKeys, ctx.learnedModels);
    ctx.stateDirty = false;
  } catch {
    ctx.stateDirty = true;
  }
}

async function postBatch(endpointUrl, payloads, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(endpointUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payloads),
      signal: controller.signal,
    });
    try {
      await res.arrayBuffer();
    } catch {}
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function syncOnce(ctx = {}) {
  const home = ctx.home || os.homedir();
  const env = ctx.env || process.env;
  const agentsDir = ctx.agentsDir || path.join(home, ".kettu", "agents");
  const statePath = ctx.statePath || path.join(home, ".kettu", "magpie-agy-usage-state.json");
  const batchSize = Math.max(1, ctx.batchSize ?? DEFAULT_BATCH_SIZE);
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const nowMs = (ctx.nowFn || Date.now)();
  const sigCache = ctx.sigCache || new Map();

  if (!ctx.reportedKeys) {
    ctx.reportedKeys = loadReportedKeys(statePath);
  }
  const reportedKeys = ctx.reportedKeys;
  if (!ctx.learnedModels) ctx.learnedModels = loadLearnedModels(statePath);
  const learnedModels = ctx.learnedModels;

  const dbs = discoverConversationDbs(agentsDir);
  const toReport = [];
  const dbSigs = [];
  const livePaths = new Set();
  const learnedSigs = new Map();

  const initialModels = JSON.stringify(Array.from(learnedModels));
  for (const info of dbs) {
    const { sig, mtimeMs } = statSigOf(info.dbPath);
    learnedSigs.set(info.dbPath, sig);
    const cached = sigCache.get(info.dbPath);
    if (!ctx.force && cached && !cached.hasPending && cached.sig === sig) continue;
    learnConversationModels(info.dbPath, info.sessionId, mtimeMs, learnedModels);
  }
  if (ctx.stateDirty || JSON.stringify(Array.from(learnedModels)) !== initialModels) {
    persistUsageState(ctx, statePath);
  }

  for (const info of dbs) {
    livePaths.add(info.dbPath);
    const { sig, mtimeMs } = statSigOf(info.dbPath);
    const cached = sigCache.get(info.dbPath);
    if (learnedSigs.get(info.dbPath) !== sig) {
      sigCache.set(info.dbPath, { sig, hasPending: true });
      continue;
    }
    if (!ctx.force && cached && !cached.hasPending && cached.sig === sig) {
      continue;
    }

    const { records, pendingCount, readable } = readConversationUsage(
      info.dbPath,
      info.agentId,
      info.sessionId,
      mtimeMs,
      nowMs,
      learnedModels,
    );
    if (!readable) {
      sigCache.set(info.dbPath, { sig, hasPending: true });
      continue;
    }
    if (statSigOf(info.dbPath).sig !== sig) {
      sigCache.set(info.dbPath, { sig, hasPending: true });
      continue;
    }

    dbSigs.push({ dbPath: info.dbPath, sig, hasPending: pendingCount > 0 });
    for (const rec of records) {
      if (!reportedKeys.has(rec.key)) {
        toReport.push({ ...rec, dbPath: info.dbPath });
      }
    }
  }

  for (const cachedPath of Array.from(sigCache.keys())) {
    if (!livePaths.has(cachedPath)) sigCache.delete(cachedPath);
  }

  toReport.sort((a, b) => {
    if (a.atMs !== b.atMs) return a.atMs - b.atMs;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  if (toReport.length === 0) {
    for (const item of dbSigs) {
      sigCache.set(item.dbPath, { sig: item.sig, hasPending: item.hasPending });
    }
    return { reported: 0, discovered: dbs.length, endpointReached: true };
  }

  const origin = resolveGatewayOrigin({ home, env, gatewayUrl: ctx.gatewayUrl });
  const endpointUrl = `${origin}${USAGE_ENDPOINT_PATH}`;

  let reportedCount = 0;
  const failedDbPaths = new Set();

  for (let start = 0; start < toReport.length; start += batchSize) {
    const chunk = toReport.slice(start, start + batchSize);
    const ok = await postBatch(
      endpointUrl,
      chunk.map((item) => item.payload),
      fetchImpl,
      timeoutMs,
    );
    if (!ok) {
      for (let j = start; j < toReport.length; j += 1) {
        failedDbPaths.add(toReport[j].dbPath);
      }
      for (const item of dbSigs) {
        sigCache.set(item.dbPath, {
          sig: item.sig,
          hasPending: item.hasPending || failedDbPaths.has(item.dbPath),
        });
      }
      return { reported: reportedCount, discovered: dbs.length, endpointReached: false };
    }
    for (const item of chunk) {
      reportedKeys.add(item.key);
    }
    persistUsageState(ctx, statePath);
    reportedCount += chunk.length;
  }

  for (const item of dbSigs) {
    sigCache.set(item.dbPath, { sig: item.sig, hasPending: item.hasPending });
  }

  return { reported: reportedCount, discovered: dbs.length, endpointReached: true };
}

export function startKettuUsageReporter(options = {}) {
  const home = options.home || os.homedir();
  const env = options.env || process.env;
  const agentsDir = options.agentsDir || path.join(home, ".kettu", "agents");
  const statePath = options.statePath || path.join(home, ".kettu", "magpie-agy-usage-state.json");
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;

  const ctx = {
    home,
    env,
    agentsDir,
    statePath,
    gatewayUrl: options.gatewayUrl || "",
    batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    fetchImpl: options.fetchImpl || globalThis.fetch,
    nowFn: options.nowFn || Date.now,
    sigCache: new Map(),
    reportedKeys: null,
  };

  let stopped = false;
  let running = false;
  let rescan = false;
  let debounceTimer = null;
  let initialTimer = null;
  let pollTimer = null;
  const watchers = new Map();

  function scheduleSync() {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runSync();
    }, debounceMs);
    debounceTimer.unref?.();
  }

  function refreshWatchers() {
    if (stopped) return;
    const desiredDirs = new Set([agentsDir]);
    for (const info of discoverConversationDbs(agentsDir)) {
      desiredDirs.add(info.convDir);
    }
    try {
      const entries = fs.readdirSync(agentsDir, { withFileTypes: true });
      for (const entry of entries) {
        if ((!entry.isDirectory() && !entry.isSymbolicLink()) || !entry.name.startsWith("antigravity~")) {
          continue;
        }
        for (const appDir of CONVERSATION_APP_DIRS) {
          const convDir = path.join(agentsDir, entry.name, ".gemini", appDir, "conversations");
          if (fs.existsSync(convDir)) desiredDirs.add(convDir);
        }
      }
    } catch {}

    for (const [dir, watcher] of watchers.entries()) {
      if (!desiredDirs.has(dir)) {
        try {
          watcher.close();
        } catch {}
        watchers.delete(dir);
      }
    }

    for (const dir of desiredDirs) {
      if (watchers.has(dir)) continue;
      try {
        if (!fs.existsSync(dir)) continue;
        const watcher = fs.watch(dir, () => {
          scheduleSync();
        });
        watcher.on?.("error", () => {
          try {
            watcher.close();
          } catch {}
          watchers.delete(dir);
        });
        watchers.set(dir, watcher);
      } catch {}
    }
  }

  async function runSync() {
    if (stopped) return;
    if (running) {
      rescan = true;
      return;
    }
    running = true;
    try {
      refreshWatchers();
      await syncOnce(ctx);
    } catch {
      // Reporter never crashes host plugin process.
    } finally {
      running = false;
      if (rescan && !stopped) {
        rescan = false;
        scheduleSync();
      }
    }
  }

  refreshWatchers();

  initialTimer = setTimeout(() => {
    initialTimer = null;
    void runSync();
  }, initialDelayMs);
  initialTimer.unref?.();

  pollTimer = setInterval(() => {
    void runSync();
  }, pollIntervalMs);
  pollTimer.unref?.();

  return function stop() {
    if (stopped) return;
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const watcher of watchers.values()) {
      try {
        watcher.close();
      } catch {}
    }
    watchers.clear();
  };
}
