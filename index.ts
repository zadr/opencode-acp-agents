import { isAbsolute, relative } from "node:path"
import { Model, Plugin, Provider } from "@opencode/plugin"
import type * as acp from "@agentclientprotocol/sdk/unstable"
import { AcpAgent, message, type AgentConfig, type AgentHost, type ModelOption } from "./agent.ts"
import { defaultModel, headers, languageModel, type Sessions, type Target } from "./model.ts"
import { register } from "./sdk.ts"

/** OpenCode loads the AI SDK provider for ACP models from this module, by its file URL. */
const sdkPackage = `aisdk:${new URL("./sdk.ts", import.meta.url).href}`
const providerPrefix = "acp-"

interface CatalogModel extends ModelOption {
  /** Effort levels the model offers, from the agent's `thought_level` option. */
  efforts?: string[]
}

/** What the plugin learns about an agent once per load, cached so later loads can register models right away. */
interface Catalog {
  name: string
  models: CatalogModel[]
  current?: string
  /** The effort level a new session starts with. Agents carry the level across model switches, so it is per agent. */
  effort?: string
  context?: number
}

interface Link {
  /** The ACP session ID. */
  id: string
  /** The end of the last reply the agent gave in this session, to detect turns another model answered. */
  marker?: string
}

export default Plugin.define({
  id: "acp",
  async setup(ctx) {
    const configs = parseAgents(ctx.options.agents)
    if (configs.size === 0) {
      console.warn("[acp] No agents configured. Add them under the plugin's `agents` option.")
      return
    }
    const discover = ctx.options.discover !== false
    const log = (text: string, error?: unknown) => console.warn(`[acp] ${text}${error ? `: ${message(error)}` : ""}`)

    const titled = new Set<string>()
    const host: AgentHost = {
      permission: (sessionID, request) => permission(sessionID, request),
      title(sessionID, title) {
        if (titled.has(sessionID)) return
        titled.add(sessionID)
        void ctx.session.update({ sessionID, title }).catch(() => {})
      },
      log,
    }

    const agents = new Map<string, AcpAgent>()
    const catalogs = new Map<string, Catalog>()
    for (const [id, config] of configs) {
      agents.set(id, new AcpAgent(id, config, ctx.location.directory, host))
      const cached = (await ctx.storage.get(`catalog/${id}`)) as Catalog | undefined
      catalogs.set(id, { ...cached, name: config.name ?? cached?.name ?? id, models: cached?.models ?? [] })
    }
    const agentFor = (providerID: string) =>
      providerID.startsWith(providerPrefix) ? agents.get(providerID.slice(providerPrefix.length)) : undefined

    async function permission(sessionID: string, request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
      const pick = (...kinds: acp.PermissionOptionKind[]) =>
        kinds.map((kind) => request.options.find((option) => option.kind === kind)).find(Boolean)
      const allow = pick("allow_once", "allow_always")
      const reject = pick("reject_once", "reject_always")
      const { action, resources } = permissionTarget(request.toolCall, await sessions.directory(sessionID))
      try {
        await ctx.permission.assert({
          sessionID,
          action,
          resources,
          save: resources,
          metadata: {
            title: request.toolCall.title ?? action,
            kind: request.toolCall.kind ?? "other",
            ...(request.toolCall.rawInput !== undefined && { input: request.toolCall.rawInput as never }),
          },
        })
        return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } }
      } catch {
        return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } }
      }
    }

    const links = new Map<string, Promise<unknown>>()
    const sessions: Sessions = {
      async directory(sessionID) {
        if (!sessionID) return ctx.location.directory
        const info = (await ctx.session.get({ sessionID }).catch(() => undefined)) as
          | { location?: { directory: string }; subpath?: string }
          | undefined
        const directory = info?.location?.directory ?? ctx.location.directory
        return info?.subpath ? `${directory}/${info.subpath}` : directory
      },
      attach(agent, sessionID) {
        // One OpenCode session attaches at a time so concurrent requests don't open two ACP sessions.
        const previous = links.get(sessionID) ?? Promise.resolve()
        const next = previous.catch(() => {}).then(async () => {
          for (const session of agent.sessions.values())
            if (session.sessionID === sessionID) return { session, fresh: false, marker: await marker(agent.id, sessionID) }
          const key = `session/${sessionID}/${agent.id}`
          const stored = (await ctx.storage.get(key)) as Link | undefined
          const cwd = await sessions.directory(sessionID)
          if (stored) {
            const session = await agent.reopen(stored.id, cwd, sessionID)
            if (session) return { session, fresh: false, marker: stored.marker }
          }
          const session = await agent.newSession(cwd, sessionID)
          await ctx.storage.set(key, { id: session.id })
          return { session, fresh: true }
        })
        links.set(sessionID, next)
        return next
      },
      async finished(agent, sessionID, session, text) {
        const tail = text.trim().slice(-200)
        await ctx.storage.set(`session/${sessionID}/${agent.id}`, { id: session.id, ...(tail && { marker: tail }) })
        if (session.usage?.size) updateContext(agent.id, session.usage.size)
      },
    }
    async function marker(agentID: string, sessionID: string) {
      return ((await ctx.storage.get(`session/${sessionID}/${agentID}`)) as Link | undefined)?.marker
    }

    function updateContext(agentID: string, size: number) {
      const catalog = catalogs.get(agentID)
      if (!catalog || catalog.context === size) return
      catalog.context = size
      void ctx.storage.set(`catalog/${agentID}`, catalog as never).catch(() => {})
      void ctx.provider.reload().catch(() => {})
    }

    await ctx.provider.transform((editor) => {
      for (const [id, catalog] of catalogs) {
        const providerID = Provider.ID.make(`${providerPrefix}${id}`)
        const base = Model.Info.default(providerID, Model.ID.make(defaultModel))
        const model = (value: string, name: string, efforts: string[] = []) => ({
          ...Model.Info.default(providerID, Model.ID.make(value)),
          name,
          capabilities: { ...base.capabilities, tools: false, input: ["text", "image"] },
          limit: { context: catalog.context ?? base.limit.context, output: base.limit.output },
          variants: efforts.map((effort) => ({ id: Model.VariantID.make(effort) })),
        })
        const current = catalog.models.find((option) => option.value === catalog.current)
        editor.add({
          info: {
            ...Provider.Info.empty(providerID),
            name: catalog.name,
            activation: "enabled",
            package: sdkPackage,
            settings: { location: ctx.location.directory },
          },
          models: [
            model(defaultModel, current ? `Default (${current.name})` : "Default", current?.efforts),
            ...catalog.models.map((option) => model(option.value, option.name, option.efforts)),
          ] as Model.Info[],
        })
      }
    })

    /** Resolves a model against the catalog read at load. */
    const target = (agentID: string, modelID: string): Target => {
      const catalog = catalogs.get(agentID)
      const model = modelID === defaultModel ? catalog?.current : modelID
      const entry = catalog?.models.find((option) => option.value === model)
      const efforts = entry?.efforts ?? []
      const effort = catalog?.effort && efforts.includes(catalog.effort) ? catalog.effort : undefined
      return { ...(model && { model }), efforts, ...(effort && { effort }) }
    }

    const unregister = [...agents].map(([id, agent]) =>
      register(`${providerPrefix}${id}`, ctx.location.directory, (modelID) =>
        languageModel(agent, modelID, sessions, target(id, modelID)),
      ),
    )

    await ctx.session.hook("model.request", (event) => {
      if (!agentFor(event.model.providerID)) return
      event.headers[headers.session] = event.sessionID
      event.headers[headers.agent] = event.agent
      event.headers[headers.kind] = event.kind
      if (event.model.variant) event.headers[headers.effort] = event.model.variant
    })

    // The ACP agent names its own sessions; this placeholder avoids spending an agent turn on a title.
    await ctx.session.hook("title", (event) => {
      if (!agentFor(event.model.providerID)) return
      const text = event.messages
        .filter((entry) => entry.role === "user")
        .flatMap((entry) => (entry.content as { type: string; text?: string }[]).filter((part) => part.type === "text"))
        .map((part) => part.text ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim()
      event.result = text.length > 60 ? `${text.slice(0, 57)}…` : text || "ACP session"
    })

    // The ACP agent holds and compacts its own context, so OpenCode's summary only has to mark the boundary.
    await ctx.session.hook("compaction", (event) => {
      const agent = agentFor(event.model.providerID)
      if (!agent) return
      event.result = {
        summary:
          `This conversation is driven by the ACP agent "${catalogs.get(agent.id)?.name ?? agent.id}", ` +
          "which keeps its own full context of the earlier turns.",
      }
    })

    if (discover) {
      for (const [id, agent] of agents) void refresh(id, agent)
    }

    async function refresh(id: string, agent: AcpAgent) {
      try {
        const read = await readShared(configs.get(id)!, () => readCatalog(id, agent))
        const previous = catalogs.get(id)
        const catalog: Catalog = {
          ...read,
          name: configs.get(id)!.name ?? read.name,
          ...((read.context ?? previous?.context) && { context: read.context ?? previous?.context }),
        }
        if (JSON.stringify(previous) === JSON.stringify(catalog)) return
        catalogs.set(id, catalog)
        await ctx.storage.set(`catalog/${id}`, catalog as never)
        await ctx.provider.reload()
      } catch (error) {
        log(`Could not list the models of ACP agent ${id}`, error)
      }
    }

    /** Starts the agent on a throwaway session to read its models and effort levels, then stops it if it is idle. */
    async function readCatalog(id: string, agent: AcpAgent): Promise<Catalog> {
      try {
        const init = await agent.capabilities()
        const session = await agent.newSession(ctx.location.directory)
        // Agents often report the context size right after creating a session.
        for (let wait = 0; wait < 10 && !session.usage; wait++) await new Promise((resolve) => setTimeout(resolve, 100))
        const { current, options } = AcpAgent.models(session)
        const effort = AcpAgent.efforts(session).current
        // Effort levels differ by model, so select each model once on this throwaway session to read them.
        const models: CatalogModel[] = []
        for (const option of options) {
          try {
            await agent.setModel(session, option.value)
            const levels = AcpAgent.efforts(session).options
            models.push({ ...option, ...(levels.length > 0 && { efforts: levels.map((level) => level.value) }) })
          } catch (error) {
            log(`Could not read the effort levels of ${id}/${option.value}`, error)
            models.push(option)
          }
        }
        await agent.close(session)
        return {
          name: init.agentInfo?.title ?? init.agentInfo?.name ?? id,
          models,
          ...(current && { current }),
          ...(effort && { effort }),
          ...(session.usage?.size && { context: session.usage.size }),
        }
      } finally {
        if (agent.sessions.size === 0) await agent.dispose()
      }
    }

    return async () => {
      unregister.forEach((remove) => remove())
      await Promise.all([...agents.values()].map((agent) => agent.dispose()))
    }
  },
})

/**
 * Every OpenCode location loads its own plugin instance, usually together at startup. Instances in one server process
 * share one catalog read per agent command instead of each starting the agent.
 */
const sharedReads: Map<string, { time: number; read: Promise<Catalog> }> = ((globalThis as Record<symbol, unknown>)[
  Symbol.for("opencode-acp-agents/catalog")
] ??= new Map()) as Map<string, { time: number; read: Promise<Catalog> }>
const sharedReadWindow = 60_000

function readShared(config: AgentConfig, read: () => Promise<Catalog>) {
  const key = JSON.stringify([config.command, config.args ?? [], config.env ?? {}])
  const existing = sharedReads.get(key)
  if (existing && Date.now() - existing.time < sharedReadWindow) return existing.read
  const entry = { time: Date.now(), read: read() }
  sharedReads.set(key, entry)
  entry.read.catch(() => {
    if (sharedReads.get(key) === entry) sharedReads.delete(key)
  })
  return entry.read
}

function parseAgents(value: unknown) {
  const agents = new Map<string, AgentConfig>()
  if (!value || typeof value !== "object") return agents
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue
    const entry = raw as Record<string, unknown>
    if (typeof entry.command !== "string" || !entry.command) continue
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
      console.warn(`[acp] Skipping agent "${id}": IDs may contain only letters, digits, "_" and "-".`)
      continue
    }
    agents.set(id, {
      command: entry.command,
      ...(typeof entry.name === "string" && { name: entry.name }),
      ...(Array.isArray(entry.args) && { args: entry.args.map(String) }),
      ...(isObject(entry.env) && { env: stringRecord(entry.env) }),
      ...(isObject(entry.modes) && { modes: stringRecord(entry.modes) }),
    })
  }
  return agents
}

/** Paths inside the session's directory are matched relative to it, like OpenCode's own tools. */
function relativePath(path: string, directory: string) {
  const inside = relative(directory, path)
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : path
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null
}

function stringRecord(value: object) {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, String(entry)]))
}

/** Maps an ACP tool call onto OpenCode's permission actions, so existing rules for them apply. */
function permissionTarget(toolCall: acp.ToolCallUpdate, directory: string) {
  const actions: Record<string, string> = {
    read: "read",
    edit: "edit",
    delete: "edit",
    move: "edit",
    search: "grep",
    execute: "shell",
    fetch: "webfetch",
  }
  const action = actions[toolCall.kind ?? ""] ?? "acp"
  const input = (toolCall.rawInput ?? {}) as Record<string, unknown>
  const command = input.command ?? input.cmd ?? input.CommandLine
  const url = input.url ?? input.Url
  const resources =
    action === "shell" && command
      ? [Array.isArray(command) ? command.join(" ") : String(command)]
      : action === "webfetch" && url
        ? [String(url)]
        : (toolCall.locations ?? []).map((location) => relativePath(location.path, directory))
  return { action, resources: resources.length > 0 ? resources : [toolCall.title ?? "*"] }
}
