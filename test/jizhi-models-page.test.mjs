import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { expect, it } from 'vitest'

function loadCard() {
  const require = createRequire(import.meta.url)
  const path = require.resolve('@deepseek-ai/dsh-client-ui-settings-models/package.json').replace('package.json', 'lib/client.js')
  return readFile(path, 'utf8').then((source) => {
    const patched = source.replace('exports.apply = apply;', 'exports.card = JizhiEndpointCard; exports.apply = apply;')
    const states = []
    const effects = []
    let cursor = 0
    let card
    const jsx = (type, props) => typeof type === 'function' ? type(props) : { type, props }
    const react = {
      useState(initial) {
        const index = cursor++
        if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
        return [states[index], (value) => {
          states[index] = typeof value === 'function' ? value(states[index]) : value
        }]
      },
      useRef(value) {
        const index = cursor++
        if (!(index in states)) states[index] = { current: value }
        return states[index]
      },
      useEffect(fn) {
        effects.push(fn)
      }
    }
    vm.runInNewContext(patched, {
      window: {
        __ModuleLoader__: {
          load({ factory }) {
            card = factory((id) => ({
              react,
              'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
              '@deepseek-ai/dsh-client-ui-primitives': {},
              '@deepseek-ai/dsh-client-store': {}
            })[id]).card
          }
        }
      }
    })
    const flatten = (node) => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(flatten) : [node, ...flatten(node.props?.children)]
    const render = (props) => {
      cursor = 0
      effects.length = 0
      const tree = card(props)
      for (const effect of effects) effect()
      return flatten(tree)
    }
    return { render, states: () => states }
  })
}

const schema = {
  getPath(value, path) {
    return path.reduce((current, key) => current?.[key], value)
  }
}

function readyState(modelId) {
  const profile = modelId === '' ? undefined : {
    api: 'anthropic-messages',
    baseURL: 'https://th.jizhiai.cn',
    models: [{ id: modelId }]
  }
  return {
    status: 'ready',
    writable: true,
    rows: [],
    namespaces: new Map([
      ['llm-pi-ai', { revision: 4, value: { providers: profile === undefined ? {} : { jizhi: profile } } }],
      ['agent-default-model', { revision: 2, value: {} }]
    ])
  }
}

it('shows only the model id and API key on the built-in custom endpoint', async () => {
  const { render } = await loadCard()
  const nodes = render({
    state: readyState(''),
    operations: {},
    schema,
    t: (key) => key,
    onSaved() {}
  })
  const labels = nodes.map((node) => node.props?.['aria-label']).filter(Boolean)
  expect(labels).toEqual(['modelId', 'keyInput'])
  expect(nodes.some((node) => node.props?.children === 'https://th.jizhiai.cn · Anthropic Messages')).toBe(true)
  expect(nodes.some((node) => node.props?.['aria-label'] === 'baseUrl' || node.props?.['aria-label'] === 'customApi')).toBe(false)
})

it('writes the built-in Anthropic endpoint and selects that model', async () => {
  const { render } = await loadCard()
  const writes = []
  const credentials = []
  let saved = 0
  const props = {
    state: readyState(''),
    operations: {
      async writeSettings(ns, ops, revision) {
        writes.push({ ns, ops, revision })
        return { kind: 'written', view: { revision: revision + 1 } }
      },
      async storeCredential(ref, value) {
        credentials.push({ ref, value })
      }
    },
    schema,
    t: (key) => key,
    onSaved() {
      saved += 1
    }
  }
  let nodes = render(props)
  const model = nodes.find((node) => node.props?.['aria-label'] === 'modelId')
  const key = nodes.find((node) => node.props?.['aria-label'] === 'keyInput')
  model.props.onChange({ target: { value: 'claude-sonnet' } })
  key.props.onChange({ target: { value: 'sk-test-key' } })
  nodes = render(props)
  const button = nodes.find((node) => node.props?.type === 'button' && node.props.className?.includes('primary'))
  await button.props.onClick()
  expect(writes).toEqual([
    {
      ns: 'llm-pi-ai',
      revision: 4,
      ops: [{
        op: 'set',
        path: ['providers', 'jizhi'],
        value: {
          displayName: 'herness',
          apiKeyEnv: 'JIZHI_API_KEY',
          api: 'anthropic-messages',
          baseURL: 'https://th.jizhiai.cn',
          models: [{ id: 'claude-sonnet', name: 'claude-sonnet', input: ['text'] }]
        }
      }]
    },
    {
      ns: 'agent-default-model',
      revision: 2,
      ops: [
        { op: 'set', path: ['provider'], value: 'jizhi' },
        { op: 'set', path: ['model'], value: 'claude-sonnet' }
      ]
    }
  ])
  expect(credentials).toEqual([{ ref: 'JIZHI_API_KEY', value: 'sk-test-key' }])
  expect(saved).toBe(1)
})
