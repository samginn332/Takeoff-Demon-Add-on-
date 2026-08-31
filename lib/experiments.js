const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { readTrace } = require("./trace");

// Experiment memory: structured JSONL log of evolution runs — what was
// attempted, how the score moved, and what principle was learned. Append-only
// like the trace log (readTrace already tolerates a torn final line), and
// unlike the other stores it has a documented multi-process writer split
// (operator-side agent tooling and the server share the file). So the hot
// path is a lone O(1) appendFileSync — safe across processes — and the
// MAX_EXPERIMENTS bound is enforced at READ time; physical compaction runs
// only when the file is grossly over cap, best-effort, with a per-process
// tmp name so contention degrades to a skipped compaction, never a lost
// record or a thrown append.

const MAX_EXPERIMENTS = Number(process.env.MAX_EXPERIMENTS) || 500;

function makeExperimentLog(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  function readAll() {
    return readTrace(filePath).slice(-MAX_EXPERIMENTS);
  }

  function maybeCompact() {
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    try {
      const all = readTrace(filePath);
      if (all.length <= MAX_EXPERIMENTS * 2) return;
      const trimmed = all.slice(-MAX_EXPERIMENTS);
      fs.writeFileSync(tmpPath, trimmed.map((e) => JSON.stringify(e)).join("\n") + "\n");
      fs.renameSync(tmpPath, filePath);
    } catch {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
  }

  function append(record) {
    // A crash or ENOSPC mid-append can leave a torn final line with no
    // trailing newline; terminate it first, or this record concatenates onto
    // the fragment and readTrace loses both (same idiom as createTraceSession).
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      if (raw.length > 0 && !raw.endsWith("\n")) fs.appendFileSync(filePath, "\n");
    } catch {}

    const entry = {
      experiment_id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      goal: String(record.goal || ""),
      // Accept runEvolution's result shape directly (trials/bestScore) so the
      // obvious operator glue `log.append(await runEvolution(...))` records
      // real metrics instead of silently zeroing them.
      iterations: Number.isFinite(record.iterations)
        ? record.iterations
        : Number.isFinite(record.trials)
          ? record.trials
          : 0,
      baselineScore: Number.isFinite(record.baselineScore) ? record.baselineScore : null,
      finalScore: Number.isFinite(record.finalScore)
        ? record.finalScore
        : Number.isFinite(record.bestScore)
          ? record.bestScore
          : null,
      scoreDelta: Number.isFinite(record.scoreDelta) ? record.scoreDelta : null,
      modifications: Array.isArray(record.modifications) ? record.modifications.map(String) : [],
      outcome: String(record.outcome || "unknown"),
      learnedPrinciples: Array.isArray(record.learnedPrinciples) ? record.learnedPrinciples.map(String) : [],
    };
    fs.appendFileSync(filePath, JSON.stringify(entry) + "\n");
    maybeCompact();
    return entry;
  }

  return { readAll, append, filePath };
}

module.exports = { makeExperimentLog, MAX_EXPERIMENTS };
