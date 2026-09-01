const { test } = require("node:test");
const assert = require("node:assert/strict");

const { sampleBestOfN, HARD_MAX_N } = require("../lib/best-of-n");

test("selects the highest-scoring candidate with full metadata", async () => {
  const scores = [55, 91, 78];
  const result = await sampleBestOfN({
    generator: async (i) => `candidate-${i}`,
    evaluator: async (_value, i) => ({ score: scores[i], defects: [] }),
    n: 3,
    threshold: 60,
  });

  assert.equal(result.status, "selected");
  assert.equal(result.output, "candidate-1");
  assert.equal(result.score, 91);
  assert.equal(result.metadata.selection.index, 1);
  assert.equal(result.metadata.selection.margin, 13, "margin is winner minus runner-up");
  assert.deepEqual(result.metadata.candidates.map((c) => c.score), [55, 91, 78]);
});

test("ties break deterministically to the lowest index", async () => {
  const result = await sampleBestOfN({
    generator: async (i) => `candidate-${i}`,
    evaluator: async () => ({ score: 80, defects: [] }),
    n: 3,
  });
  assert.equal(result.metadata.selection.index, 0);
  assert.equal(result.metadata.selection.margin, 0);
});

test("a throwing generator or evaluator costs exactly one candidate slot", async () => {
  const result = await sampleBestOfN({
    generator: async (i) => {
      if (i === 0) throw new Error("generator down");
      return `candidate-${i}`;
    },
    evaluator: async (_value, i) => {
      if (i === 1) throw new Error("evaluator down");
      return { score: 70, defects: [] };
    },
    n: 3,
    threshold: 60,
  });

  assert.equal(result.status, "selected");
  assert.equal(result.output, "candidate-2", "the one healthy candidate wins");
  const [c0, c1, c2] = result.metadata.candidates;
  assert.ok(c0.failed && c0.defects.some((d) => d.code === "generate_error"));
  assert.ok(c1.failed && c1.defects.some((d) => d.code === "evaluate_error"));
  assert.equal(c2.failed, false);
});

test("garbage evaluator scores normalize to 0 and never win over a real score", async () => {
  const raw = [{ score: NaN }, { score: 9500 }, { score: 45, defects: [] }];
  const result = await sampleBestOfN({
    generator: async (i) => i,
    evaluator: async (_v, i) => raw[i],
    n: 3,
    threshold: 40,
  });
  assert.equal(result.output, 2);
  assert.equal(result.score, 45);
  assert.ok(result.metadata.candidates[1].defects.some((d) => d.code === "invalid_score"));
});

test("fail-closed: below-threshold batch invokes fallback with the metadata", async () => {
  let fallbackMeta = null;
  const result = await sampleBestOfN({
    generator: async (i) => `weak-${i}`,
    evaluator: async () => ({ score: 30, defects: [{ code: "x", message: "weak" }] }),
    n: 3,
    threshold: 90,
    fallback: async (metadata) => {
      fallbackMeta = metadata;
      return "fallback-output";
    },
  });

  assert.equal(result.status, "fallback");
  assert.equal(result.output, "fallback-output");
  assert.equal(result.score, 30, "the failing best score is still reported");
  assert.equal(fallbackMeta.candidates.length, 3);
  assert.equal(fallbackMeta.threshold, 90);
});

test("below-threshold with no fallback (or a failing fallback) returns status failed", async () => {
  const noFallback = await sampleBestOfN({
    generator: async () => "weak",
    evaluator: async () => ({ score: 10, defects: [] }),
    n: 2,
    threshold: 90,
  });
  assert.equal(noFallback.status, "failed");
  assert.equal(noFallback.output, null);

  const failingFallback = await sampleBestOfN({
    generator: async () => "weak",
    evaluator: async () => ({ score: 10, defects: [] }),
    n: 2,
    threshold: 90,
    fallback: async () => {
      throw new Error("fallback down");
    },
  });
  assert.equal(failingFallback.status, "failed");
  assert.equal(failingFallback.error.message, "fallback down");
});

test("a no-value rejection (Promise.reject()) costs one slot, never the batch", async () => {
  const result = await sampleBestOfN({
    generator: async (i) => (i === 0 ? Promise.reject() : `candidate-${i}`),
    evaluator: async (_v, i) => (i === 1 ? Promise.reject(null) : { score: 95, defects: [] }),
    n: 3,
    threshold: 60,
  });
  assert.equal(result.status, "selected");
  assert.equal(result.output, "candidate-2");
  assert.ok(result.metadata.candidates[0].failed);
  assert.ok(result.metadata.candidates[1].failed);

  const fallbackReject = await sampleBestOfN({
    generator: async () => "weak",
    evaluator: async () => ({ score: 10, defects: [] }),
    n: 2,
    threshold: 90,
    fallback: async () => Promise.reject(),
  });
  assert.equal(fallbackReject.status, "failed", "a no-value fallback rejection must not throw");
});

test("an all-failed batch is never 'selected', even at threshold 0", async () => {
  const allFailed = await sampleBestOfN({
    generator: async () => {
      throw new Error("down");
    },
    evaluator: async () => ({ score: 100, defects: [] }),
    n: 3,
    threshold: 0,
  });
  assert.equal(allFailed.status, "failed");
  assert.equal(allFailed.output, null);

  // A real 0-scoring candidate still beats a failed sentinel at the same score.
  const mixed = await sampleBestOfN({
    generator: async (i) => (i === 0 ? Promise.reject(new Error("down")) : "real"),
    evaluator: async () => ({ score: 0, defects: [] }),
    n: 2,
    threshold: 0,
  });
  assert.equal(mixed.status, "selected");
  assert.equal(mixed.output, "real");
  assert.equal(mixed.metadata.selection.index, 1);
});

test("n is hard-clamped to the module maximum", async () => {
  let generated = 0;
  await sampleBestOfN({
    generator: async () => {
      generated += 1;
      return "c";
    },
    evaluator: async () => ({ score: 100, defects: [] }),
    n: 50,
  });
  assert.equal(generated, HARD_MAX_N, "caller-supplied n must clamp to the hard max");
});
