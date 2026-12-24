import { describe, expect, test } from "bun:test";
import { normalizeResponsesItemId, onRequest, sanitizeResponsesBody } from "./hooks.mjs";

describe("normalizeResponsesItemId", () => {
  test("validates the entire ID even when the first letters match", () => {
    for (const [type, prefix] of [["function_call", "fc"], ["custom_tool_call", "ctc"]]) {
      for (const id of [prefix, prefix + "_", prefix + "wrong", prefix + "_bad/id", prefix + "_" + "a".repeat(70)]) {
        const fixed = normalizeResponsesItemId(type, id);
        expect(fixed).toMatch(new RegExp("^" + prefix + "_[A-Za-z0-9_-]+$"));
        expect(fixed.length).toBeLessThanOrEqual(64);
        expect(normalizeResponsesItemId(type, fixed)).toBe(fixed);
      }
      expect(normalizeResponsesItemId(type, " " + prefix + "_ok ")).toBe(prefix + "_ok");
    }
  });

  test("rewrites call_ prefixed function_call IDs to fc_ deterministically", () => {
    const out = normalizeResponsesItemId("function_call", "call_XSuJcQ1sxYS07Xsb2FlFhtYR");
    expect(out).toBe("fc_XSuJcQ1sxYS07Xsb2FlFhtYR");
    expect(out.startsWith("fc_")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(64);
  });

  test("rewrites call_ prefixed custom_tool_call IDs to ctc_", () => {
    const out = normalizeResponsesItemId("custom_tool_call", "call_3N9eMPiGTmurgiVBwCIaFi6h");
    expect(out).toBe("ctc_3N9eMPiGTmurgiVBwCIaFi6h");
  });

  test("keeps already valid fc_ and ctc_ IDs untouched", () => {
    expect(normalizeResponsesItemId("function_call", "fc_18f415d4ce7c63780000002e")).toBe(
      "fc_18f415d4ce7c63780000002e"
    );
    expect(normalizeResponsesItemId("custom_tool_call", "ctc_18f4157cb48ecd0000000002")).toBe(
      "ctc_18f4157cb48ecd0000000002"
    );
  });

  test("caps overly long IDs to 64 chars with deterministic hash suffix", () => {
    const longId = "toolu_" + "a".repeat(80);
    const a = normalizeResponsesItemId("function_call", longId);
    const b = normalizeResponsesItemId("function_call", longId);
    expect(a).toBe(b);
    expect(a.startsWith("fc_")).toBe(true);
    expect(a.length).toBe(64);
  });

  test("drops empty or whitespace IDs and sanitizes invalid characters", () => {
    expect(normalizeResponsesItemId("function_call", "   ")).toBeUndefined();
    expect(normalizeResponsesItemId("function_call", "bad/id:1")).toBe("fc_bad_id_1");
    const emptyTail = normalizeResponsesItemId("function_call", "call_");
    expect(emptyTail.startsWith("fc_")).toBe(true);
    expect(emptyTail.length).toBeGreaterThan(3);
  });
});

describe("onRequest", () => {
  test("returns repaired IDs when reporting the change count fails", () => {
    const body = { input: [{ type: "function_call", id: "call_item", call_id: "call_item" }] };
    const result = onRequest(body, { report() { throw new Error("unavailable"); } });
    expect(result?.input[0].id).toBe("fc_item");
  });

  test("reserves valid IDs and resolves collisions independently of input order", () => {
    const ids = ["call_abc", "fc_abc", "call_a/b", "call_a:b", "call_a/b", "fc_a_b"];
    function run(reverse) {
      const input = ids.map((id, i) => ({ type: "function_call", id, call_id: "c" + i }));
      if (reverse) input.reverse();
      const result = onRequest({ input });
      expect(onRequest(result)).toBeUndefined();
      if (reverse) result.input.reverse();
      const output = result.input.map((item) => item.id);
      expect(new Set(output).size).toBe(ids.length);
      expect(output[1]).toBe("fc_abc");
      expect(output[5]).toBe("fc_a_b");
      expect(result.input.map((item) => item.call_id)).toEqual(["c0", "c1", "c2", "c3", "c4", "c5"]);
      return output;
    }
    expect(run(false)).toEqual(run(true));
  });

  test("returns undefined on fast path when request is not Responses API or already valid", () => {
    expect(onRequest({ model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }] })).toBeUndefined();
    expect(
      onRequest({
        model: "codex/gpt-6.3-astra",
        input: [
          { type: "message", id: "msg_1", role: "user", content: "hi" },
          { type: "function_call", id: "fc_123", call_id: "call_123", name: "wait_agent", arguments: "{}" },
          { type: "custom_tool_call", id: "ctc_456", call_id: "call_456", name: "exec", input: "ls" },
        ],
      })
    ).toBeUndefined();
  });

  test("rewrites invalid item IDs while preserving call_id and restricted gateway fields", () => {
    const reported = [];
    const req = {
      model: "codex/gpt-6.3-astra",
      stream: true,
      tools: [{ type: "function", name: "wait_agent" }],
      tool_choice: "auto",
      input: [
        { type: "reasoning", id: "rs_abc" },
        {
          type: "function_call",
          id: "call_XSuJcQ1sxYS07Xsb2FlFhtYR",
          call_id: "call_XSuJcQ1sxYS07Xsb2FlFhtYR",
          name: "wait_agent",
          arguments: "{}",
        },
        {
          type: "function_call_output",
          id: "fco_1",
          call_id: "call_XSuJcQ1sxYS07Xsb2FlFhtYR",
          output: "{}",
        },
        {
          type: "custom_tool_call",
          id: "call_3N9eMPiGTmurgiVBwCIaFi6h",
          call_id: "call_3N9eMPiGTmurgiVBwCIaFi6h",
          name: "exec",
          input: "ls",
        },
        {
          type: "function_call",
          id: "   ",
          call_id: "call_empty",
          name: "list_agents",
          arguments: "{}",
        },
      ],
    };

    const next = onRequest(req, { report: (code, count) => reported.push([code, count]) });
    expect(next).toBeDefined();
    expect(next.model).toBe("codex/gpt-6.3-astra");
    expect(next.stream).toBe(true);
    expect(next.tools).toEqual(req.tools);
    expect(next.tool_choice).toBe("auto");

    expect(next.input[1].id).toBe("fc_XSuJcQ1sxYS07Xsb2FlFhtYR");
    expect(next.input[1].call_id).toBe("call_XSuJcQ1sxYS07Xsb2FlFhtYR");
    expect(next.input[2].call_id).toBe("call_XSuJcQ1sxYS07Xsb2FlFhtYR");
    expect(next.input[3].id).toBe("ctc_3N9eMPiGTmurgiVBwCIaFi6h");
    expect(next.input[3].call_id).toBe("call_3N9eMPiGTmurgiVBwCIaFi6h");
    expect("id" in next.input[4]).toBe(false);
    expect(next.input[4].call_id).toBe("call_empty");
    expect(reported).toEqual([["ready", 3]]);
  });

  test("ignores non-object entries in input without throwing", () => {
    const res = sanitizeResponsesBody({
      input: [null, "plain text", { type: "function_call", id: "call_abc", call_id: "call_abc" }],
    });
    expect(res.changed).toBe(1);
    expect(res.body.input[2].id).toBe("fc_abc");
  });
});
