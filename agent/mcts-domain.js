// Multi-sheet takeoff domain for agent/mcts.js: models the search over
// WHICH sheets of a plan set to spend analysis budget on, in what order.
//
// Honest scope: sheet discipline comes from sheet LABELS (the standard
// construction numbering convention — A- architectural, S- structural,
// M-/E-/P- MEP, C-/G- civil/site), supplied via a manifest. Decomposing PDF
// pixel CONTENT into sheet types or spatial regions would need OCR/vision
// that this repo does not have — the analyzeSheet/scoreState functions are
// injected, and this module never pretends to read a drawing.

// Discipline prefixes require the sheet-number shape — a letter code followed
// by an optional separator and a DIGIT ("A211", "S-101", "M1.02") — so word
// titles like "Cover", "Schedule", or "General Notes" never misclassify.
// G is General per convention (title sheets, notes), not civil.
const DISCIPLINE_PREFIXES = [
  { pattern: /^FP[-.\s]?\d/i, discipline: "mep" }, // fire protection, before the bare P
  { pattern: /^A[-.\s]?\d/i, discipline: "architectural" },
  { pattern: /^S[-.\s]?\d/i, discipline: "structural" },
  { pattern: /^[MEP][-.\s]?\d/i, discipline: "mep" },
  { pattern: /^C[-.\s]?\d/i, discipline: "civil" },
  { pattern: /^G[-.\s]?\d/i, discipline: "general" },
];

// Classify a sheet label like "A211", "S-101", "M1.02", "E-201".
function classifySheetLabel(label) {
  const clean = String(label || "").trim();
  if (!clean) return { discipline: "unknown", label: clean };
  for (const { pattern, discipline } of DISCIPLINE_PREFIXES) {
    if (pattern.test(clean)) return { discipline, label: clean };
  }
  return { discipline: "unknown", label: clean };
}

// Normalize a caller-supplied manifest into sheet records. Complexity is the
// caller's estimate (page density, ambiguity flags, operator judgment) —
// defaulted to 1 so an unweighted manifest still searches sensibly.
function buildSheetManifest(entries = []) {
  return entries
    .filter((e) => e && (e.label !== undefined || e.pageNumber !== undefined))
    .map((e, i) => ({
      index: i,
      pageNumber: Number.isInteger(e.pageNumber) ? e.pageNumber : i + 1,
      label: String(e.label ?? `page-${i + 1}`),
      discipline: e.discipline || classifySheetLabel(e.label).discipline,
      complexity: Number.isFinite(e.complexity) && e.complexity > 0 ? e.complexity : 1,
    }));
}

// Domain factory for runMCTS: a state is an ordered allocation plan — the
// sheets analyzed so far. expand() proposes analyzing one of the highest-
// complexity remaining sheets next (deterministic order); simulate() is the
// injected judge of how promising a plan is (heuristic or critic-backed).
// Note the budget interplay with agent/mcts.js's 15-expansion hard cap:
// branching 3 spends the node budget wide (1+3+9 by depth 2), so deeper
// plans starve; branching 2 (the default) reaches depth 3 within budget.
// Callers wanting depth-4 plans should pass branching 1-2 deliberately.
function createTakeoffSearchDomain({ sheets, scorePlan, branching = 2 }) {
  const manifest = buildSheetManifest(sheets);
  if (manifest.length === 0) {
    throw new Error("createTakeoffSearchDomain requires a non-empty sheet manifest.");
  }
  if (typeof scorePlan !== "function") {
    throw new Error("createTakeoffSearchDomain requires a scorePlan function.");
  }

  const root = { analyzed: [] };

  const expand = async (state) => {
    const used = new Set(state.analyzed.map((s) => s.index));
    const remaining = manifest
      .filter((s) => !used.has(s.index))
      .slice()
      // Highest complexity first; codepoint label compare then index keeps
      // ties deterministic ACROSS environments (localeCompare is collation-
      // dependent and would break the determinism contract).
      .sort(
        (a, b) =>
          b.complexity - a.complexity ||
          (a.label < b.label ? -1 : a.label > b.label ? 1 : 0) ||
          a.index - b.index
      );
    return remaining.slice(0, Math.max(1, branching)).map((sheet) => ({
      analyzed: [...state.analyzed, sheet],
    }));
  };

  const simulate = async (state, depth) => scorePlan(state, depth);

  return { root, expand, simulate, manifest };
}

// Aggregate sheet-level line items into trade quantity rollups. Unit-safe by
// construction: quantities only ever sum within the same (trade, unit) key,
// so square footage never silently adds into linear footage. Malformed items
// are counted and reported, never silently dropped.
function aggregateTradeQuantities(lineItems = []) {
  const rollups = new Map();
  let skipped = 0;
  for (const item of lineItems) {
    const valid =
      item &&
      typeof item.trade === "string" &&
      item.trade.trim() &&
      typeof item.unit === "string" &&
      item.unit.trim() &&
      Number.isFinite(item.quantity);
    if (!valid) {
      skipped += 1;
      continue;
    }
    const key = `${item.trade.trim().toLowerCase()}|${item.unit.trim().toLowerCase()}`;
    const bucket = rollups.get(key) || {
      trade: item.trade.trim(),
      unit: item.unit.trim(),
      quantity: 0,
      sheets: new Set(),
      itemCount: 0,
    };
    // Accumulate raw; round ONCE at the end. Per-append rounding annihilates
    // small quantities (a thousand 0.004-unit items would sum to 0) and
    // makes the total depend on item order.
    bucket.quantity += item.quantity;
    if (item.sheet) bucket.sheets.add(String(item.sheet));
    bucket.itemCount += 1;
    rollups.set(key, bucket);
  }
  const byCodepoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    rollups: [...rollups.values()]
      .map((b) => ({ ...b, quantity: Math.round(b.quantity * 100) / 100, sheets: [...b.sheets].sort(byCodepoint) }))
      .sort((a, b) => byCodepoint(a.trade, b.trade) || byCodepoint(a.unit, b.unit)),
    skippedItems: skipped,
  };
}

module.exports = {
  classifySheetLabel,
  buildSheetManifest,
  createTakeoffSearchDomain,
  aggregateTradeQuantities,
};
