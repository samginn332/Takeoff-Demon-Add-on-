const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Anthropic = require("@anthropic-ai/sdk");

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "takeoff-hp-test-"));
process.env.UPLOAD_DIR = uploadDir;
process.env.ANTHROPIC_API_KEY = crypto.randomBytes(16).toString("hex");
delete process.env.AUTH_USERNAME;
delete process.env.AUTH_PASSWORD;

const messagesProto = Object.getPrototypeOf(new Anthropic({ apiKey: "probe" }).messages);
let responseQueue = [];
let callCount = 0;
messagesProto.create = async () => {
  callCount += 1;
  if (responseQueue.length === 0) throw new Error("test response queue is empty");
  return responseQueue.shift();
};

const request = require("supertest");
const app = require("../server.js");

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

function upload(fields = {}, headers = {}) {
  let req = request(app).post("/upload");
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req.attach("files", Buffer.from("fake png bytes"), { filename: "plan.png", contentType: "image/png" });
}

test("a default upload stays on the single-call path with no sampling metadata", async () => {
  callCount = 0;
  responseQueue = [textResponse(VALID_SUMMARY)];
  const res = await upload();
  assert.equal(res.status, 200);
  assert.equal(res.body.analysis.status, "ok");
  assert.equal(res.body.analysis.sampling, undefined, "no opt-in, no sampling tier");
  assert.equal(callCount, 1);
});

test("high_precision=true samples exactly N=3 candidates and returns the metadata", async () => {
  callCount = 0;
  responseQueue = [textResponse("junk one"), textResponse(VALID_SUMMARY), textResponse("junk two")];
  const res = await upload({ high_precision: "true" });

  assert.equal(res.status, 200);
  assert.equal(res.body.analysis.status, "ok");
  assert.equal(res.body.analysis.text, VALID_SUMMARY, "the critic-best candidate wins");
  assert.equal(callCount, 3, "exactly N=3 completions, no reflexion after a clean winner");

  const sampling = res.body.analysis.sampling;
  assert.equal(sampling.status, "selected");
  assert.equal(sampling.selectedCandidate, 1);
  assert.equal(sampling.candidateScores.length, 3);
  assert.equal(sampling.candidateScores[1], 100);
  assert.ok(sampling.selectionMargin > 0);
  assert.equal(res.body.analysis.criticIssues, undefined, "a clean winner carries no critic flags");
});

test("the x-high-precision header enables the tier the same way", async () => {
  callCount = 0;
  responseQueue = [textResponse(VALID_SUMMARY), textResponse("junk"), textResponse("junk")];
  const res = await upload({}, { "x-high-precision": "true" });
  assert.equal(res.status, 200);
  assert.equal(res.body.analysis.sampling.selectedCandidate, 0);
  assert.equal(callCount, 3);
});

test("an all-junk sample seeds reflexion with the best candidate — no wasted fresh call", async () => {
  callCount = 0;
  responseQueue = [
    textResponse("junk a"),
    textResponse("junk b"),
    textResponse("junk c"), // the N=3 sample — all below threshold
    textResponse("junk d"), // reflexion 1 (seeded with the best junk candidate)
    textResponse(VALID_SUMMARY), // reflexion 2 repairs
  ];
  const res = await upload({ high_precision: "true" });

  assert.equal(res.status, 200);
  assert.equal(res.body.analysis.status, "ok");
  assert.equal(res.body.analysis.text, VALID_SUMMARY);
  assert.equal(res.body.analysis.repaired, true, "the fallback path still self-repairs");
  assert.equal(res.body.analysis.sampling.status, "failed");
  assert.equal(callCount, 5, "3 samples + 2 reflexions; the paid candidates are reused, not discarded");
});

test("a score-80 winner (one outstanding defect) is repaired, never returned worse-validated than the free tier", async () => {
  // All four section markers, right length, but no caveats — exactly one
  // critic finding, the band the old early-return shipped unrepaired.
  const ONE_DEFECT = VALID_SUMMARY.split("\n").slice(0, 3).join("\n") +
    "\n4. Closing notes: nothing further to add about these sheets at this stage of review.";
  callCount = 0;
  responseQueue = [
    textResponse(ONE_DEFECT),
    textResponse("junk"),
    textResponse("junk"),
    textResponse(VALID_SUMMARY), // reflexion repairs the winner
  ];
  const res = await upload({ high_precision: "true" });

  assert.equal(res.status, 200);
  assert.equal(res.body.analysis.text, VALID_SUMMARY);
  assert.equal(res.body.analysis.repaired, true);
  assert.equal(res.body.analysis.sampling.selectedCandidate, 0);
  assert.equal(res.body.analysis.criticIssues, undefined);
  assert.equal(callCount, 4, "3 samples + 1 reflexion");
});

test("an empty candidate is unelectable at any threshold, never returned as a clean result", async () => {
  callCount = 0;
  responseQueue = [
    textResponse(""),
    textResponse(""),
    textResponse(""), // all three empty — each would score 80 under naive critic scoring
    textResponse(VALID_SUMMARY), // reflexion repairs from the placeholder
  ];
  const res = await upload({ high_precision: "true" });

  assert.equal(res.status, 200);
  assert.notEqual(res.body.analysis.text, "", "an empty summary must never ship as status ok");
  assert.equal(res.body.analysis.text, VALID_SUMMARY);
  assert.equal(res.body.analysis.sampling.status, "failed");
  assert.deepEqual(res.body.analysis.sampling.candidateScores, [0, 0, 0]);
});

test("a max_tokens-truncated candidate scores 0 even with perfect structure", async () => {
  callCount = 0;
  responseQueue = [
    { content: [{ type: "text", text: VALID_SUMMARY }], stop_reason: "max_tokens" },
    { content: [{ type: "text", text: VALID_SUMMARY }], stop_reason: "max_tokens" },
    { content: [{ type: "text", text: VALID_SUMMARY }], stop_reason: "max_tokens" },
    textResponse(VALID_SUMMARY), // reflexion produces an untruncated repair
  ];
  const res = await upload({ high_precision: "true" });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.analysis.sampling.candidateScores, [0, 0, 0], "structure alone must not mask truncation");
  assert.equal(res.body.analysis.repaired, true);
  assert.equal(res.body.analysis.criticIssues, undefined);
});
