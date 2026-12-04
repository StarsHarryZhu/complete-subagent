# AGENTS.md

## 1. Role

The host modules. A delegation call decides the child's sub-workspace and `writable_paths` grants (`access.ts`) and its model and reasoning effort (`models.ts`), stores the binding under a reserved child id, and only then starts the child on the host's subagent runtime (`delegate.ts`); bindings and grants are stored per child session (`store.ts`); every sandbox policy the host resolves for a bound child, or for a child a confined agent started by other means, is narrowed to its access (`policy.ts`, with `call-scope.ts` for single-file grants); grants are issued under one authority rule (`grants.ts`); the child asks and the parent answers, grants, and revokes through four tools (`tools.ts`, with open requests in `requests.ts`); the prompt texts explain all of it (`prompt.ts`); and a parent records what it found out about each listed model in a table every parent shares (`notes.ts`, through `notes-tool.ts`), which the delegation descriptions show under each model; a child whose model is out of quota or rate-limited is recorded when its turn ends, its parent's context says so (`outages.ts`), and the parent moves it to another listed model, where it continues its own conversation (`switch-tool.ts`); the words of any other error a child's turn ended in reach its parent the same way. When the settings list agent presets, only the agents of those presets are served (`scope.ts`). What differs on a host older than 0.2.2-alpha.2 lives in `legacy.ts`.

## 2. Constraints

- All stored and compared paths are canonical (`paths.ts`), matching what the host's fs fence and Seatbelt profile compare.
- Additional writable roots must be existing physical directories, or the host rejects the whole policy; the fence drops anything else.
- 0.2.1-rc.5 reads only `workspaceRoot`, so the one file-tool call whose target lies in a grant is rooted at that grant; every other call keeps the sub-workspace, which is why shell commands cannot reach grants there.
- An agent may grant only what its own, possibly narrowed, policy lets it modify.
- A child's binding is stored before its start call and deleted if the start fails, so the fence applies from its first step and nothing is matched afterwards.
- An inherited binding holds no access of its own; the fence resolves it to the nearest ancestor's current access, and a broken chain leaves none.
- The delegation result text is `started subagent <id>`, as the official tools write it.
- Only a `spawn` start carries the configured `childPreset` as `agentPreset`; a `fork` start never selects a preset.
- A configured `maxDepth` replaces the host's `resolveMaxDepth()` in `canStart` and in the start request; without one both read the host's setting.
- A start's task (`cwd`, `prompt`, `parent`, `agentPreset`, `agentOptions`, `maxDepth`) goes both at the top level of the spec, for hosts from 0.2.2-rc.2, and under `request`, for older ones; `delegate.ts` builds it once and `types.ts` mirrors both shapes.
- A child's route goes only through the start's `agentOptions`, which both 0.2.1-rc.5 and 0.2.2-alpha.2 use for its first request; nothing selects a model afterwards.
- `ownModel` off applies to `delegate` only. On the parent's own route the host hands down the parent's effort unless one is named, so `models.ts` names the effort there.
- A model outside the list fails first in the tool's own `enum` check, with the host's "must be one of" message; the message in `models.ts` covers a call that gets past it.
- Requests live in memory only; bindings, grants, and the model notes are the only durable state.
- The model notes reach the parent only through the delegation descriptions, which change only when a note or the list does: the host re-sends every runtime context in full whenever any of them changes, so a table there would be paid for again and again. A description reads the notes whenever the host projects the schema; a note never rebuilds the tools, because a step admits a tool only while its registered definition is unchanged, and a swapped one would fail a call still running on the old definition (checked in the 0.2.1-rc.5 and 0.2.2-rc.5 sources).
- A note is for a listed model only, and its efforts must be ones that model allows, checked the same way as a delegation's effort. Its sources are kept in the file but left out of the description.
- A model is switched for a child's next step, never inside a step: every supported host fixes a step's model before its request (`agent-loop` `prepareRequest`), so a retry from `agent/request-error` would hit the same model. The child's turn ends with the host's own failure notice, and the switch then records the new model (`agent.model.select`, or on 0.2.1-rc.5 the session controller's internal `agents.selectForNextRequest`) and wakes the child with a message from its parent. A child the host has put away gets its new model in `agent/created`, before its first step.
- A model "cannot serve" a child when its request fails with `QUOTA`, `ACCOUNT_QUOTA`, or `RATE_LIMIT`, or HTTP 402; the same failure codes and turn ending exist from 0.2.1-rc.5 on. A model that refused a child cannot be chosen for it again until the child finishes a turn. Outages are in memory only; after a restart the parent still has the host's notice.
- Every error a child's turn ends in reaches its parent word for word (at most `MESSAGE_CHARS`), because the host says only that the child failed and a parent left to guess guesses wrong. Only the codes above count as a refusal; what a provider says under a code of its own is the parent's to read, and to have looked up when it does not know it, so no wording rules belong here. Such an error is shown until the child runs again, and for a day at most. A stopped turn is no error.
- The texts never let a parent force a task onto a model whose notes do not fit it: they say to ask the user first and try one only with their permission (the user's rule, 2026-11-30).
- The notes file is shared by every host process on this machine: a write rereads it first and replaces it atomically, and a damaged file reads as empty.
- With presets listed, an agent whose preset cannot be read (no service, none recorded, a failure) is not served; an empty list serves every agent without reading a preset.
- A copy that serves every preset leaves the agents of claimed presets alone in both ways: it does not serve them, and on a host without `when` it adds no filter to them, since a filter goes by name and would hide the claiming copy's tools. An embedded copy filters only the agents it serves, because its tools do not exist for others.
- A session's preset comes from `agentPresets.presetForSession` when the host has that method, since newer hosts deprecate the alternative, and otherwise from the `agentPreset` session projection.
- A `tools.restrict` filter belongs to the agent's own context, not the plugin's, so the plugin lifts it on dispose. It never reaches the agent's children, because an agent's scope chain leads to its preset, not its parent.
- A failure in the fence stays in the session it hit: a subagent falls back to read-only, a top-level session keeps the host's policy, and other sessions are not touched.
- No module imports a host package other than `@deepseek-ai/dsh-tools`; host shapes come from `types.ts`.

## 3. Contents

- `types.ts` — structural mirrors of the host services, the delegation tools and their backends, and the write-access tool names.
- `scope.ts` — reading a session's preset on any host, which agents the plugin serves under the `presets` setting, and the presets embedded copies have claimed.
- `legacy.ts` — detecting a host older than 0.2.2-alpha.2, and the per-agent tool filters that replace `when` there.
- `paths.ts` — resolving, canonicalizing, and comparing paths.
- `store.ts` — per-child bindings and grants as JSON files under the DSH home.
- `call-scope.ts` — the running tool call, carried through async work.
- `policy.ts` — the fence: policy narrowing, the root of a granted file-tool call, inherited access, "may modify" checks, and the prototype patch.
- `access.ts` — the sub-workspace and `writable_paths` grants of a child about to start.
- `models.ts` — the parent's route, the child's model and effort choice under the settings and `ownModel`, and its description.
- `delegate.ts` — the `delegate` and `delegate_fork` tools, the child preset and the `ownModel` rule of a `delegate` start, and when they are offered.
- `grants.ts` — resolving requested paths and issuing grants within the grantor's reach.
- `requests.ts` — open write-access requests, answers, timeouts, and cancellation.
- `tools.ts` — `request_write_access`, `answer_write_request`, `grant_write_access`, and `revoke_write_access`.
- `notes.ts` — the model notes table: one JSON file under the DSH home, one note per model.
- `notes-tool.ts` — `model_notes_set`, which checks and stores a note.
- `outages.ts` — the errors children's turns ended in, which of them mean a model cannot serve the child, the models that refused each child, and the parent's context.
- `switch-tool.ts` — `switch_child_model`, and recording a model for an agent's next step on every supported host.
- `prompt.ts` — the delegation descriptions and parameter texts, the child context, which says what reaches its grants on this host, and the open-requests context.

## 4. Progress

- Done: every module, covered by the specs in the tests folder.
- Verified in the real web app, before the move to standalone tools: the fence, grants, requests, and storage with the host's own sandbox enforcing the narrowed policy (2026-10-29 to 2026-11-01).
- Checked on the real rc.5 tool, prompt, projection, and sandbox-policy services (2026-11-02): `legacy.ts`, `scope.ts`, and the single-root grant, with stand-ins for agents and the subagent start.
- Checked on real 0.2.1-rc.5 and 0.2.2-alpha.2 hosts with a mock model (2026-11-02): `delegate.ts` and `models.ts`, from the tool call to the child's first recorded request.
- Fixed and checked on real 0.2.1-rc.5, 0.2.2-rc.1, 0.2.2-rc.2, and 0.2.2-rc.3 hosts with a mock model (2026-11-17): `delegate.ts` starts a child on each, where before it failed from 0.2.2-rc.2 on; the fence, a write-access request, its answer, and the grant worked on all four.
- Done (2026-11-30, user request): the model notes table and `model_notes_set`; the delegation descriptions show each listed model's note and ask for research on the models without one or with an old one.
- Done (2026-11-30, user request): a child stopped because its model is out of quota is reported to its parent with the reason, and `switch_child_model` moves it to another listed model, where it continues its own conversation; no text lets a parent force a task onto a model that does not fit it without asking the user.
- Done (2026-12-03): claimed presets, and a wrapper of `sandboxPolicy.resolve` that does nothing after its copy ended.
- Open: `delegate.ts`, `models.ts`, `scope.ts`, `legacy.ts`, and inherited confinement are not yet verified in a real web app.
- Goal later: nothing planned.
