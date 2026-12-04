# Release-note evidence review pilot

This is a read-only example of a real task type, exercised on synthetic material. It does not read a live release, write release notes, start a project task, or approve publication. It is not bundled as a Workflow preset and changes no application tools or permissions.

## What the Workflow decides

A caller supplies a trusted, already-curated ledger and the draft claims. The candidate must identify the exact build/manifest, not just a version label, and each `scope` must pin the relevant platform, architecture, channel and surface. The script compares these opaque identifiers exactly; it does not verify the provenance of a supplied check or infer scope from prose.

1. An explicit reference is `linked` only if the ID exists in the same candidate and scope and the check is marked `pass`; otherwise it is `blocked`. Claims without an eligible check stay `blocked`. Neither case needs a model. Contradictory duplicate ledger IDs reject the packet instead of silently choosing a record.
2. For everything else, the model only returns a claim-ID → check-ID or `null` mapping. Python checks the mapping shape, verifies that each referenced ID is eligible for that scope, and keeps every original claim in the output. `null` leaves `review` with `no_match`. A structurally valid match is an evidence `candidate`, **not a factual verdict**. Even a `linked` reference still needs a person to judge what the evidence actually supports.
3. With `adaptive`, only locally rejected mappings are passed once to the reviewer. Already accepted mappings, human review for `null`, and missing or ineligible ledger evidence do not advance a tier. An unsuccessful, cancelled or uncertain model request is not replayed. No model can turn this report into a release authorization.

## Frozen comparison

`packets.json` contains six synthetic release packets (15 claims). `gold.json` is an independently specified answer key, kept out of model inputs and never used to decide when to escalate. The cases include a valid explicit reference, a prior build with the same version label, the wrong architecture or channel, a protocol/UI distinction, missing mirror evidence, and claims with no current eligible evidence.

Each strategy gets the same packets, Python control rules and output format. The order rotates. `direct` is the simplest model-assisted baseline: one request on the first model when a packet actually needs interpretation. `strong` uses one fixed stronger model instead. `adaptive` starts like `direct` and optionally sends only structurally rejected claims to the stronger model. All three use the same zero-call fast path for trusted structured references and packets with no eligible evidence.

- Live comparison uses `codex` with exact listed IDs `gpt-6-luna` (first) and `gpt-6.2-sol` (strong), both `low`, a fresh tool-free context, and at most **16 logical requests and 16 upstream HTTP attempts**. The cap is 12 baseline calls across four model-bearing packets plus at most four escalation calls. No retry/refresh, real project material, or production action.
- Report every completed packet, including ones with expected human review. Compare exact claim rows, erroneous evidence links, claims requiring evidence review, request count and provider-reported input/cache/output. An error or missing usage is not a zero-cost success. Timing is from packet input through sandbox dispatch and report scoring, excluding approval UI and human review time. The experiment does not measure subscription charges.
- Do not promote the adaptive path if it makes a wrong evidence link, reduces gold agreement, or creates extra human work. If the simpler baseline meets the same standard with no more work, keep it. Any claimed production benefit needs an independently labeled, larger set, actual human-review effort and end-to-end accounting; this six-packet probe cannot justify adding recovery, background scheduling, or UI.

## Run the offline regression

From an isolated checkout on macOS with the project's installed dependencies and supported Node version:

```sh
npm run build
node --test benchmarks/release-review/review.test.mjs
```

The tests use the built application Python launcher and synthetic child receipts. They make no network requests and add no persistent roles. `compare.mjs` uses the same sandboxed `review.py` for the three arms; it accepts a caller-supplied completion adapter and logs results to a caller-supplied destination rather than loading a login itself. For use as an existing project-authored Workflow, supply the script and explicit role bindings through the normal one-run approval; the pilot itself does not change this approval path.
