// Evolution harness: iterative trial loop that mutates a candidate toward a
// target quality score, keeping the best-scoring candidate and rolling back
// degraded trials. Same design contract as agent/reflexion.js: dependency-
// injected and pure — mutate/evaluate/rollback are supplied by the caller
// (an AI call, a critic adapter, a DOM checker), so the loop itself makes no
// network/fs calls and is deterministic to test. Safe to require from the
// server (it holds no capabilities beyond what it is handed), though runs are
// expected to be operator-driven, not request-driven.

// Hard cap, clamped here rather than trusted to callers — an unbounded trial
// loop wrapping an AI mutate() is an unbounded API bill.
const HARD_MAX_TRIALS = 10;
const DEFAULT_MAX_TRIALS = 5;
const DEFAULT_TARGET_SCORE = 90;

// Adapter: a quantitative 0-100 score from a lib/critic.js result. Each
// defect costs `penalty` points — deterministic, explainable, and tied to the
// same contracts the reflexion loop repairs against.
function criticScore(criticResult, { penalty = 20 } = {}) {
  // Fail closed: a missing or malformed critic result means the evaluation
  // never happened — that is a 0, not a flawless 100. A wiring mistake (a
  // forgotten await, an adapter returning undefined) must never converge.
  if (!criticResult || !Array.isArray(criticResult.issues)) {
    return {
      score: 0,
      defects: [{ code: "invalid_critic_result", message: "Critic result was missing or malformed — nothing was actually evaluated." }],
    };
  }
  const issues = criticResult.issues;
  return {
    score: Math.max(0, 100 - issues.length * penalty),
    defects: issues.map((i) => ({ code: i.code, message: i.message })),
  };
}

// Evaluations must be well-formed or they are worth zero: a NaN/Infinity,
// missing, or out-of-range score from a buggy evaluator must never be
// "accepted as best" — a clamped 9500 converging instantly at 100 is exactly
// the fail-open this exists to prevent.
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

async function runEvolution({
  goal,
  mutate, // async (best, bestEvaluation, trialNumber) => candidate
  evaluate, // async (candidate) => { score: 0-100, defects: [{code,message}] }
  rollback, // optional async (candidate, evaluation) => void — called for every rejected (degraded) trial
  baseline, // optional starting candidate, scored as trial 0
  targetScore = DEFAULT_TARGET_SCORE,
  maxTrials = DEFAULT_MAX_TRIALS,
  onEvent = () => {},
} = {}) {
  if (typeof mutate !== "function" || typeof evaluate !== "function") {
    throw new Error("runEvolution requires mutate and evaluate functions.");
  }
  const target = Number.isFinite(targetScore) ? Math.max(0, Math.min(100, targetScore)) : DEFAULT_TARGET_SCORE;
  const cap = Math.max(1, Math.min(Number(maxTrials) || DEFAULT_MAX_TRIALS, HARD_MAX_TRIALS));

  const emit = (type, payload) => {
    try {
      onEvent(type, payload);
    } catch {
      // Event sinks (tracing) are best-effort by contract; never fail the loop.
    }
  };

  const history = [];
  let best = null;
  let bestEvaluation = { score: -1, defects: [] };
  let baselineScore = null;

  const errorResult = (err, trialsRun) => ({
    goal,
    converged: false,
    outcome: "error",
    error: err,
    trials: trialsRun,
    best,
    bestScore: bestEvaluation.score < 0 ? null : bestEvaluation.score,
    baselineScore,
    scoreDelta: baselineScore === null || bestEvaluation.score < 0 ? null : bestEvaluation.score - baselineScore,
    history,
  });

  if (baseline !== undefined) {
    let evaluation;
    try {
      evaluation = normalizeEvaluation(await evaluate(baseline));
    } catch (err) {
      // A throwing evaluator (network-backed critics exist by design) must
      // return the documented structured error, not a raw rejection.
      emit("evolution_error", { goal, trial: 0, reason: err?.message ?? String(err) });
      return errorResult(err, 0);
    }
    best = baseline;
    bestEvaluation = evaluation;
    baselineScore = evaluation.score;
    history.push({ trial: 0, score: evaluation.score, accepted: true, defects: evaluation.defects });
    emit("evolution_trial", { goal, trial: 0, score: evaluation.score, accepted: true, defects: evaluation.defects });
  }

  let trialsRun = 0;
  while (bestEvaluation.score < target && trialsRun < cap) {
    trialsRun += 1;
    let candidate;
    try {
      candidate = await mutate(best, bestEvaluation, trialsRun);
    } catch (err) {
      emit("evolution_error", { goal, trial: trialsRun, reason: err?.message ?? String(err) });
      return errorResult(err, trialsRun);
    }

    let evaluation;
    try {
      evaluation = normalizeEvaluation(await evaluate(candidate));
    } catch (err) {
      // The candidate was produced (and, for side-effectful mutates, may be
      // applied somewhere) but never scored — roll it back before returning,
      // or the "a degraded trial is never retained" guarantee breaks on the
      // exact path where nothing vouches for the candidate at all.
      emit("evolution_error", { goal, trial: trialsRun, reason: err?.message ?? String(err) });
      if (typeof rollback === "function") {
        try {
          await rollback(candidate, { score: null, defects: [{ code: "evaluate_error", message: err?.message ?? String(err) }] });
        } catch (rollbackErr) {
          emit("evolution_rollback_error", { goal, trial: trialsRun, reason: rollbackErr?.message ?? String(rollbackErr) });
        }
      }
      return errorResult(err, trialsRun);
    }
    // Strictly-better-or-first wins: a tie is a degradation of effort, and
    // keeping "best" monotonic IS the safe-rollback guarantee — a degraded
    // trial is never retained, whatever the rollback hook does.
    const accepted = evaluation.score > bestEvaluation.score;
    history.push({ trial: trialsRun, score: evaluation.score, accepted, defects: evaluation.defects });
    emit("evolution_trial", { goal, trial: trialsRun, score: evaluation.score, accepted, defects: evaluation.defects });

    if (accepted) {
      best = candidate;
      bestEvaluation = evaluation;
    } else {
      emit("evolution_rollback", { goal, trial: trialsRun, score: evaluation.score, bestScore: bestEvaluation.score });
      if (typeof rollback === "function") {
        try {
          await rollback(candidate, evaluation);
        } catch (err) {
          // A failed cleanup must not destroy the run or its history.
          emit("evolution_rollback_error", { goal, trial: trialsRun, reason: err?.message ?? String(err) });
        }
      }
    }
  }

  const converged = bestEvaluation.score >= target;
  const result = {
    goal,
    converged,
    outcome: converged ? "converged" : "exhausted",
    trials: trialsRun,
    best,
    bestScore: bestEvaluation.score < 0 ? null : bestEvaluation.score,
    baselineScore,
    scoreDelta: baselineScore === null || bestEvaluation.score < 0 ? null : bestEvaluation.score - baselineScore,
    history,
  };
  emit(converged ? "evolution_converged" : "evolution_exhausted", {
    goal,
    trials: trialsRun,
    bestScore: result.bestScore,
    scoreDelta: result.scoreDelta,
  });
  return result;
}

module.exports = { runEvolution, criticScore, HARD_MAX_TRIALS, DEFAULT_TARGET_SCORE, DEFAULT_MAX_TRIALS };
