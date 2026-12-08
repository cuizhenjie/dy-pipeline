// Show the workbench model selection. Its service credentials remain on the pipeline.
export function loadAssistantConfig() {
  return { runtime: 'api', model: window.frameElement.exploreHost.model(), baseUrl: '', apiKey: '' };
}
export function loadVideoModelConfig() { return { model: '', baseUrl: '', apiKey: '' }; }
