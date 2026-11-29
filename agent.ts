import { spawn, type ChildProcess } from "node:child_process"
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { Readable, Writable } from "node:stream"
import { client, ndJsonStream, RequestError, type ClientConnection } from "@agentclientprotocol/sdk/unstable"
import type * as acp from "@agentclientprotocol/sdk/unstable"

export interface AgentConfig {
  /** Display name for the provider in OpenCode. Defaults to the agent's own name. */
  name?: string
  command: string
  args?: string[]
  env?: Record<string, string>
  /** OpenCode agent ID to ACP mode ID. An OpenCode agent whose ID matches an ACP mode uses it without an entry. */
  modes?: Record<string, string>
}

export interface ModelOption {
  value: string
  name: string
  description?: string
}

/** What the agent needs from the plugin: OpenCode permission prompts and session bookkeeping. */
export interface AgentHost {
  permission(sessionID: string, request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>
  title(sessionID: string, title: string): void
  log(message: string, error?: unknown): void
}

type Listener = (update: acp.SessionUpdate) => void

interface Connected {
  connection: ClientConnection
  init: acp.InitializeResponse
  child: ChildProcess
}

/** State of one ACP session as this connection last saw it. */
export interface AcpSession {
  id: string
  /** The OpenCode session it serves, or undefined for a probe or one-off session. */
  sessionID?: string
  configOptions: acp.SessionConfigOption[]
  modes?: acp.SessionModeState | null
  usage?: { used: number; size: number }
  /** The prompt in flight, which settles once the agent has stopped, including after a cancel. */
  running?: Promise<unknown>
}

export class AcpAgent {
  private connecting?: Promise<Connected>
  private listeners = new Map<string, Listener>()
  readonly sessions = new Map<string, AcpSession>()
  private stderr = ""

  constructor(
    readonly id: string,
    readonly config: AgentConfig,
    private readonly cwd: string,
    private readonly host: AgentHost,
  ) {}

  connect(): Promise<Connected> {
    this.connecting ??= this.start().catch((error) => {
      this.connecting = undefined
      throw error
    })
    return this.connecting
  }

  private async start(): Promise<Connected> {
    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.cwd,
      env: { ...process.env, ...this.config.env },
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.stderr = ""
    child.stderr!.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4000)
    })
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve)
      child.once("error", reject)
    })
    await spawned

    const app = client({ name: "opencode-acp" })
      .onNotification("session/update", ({ params }) => {
        this.update(params)
      })
      .onRequest("session/request_permission", async ({ params }) => {
        const session = this.sessions.get(params.sessionId)
        if (!session?.sessionID) return { outcome: { outcome: "cancelled" } }
        return this.host.permission(session.sessionID, params)
      })
      .onRequest("fs/read_text_file", async ({ params }) => {
        const text = await readFile(params.path, "utf8")
        if (params.line == null && params.limit == null) return { content: text }
        const lines = text.split("\n")
        const start = Math.max((params.line ?? 1) - 1, 0)
        const end = params.limit == null ? lines.length : start + params.limit
        return { content: lines.slice(start, end).join("\n") }
      })
      .onRequest("fs/write_text_file", async ({ params }) => {
        await mkdir(dirname(params.path), { recursive: true })
        await writeFile(params.path, params.content)
        return {}
      })

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
    )
    const connection = app.connect(stream)
    const reset = () => {
      // A disposed process can exit after a new one started; its sessions belong to the new process.
      if (this.connecting !== undefined && this.connecting !== current) return
      this.connecting = undefined
      this.sessions.clear()
      this.listeners.clear()
    }
    const current = this.connecting
    child.once("exit", (code, signal) => {
      reset()
      connection.close(new Error(`${this.config.command} exited (${signal ?? code})${this.stderrTail()}`))
    })
    void connection.closed.then(() => {
      reset()
      if (child.exitCode === null) child.kill()
    })

    try {
      const init = await connection.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
        clientInfo: { name: "opencode", title: "OpenCode", version: "2" },
      })
      return { connection, init, child }
    } catch (error) {
      child.kill()
      throw new Error(`Could not initialize ACP agent ${this.id}: ${message(error)}${this.stderrTail()}`)
    }
  }

  private stderrTail() {
    const tail = this.stderr.trim().split("\n").slice(-5).join("\n")
    return tail ? `\n${tail}` : ""
  }

  private update(notification: acp.SessionNotification) {
    const session = this.sessions.get(notification.sessionId)
    const update = notification.update
    if (session) {
      if (update.sessionUpdate === "config_option_update") session.configOptions = update.configOptions
      if (update.sessionUpdate === "current_mode_update" && session.modes)
        session.modes = { ...session.modes, currentModeId: update.currentModeId }
      if (update.sessionUpdate === "usage_update") session.usage = { used: update.used, size: update.size }
      if (update.sessionUpdate === "session_info_update" && update.title && session.sessionID)
        this.host.title(session.sessionID, update.title)
    }
    this.listeners.get(notification.sessionId)?.(update)
  }

  /** Routes a session's updates to `listener` until the returned function is called. */
  listen(sessionId: string, listener: Listener) {
    this.listeners.set(sessionId, listener)
    return () => {
      if (this.listeners.get(sessionId) === listener) this.listeners.delete(sessionId)
    }
  }

  async newSession(cwd: string, sessionID?: string): Promise<AcpSession> {
    const { connection } = await this.connect()
    const response = await connection.agent.request("session/new", { cwd, mcpServers: [] })
    return this.track(response.sessionId, sessionID, response)
  }

  /** Reattaches to a saved ACP session with `session/resume`, else `session/load`, else returns undefined. */
  async reopen(id: string, cwd: string, sessionID: string): Promise<AcpSession | undefined> {
    const { connection, init } = await this.connect()
    const known = this.sessions.get(id)
    if (known) return known
    const caps = init.agentCapabilities
    try {
      if (caps?.sessionCapabilities?.resume) {
        const response = await connection.agent.request("session/resume", { sessionId: id, cwd, mcpServers: [] })
        return this.track(id, sessionID, response)
      }
      if (caps?.loadSession) {
        // Replayed history arrives before the response and has no listener yet, so it is dropped.
        const response = await connection.agent.request("session/load", { sessionId: id, cwd, mcpServers: [] })
        return this.track(id, sessionID, response ?? {})
      }
    } catch (error) {
      this.host.log(`ACP agent ${this.id} could not reopen session ${id}`, error)
    }
    return undefined
  }

  private track(
    id: string,
    sessionID: string | undefined,
    response: { configOptions?: acp.SessionConfigOption[] | null; modes?: acp.SessionModeState | null },
  ) {
    const session: AcpSession = {
      id,
      sessionID,
      configOptions: response.configOptions ?? [],
      modes: response.modes,
    }
    this.sessions.set(id, session)
    return session
  }

  async close(session: AcpSession) {
    this.sessions.delete(session.id)
    this.listeners.delete(session.id)
    const connected = await this.connecting?.catch(() => undefined)
    if (!connected?.init.agentCapabilities?.sessionCapabilities?.close) return
    await connected.connection.agent.request("session/close", { sessionId: session.id }).catch(() => {})
  }

  /** The models the agent offers through its `model` config option. */
  static models(session: AcpSession): { current?: string; options: ModelOption[] } {
    const option = selectOption(session, "model")
    if (!option) return { options: [] }
    return { current: option.currentValue, options: flatten(option.options) }
  }

  /** The effort levels the session's current model offers through its `thought_level` config option. */
  static efforts(session: AcpSession): { current?: string; options: ModelOption[] } {
    const option = selectOption(session, "thought_level")
    if (!option) return { options: [] }
    return { current: option.currentValue, options: flatten(option.options) }
  }

  async setModel(session: AcpSession, value: string) {
    if (!selectOption(session, "model")) throw new Error(`ACP agent ${this.id} does not let clients choose a model`)
    await this.setOption(session, "model", value)
  }

  /** Sets the effort level, when the current model offers that level. Returns whether it is now selected. */
  async setEffort(session: AcpSession, value: string) {
    const option = selectOption(session, "thought_level")
    if (!option || !flatten(option.options).some((entry) => entry.value === value)) return false
    await this.setOption(session, "thought_level", value)
    return true
  }

  private async setOption(session: AcpSession, category: string, value: string) {
    const option = selectOption(session, category)
    if (!option || option.currentValue === value) return
    const { connection } = await this.connect()
    const response = await connection.agent.request("session/set_config_option", {
      sessionId: session.id,
      configId: option.id,
      value,
    })
    session.configOptions = response.configOptions
  }

  async setMode(session: AcpSession, agent: string) {
    const modes = session.modes
    if (!modes) return
    const target = this.config.modes?.[agent] ?? (modes.availableModes.some((mode) => mode.id === agent) ? agent : undefined)
    if (!target || target === modes.currentModeId) return
    const { connection } = await this.connect()
    await connection.agent.request("session/set_mode", { sessionId: session.id, modeId: target })
    session.modes = { ...modes, currentModeId: target }
  }

  /** A cancelled turn keeps streaming until the agent stops; waits for that so its output can't leak into the next. */
  async idle(session: AcpSession) {
    if (session.running) await Promise.race([session.running.catch(() => {}), sleep(30_000)])
  }

  async prompt(session: AcpSession, prompt: acp.ContentBlock[]) {
    const { connection } = await this.connect()
    const request = connection.agent.request("session/prompt", { sessionId: session.id, prompt })
    session.running = request
    void request.finally(() => {
      if (session.running === request) session.running = undefined
    }).catch(() => {})
    return request
  }

  async cancel(session: AcpSession) {
    const connected = await this.connecting?.catch(() => undefined)
    await connected?.connection.agent.notify("session/cancel", { sessionId: session.id }).catch(() => {})
  }

  async capabilities() {
    return (await this.connect()).init
  }

  async dispose() {
    const connected = await this.connecting?.catch(() => undefined)
    this.connecting = undefined
    if (!connected) return
    connected.connection.close()
    connected.child.kill()
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.())
}

function selectOption(session: AcpSession, category: string) {
  return session.configOptions.find(
    (option): option is Extract<acp.SessionConfigOption, { type: "select" }> =>
      option.type === "select" && (option.category === category || option.id === category),
  )
}

function flatten(options: acp.SessionConfigSelectOptions): ModelOption[] {
  return options.flatMap((entry) =>
    "options" in entry
      ? entry.options.map((option) => describe(option))
      : [describe(entry as acp.SessionConfigSelectOption)],
  )
}

function describe(option: acp.SessionConfigSelectOption): ModelOption {
  return { value: option.value, name: option.name, ...(option.description && { description: option.description }) }
}

export function message(error: unknown) {
  if (error instanceof RequestError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}
