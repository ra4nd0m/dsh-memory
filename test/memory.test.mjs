import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  apply,
  loadMemoryState,
  matchesMemoryCue,
  parseExtractedMemories,
  renderMemoryContext,
} from '../index.js'

const temp = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-test-'))
const root = path.join(temp, 'memories')
const workspace = path.join(temp, 'workspace')
const projectSlug = path.resolve(workspace).toLowerCase().replace(/:/g, '-').replace(/\\/g, '-').replace(/\//g, '-')
const sourceMessage = text => ({
  id: `user-${Math.random()}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

function fakeHarness() {
  const listeners = new Map()
  const tools = new Map()
  const ctx = {
    tools: {
      register(tool) {
        assert.equal(tools.has(tool.name), false, `duplicate tool ${tool.name}`)
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    on(event, handler) {
      assert.equal(listeners.has(event), false, `duplicate listener ${event}`)
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    get() {
      return undefined
    },
    logger: { warn: (...args) => console.warn(...args) },
  }
  apply(ctx, { root, maxInjectBytes: 32768, searchResults: 5 })
  return {
    tools,
    preStep: listeners.get('agent/pre-step'),
    sessionEvent: listeners.get('session/event'),
  }
}

function fakeAgent() {
  const events = []
  const session = {
    header: { cwd: workspace },
    surface: { nodes: [] },
    eventAt(seq) {
      return events[seq]
    },
  }
  return {
    session,
    events,
    appendMessage(message) {
      const seq = events.length
      const event = { type: 'user/message', data: message }
      events.push(event)
      session.surface.nodes.push(seq)
    },
  }
}

function fakeAutoHarness(config, llm, defaultSelection) {
  const listeners = new Map()
  let cleanup = () => {}
  const ctx = {
    tools: {
      register() {
        return () => {}
      },
    },
    on(event, handler) {
      listeners.set(event, handler)
      return () => {}
    },
    effect(init) {
      const dispose = init()
      if (typeof dispose === 'function') cleanup = dispose
      return dispose
    },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return { currentSelection: () => defaultSelection }
      return undefined
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, {
    root: config.root,
    maxInjectBytes: 32768,
    searchResults: 5,
    autoExtract: true,
    autoExtractDelayMs: config.autoExtractDelayMs ?? 10,
    autoExtractMaxChars: 8000,
  })
  return {
    sessionEvent: listeners.get('session/event'),
    close() {
      cleanup()
    },
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

try {
  await mkdir(path.join(root, 'global'), { recursive: true })
  await mkdir(path.join(root, 'projects', projectSlug), { recursive: true })
  await mkdir(workspace, { recursive: true })
  await writeFile(path.join(root, 'global', 'assistant-name-mira.md'), [
    '---',
    'id: mem-mira',
    'name: assistant-name-mira',
    'title: Assistant is called Mira',
    'description: The user calls this assistant Mira.',
    'activation: pinned',
    '---',
    '',
    'The user calls this assistant Mira.',
    '',
  ].join('\n'))
  await writeFile(path.join(root, 'global', 'python-interpreter.md'), [
    '---',
    'id: mem-python',
    'name: python-interpreter',
    'title: Python interpreter',
    'description: Python 3.14 lives in a custom location.',
    'activation: reference',
    '---',
    '',
    'Use py -3.14, not bare python.',
    '',
  ].join('\n'))
  await writeFile(path.join(root, 'global', 'MEMORY.md'), '# Memory\n\n- ignored index\n')
  await writeFile(path.join(root, 'projects', projectSlug, 'project-rule.md'), [
    '---',
    'name: project-rule',
    'title: Project rule',
    'description: A rule that belongs to this workspace.',
    'activation: normal',
    '---',
    '',
    'Keep the prebuilt artifacts untouched.',
    '',
  ].join('\n'))

  const loaded = await loadMemoryState(root, workspace)
  assert.equal(loaded.global.length, 2)
  assert.equal(loaded.project.length, 1)
  const rendered = renderMemoryContext(loaded, 32768)
  assert.match(rendered.inner, /supersedes any earlier memory snapshot/)
  assert.match(rendered.inner, /Assistant is called Mira/)
  assert.match(rendered.inner, /Keep the prebuilt artifacts untouched/)
  assert.equal(rendered.compact, false)

  const compactBudget = Math.max(256, Buffer.byteLength(rendered.text, 'utf8') - 1)
  const compact = renderMemoryContext(loaded, compactBudget)
  assert.equal(compact.compact, true)
  assert.match(compact.inner, /Pinned memories \(full text\)/)
  assert.match(compact.inner, /Assistant is called Mira/)
  assert.ok(Buffer.byteLength(compact.text, 'utf8') <= compactBudget, 'compact context must obey the byte budget')

  const harness = fakeHarness()
  assert.deepEqual([...harness.tools.keys()].sort(), ['memory_read', 'memory_search', 'memory_write'])
  for (const tool of harness.tools.values()) {
    assert.equal(tool.host, 'independent')
    assert.equal(tool.output.schema.type, 'string')
  }
  const schemaBefore = JSON.stringify([...harness.tools.values()].map(tool => tool.parameters))

  const agent = fakeAgent()
  const decisionFor = text => ({
    kind: 'enter',
    messages: [sourceMessage(text)],
  })
  const nextFor = decision => async () => decision
  const signal = new AbortController().signal

  const firstDecision = decisionFor('hello')
  const first = await harness.preStep(
    { agent, step: 1, signal },
    nextFor(firstDecision),
  )
  assert.equal(first.kind, 'enter')
  assert.equal(first.messages.length, 2)
  const injected = first.messages[1]
  assert.equal(injected.role, 'user')
  assert.equal(injected.source.kind, 'dsh-memory')
  assert.equal(typeof injected.source.digest, 'string')
  assert.match(injected.content[0].text, /Assistant is called Mira/)
  for (const message of first.messages) agent.appendMessage(message)
  harness.sessionEvent(agent.session, { type: 'user/message', data: injected })

  const secondDecision = decisionFor('another question')
  const second = await harness.preStep(
    { agent, step: 1, signal },
    nextFor(secondDecision),
  )
  assert.equal(second.messages.length, 1, 'unchanged memory must not be injected again')

  const resumed = fakeHarness()
  const resumedDecision = decisionFor('after resume')
  const resumedResult = await resumed.preStep(
    { agent, step: 1, signal },
    nextFor(resumedDecision),
  )
  assert.equal(resumedResult.messages.length, 1, 'resumed session must detect the existing snapshot digest')

  const exec = { agent, signal }
  const search = await harness.tools.get('memory_search').execute({ query: 'Mira', scope: 'auto' }, exec)
  assert.match(search, /Assistant is called Mira/)
  assert.match(search, /assistant-name-mira/)
  const read = await harness.tools.get('memory_read').execute({ name: 'project-rule', scope: 'auto' }, exec)
  assert.match(read, /Keep the prebuilt artifacts untouched/)
  const saved = await harness.tools.get('memory_write').execute({
    title: 'Validation drink',
    content: 'The validation drink is lapsang-souchong.',
    scope: 'global',
    pinned: true,
  }, exec)
  assert.match(saved, /Saved global memory/)
  const savedProject = await harness.tools.get('memory_write').execute({
    title: 'Workspace scratch rule',
    content: 'Scratch files go in .scratch.',
    name: 'workspace-scratch-rule',
    scope: 'project',
  }, exec)
  assert.match(savedProject, /Saved project memory/)
  assert.match(await readFile(path.join(root, 'projects', projectSlug, 'workspace-scratch-rule.md'), 'utf8'), /Scratch files go in \.scratch/)
  const updated = await harness.tools.get('memory_write').execute({
    title: 'Validation drink',
    content: 'The validation drink is now oolong.',
    name: 'validation-drink',
    scope: 'global',
    pinned: true,
  }, exec)
  assert.match(updated, /Updated global memory/)
  assert.match(await readFile(path.join(root, 'global', 'validation-drink.md'), 'utf8'), /now oolong/)

  const refreshed = await loadMemoryState(root, workspace)
  assert.equal(refreshed.global.length, 3)
  assert.equal(refreshed.project.length, 2)
  const changedDecision = decisionFor('continue after memory write')
  const changed = await harness.preStep(
    { agent, step: 1, signal },
    nextFor(changedDecision),
  )
  assert.equal(changed.messages.length, 2, 'changed memory must emit exactly one new snapshot')
  assert.notEqual(changed.messages[1].source.digest, injected.source.digest)
  const schemaAfter = JSON.stringify([...harness.tools.values()].map(tool => tool.parameters))
  assert.equal(schemaBefore, schemaAfter, 'memory writes must not change tool schemas')

  assert.equal(matchesMemoryCue('Remember that my favorite color is teal.'), true)
  assert.equal(matchesMemoryCue('Who are you? Do you remember me?'), false)
  assert.equal(matchesMemoryCue('This project uses pnpm.'), true)
  assert.deepEqual(parseExtractedMemories('```json\n[{"title":"Favorite color","content":"Teal","scope":"global","pinned":true}]\n```'), [{
    title: 'Favorite color',
    content: 'Teal',
    description: 'Teal',
    scope: 'global',
    pinned: true,
  }])
  assert.deepEqual(parseExtractedMemories('not-json'), [])
  assert.deepEqual(parseExtractedMemories('[{"title":"Key","content":"sk-1234567890abcdefghijkl","scope":"global"}]'), [])

  const autoRoot = path.join(temp, 'auto-memories')
  const autoWorkspace = path.join(temp, 'auto-workspace')
  await mkdir(autoWorkspace, { recursive: true })
  let llmCalls = 0
  let capturedOptions
  let preparedConfig
  const streamText = async function* (options) {
    llmCalls += 1
    capturedOptions = options
    assert.equal('temperature' in options, false, 'must not mutate the prepared call config')
    for (const key of ['provider', 'model', 'maxTokens', 'reasoningEffort']) {
      assert.deepEqual(options[key], preparedConfig[key], `prepared config field ${key} must be preserved`)
    }
    const items = [{
      title: 'Favorite color',
      description: 'The user likes teal.',
      content: 'The user likes teal.',
      scope: 'global',
      pinned: true,
    }]
    yield { type: 'text-delta', index: 0, text: `\`\`\`json\n${JSON.stringify(items)}\n\`\`\`` }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const llm = {
    async prepareCall(config, signal, configure) {
      const controls = configure(config, { reasoning: { efforts: [{ id: 'disabled' }] } })
      preparedConfig = controls
      return { config: controls, stream: streamText }
    },
  }
  const auto = fakeAutoHarness({ root: autoRoot, autoExtractDelayMs: 10 }, llm, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
  })
  const autoSession = { header: { cwd: autoWorkspace, delegationDepth: 0 } }
  const emit = event => auto.sessionEvent(autoSession, event)
  emit({ type: 'turn/start', data: { turn: 1 } })
  emit({
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember that my favorite color is teal.' }] },
  })
  emit({
    type: 'assistant/message',
    data: {
      message: {
        source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
        content: [{ type: 'text', text: 'I will remember that.' }],
      },
    },
  })
  emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  for (let i = 0; i < 100; i += 1) {
    const state = await loadMemoryState(autoRoot, autoWorkspace)
    if (state.global.length >= 1) break
    await delay(10)
  }
  let autoState = await loadMemoryState(autoRoot, autoWorkspace)
  assert.equal(autoState.global.length, 1)
  assert.equal(autoState.global[0].title, 'Favorite color')
  assert.equal(autoState.global[0].pinned, true)
  assert.equal(llmCalls, 1)
  assert.equal(capturedOptions.reasoningEffort, 'disabled')
  assert.match(capturedOptions.system, /Existing memories:/)
  assert.match(capturedOptions.system, /one-off request/)

  emit({ type: 'turn/start', data: { turn: 2 } })
  emit({
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Just checking the build output.' }] },
  })
  emit({
    type: 'assistant/message',
    data: {
      message: {
        source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
        content: [{ type: 'text', text: 'The build passed.' }],
      },
    },
  })
  emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await delay(40)
  assert.equal(llmCalls, 1, 'turns without a memory cue must not call the extractor')

  emit({ type: 'turn/start', data: { turn: 3 } })
  emit({
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember that my favorite editor is Vim.' }] },
  })
  emit({ type: 'tool/call', data: { name: 'memory_write' } })
  emit({
    type: 'assistant/message',
    data: {
      message: {
        source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
        content: [{ type: 'text', text: 'Saved.' }],
      },
    },
  })
  emit({ type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  await delay(40)
  assert.equal(llmCalls, 1, 'auto extraction is skipped when the agent already called memory_write')
  autoState = await loadMemoryState(autoRoot, autoWorkspace)
  assert.equal(autoState.global.length, 1)
  auto.close()

  console.log('memory plugin tests passed')
} finally {
  await rm(temp, { recursive: true, force: true })
}
