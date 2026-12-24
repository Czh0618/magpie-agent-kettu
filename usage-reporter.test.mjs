import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agent } from "./agent.js";
import {
  DEFAULT_GATEWAY_ORIGIN,
  PENDING_GEN_METADATA_GRACE_MS,
  decodeModelEnum,
  readConversationUsage,
  resolveAgyModelName,
  resolveGatewayOrigin,
  syncOnce,
  toImmutableFileUri,
} from "./usage-reporter.mjs";

function encVarint(val) {
  let v = typeof val === "bigint" ? val : BigInt(val);
  if (v < 0n) v &= 0xffffffffffffffffn;
  const out = [];
  while (true) {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) {
      out.push(b | 0x80);
    } else {
      out.push(b);
      break;
    }
  }
  return Uint8Array.from(out);
}

function concatBytes(...chunks) {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function encFieldVarint(fn, val) {
  return concatBytes(encVarint((fn << 3) | 0), encVarint(val));
}

function encFieldBytes(fn, bytes) {
  return concatBytes(encVarint((fn << 3) | 2), encVarint(bytes.length), bytes);
}

function encFieldString(fn, str) {
  return encFieldBytes(fn, new TextEncoder().encode(str));
}

function encTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return concatBytes(encFieldVarint(1, sec), encFieldVarint(2, nanos));
}

function encDuration(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return concatBytes(encFieldVarint(1, sec), encFieldVarint(2, nanos));
}

function encModelUsage({ modelEnum, modelStr, inp = 0, out = 0, cacheRead = 0, requestId = "", reqIdFn = 7 }) {
  const parts = [];
  if (modelEnum != null) parts.push(encFieldVarint(1, modelEnum));
  if (modelStr) parts.push(encFieldString(1, modelStr));
  if (inp) parts.push(encFieldVarint(2, inp));
  if (out) parts.push(encFieldVarint(3, out));
  if (cacheRead) parts.push(encFieldVarint(5, cacheRead));
  if (requestId) parts.push(encFieldString(reqIdFn, requestId));
  return concatBytes(...parts);
}

function encStepMetadata({ createdAtMs, completedAtMs, usage, generatorModelEnum, stepIndex, gmIdx, originCascadeId }) {
  const parts = [];
  if (createdAtMs != null) parts.push(encFieldBytes(1, encTimestamp(createdAtMs)));
  if (completedAtMs != null) parts.push(encFieldBytes(8, encTimestamp(completedAtMs)));
  if (usage) parts.push(encFieldBytes(9, usage));
  if (generatorModelEnum != null) parts.push(encFieldVarint(11, generatorModelEnum));
  const sub = [];
  if (stepIndex != null) sub.push(encFieldVarint(2, stepIndex));
  if (gmIdx != null) sub.push(encFieldVarint(3, gmIdx));
  if (originCascadeId) sub.push(encFieldString(4, originCascadeId));
  if (sub.length > 0) parts.push(encFieldBytes(20, concatBytes(...sub)));
  return concatBytes(...parts);
}

function encGenMetadata({ modelEnum, usage, ttftMs, streamMs, responseModel, displayName, extraEntries = [] }) {
  const chat = [];
  if (modelEnum != null) chat.push(encFieldVarint(3, modelEnum));
  if (usage) chat.push(encFieldBytes(4, usage));
  if (ttftMs != null) chat.push(encFieldBytes(11, encDuration(ttftMs)));
  if (streamMs != null) chat.push(encFieldBytes(12, encDuration(streamMs)));
  if (responseModel) chat.push(encFieldString(19, responseModel));
  for (const [k, v] of extraEntries) {
    chat.push(encFieldBytes(20, concatBytes(encFieldString(1, k), encFieldString(2, v))));
  }
  if (displayName) chat.push(encFieldString(21, displayName));
  return encFieldBytes(1, concatBytes(...chat));
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kettu-magpie-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kettu-magpie-test-"));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createConvDb(dbPath, { wal = false } = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  if (wal) {
    db.exec("PRAGMA journal_mode=WAL;");
  }
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);");
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);");
  return db;
}

describe("usage-reporter.mjs", () => {
  test("does not learn a foreign step's model for local or neighboring sessions", async () => {
    await withTempDirAsync(async (home) => {
      const dir = path.join(home, ".kettu", "agents", "antigravity~team", ".gemini", "antigravity-cli", "conversations");
      const usage = encModelUsage({ modelEnum: 1559, inp: 3, requestId: "copied" });
      const local = encModelUsage({ modelEnum: 1559, inp: 4, requestId: "local" });
      const completedAtMs = 1700000000000;
      for (const name of ["one", "two"]) {
        const db = createConvDb(path.join(dir, name + ".db"));
        if (name === "one") {
          db.query("INSERT INTO gen_metadata VALUES (?, ?)").run(0,
            encGenMetadata({ modelEnum: 1559, usage, responseModel: "foreign-high" }));
          db.query("INSERT INTO steps VALUES (?, ?)").run(0,
            encStepMetadata({ usage, completedAtMs, originCascadeId: "foreign" }));
        }
        db.query("INSERT INTO steps VALUES (?, ?)").run(1,
          encStepMetadata({ usage: local, completedAtMs, gmIdx: 1 }));
        db.close();
      }
      const result = readConversationUsage(path.join(dir, "one.db"), "antigravity~team", "one");
      expect(result.records[0].payload.req).toBe("unknown");
      const sent = [];
      await syncOnce({ home, fetchImpl: async (_, init) => {
        sent.push(...JSON.parse(init.body));
        return new Response("{}");
      } });
      expect(sent.map((item) => item.req)).toEqual(["unknown", "unknown"]);
    });
  });

  test("fills a missing response effort from the display name without overriding an explicit effort", () => {
    const displayName = "Gemini Neon (XHigh)";
    expect(resolveAgyModelName({ responseModel: "gemini-4-neon", displayName })).toBe("gemini-4-neon-xhigh");
    expect(resolveAgyModelName({ responseModel: "gemini-4-neon-low", displayName })).toBe("gemini-4-neon-low");
  });

  test("retries saving acknowledged keys on an idle scan before restart", async () => {
    await withTempDirAsync(async (home) => {
      const dir = path.join(home, ".kettu", "agents", "antigravity~team", ".gemini", "antigravity-cli", "conversations");
      const statePath = path.join(home, "state.json");
      const db = createConvDb(path.join(dir, "recover.db"));
      const usage = encModelUsage({ modelEnum: 1535, inp: 7, requestId: "ack" });
      db.query("INSERT INTO steps VALUES (?, ?)").run(0, encStepMetadata({ completedAtMs: 1700000000000, usage }));
      db.close();
      let posts = 0;
      const fetchImpl = async () => {
        posts++;
        return new Response("{}");
      };
      const ctx = { home, statePath, fetchImpl, sigCache: new Map() };
      fs.mkdirSync(statePath);
      expect((await syncOnce(ctx)).reported).toBe(1);
      fs.rmdirSync(statePath);
      expect((await syncOnce(ctx)).reported).toBe(0);
      expect((await syncOnce({ home, statePath, fetchImpl })).reported).toBe(0);
      expect(posts).toBe(1);
    });
  });

  test("uses display effort and exact display matches with a learned enum", () => {
    const model = "MODEL_PLACEHOLDER_M535";
    const displayName = "Gemini Neon (XHigh)";
    const placeholderMap = new Map([[model, "gemini-4-neon"]]);
    const args = { model, displayName, placeholderMap };
    expect(resolveAgyModelName(args)).toBe("gemini-4-neon-xhigh");
    placeholderMap.set(model, "gemini-4-neon-high");
    placeholderMap.set("display:gemini neon (xhigh)", "canonical-neon-xhigh");
    expect(resolveAgyModelName(args)).toBe("canonical-neon-xhigh");
    expect(resolveAgyModelName({ ...args, responseModel: "actual-low" })).toBe("actual-low");
  });

  test("file timestamps cannot displace a model learned from a timed step after restart", async () => {
    await withTempDirAsync(async (home) => {
      const dir = path.join(home, ".kettu", "agents", "antigravity~test", ".gemini", "antigravity-cli", "conversations");
      const statePath = path.join(home, ".kettu", "state.json");
      const current = createConvDb(path.join(dir, "current.db"));
      const usage = encModelUsage({ modelEnum: 1559, inp: 10, requestId: "current" });
      current.query("INSERT INTO gen_metadata VALUES (?, ?)").run(0,
        encGenMetadata({ modelEnum: 1559, usage, responseModel: "current-high" }));
      current.query("INSERT INTO steps VALUES (?, ?)").run(0,
        encStepMetadata({ completedAtMs: 1700000000000, usage }));
      current.close();
      const fetchImpl = async () => new Response("{}");
      await syncOnce({ home, statePath, fetchImpl });
      fs.unlinkSync(path.join(dir, "current.db"));
      const old = createConvDb(path.join(dir, "old.db"));
      old.query("INSERT INTO gen_metadata VALUES (?, ?)").run(0,
        encGenMetadata({ modelEnum: 1559, responseModel: "old-low" }));
      old.close();
      await syncOnce({ home, statePath, fetchImpl });
      const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
      expect(saved.learned_models.MODEL_PLACEHOLDER_M559.model).toBe("current-high");
    });
  });

  test("learns known placeholder across databases before reporting and preserves mappings across restart", async () => {
    await withTempDirAsync(async (tmp) => {
      const agentsDir = path.join(tmp, ".kettu", "agents");
      const convDir = path.join(agentsDir, "antigravity~team", ".gemini", "antigravity-cli", "conversations");
      const statePath = path.join(tmp, ".kettu", "magpie-agy-usage-state.json");
      const nowMs = 1_760_000_200_000;
      const missing = createConvDb(path.join(convDir, "a-missing.db"));
      const missingUsage = encModelUsage({ modelEnum: 1535, inp: 10, out: 2, requestId: "missing" });
      missing.query("INSERT INTO steps VALUES (?, ?)").run(0, encStepMetadata({ completedAtMs: nowMs - 30_000, usage: missingUsage }));
      missing.close();
      const learned = createConvDb(path.join(convDir, "z-learned.db"));
      const learnedUsage = encModelUsage({ modelEnum: 1535, inp: 20, out: 3, requestId: "learned" });
      learned.query("INSERT INTO gen_metadata VALUES (?, ?)").run(0, encGenMetadata({ modelEnum: 1535, usage: learnedUsage, responseModel: "gemini-4-neon-xhigh", displayName: "Gemini Neon (XHigh)" }));
      learned.query("INSERT INTO steps VALUES (?, ?)").run(0, encStepMetadata({ completedAtMs: nowMs - 20_000, usage: learnedUsage }));
      learned.close();
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({ reported_keys: ["legacy-key"] }));
      const payloads = [];
      const fetchImpl = async (_url, init) => {
        payloads.push(...JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      };
      const ctx = { home: tmp, agentsDir, statePath, fetchImpl, nowFn: () => nowMs, sigCache: new Map() };
      expect((await syncOnce(ctx)).reported).toBe(2);
      expect(payloads.find((item) => item.session === "a-missing").req).toBe("gemini-4-neon-xhigh");
      expect(JSON.parse(fs.readFileSync(statePath, "utf8")).reported_keys).toContain("legacy-key");
      fs.unlinkSync(path.join(convDir, "z-learned.db"));
      const second = createConvDb(path.join(convDir, "b-restart.db"));
      second.query("INSERT INTO steps VALUES (?, ?)").run(0, encStepMetadata({ completedAtMs: nowMs - 10_000, usage: missingUsage }));
      second.close();
      payloads.length = 0;
      expect((await syncOnce({ ...ctx, reportedKeys: null, learnedModels: null, sigCache: new Map() })).reported).toBe(1);
      expect(payloads[0].req).toBe("gemini-4-neon-xhigh");
    });
  });

  test("preserves recognized display-name effort when no response model has been learned", () => {
    expect(resolveAgyModelName({ model: "MODEL_PLACEHOLDER_M999", displayName: "Gemini Helium (XHigh)" })).toBe("gemini-helium-xhigh");
    expect(resolveAgyModelName({ model: "MODEL_PLACEHOLDER_M535", displayName: "Gemini Neon (XHigh)" })).toBe("gemini-4-neon-xhigh");
    expect(decodeModelEnum(246)).toBe("gemini-2.5-pro");
  });

  test("learns newer responses for enums with a built-in model name", () => {
    withTempDir((tmp) => {
      const dbPath = path.join(tmp, "enum.db");
      const nowMs = 1_760_000_200_000;
      const db = createConvDb(dbPath);
      const usage = encModelUsage({ modelEnum: 246, inp: 3, out: 1, requestId: "first" });
      db.query("INSERT INTO gen_metadata VALUES (?, ?)").run(0, encGenMetadata({ modelEnum: 246, usage, responseModel: "new-gemini-high" }));
      db.query("INSERT INTO steps VALUES (?, ?)").run(0, encStepMetadata({ completedAtMs: nowMs - 40_000, usage }));
      db.query("INSERT INTO steps VALUES (?, ?)").run(1, encStepMetadata({ completedAtMs: nowMs - 30_000, usage: encModelUsage({ modelEnum: 246, inp: 4, out: 2, requestId: "second" }), gmIdx: 20 }));
      db.close();
      expect(readConversationUsage(dbPath, "antigravity~team", "enum", nowMs, nowMs).records[1].payload.req).toBe("new-gemini-high");
    });
  });

  test("uses the newest response model and learns display names even when reporting fails", async () => {
    await withTempDirAsync(async (tmp) => {
      const agentsDir = path.join(tmp, ".kettu", "agents");
      const convDir = path.join(agentsDir, "antigravity~team", ".gemini", "antigravity-cli", "conversations");
      const statePath = path.join(tmp, ".kettu", "state.json");
      const nowMs = 1_760_000_200_000;
      for (const [sid, at, response] of [["a-new", nowMs - 20_000, "new-canonical-high"], ["z-old", nowMs - 30_000, "old-canonical-low"]]) {
        const db = createConvDb(path.join(convDir, `${sid}.db`));
        const usage = encModelUsage({ modelEnum: 1559, inp: 10, out: 2, requestId: sid });
        db.query("INSERT INTO gen_metadata VALUES (?, ?)").run(0, encGenMetadata({ modelEnum: 1559, usage, responseModel: response, displayName: "Model Name (High)" }));
        db.query("INSERT INTO steps VALUES (?, ?)").run(0, encStepMetadata({ completedAtMs: at, usage }));
        db.close();
      }
      const ctx = { home: tmp, agentsDir, statePath, fetchImpl: async () => { throw new Error("offline"); }, nowFn: () => nowMs, sigCache: new Map() };
      expect((await syncOnce(ctx)).reported).toBe(0);
      fs.unlinkSync(path.join(convDir, "a-new.db"));
      fs.unlinkSync(path.join(convDir, "z-old.db"));
      const db = createConvDb(path.join(convDir, "m-next.db"));
      const usage = encModelUsage({ modelEnum: 1999, inp: 5, out: 2, requestId: "next" });
      db.query("INSERT INTO gen_metadata VALUES (?, ?)").run(0, encGenMetadata({ modelEnum: 1999, usage, displayName: "Model Name (High)" }));
      db.query("INSERT INTO steps VALUES (?, ?)").run(0, encStepMetadata({ completedAtMs: nowMs - 10_000, usage }));
      db.close();
      const payloads = [];
      const fresh = { ...ctx, reportedKeys: null, learnedModels: null, sigCache: new Map(), fetchImpl: async (_url, init) => {
        payloads.push(...JSON.parse(init.body));
        return new Response("{}", { status: 200 });
      } };
      expect((await syncOnce(fresh)).reported).toBe(1);
      expect(payloads[0].req).toBe("new-canonical-high");
    });
  });

  test("retries persisting learned mappings after a transient state write failure", async () => {
    await withTempDirAsync(async (tmp) => {
      const agentsDir = path.join(tmp, ".kettu", "agents");
      const statePath = path.join(tmp, ".kettu", "state.json");
      const dbPath = path.join(agentsDir, "antigravity~team", ".gemini", "antigravity-cli", "conversations", "learn.db");
      const db = createConvDb(dbPath);
      db.query("INSERT INTO gen_metadata VALUES (?, ?)").run(0, encGenMetadata({ modelEnum: 1559, responseModel: "gemini-helium-high" }));
      db.close();
      fs.mkdirSync(statePath, { recursive: true });
      const ctx = { home: tmp, agentsDir, statePath, sigCache: new Map() };
      expect((await syncOnce(ctx)).reported).toBe(0);
      fs.rmdirSync(statePath);
      expect((await syncOnce(ctx)).reported).toBe(0);
      expect(JSON.parse(fs.readFileSync(statePath, "utf8")).learned_models.MODEL_PLACEHOLDER_M559.model).toBe("gemini-helium-high");
    });
  });

  test("decodes placeholder model, responseModel effort, timing, skips foreign originCascadeId, infers neighbor model, and defers fresh missing gen_metadata", () => {
    withTempDir((tmp) => {
      const sid = "sess-abc";
      const dbPath = path.join(tmp, "agents", "antigravity~team", ".gemini", "antigravity-cli", "conversations", `${sid}.db`);
      const nowMs = 1_760_000_000_000;
      const oldAtMs = nowMs - PENDING_GEN_METADATA_GRACE_MS - 5_000;
      const freshAtMs = nowMs - 2_000;

      const db = createConvDb(dbPath);
      const insertGm = db.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
      const insertStep = db.query("INSERT INTO steps (idx, metadata) VALUES (?, ?)");

      // gm[0]: MODEL_PLACEHOLDER_M535 (1535) + concrete responseModel "gemini-4-neon-xhigh" + timing
      insertGm.run(
        0,
        encGenMetadata({
          modelEnum: 1535,
          usage: encModelUsage({ modelEnum: 1535, inp: 120, out: 80, cacheRead: 40, requestId: "req-0" }),
          ttftMs: 1250,
          streamMs: 2500,
          responseModel: "gemini-4-neon-xhigh",
        }),
      );

      // step 0: regular step with omitted gmIdx (=0 default)
      insertStep.run(
        0,
        encStepMetadata({
          createdAtMs: oldAtMs,
          completedAtMs: oldAtMs + 500,
          usage: encModelUsage({ modelEnum: 1535, inp: 120, out: 80, cacheRead: 40, requestId: "req-0" }),
          stepIndex: 0,
        }),
      );

      // step 1: foreign originCascadeId -> must be skipped
      insertStep.run(
        1,
        encStepMetadata({
          completedAtMs: oldAtMs + 1000,
          usage: encModelUsage({ modelEnum: 1535, inp: 50, out: 20, requestId: "req-foreign" }),
          stepIndex: 1,
          originCascadeId: "other-session",
        }),
      );

      // step 2: no matched gen_metadata & unknown placeholder -> inherits neighbor resolved model "gemini-4-neon-xhigh"
      insertStep.run(
        2,
        encStepMetadata({
          completedAtMs: oldAtMs + 2000,
          usage: encModelUsage({ modelStr: "MODEL_PLACEHOLDER_M999", inp: 30, out: 15 }),
          stepIndex: 2,
          gmIdx: 99,
        }),
      );

      // step 3: fresh step (<10s old) referencing missing gen_metadata[50] -> must be deferred (pending)
      insertStep.run(
        3,
        encStepMetadata({
          completedAtMs: freshAtMs,
          usage: encModelUsage({ modelEnum: 1535, inp: 70, out: 35 }),
          stepIndex: 3,
          gmIdx: 50,
        }),
      );

      db.close();

      const res = readConversationUsage(dbPath, "antigravity~team", sid, oldAtMs, nowMs);
      expect(res.readable).toBe(true);
      expect(res.pendingCount).toBe(1);
      expect(res.records.length).toBe(2);

      const p0 = res.records[0].payload;
      expect(p0.model).toBe("gemini-4-neon");
      expect(p0.req).toBe("gemini-4-neon-xhigh");
      expect(p0.served).toBe("gemini-4-neon");
      expect(p0.effort).toBe("xhigh");
      expect(p0.in).toBe(120);
      expect(p0.out).toBe(80);
      expect(p0.cache_read).toBe(40);
      expect(p0.cache_write).toBe(0);
      expect(p0.ttft_ms).toBe(1250);
      expect(p0.ms).toBe(3750);
      expect(p0.flow_ms).toBe(2500);
      expect(p0.rid).toBe(`kettu-agy:antigravity:${sid}:0`);
      expect(p0.providerAccount).toBe("antigravity~team");
      expect("reasoning" in p0).toBe(false);
      expect("cost" in p0).toBe(false);

      const p2 = res.records[1].payload;
      expect(p2.rid).toBe(`kettu-agy:antigravity:${sid}:2`);
      expect(p2.model).toBe("gemini-4-neon");
      expect(p2.req).toBe("gemini-4-neon-xhigh");
      expect(p2.effort).toBe("xhigh");
      expect("ttft_ms" in p2).toBe(false);
    });
  });

  test("falls back to immutable=1 for closed WAL DB inside read-only directory", () => {
    withTempDir((tmp) => {
      const sid = "wal-sess";
      const convDir = path.join(tmp, "agents", "antigravity~lab", ".gemini", "antigravity-cli", "conversations");
      const dbPath = path.join(convDir, `${sid}.db`);
      const nowMs = 1_760_000_100_000;

      const db = createConvDb(dbPath, { wal: true });
      db.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
        0,
        encGenMetadata({
          modelEnum: 1535,
          usage: encModelUsage({ inp: 10, out: 20, requestId: "wal-r0" }),
          ttftMs: 400,
          streamMs: 600,
          responseModel: "gemini-4-neon-high",
        }),
      );
      db.query("INSERT INTO steps (idx, metadata) VALUES (?, ?)").run(
        0,
        encStepMetadata({
          completedAtMs: nowMs - 60_000,
          usage: encModelUsage({ inp: 10, out: 20, requestId: "wal-r0" }),
          stepIndex: 0,
        }),
      );
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      db.close();

      try {
        fs.unlinkSync(`${dbPath}-wal`);
      } catch {}
      try {
        fs.unlinkSync(`${dbPath}-shm`);
      } catch {}

      fs.chmodSync(convDir, 0o555);
      try {
        const res = readConversationUsage(dbPath, "antigravity~lab", sid, nowMs - 60_000, nowMs);
        expect(res.readable).toBe(true);
        expect(res.records.length).toBe(1);
        expect(res.records[0].payload.ttft_ms).toBe(400);
        expect(res.records[0].payload.ms).toBe(1000);
        expect(res.records[0].payload.flow_ms).toBe(600);
      } finally {
        fs.chmodSync(convDir, 0o755);
      }
    });
  });

  test("syncOnce batches POSTs, writes 0600 state idempotently, and handles unreachable endpoints silently", async () => {
    await withTempDirAsync(async (tmp) => {
      const agentsDir = path.join(tmp, ".kettu", "agents");
      const statePath = path.join(tmp, ".kettu", "magpie-agy-usage-state.json");
      const sid = "batch-sess";
      const dbPath = path.join(agentsDir, "antigravity~team", ".gemini", "antigravity-cli", "conversations", `${sid}.db`);
      const nowMs = 1_760_000_200_000;

      const db = createConvDb(dbPath);
      const insertGm = db.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
      const insertStep = db.query("INSERT INTO steps (idx, metadata) VALUES (?, ?)");
      for (let i = 0; i < 3; i += 1) {
        insertGm.run(
          i,
          encGenMetadata({
            modelEnum: 1535,
            usage: encModelUsage({ inp: 10 + i, out: 5 + i, requestId: `r-${i}` }),
            ttftMs: 100 + i,
            streamMs: 200 + i,
            responseModel: "gemini-4-neon-medium",
          }),
        );
        insertStep.run(
          i,
          encStepMetadata({
            completedAtMs: nowMs - 30_000 + i * 1000,
            usage: encModelUsage({ inp: 10 + i, out: 5 + i, requestId: `r-${i}` }),
            stepIndex: i,
            gmIdx: i,
          }),
        );
      }
      db.close();

      const batches = [];
      const mockFetch = async (_url, init) => {
        batches.push(JSON.parse(init.body));
        return new Response('{"ok":true}', { status: 200 });
      };

      const ctx = {
        home: tmp,
        env: {},
        agentsDir,
        statePath,
        gatewayUrl: "http://127.0.0.1:49999",
        batchSize: 2,
        fetchImpl: mockFetch,
        nowFn: () => nowMs,
        sigCache: new Map(),
      };

      const r1 = await syncOnce(ctx);
      expect(r1.reported).toBe(3);
      expect(r1.endpointReached).toBe(true);
      expect(batches.map((b) => b.length)).toEqual([2, 1]);
      if (process.platform !== "win32") {
        expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
      }
      const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
      expect(saved.reported_keys.length).toBe(3);

      // Second call must be idempotent (0 new requests)
      batches.length = 0;
      const r2 = await syncOnce(ctx);
      expect(r2.reported).toBe(0);
      expect(batches.length).toBe(0);

      // Unreachable endpoint fails silently and leaves cache retryable
      const failCtx = {
        home: tmp,
        env: {},
        agentsDir,
        statePath: path.join(tmp, ".kettu", "state-fail.json"),
        gatewayUrl: "http://127.0.0.1:49998",
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        },
        nowFn: () => nowMs,
        sigCache: new Map(),
      };
      const rFail = await syncOnce(failCtx);
      expect(rFail.reported).toBe(0);
      expect(rFail.endpointReached).toBe(false);
    });
  });

  test("resolveGatewayOrigin validates loopback HTTP priority and rejects non-loopback", () => {
    withTempDir((tmp) => {
      const settingsPath = path.join(tmp, ".kettu", "claude-config", "settings.json");
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:4567/agent/kettu" } }),
      );

      expect(resolveGatewayOrigin({ home: tmp, env: {} })).toBe("http://127.0.0.1:4567");
      expect(
        resolveGatewayOrigin({
          home: tmp,
          env: { MAGPIE_GATEWAY: "http://localhost:5678/" },
        }),
      ).toBe("http://localhost:5678");
      expect(
        resolveGatewayOrigin({
          home: tmp,
          env: { MAGPIE_GATEWAY: "https://example.com:3425" },
        }),
      ).toBe("http://127.0.0.1:4567");
      expect(
        resolveGatewayOrigin({
          home: path.join(tmp, "empty"),
          env: { MAGPIE_GATEWAY: "http://evil.example.com:3425" },
          gatewayUrl: "http://user:pass@127.0.0.1:3425",
        }),
      ).toBe(DEFAULT_GATEWAY_ORIGIN);
    });
  });

  test("toImmutableFileUri encodes Windows drive and space paths", () => {
    expect(
      toImmutableFileUri(
        "C:\\Users\\Alice Smith\\.kettu\\agents\\antigravity~team\\.gemini\\antigravity-cli\\conversations\\sess-1.db",
      ),
    ).toBe(
      "file:///C:/Users/Alice%20Smith/.kettu/agents/antigravity~team/.gemini/antigravity-cli/conversations/sess-1.db?mode=ro&immutable=1",
    );
  });

  test("package.json satisfies Magpie tagged-kind agent plugin rules", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "package.json"), "utf8"));
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.main).toBe("./index.mjs");
    expect(fs.existsSync(path.join(import.meta.dir, pkg.main))).toBe(true);
    expect(pkg.magpie.agent).toBe("./agent.js");
    expect(fs.existsSync(path.join(import.meta.dir, pkg.magpie.agent))).toBe(true);
    expect(pkg.magpie.name).toBe("Kettu Bridge");
    expect(pkg.magpie.icon).toBe(agent.icon);
    expect(pkg.magpie.icon.length).toBe(9550);
    // tagged-kind classification: has magpie.agent -> kind === "agent"
    const kind = pkg.magpie?.agent ? "agent" : pkg.magpie?.provider ? "provider" : "unknown";
    expect(kind).toBe("agent");
    for (const file of pkg.files) {
      expect(fs.existsSync(path.join(import.meta.dir, file))).toBe(true);
    }
  });
});
