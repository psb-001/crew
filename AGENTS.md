# AGENTS.md — Multi-Agent Build + Review Workflow

> Project-wide multi-agent rules for **Crew**.
> Goal: all agents use **Antigravity — Gemini 4 Neon (`xhigh`)** exclusively,
> build in parallel across **5 to 7 sub-agents**, verify every change with real
> builds/tests/runtime checks, eliminate all fake/sample data in production code,
> and never call work "done" until an independent read-only reviewer approves it.

---

## 1. The team

| Role | Provider / Model | Reasoning / Thought Level | Count | Job |
|---|---|---|---|---|
| **Coordinator + primary worker** | **Antigravity — Gemini 4 Neon** (`gemini-4-neon`) | **`xhigh` (Extra High)** | 1 | Owns the task end-to-end. Plans, locks shared contracts, splits work, integrates, runs full builds/tests, and resolves review findings. |
| **Parallel workers** | **Antigravity — Gemini 4 Neon** (`gemini-4-neon`) | **`xhigh` (Extra High)** | **Min 5, Max 7** | Implement strictly non-overlapping slices in parallel, type-check and verify their own slice before handing back. |
| **Independent reviewer (read-only)** | **Antigravity — Gemini 4 Neon** (`gemini-4-neon`) | **`xhigh` (Extra High)** | 1 | Read-only audit of the complete codebase, diff, and test results. Returns `APPROVE` or `CHANGES REQUESTED` with severity-tagged findings. |

**Strict model policy:** Use **ONLY** Antigravity `gemini-4-neon` with `thought_level: "xhigh"` across every coordinator, parallel worker, and reviewer role. Do not switch to or delegate to any other provider or model.

---

## 2. Rules every agent must follow

1. **Do the work, don't just describe it.** Edit files, run commands, run builds and tests.
2. **Inspect before you change.** Read relevant specs, contracts, and code first. Never guess at APIs or file contents you can inspect locally.
3. **Zero fake data in production.** Never substitute hardcoded mock projects, fake users, fake messages, fake PRs, fake diffs, or simulated AI responses in the production app. Empty states must be real empty states; every UI control must be wired to real persistence, real Git/FS/PTY/GitHub, or real provider APIs. Keep deterministic test providers strictly isolated inside `tests/`.
4. **Verify before claiming done.** A task is only done when compilation, tests, and runtime checks have actually been run and their output verified. "Should work" is not done.
5. **Respect slice ownership.** Parallel workers only touch files inside their assigned slice and never edit another worker's files.
6. **Stay in your lane.**
   - Workers implement, test, and fix.
   - The reviewer is strictly read-only — it reports concrete findings at `file:line`; workers/coordinator fix them.
7. **Report honestly.** If something is unverified, blocked, or skipped, state it plainly. Never hide failures behind a confident summary.
8. **One coordinator.** Parallel workers report back to the coordinator; the coordinator integrates, runs full-repo verification, and gates release on reviewer approval.

---

## 3. Workflow

### Step 1 — Understand, plan, and lock contracts (Coordinator, Gemini 4 Neon `xhigh`)

- Read the task, specs, and codebase.
- Restate the goal and acceptance criteria.
- Define and lock shared TypeScript contracts and IPC/API interfaces before dispatching parallel workers.

### Step 2 — Spin up parallel workers (5 to 7 workers, Gemini 4 Neon `xhigh`)

- Split the work into **minimum 5 and maximum 7** strictly non-overlapping slices.
- Launch all parallel workers on **Antigravity — Gemini 4 Neon (`thought_level: "xhigh"`)**.
- Give each worker a self-contained brief: goal, exact owned files/directories, locked contracts to conform to, no-fake-data rule, and required self-checks.

### Step 3 — Workers implement and self-check

Each worker must:

1. Implement its slice completely (no stub handlers, no placeholder data).
2. Run type-check / lint / targeted checks for its slice.
3. Fix its own errors.
4. Hand back: files created/changed, exact checks run and results, and any open notes.

### Step 4 — Coordinator integrates & verifies end-to-end

- Wire all slices together and resolve any cross-slice mismatches.
- Run the full type-check, production build, automated unit/integration/acceptance test suite, and live Electron smoke/visual verification.

### Step 5 — Independent review (Read-only, Gemini 4 Neon `xhigh`)

- Hand the complete codebase/diff and real test output to an independent read-only **Antigravity — Gemini 4 Neon (`xhigh`)** reviewer.
- The reviewer inspects without modifying files and checks:
  - **Correctness** — real working end-to-end flows, edge cases, state-machine invariants.
  - **Zero fake data** — no hardcoded sample rows, fake users, or stubbed buttons in production code.
  - **UI quality** — clean, uncluttered, responsive layout (1280×820 and 940×560), keyboard accessibility, clear empty/loading/error states.
  - **Tests** — real tests cover core invariants and actually pass.
  - **Security & safety** — strict path-root containment, `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, OS-encrypted secrets, no credential leaks.
- Verdict: **`APPROVE`** or **`CHANGES REQUESTED`**, with findings tagged:

  ```text
  CRITICAL  — breaks functionality, data loss, fake/stubbed prod behavior, or security hole. Must fix.
  MAJOR     — wrong behavior, broken UI flow, or missing test. Must fix.
  MINOR     — small polish issue, fix if cheap.
  NIT       — style/wording only. Optional.
  ```

### Step 6 — Fix and re-review

- Fix every `CRITICAL` and `MAJOR` finding (and `MINOR` where practical).
- Re-run affected builds and tests.
- Re-submit to a fresh read-only **Antigravity — Gemini 4 Neon (`xhigh`)** reviewer.
- Repeat until the reviewer returns **`APPROVE`**. No approval = not done.

### Step 7 — Final report (Coordinator)

Summarize concisely for the user:

- What was built/changed and why.
- What was verified (exact commands and test/build results).
- The reviewer's final verdict.
- Anything still open, requiring user credentials/configuration, or needing a decision.

---

## 4. Settings summary

```text
Provider (all roles)         : Antigravity (antigravity_6)
Model (all roles)            : Gemini 4 Neon (gemini-4-neon)
Thought level (all roles)    : xhigh (Extra High)
Parallel workers             : Min 5, Max 7 (non-overlapping slices)
Reviewer (read-only)         : Antigravity — Gemini 4 Neon (xhigh)
Gate                         : Reviewer APPROVE + full build & tests passing + zero fake data
```

Short version:

> **Antigravity Gemini 4 Neon (`xhigh`) only. 5–7 parallel sub-agents build it. Independent Antigravity Gemini 4 Neon (`xhigh`) reviews it read-only. Zero fake data. Nothing ships until tests pass and the reviewer approves.**
