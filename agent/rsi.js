// RSI pipeline: distill high-scoring Best-of-N and MCTS results into
// experiment-memory records so future prompts read what measurably worked.
//
// Honest scope (Section 6.4): this records MEASURED outcomes with
// deterministically derived principle text — scores, margins, path shapes.
// It does not ask a model to author "wisdom" about itself, and injection
// into prompts happens through the existing guarded pipeline
// (lib/icl.js buildExperimentLessons -> cleanFreeText sanitization ->
// <experiment_lesson> envelopes under the data-not-instructions guard),
// which is the correct layer for tag/angle-bracket defense.

const RSI_THRESHOLD = 92;

function meetsThreshold(score, threshold = RSI_THRESHOLD) {
  return Number.isFinite(score) && score >= threshold;
}

// Distill a Best-of-N result (lib/best-of-n.js shape) into an experiment
// record, or null when the win doesn't clear the bar.
function distillFromBestOfN(bonResult, { goal, threshold = RSI_THRESHOLD } = {}) {
  if (!bonResult || bonResult.status !== "selected" || !meetsThreshold(bonResult.score, threshold)) {
    return null;
  }
  const meta = bonResult.metadata || {};
  const selection = meta.selection || {};
  // Honest candidates only: a crashed generator's fail-closed 0 is an
  // infrastructure fault, not a measured baseline — including it fabricates
  // huge "improvements" that would be injected into future prompts forever.
  const honest = Array.isArray(meta.candidates) ? meta.candidates.filter((c) => !c.failed) : [];
  const failedCount = Array.isArray(meta.candidates) ? meta.candidates.length - honest.length : 0;
  const scores = honest.map((c) => c.score);
  return {
    goal: String(goal || "best-of-n sampling run"),
    iterations: meta.n || scores.length || 1,
    baselineScore: scores.length > 0 ? Math.min(...scores) : null,
    finalScore: bonResult.score,
    scoreDelta: scores.length > 0 ? bonResult.score - Math.min(...scores) : null,
    modifications: [`sampled ${meta.n || scores.length} candidates`, `selected index ${selection.index}`],
    outcome: "converged",
    learnedPrinciples: [
      `Best-of-${meta.n || scores.length} sampling reached ${bonResult.score}/100` +
        (Number.isFinite(selection.margin) ? ` with a ${selection.margin}-point margin over the runner-up` : "") +
        ` for: ${String(goal || "this task")}. Scored candidates: [${scores.join(", ")}]` +
        (failedCount > 0 ? ` (${failedCount} of ${meta.n} candidates failed and were excluded)` : "") +
        ` — sampling breadth paid for itself here.`,
    ],
  };
}

// Distill an MCTS result (agent/mcts.js shape) the same way.
function distillFromMCTS(mctsResult, { goal, threshold = RSI_THRESHOLD, describeState } = {}) {
  if (!mctsResult || !meetsThreshold(mctsResult.bestScore, threshold)) {
    return null;
  }
  const stats = mctsResult.stats || {};
  const path = Array.isArray(mctsResult.bestPath) ? mctsResult.bestPath : [];
  const describe = typeof describeState === "function" ? describeState : (s) => String(s);
  return {
    goal: String(goal || "mcts decomposition run"),
    iterations: stats.iterations || 0,
    baselineScore: null,
    finalScore: Math.round(mctsResult.bestScore * 100) / 100,
    scoreDelta: null,
    modifications: path.map((s, i) => `depth ${i}: ${describe(s)}`),
    outcome: "converged",
    learnedPrinciples: [
      `MCTS search (depth ${path.length - 1}, ${stats.nodesCreated || 0} nodes, ${stats.iterations || 0} iterations) converged at ${Math.round(mctsResult.bestScore)}/100 for: ${String(goal || "this task")}. Winning decomposition: ${path.slice(1).map((s) => describe(s)).join(" -> ") || "(root only)"}.`,
    ],
  };
}

// Persist a distilled record through an injected experiment log
// (lib/experiments.makeExperimentLog instance). Returns the appended entry,
// or null when the result didn't qualify — recording nothing is the correct
// behavior for a run that proved nothing.
function persistWin(distilled, experimentLog) {
  if (!distilled) return null;
  if (!experimentLog || typeof experimentLog.append !== "function") {
    throw new Error("persistWin requires an experiment log with an append function.");
  }
  return experimentLog.append(distilled);
}

module.exports = { distillFromBestOfN, distillFromMCTS, persistWin, RSI_THRESHOLD };
