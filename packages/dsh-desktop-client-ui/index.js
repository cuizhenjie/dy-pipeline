import { registerDesktopBootRoute } from './boot.js'
import { repairPresetDefinition } from './repair-preset.js'

/** The registry and tools belong to the existing Harness runtime. */
export const inject = ['agentPresets']
export async function apply(ctx, config = {}) {
  if (config.newSessionPreset || config.showWorkbenchHome === false) {
    ctx.on('webserver/index-inject', table => {
      table.push({
        kind: 'global',
        name: '__DSH_DESKTOP_UI__',
        value: {
          newSessionPreset: config.newSessionPreset,
          showWorkbenchHome: config.showWorkbenchHome !== false
        }
      })
    })
  }
  registerDesktopBootRoute(ctx)
  const dispose = await ctx.agentPresets.register(repairPresetDefinition())
  ctx.effect(() => dispose)
}
