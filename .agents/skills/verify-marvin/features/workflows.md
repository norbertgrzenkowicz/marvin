# Workflows

Give each bot a step, link its inputs and run the saved workflow from the owner's chat.

## Sub-features

- W1: Assign steps and connect a dependency.
- W2: Save, execute and show the final answer.

## How to get to it (user POV)

Web: bot profile → Workflows → **New workflow** or open an existing workflow. On both clients, choose **Run** beside a saved workflow for a separate input. On iOS, change the recipient remotely before **Start run** and verify confirmation is disabled. Cancel, reopen and confirm the revised recipients. Verify exactly one completed job and that the chat draft stayed separate. For a run that uses the draft, select a workflow from **+** by the composer.

## Driving it with e2e.com and Go

Preconditions: Scout and a new owner bot without rules.

- **W1:** `make verify` uses `open-graph` to start a new workflow, assigns `/help` to Scout, then `add-node` → `/recall` to the owner, and `add-dependency` → Step 1. Inspect `workflow-handoff`: one edge and both remove buttons inside their steps.
- **W2:** The editor journey uses `run-flow` → `run-input` → `confirm-run`. Verify a saved two-bot chain, a done job, and **No saved rules yet.** in `workflow-chain-result`. Then reopen **Profile → Workflows** and choose **Run** on the saved row in `workflow-saved`. Enter a new message. Expect no new job until `confirm-run`, then a second completed job with the same workflow ID and an unchanged saved workflow. `go test . -run TestFlowValidatesAndThreadsEvidence -count=1` checks that predecessor evidence reaches the next prompt.

  - `make verify-devices` also focuses **Run Weekly review**. Another client changes Scout to Marvin. Check that the row updates and keeps focus. A click on the stale control must not open `run-input`. The current **Run** must name Marvin in `run-dialog` (`workflow-recipient.png`). Cancel and check that the workflow has no jobs.
  - `make verify-ios` opens **Edit Briefing** from the profile. Change the task, rename the workflow remotely and check that Save is disabled and the unsaved task remains visible. Reopen, change the recipient and task, and save. Check the stored nodes, including both repeated inputs, and zero runs.

## Gotchas

Local commands can run without a model. The diagram and final command answer alone do not prove live model reasoning. Creating steps and editing connections require the web editor.
