# Python Workflows (macOS preview)

A Workflow runs in one conversation. A trusted bundled preset or an explicitly approved project Python script decides when to branch, repeat, accept a result, or stop. Subagents produce answers; a model saying “done” is not acceptance. The host enforces scope, the approved bindings, cancellation and limits. No new editor or scheduler is required.

Choose the smallest route that meets the goal: use a direct answer or deterministic program when sufficient, a temporary Subagent for an isolated task, Workflow for bounded checked repetition, and project conversations for persistent responsibility or formal handoffs. Do not duplicate a Workflow's internal steps in the project ledger.

## Fixed evidence without a model

For repeatable checks, pin the original artifact rather than pasting an excerpt or asking a model to transcribe it. At the active project root on supported macOS, `workflow_python` can check up to eight exact fields in one run:

```json
{
  "preset": "evidence-check-v1",
  "packet": { "path": "reports/inputs.json", "sha256": "<64 lowercase hex digits from the approved input snapshot>" },
  "checks": [
    {"id":"schema", "path":["schema"], "equals":"features.v1"},
    {"id":"ma60-column", "path":["featureNames",10], "equals":"MA60"}
  ]
}
```

For an asHub core gate receipt, check `schema == "ashub.core-gate.v1"` and `status == "passed"`. For a specific stage check its `id` **and** its `status` at the same array index. Use the producer's digest from the *intended* run, not a freshly computed pin for a file that unexpectedly changed. The preset compares strings, booleans and safe integer literals exactly; array indices are numbers, object keys are strings. Missing paths, unsupported values (including decimal literals) and malformed/duplicate-key JSON cannot pass. Only the IDs, outcomes and pinned artifact identity return; no model is invoked. `matched` verifies equality, not provenance, semantics, a project's acceptance, or a release decision.

For a project-specific calculation, use `{script:"workflows/recompute.py", input:"…", roles:[], packet:{path,sha256}}`. The reviewed `main(input, packet)` gets the exact UTF-8 packet text in memory, **not** a path it can open. The input packet can be up to 64 KiB; script output up to 2 KiB goes to the calling conversation, so approve only code returning the necessary aggregate, not sensitive raw values. Digest or project changes, unsupported paths or cancellation do not return a usable result. Neither mode can call a child model. Manual approval for that run still applies. Existing `main(input)` scripts work as before.

In a mixed project plan use the packet-backed `python` executor for independent fixed computations, and an explicitly scoped `subagent` with `context:"step"` only for a remaining judgment. Put the source version, permitted evidence and unresolved constraints in the step, not in a shared chat transcript. Do not add a dependency unless the next step actually uses the accepted result. Full evidence stays available under the original access rules; neither execution mode signs off on its own work.

## One-run numeric evidence pilot

In an ordinary conversation at the active project root on supported macOS, you can ask for a **model-based citation check** of explicitly supplied excerpts with at most two attempts per item. The initiating conversation supplies data to the same `workflow_python` tool using the trusted `metric-citations-v1` preset, not generated Python. For example:

```json
{
  "preset": "metric-citations-v1",
  "models": { "first": "listed-first-model", "escalation": "listed-second-model" },
  "items": [{ "id": "mass", "metric": "总重", "source": "总重：12.50 kg" }]
}
```

Use actual model IDs on the active provider, not the placeholder names. `escalation` is optional. One manual approval shows the exact excerpts, role guidance (optional `instructions`), effective models and runner fingerprint for this run; approved material is sent to the selected models. It creates no saved role, project script or conversation, and does not grant the models file tools. Preset arguments and script arguments cannot be mixed.

Include each requested metric even if its evidence is missing; set `source` to `""` if no excerpt was supplied for that metric. The checker requires a unique explicit line in the supplied text, such as `指标: 12.50 kg` (the full-width colon is also accepted), and verifies the exact number, unit and quoted line. It does not establish the meaning, authenticity or provenance of the supplied excerpt; don't rewrite source lines to make them pass. Missing or ambiguous evidence stays in the results as unverified without calling a model. A well-formed but incorrect first answer can use the optional second model; malformed answers, provider failure and missing evidence do not advance the tier. `result.outcome` reports `verified`, `partial` or `unverified`; a completed run with unverified items is not successful verification. Include at most four items within the existing 2 KiB aggregate runner input limit. Missing or unknown results must not be replayed automatically.

This is an opt-in pilot of the execution path, not a cheaper replacement for parsing explicit values. Prefer deterministic extraction for inputs that a program can already decide. No general workflow authoring, cross-restart resume, background scheduling, project member dispatch, or writes are added by this mode.

## Project-authored scripts

Save a small UTF-8 file such as `workflows/review.py` in the current project:

```python
def main(input):
    first = run("reviewer", "Summarise the following text: " + input)
    if len(first["result"]) > 200:
        return run("reviewer", "Shorten this to one sentence: " + first["result"])
    return first["result"]
```

In a regular project conversation at its project root, ask asHub to run `workflows/review.py` with the saved role “Reviewer” bound to `reviewer` and provide the input text. The tool is `workflow_python`; its `roles` entries have `role` (saved name or ID), an optional ASCII `alias`, and an optional exact `model` ID on the conversation's provider. Every call starts from fresh context; pass previous results explicitly when needed. `run()` returns `{"status": "completed", "result": ...}` and stops the workflow if the child fails. Review the exact script, input and role/model bindings in the one-time approval. Role tasks are generated by the approved script and sent to the active model provider.

Use `run_many()` when calls are independent. For example, bind the saved roles `reviewer` and `editor` before running this script:

```python
def main(input):
    return run_many([
        ("reviewer", "List the main concerns in this draft: " + input),
        ("editor", "Suggest a concise headline for this draft: " + input),
    ])
```

`run_many()` accepts one to three `(alias, task)` pairs and returns their receipts **in input order**, after the batch settles. An ordinary child failure yields `{"status": "failed", "error": "child_failed"}` for that item; the script can use the successful receipts or stop. A workflow `state` of `completed` means `main()` returned normally, not that all receipts succeeded. An invalid batch, stale approval, exhausted budget or cancellation stops the workflow. The host does not replay a failed batch. Requests already sent cannot be undone.

- macOS with a working `/usr/bin/python3` only. The bundled bootstrap applies the OS sandbox before accepting the captured script; no ambient project I/O, external imports, shell or network from Python. A few built-in/previously loaded modules such as `math` and `json` are available, not a general package environment. No fallback if initialization fails.
- Preview scope: at most eight child calls total, counting both serial calls and every batch item. All share one workflow budget and use the existing conversation and provider concurrency limits. No file tools, saved write grants, persisted child history, background scheduling or resume. CPU, time, byte and call limits apply; a hard address-space limit depends on the host. Stop cancels the workflow and its active children. Do not put secrets in the script or input.
- Use the separate [bundled Debug workflow](debug-workflow.md) for explicitly approved local test and repair stages. Use **Project Collaboration** for task records, review dependencies and communication between independent conversations.
