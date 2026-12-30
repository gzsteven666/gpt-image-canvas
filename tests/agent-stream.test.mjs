import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendAgentStreamDelta,
  isAgentStreamEventForActiveRun,
  runIdForAgentEvent
} from "../apps/web/src/features/canvas/agentStream.ts";

function createMetadata() {
  return { id: crypto.randomUUID(), timestamp: "2026-05-02T00:00:00.000Z" };
}

test("6df4906: every partition of a reply preserves whitespace, Unicode and message identity", () => {
  const reply = "A 文\nB  C";
  for (let mask = 0; mask < 2 ** (reply.length - 1); mask++) {
    let messages = appendAgentStreamDelta([], "assistant", "  ", "run", createMetadata);
    assert.equal(messages.length, 0);
    let start = 0;
    let id;
    for (let end = 1; end <= reply.length; end++) {
      if (end < reply.length && !(mask & (1 << (end - 1)))) continue;
      messages = appendAgentStreamDelta(messages, "assistant", reply.slice(start, end), "run", createMetadata);
      id ??= messages[0].id;
      assert.equal(messages.length, 1);
      assert.equal(messages[0].id, id);
      assert.equal(messages[0].content, reply.slice(0, end), "mask " + mask);
      start = end;
    }
  }
});

test("6df4906: role changes, plan attachments and run changes delimit messages", () => {
  for (const role of ["assistant", "thinking"]) {
    for (const runId of ["a", "b"]) {
      for (const plan of [undefined, { id: "plan" }]) {
        const original = Object.freeze({ role, runId, plan, content: "first" });
        const messages = appendAgentStreamDelta([original], "assistant", " next", "a", createMetadata);
        const merge = role === "assistant" && runId === "a" && !plan;
        assert.deepEqual(messages.map(m => m.content), merge ? ["first next"] : ["first", " next"]);
        assert.equal(messages.at(-1).role, "assistant");
        assert.equal(messages.at(-1).runId, "a");
        if (!merge) assert.deepEqual(messages[0], original);
      }
    }
  }
});

test("6df4906: only current or untagged deltas belong to an active run", () => {
  for (const current of [undefined, "a", "b"]) {
    for (const runId of [undefined, "a", "b"]) {
      const accepted = isAgentStreamEventForActiveRun({ runId }, current);
      assert.equal(accepted, current !== undefined && (runId === undefined || current === runId));
      if (accepted) assert.equal(runIdForAgentEvent({ runId }, current), current);
    }
  }
});
