import type { LanguageModelV3 } from "@ai-sdk/provider"

/**
 * The AI SDK provider module OpenCode loads for ACP providers, by `file:` URL, so it never resolves a package from npm.
 * OpenCode may load it as a separate module instance, so the plugin's models live in a registry on `globalThis`.
 */
type Factory = (modelID: string) => LanguageModelV3

const registry: Map<string, Factory> = ((globalThis as Record<symbol, unknown>)[Symbol.for("opencode-acp-agents")] ??=
  new Map<string, Factory>()) as Map<string, Factory>

const key = (providerID: string, location: string) => `${providerID}\0${location}`

/** Registers the models of one provider in one plugin location. Returns a function that removes them. */
export function register(providerID: string, location: string, factory: Factory) {
  const id = key(providerID, location)
  registry.set(id, factory)
  return () => {
    if (registry.get(id) === factory) registry.delete(id)
  }
}

export function createAcp(options: { name?: string; location?: string }) {
  const languageModel = (modelID: string) => {
    const factory = registry.get(key(options.name ?? "", options.location ?? ""))
    if (!factory) throw new Error(`The ACP plugin is not loaded for provider ${options.name} in ${options.location}`)
    return factory(modelID)
  }
  return Object.assign((modelID: string) => languageModel(modelID), { languageModel })
}
