# The orchestrator chat: what happens before it proposes

[← Process maps index](README.md) · Source: `docs/agent/chat.md` and its topic files

The rule the whole file obeys: **the chat picks what work to do; something a
person wrote picks what an agent may do; a person decides whether it happens.**
Nothing the chat writes starts until a person approves it.

## A chat turn, start to finish

```mermaid
sequenceDiagram
    actor Op as Operator
    participant Panel as ChatPanel (/chat)
    participant Child as Claude child<br/>(the chat turn)
    participant MCP as /api/mcp<br/>(tools run in-process)
    participant Card as proposal card

    Op->>Panel: types a message
    Panel->>Child: spawns a chat child
    Note over Child: authenticates with a capability,<br/>never with UF_AUTH_TOKEN<br/>— the system prompt is the boundary
    loop while working
        Child->>MCP: read tools (list_projects, board reads…)
        MCP-->>Child: state it may see
        Child->>Card: propose_run / propose_workflow /<br/>propose_schedule / propose_workflow_run / tasks
        Note over Card: guards FROZEN at write time<br/>(untemplated proposals)
    end
    alt needs an answer
        Child-->>Op: asks a question — asking IS how the turn ends
    else turn settles
        Child-->>Panel: ending written into the thread
    end
```

- The chat's child gets sandbox preparation like a work cycle, **deliberately
  not the git half** — it cannot touch the repo.
- A turn is bounded by **silence and money**, never by wall clock. The
  install's spend limit is re-asked *while* the turn runs.
- Chat spend has no `evaluateBudget` behind it — it is spend on its own path.

## What "proposing" freezes

```mermaid
flowchart TB
    P["propose_run writes a card"] --> what["what a model may write:<br/>· prompt text (the one half — an exception, written down)<br/>· the agent (who does the work)<br/>· the provider (which CLI runs it)<br/>· the tasks it is for (neither frozen nor a gate)"]
    what --> frozen{"templated?"}
    frozen -- "no (plain prompt)" --> fz["guards frozen <b>when written</b><br/>— approving approves exactly this"]
    frozen -- "yes (template)" --> rt["guards read <b>at the click</b><br/>— the asymmetry is the point"]
    fz --> decide{"a person presses"}
    rt --> decide
    decide -- approve --> run["createRun<br/>origin: 'chat'<br/>origin_ref: the proposal"]
    decide -- replace --> rep["a corrected proposal replaces it<br/>in ONE tool call — only while undecided"]
    decide -- refuse --> gone["the refusal is drawn after<br/>the row it refused has gone"]
```

- A decided proposal can **never** be replaced; a replaced one is drawn in
  the decided list and counted nowhere.
- The chat can also approve its way into: saving a workflow (approval saves,
  does not start), a schedule (the one approval that leads to spending with
  nobody present), or pressing Run on a saved workflow whose inputs are
  declared — that run's `origin` is `workflow`, and which gate its text came
  through lives on the instance.
- The chat **cannot** draft a loop or a deliver block, and has no tool or
  proposal kind that would push or fetch a project.
- The chat can propose a **local** run — `provider: local`, on the same terms
  as the form; what a local cycle then is, is in
  [the local provider](06-local-provider.md).

## From approval to a working agent

```mermaid
flowchart LR
    A["✅ Approve"] --> CR["createRun (origin: chat)"]
    CR --> QQ[["queued"]]
    QQ --> rest["…the rest is the ordinary path:<br/>queue → promote → worktree → work cycle<br/>(see: a run starts)"]
```

The chat never spawns anything itself. Approval produces a *row*, and the row
goes through the same gates, the same guards and the same loop as every other
run.
