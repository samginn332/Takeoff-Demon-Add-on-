const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  classifySheetLabel,
  buildSheetManifest,
  createTakeoffSearchDomain,
  aggregateTradeQuantities,
} = require("../agent/mcts-domain");
const { runMCTS } = require("../agent/mcts");

test("sheet labels classify by standard discipline prefixes", () => {
  assert.equal(classifySheetLabel("A211").discipline, "architectural");
  assert.equal(classifySheetLabel("S-101").discipline, "structural");
  assert.equal(classifySheetLabel("M1.02").discipline, "mep");
  assert.equal(classifySheetLabel("E-201").discipline, "mep");
  assert.equal(classifySheetLabel("P-3").discipline, "mep");
  assert.equal(classifySheetLabel("FP-101").discipline, "mep");
  assert.equal(classifySheetLabel("C100").discipline, "civil");
  assert.equal(classifySheetLabel("G-001").discipline, "general");
  assert.equal(classifySheetLabel("ZZ9").discipline, "unknown");
  assert.equal(classifySheetLabel("").discipline, "unknown");
  assert.equal(classifySheetLabel(null).discipline, "unknown");
});

test("word-title sheets never misclassify into a discipline", () => {
  for (const title of ["Cover", "Schedule", "General Notes", "Site Photos", "Addendum", "Electrical Legend"]) {
    assert.equal(classifySheetLabel(title).discipline, "unknown", `"${title}" must not prefix-match a discipline`);
  }
});

test("rollup totals accumulate raw and round once — small quantities survive", () => {
  const items = Array.from({ length: 1000 }, (_x, i) => ({
    trade: "Sealant",
    unit: "ft",
    quantity: 0.004,
    sheet: `A${i}`,
  }));
  const { rollups } = aggregateTradeQuantities(items);
  assert.equal(rollups[0].quantity, 4, "1000 x 0.004 must total 4, not be rounded away per-append");
});

test("the manifest normalizes entries and defaults missing complexity to 1", () => {
  const manifest = buildSheetManifest([
    { label: "A211", pageNumber: 3, complexity: 5 },
    { label: "S-101" },
    { pageNumber: 7 },
    null,
    { label: "M1.02", complexity: -2 },
  ]);
  assert.equal(manifest.length, 4, "the null entry is dropped");
  assert.equal(manifest[0].discipline, "architectural");
  assert.equal(manifest[1].complexity, 1);
  assert.equal(manifest[2].label, "page-3");
  assert.equal(manifest[3].complexity, 1, "a non-positive complexity falls back to the default");
});

test("expansion proposes the highest-complexity remaining sheets, deterministically ordered", async () => {
  const { root, expand } = createTakeoffSearchDomain({
    sheets: [
      { label: "A211", complexity: 5 },
      { label: "A100", complexity: 1 },
      { label: "S-101", complexity: 4 },
      { label: "M1.02", complexity: 3 },
    ],
    scorePlan: async () => 50,
    branching: 2,
  });
  const children = await expand(root);
  assert.equal(children.length, 2, "branching caps the proposals");
  assert.equal(children[0].analyzed[0].label, "A211", "the most complex sheet leads");
  assert.equal(children[1].analyzed[0].label, "S-101");

  // Sheets already in the plan are never proposed again.
  const deeper = await expand(children[0]);
  assert.ok(deeper.every((c) => c.analyzed.filter((s) => s.label === "A211").length === 1));
});

test("UCB1 search over the domain prioritizes the sheet the scorer says matters", async () => {
  const domain = createTakeoffSearchDomain({
    sheets: [
      { label: "A211", complexity: 2 },
      { label: "A100", complexity: 2 },
      { label: "S-101", complexity: 2 },
    ],
    // The scorer strongly prefers any plan that includes A100 — the search
    // must discover that even though complexity ties give it no head start.
    scorePlan: async (state) => (state.analyzed.some((s) => s.label === "A100") ? 95 : 20),
    branching: 3,
  });
  const result = await runMCTS({ ...domain, maxIterations: 40 });
  assert.ok(
    result.bestPath.slice(1).some((s) => s.analyzed.some((sheet) => sheet.label === "A100")),
    `the winning plan must include A100 (got ${JSON.stringify(result.bestPath.slice(1).map((s) => s.analyzed.map((x) => x.label)))})`
  );
  assert.ok(result.bestScore >= 90);
});

test("an empty manifest or missing scorer is rejected loudly", () => {
  assert.throws(() => createTakeoffSearchDomain({ sheets: [], scorePlan: async () => 1 }), /non-empty/);
  assert.throws(() => createTakeoffSearchDomain({ sheets: [{ label: "A1" }] }), /scorePlan/);
});

test("trade rollups aggregate within (trade, unit) and never across units", () => {
  const { rollups, skippedItems } = aggregateTradeQuantities([
    { trade: "Drywall", unit: "sq ft", quantity: 400, sheet: "A211" },
    { trade: "drywall", unit: "SQ FT", quantity: 250.5, sheet: "A212" },
    { trade: "Drywall", unit: "ft", quantity: 88, sheet: "A211" }, // linear stays separate
    { trade: "Plumbing", unit: "fixtures", quantity: 12, sheet: "P-1" },
    { trade: "", unit: "sq ft", quantity: 5 }, // malformed: no trade
    { trade: "Paint", unit: "sq ft", quantity: NaN }, // malformed: no quantity
    null,
  ]);

  assert.equal(skippedItems, 3, "malformed items are counted, never silently dropped");
  assert.equal(rollups.length, 3);
  const drywallArea = rollups.find((r) => r.trade === "Drywall" && r.unit.toLowerCase() === "sq ft");
  assert.equal(drywallArea.quantity, 650.5);
  assert.deepEqual(drywallArea.sheets, ["A211", "A212"]);
  const drywallLinear = rollups.find((r) => r.trade === "Drywall" && r.unit === "ft");
  assert.equal(drywallLinear.quantity, 88, "sq ft never sums into ft");
});
