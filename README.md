# Persistent memory

Adds a small, local memory store to DeepSeek Harness. Memories survive new sessions and work in every preset, including Chat mode.

## Storage

Memories are Markdown files with YAML frontmatter:

```text
$DSH_HOME/memories/global/<name>.md
$DSH_HOME/memories/projects/<path-slug>/<name>.md
```

`$DSH_HOME` is usually `%USERPROFILE%\.dsh` on Windows. A project scope is matched from the session workspace path; subdirectories resolve to the nearest ancestor with a memory folder.

## Model-facing behavior

On the next step after a memory change, the plugin injects a sourced user-role `<system-reminder>` containing the global memories and the current project's memories. It works in Chat mode because it does not rely on the system prompt. When the full text is larger than `maxInjectBytes`, the context keeps pinned memories in full and lists the rest as an index.

The plugin registers three tools in every preset:

- `memory_search` — search global/current-project memories; an empty query lists them.
- `memory_read` — read one memory in full by name.
- `memory_write` — save a new global or project memory, or update one when `name` is supplied.

Use `pinned: true` for standing preferences or identity facts so they remain in full even when the context is over budget. The tools do not add a save UI; users can ask the agent to remember or update something in normal chat.

### Automatic extraction

When the memory plugin is enabled, it also watches completed turns for memory-worthy user messages. A conservative cue list covers explicit "remember…" requests, stable preference statements ("I prefer…", "my name is…"), project conventions ("this project uses…"), and a few Russian equivalents. After a 12-second quiet period, it asks the configured model — using the route of the latest assistant request and its least reasoning effort — to extract up to three concise memories, then writes them to the same Markdown store. Existing memory names are passed to the model so it can update rather than duplicate them.

Automatic extraction skips turns where the agent already called `memory_write`, skips subagents, and ignores messages without a cue. The extraction prompt forbids secrets and transient task state, and the parser also rejects obvious API-token shapes. This is a best-effort background pass: it uses extra model tokens not accounted for in the Session token/cost projections, and can produce occasional false positives or miss a subtle fact.

## Cache behavior

- Memory context is a sourced user-role message appended behind the step's ordinary messages. It never changes the system prompt or tool schemas.
- The snapshot is injected once per session and appended again only when its content digest changes. Unchanged steps add no bytes to the request.
- A memory update does not rewrite old history; the new snapshot is appended after the existing prefix and marks itself as superseding earlier snapshots.
- Tool definitions are fixed and registered once at load. A later edit to the memory store does not re-register tools or alter the prefix.
- On resume the plugin checks the Session surface for its latest snapshot digest; if compaction removed the snapshot from context, the current snapshot is appended again.
- Automatic extraction runs as a separate auxiliary model call; it does not modify the active Session prompt or its tool list. If it saves memory, the next admitted step appends one new snapshot.

## Configuration

```yaml
- id: persistent-memory
  name: '@local/dsh-memory'
  config:
    root: ...             # optional; default: $DSH_HOME/memories
    maxInjectBytes: 32768
    searchResults: 5
    autoExtract: true
    autoExtractDelayMs: 12000
    autoExtractMaxChars: 8000
```

## Limitations

- Automatic extraction is cue-triggered and conservative rather than a full transcript summarizer; a fact stated without one of the cue patterns is not background-extracted. The agent can still call `memory_write` directly.
- Automatic extraction calls the model in the background without adding those tokens to Session usage/cost projections.
- Retrieval is keyword matching over title, description, and body; there is no embedding service.
- There is no deletion tool in this version. A memory can be overwritten with `memory_write` using the same name, or edited/deleted on disk.
- Project memory is keyed by the local workspace path. It is not shared across machines or execution hosts.
