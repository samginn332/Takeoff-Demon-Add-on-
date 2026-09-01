// Best-of-N sampling: generate N candidate outputs, score each against a
// deterministic evaluator (typically a lib/critic adapter), and return the
// highest-scoring candidate with full sampling metadata. Same design contract
// as agent/reflexion.js and agent/evolution.js: generator/evaluator/fallback
// are injected, the engine itself makes no network/fs calls, and every
// failure mode fails CLOSED — a candidate that can't be generated or scored
// is a 0, never a silent winner.

const HARD_MAX_N = 5;
const DEFAULT_N = 3;
const DEFAULT_THRESHOLD = 60;

// Local fail-closed normalizer (deliberately not imported from agent/ —
// lib/ must not depend on agent/): non-finite, missing, or out-of-range
// scores are worth 0 with an explicit defect.
// A rejection can carry no Error at all (Promise.reject() with no argument);
// reading .message off it inside a catch would throw and kill the very batch
// the catch exists to protect.
function rejectionReason(err) {
  return err instanceof Error ? err.message : String(err);
}

function normalizeEvaluation(raw) {
  const score = raw ? raw.score : null;
  const defects = raw && Array.isArray(raw.defects) ? raw.defects : [];
  if (!Number.isFinite(score) || score < 0 || score > 100) {
    return {
      score: 0,
      defects: [...defects, { code: "invalid_score", message: "Evaluator returned a non-finite, missing, or out-of-range score." }],
    };
  }
  return { score, defects };
}

async function sampleBestOfN({
  generator, // async (index) => candidate
  evaluator, // async (candidate, index) => { score: 0-100, defects: [{code,message}] }
  n = DEFAULT_N,
  threshold = DEFAULT_THRESHOLD,
  fallback, // optional async (metadata) => output, invoked when every candidate misses the threshold
  onEvent = () => {},
} = {}) {
  if (typeof generator !== "function" || typeof evaluator !== "function") {
    throw new Error("sampleBestOfN requires generator and evaluator functions.");
  }
  const count = Math.max(1, Math.min(Number(n) || DEFAULT_N, HARD_MAX_N));
  const bar = Number.isFinite(threshold) ? Math.max(0, Math.min(100, threshold)) : DEFAULT_THRESHOLD;

  const emit = (type, payload) => {
    try {
      onEvent(type, payload);
    } catch {
      // Event sinks are best-effort by contract; never fail the sampler.
    }
  };

  // Concurrent generation+scoring with per-candidate fault isolation: one
  // throwing generator or evaluator costs exactly one candidate slot.
  const candidates = await Promise.all(
    Array.from({ length: count }, async (_unused, index) => {
      let value;
      try {
        value = await generator(index);
      } catch (err) {
        const reason = rejectionReason(err);
        emit("bon_candidate_error", { index, stage: "generate", reason });
        return {
          index,
          value: null,
          score: 0,
          failed: true,
          defects: [{ code: "generate_error", message: reason }],
        };
      }
      let evaluation;
      try {
        evaluation = normalizeEvaluation(await evaluator(value, index));
      } catch (err) {
        const reason = rejectionReason(err);
        emit("bon_candidate_error", { index, stage: "evaluate", reason });
        return {
          index,
          value,
          score: 0,
          failed: true,
          defects: [{ code: "evaluate_error", message: reason }],
        };
      }
      const entry = { index, value, score: evaluation.score, failed: false, defects: evaluation.defects };
      emit("bon_candidate", { index, score: entry.score, defectCount: entry.defects.length });
      return entry;
    })
  );

  // Rank: highest score wins; score ties break toward candidates that were
  // actually generated and scored, then to the lowest index (deterministic).
  const ranked = candidates
    .slice()
    .sort((a, b) => b.score - a.score || Number(a.failed) - Number(b.failed) || a.index - b.index);
  const winner = ranked[0];
  const runnerUp = ranked[1] || null;

  const metadata = {
    n: count,
    threshold: bar,
    candidates: candidates.map((c) => ({ index: c.index, score: c.score, failed: c.failed, defects: c.defects })),
    selection: {
      index: winner.index,
      score: winner.score,
      margin: runnerUp ? winner.score - runnerUp.score : null,
    },
  };

  // A fail-closed sentinel is never electable, whatever the threshold — at
  // threshold 0 an all-failed batch would otherwise return "selected" with a
  // null output, the exact silent winner this module promises can't happen.
  if (!winner.failed && winner.score >= bar) {
    emit("bon_selected", { index: winner.index, score: winner.score, margin: metadata.selection.margin });
    return { status: "selected", output: winner.value, score: winner.score, metadata };
  }

  // Fail closed: nothing met the bar. Record it, then hand off to the
  // fallback strategy if one exists — its output is returned unscored and
  // labeled as such, never disguised as a passing sample.
  emit("bon_below_threshold", { bestScore: winner.score, threshold: bar });
  if (typeof fallback === "function") {
    try {
      const output = await fallback(metadata);
      emit("bon_fallback", { bestScore: winner.score, threshold: bar });
      return { status: "fallback", output, score: winner.score, metadata };
    } catch (err) {
      emit("bon_fallback_error", { reason: rejectionReason(err) });
      return { status: "failed", output: null, score: winner.score, metadata, error: err };
    }
  }
  return { status: "failed", output: null, score: winner.score, metadata };
}

module.exports = { sampleBestOfN, HARD_MAX_N, DEFAULT_N, DEFAULT_THRESHOLD };
