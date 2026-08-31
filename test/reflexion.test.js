const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Anthropic = require("@anthropic-ai/sdk");

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "takeoff-reflexion-test-"));
process.env.UPLOAD_DIR = uploadDir;
process.env.ANTHROPIC_API_KEY = crypto.randomBytes(16).toString("hex");
delete process.env.AUTH_USERNAME;
delete process.env.AUTH_PASSWORD;

// Same shared-prototype technique as contracts-integration.test.js: responses
// are served from a queue so each test scripts an exact call sequence.
const messagesProto = Object.getPrototypeOf(new Anthropic({ apiKey: "probe" }).messages);
let responseQueue = [];
let callCount = 0;
let lastParams;
messagesProto.create = async (params) => {
  callCount += 1;
  lastParams = params;
  if (responseQueue.length === 0) throw new Error("test response queue is empty");
  return responseQueue.shift();
};

const request = require("supertest");
const app = require("../server.js");
const { runWithReflexion, HARD_MAX_REFLECTIONS } = require("../agent/reflexion");
const {
  critiqueTakeoffSummary,
  critiqueContractPayload,
  critiqueTakeoffGeometry,
} = require("../lib/critic");

after(() => fs.rmSync(uploadDir, { recursive: true, force: true }));

const VALID_SUMMARY = [
  "1. What this set shows: one uploaded plan image (plan.png) representing a small tenant-improvement floor area.",
  "2. Key materials and quantities: no measurable quantities are visible at this resolution.",
  "3. Notable scope items or trades: general construction only; nothing trade-specific is identifiable.",
  "4. Assumptions and caveats: the sheet is low-resolution; every statement above requires field verification.",
].join("\n");

function textResponse(text) {
  return { content: [{ type: "text", text }] };
}

// --- Critic: takeoff summary ---

test("summary critic passes a compliant four-section summary", () => {
  const { ok, issues } = critiqueTakeoffSummary(VALID_SUMMARY);
  assert.equal(ok, true, JSON.stringify(issues));
});

test("summary critic rejects empty, short, and section-less output", () => {
  assert.equal(critiqueTakeoffSummary("").ok, false);
  assert.equal(critiqueTakeoffSummary("looks good").ok, false);

  const noSection4 = VALID_SUMMARY.split("\n").slice(0, 3).join("\n") + "\npadding ".repeat(20);
  const result = critiqueTakeoffSummary(noSection4);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((i) => i.code === "missing_section_4"));
});

test("summary critic requires every skipped file to be mentioned", () => {
  const result = critiqueTakeoffSummary(VALID_SUMMARY, {
    skippedFiles: [{ originalName: "site-photos.dwg" }],
  });
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((i) => i.code === "skipped_file_unmentioned"));

  const mentioning = critiqueTakeoffSummary(VALID_SUMMARY + "\nsite-photos.dwg is stored for manual review.", {
    skippedFiles: [{ originalName: "site-photos.dwg" }],
  });
  assert.equal(mentioning.ok, true);
});

// --- Critic: contract payload ---

const validContract = {
  subcontractor: {
    companyName: "Lone Star Plumbing LLC",
    address: "400 Main St, Houston, TX 77002",
    contactName: "Dana Reyes",
    phone: "713-555-0199",
    email: "dana@lonestarplumbing.com",
  },
  project: {
    number: "2",
    name: "Westside Retail Center",
    address: "900 Westheimer Rd, Houston, TX 77006",
    cityState: "Houston, TX",
    pmName: "Marcus Webb",
    pmPhone: "281-555-0100",
    pmEmail: "mwebb@ams-tx.com",
  },
  subcontractDate: "2026-07-15",
  retentionRatePercent: 10,
  plansAttached: true,
  specsAttached: false,
  specDate: "2026-06-01",
  scopeName: "Plumbing",
  scopeItems: [
    { packageName: "Plumbing Package", costCode: "15100", codeDescription: "Plumbing", amount: "$145,000.00" },
  ],
  scopeInclusions: "Permits, materials, install, testing/inspections, daily clean-up.",
  subcontractTotal: "$145,000.00",
};

test("contract critic passes a complete payload and rejects each malformed class", () => {
  assert.equal(critiqueContractPayload(validContract).ok, true);
  assert.equal(critiqueContractPayload(null).ok, false);

  const noCompany = critiqueContractPayload({
    ...validContract,
    subcontractor: { ...validContract.subcontractor, companyName: "" },
  });
  assert.ok(noCompany.issues.some((i) => i.code === "subcontractor.companyName"));

  const emptyScope = critiqueContractPayload({ ...validContract, scopeItems: [] });
  assert.ok(emptyScope.issues.some((i) => i.code === "scopeItems"));

  const nonArrayScope = critiqueContractPayload({ ...validContract, scopeItems: "not-an-array" });
  assert.ok(nonArrayScope.issues.some((i) => i.code === "scopeItems"));

  const badTotal = critiqueContractPayload({ ...validContract, subcontractTotal: "a lot" });
  assert.ok(badTotal.issues.some((i) => i.code === "subcontractTotal"));

  const badRetention = critiqueContractPayload({ ...validContract, retentionRatePercent: 900 });
  assert.ok(badRetention.issues.some((i) => i.code === "retentionRatePercent"));
});

// --- Critic: geometry ---

test("geometry critic flags a non-finite calibration instead of skipping it", () => {
  const square = [
    { x: 0, y: 0 },
    { x: 200, y: 0 },
    { x: 200, y: 200 },
    { x: 0, y: 200 },
  ];
  // JSON's 1e999 parses to Infinity; typeof and > 0 both pass it, so the
  // critic must flag — not skip — a non-finite scale.
  const infScale = critiqueTakeoffGeometry({
    polygon: square,
    scale: { pixelDistance: 100, realDistance: Infinity, unit: "ft" },
  });
  assert.ok(infScale.issues.some((i) => i.code === "non_finite_scale"));

  const nanScale = critiqueTakeoffGeometry({
    polygon: square,
    scale: { pixelDistance: NaN, realDistance: 10, unit: "ft" },
  });
  assert.ok(nanScale.issues.some((i) => i.code === "non_finite_scale"));
});

test("geometry critic catches non-finite points, off-canvas points, and implausible scale", () => {
  const scale = { pixelDistance: 100, realDistance: 10, unit: "ft" };
  const square = [
    { x: 0, y: 0 },
    { x: 200, y: 0 },
    { x: 200, y: 200 },
    { x: 0, y: 200 },
  ];
  assert.equal(
    critiqueTakeoffGeometry({ polygon: square, scale, canvasWidth: 1000, canvasHeight: 1000 }).ok,
    true
  );

  const withInfinity = [{ x: Infinity, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 200 }];
  assert.ok(
    critiqueTakeoffGeometry({ polygon: withInfinity, scale }).issues.some((i) => i.code === "non_finite_point")
  );

  const offCanvas = [{ x: 5000, y: 5000 }, { x: 200, y: 0 }, { x: 200, y: 200 }];
  assert.ok(
    critiqueTakeoffGeometry({ polygon: offCanvas, scale, canvasWidth: 1000, canvasHeight: 1000 }).issues.some(
      (i) => i.code === "point_off_canvas"
    )
  );

  const absurdScale = { pixelDistance: 1, realDistance: 100, unit: "ft" };
  assert.ok(
    critiqueTakeoffGeometry({ polygon: square, scale: absurdScale }).issues.some(
      (i) => i.code === "implausible_scale"
    )
  );
});

// --- Reflexion loop (pure, injected fakes) ---

test("reflexion returns immediately when the initial output passes, never calling reflect", async () => {
  let reflectCalls = 0;
  const result = await runWithReflexion({
    initial: "good",
    critique: () => [],
    reflect: async () => {
      reflectCalls += 1;
      return "unused";
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.repaired, false);
  assert.equal(result.attempts, 0);
  assert.equal(reflectCalls, 0);
});

test("reflexion repairs on the first attempt and reports repaired:true", async () => {
  const result = await runWithReflexion({
    initial: "bad",
    critique: (out) => (out === "good" ? [] : [{ code: "bad", message: "output is bad" }]),
    reflect: async () => "good",
  });
  assert.equal(result.ok, true);
  assert.equal(result.repaired, true);
  assert.equal(result.attempts, 1);
  assert.equal(result.output, "good");
});

test("reflexion terminates at the hard cap of 2 even when asked for more", async () => {
  let reflectCalls = 0;
  const events = [];
  const result = await runWithReflexion({
    initial: "bad",
    critique: () => [{ code: "always", message: "never passes" }],
    reflect: async () => {
      reflectCalls += 1;
      return "still bad";
    },
    maxReflections: 99,
    onEvent: (type) => events.push(type),
  });
  assert.equal(HARD_MAX_REFLECTIONS, 2);
  assert.equal(reflectCalls, 2, "the hard cap must clamp caller-supplied limits");
  assert.equal(result.ok, false);
  assert.equal(result.exhausted, true);
  assert.ok(events.includes("reflexion_exhausted"));
});

test("a throwing reflect ends the loop as exhausted with the error preserved", async () => {
  const result = await runWithReflexion({
    initial: "bad",
    critique: () => [{ code: "bad", message: "output is bad" }],
    reflect: async () => {
      throw new Error("upstream down");
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.exhausted, true);
  assert.equal(result.reflectError.message, "upstream down");
  assert.equal(result.output, "bad", "the last output survives a reflect failure");
});

// --- Integration: analyzeBatch self-repair through /upload ---

test("an invalid AI summary is repaired through one reflection call", async () => {
  callCount = 0;
  responseQueue = [textResponse("looks good"), textResponse(VALID_SUMMARY)];

  const res = await request(app)
    .post("/upload")
    .attach("files", Buffer.from("fake png bytes"), { filename: "plan.png", contentType: "image/png" });

  assert.equal(res.status, 200);
  assert.equal(res.body.analysis.status, "ok");
  assert.equal(res.body.analysis.text, VALID_SUMMARY);
  assert.equal(res.body.analysis.repaired, true);
  assert.equal(res.body.analysis.criticIssues, undefined);
  assert.equal(callCount, 2, "one summary call + one reflection call");
});

test("a summary that never passes is returned flagged with criticIssues after exactly 2 reflections", async () => {
  callCount = 0;
  responseQueue = [textResponse("junk"), textResponse("more junk"), textResponse("final junk")];

  const res = await request(app)
    .post("/upload")
    .attach("files", Buffer.from("fake png bytes"), { filename: "plan.png", contentType: "image/png" });

  assert.equal(res.status, 200);
  assert.equal(res.body.analysis.status, "ok");
  assert.equal(res.body.analysis.text, "final junk");
  assert.ok(Array.isArray(res.body.analysis.criticIssues) && res.body.analysis.criticIssues.length > 0);
  assert.equal(res.body.analysis.repaired, undefined);
  assert.equal(callCount, 3, "1 initial + hard cap of 2 reflections, then stop");
});

test("an empty first summary is replayed as a placeholder, never an empty assistant text block", async () => {
  callCount = 0;
  responseQueue = [textResponse(""), textResponse(VALID_SUMMARY)];

  const res = await request(app)
    .post("/upload")
    .attach("files", Buffer.from("fake png bytes"), { filename: "plan.png", contentType: "image/png" });

  assert.equal(res.status, 200);
  assert.equal(res.body.analysis.repaired, true);
  // The reflection request's assistant turn must carry the placeholder — the
  // API rejects text blocks shorter than 1 character.
  const assistantTurn = lastParams.messages.find((m) => m.role === "assistant");
  assert.equal(assistantTurn.content[0].text, "(no summary was produced)");
});
