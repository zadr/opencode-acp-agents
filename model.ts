import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type * as acp from "@agentclientprotocol/sdk/unstable"
import { AcpAgent, message, type AcpSession } from "./agent.ts"

/** Headers the plugin's `model.request` hook adds so the model knows which OpenCode session is calling. */
export const headers = {
  session: "x-opencode-acp-session",
  agent: "x-opencode-acp-agent",
  kind: "x-opencode-acp-kind",
  effort: "x-opencode-acp-effort",
} as const

/** What the catalog, read once per plugin load, knows about a model. */
export interface Target {
  /** The agent's model ID; for `default`, the model the agent selects by default, when known. */
  model?: string
  /** Effort levels the model offers. */
  efforts: string[]
  /** The level the agent picks for the model when none is requested. */
  effort?: string
}

/** The model ID that keeps the ACP agent's own model selection. */
export const defaultModel = "default"

export interface Sessions {
  /** The ACP session serving an OpenCode session, created or reopened as needed. */
  attach(agent: AcpAgent, sessionID: string): Promise<{ session: AcpSession; fresh: boolean; marker?: string }>
  /** Records the end of a turn, with the reply text the agent gave. */
  finished(agent: AcpAgent, sessionID: string, session: AcpSession, text: string): Promise<void>
  /** The working directory for an OpenCode session's ACP sessions. */
  directory(sessionID: string | undefined): Promise<string>
}

export function languageModel(agent: AcpAgent, modelID: string, sessions: Sessions, target: Target): LanguageModelV3 {
  return {
    specificationVersion: "v3",
    provider: `acp-${agent.id}`,
    modelId: modelID,
    supportedUrls: {},
    async doGenerate(options) {
      const { stream } = await this.doStream(options)
      const content: any[] = []
      let finish: Extract<LanguageModelV3StreamPart, { type: "finish" }> | undefined
      const reader = stream.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value.type === "text-delta") content.push({ type: "text", text: value.delta })
        if (value.type === "reasoning-delta") content.push({ type: "reasoning", text: value.delta })
        if (value.type === "finish") finish = value
        if (value.type === "error") throw value.error
      }
      return {
        content,
        finishReason: finish?.finishReason ?? { unified: "other", raw: undefined },
        usage: finish?.usage ?? emptyUsage(),
        warnings: [],
      }
    },
    async doStream(options) {
      const sessionID = options.headers?.[headers.session]
      const kind = options.headers?.[headers.kind] ?? "primary"
      const init = await agent.capabilities()

      let session: AcpSession
      let fresh: boolean
      let marker: string | undefined
      let oneOff = false
      if (sessionID && kind === "primary") {
        ;({ session, fresh, marker } = await sessions.attach(agent, sessionID))
      } else {
        // Auxiliary requests must not add turns to the session's ACP conversation.
        session = await agent.newSession(await sessions.directory(sessionID))
        fresh = true
        oneOff = true
      }
      if (target.model) await agent.setModel(session, target.model)
      // Without a variant, return the session to the model's default rather than keep an earlier turn's level.
      const requested = options.headers?.[headers.effort]
      const effort = requested && target.efforts.includes(requested) ? requested : target.effort
      if (effort) await agent.setEffort(session, effort)
      const agentID = options.headers?.[headers.agent]
      if (agentID) await agent.setMode(session, agentID).catch(() => {})

      await agent.idle(session)
      const blocks = toPrompt(options.prompt, fresh, marker, init.agentCapabilities?.promptCapabilities ?? {})
      const done = oneOff || !sessionID ? undefined : (text: string) => sessions.finished(agent, sessionID, session, text)
      return { stream: run(agent, session, blocks, options, oneOff, done) }
    },
  }
}

function run(
  agent: AcpAgent,
  session: AcpSession,
  blocks: acp.ContentBlock[],
  options: LanguageModelV3CallOptions,
  oneOff: boolean,
  done: ((text: string) => Promise<void>) | undefined,
): ReadableStream<LanguageModelV3StreamPart> {
  let stop: () => void = () => {}
  let settled = false
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      let open: { type: "text" | "reasoning"; id: string } | undefined
      let counter = 0
      let closed = false
      let reply = ""
      const tools = new Map<string, { title: string; kind?: string | null; input: unknown; done: boolean }>()

      const emit = (part: LanguageModelV3StreamPart) => {
        if (!closed) controller.enqueue(part)
      }
      const end = () => {
        if (!open) return
        emit({ type: `${open.type}-end`, id: open.id } as LanguageModelV3StreamPart)
        open = undefined
      }
      const write = (type: "text" | "reasoning", delta: string) => {
        if (!delta) return
        if (open?.type !== type) {
          end()
          open = { type, id: `${type}-${++counter}` }
          emit({ type: `${type}-start`, id: open.id } as LanguageModelV3StreamPart)
        }
        emit({ type: `${type}-delta`, id: open.id, delta } as LanguageModelV3StreamPart)
      }
      const toolCall = (update: acp.ToolCall | acp.ToolCallUpdate) => {
        const previous = tools.get(update.toolCallId)
        const tool = previous ?? { title: "", kind: undefined, input: undefined, done: false }
        if (update.title) tool.title = update.title
        if (update.kind) tool.kind = update.kind
        if (update.rawInput !== undefined) tool.input = update.rawInput
        tools.set(update.toolCallId, tool)
        if (!previous) {
          end()
          emit({
            type: "tool-call",
            toolCallId: update.toolCallId,
            toolName: toolName(tool.kind),
            input: JSON.stringify({ title: tool.title, ...(tool.input !== undefined && { input: tool.input }) }),
            providerExecuted: true,
            dynamic: true,
          })
        }
        if (tool.done || (update.status !== "completed" && update.status !== "failed")) return
        tool.done = true
        emit({
          type: "tool-result",
          toolCallId: update.toolCallId,
          toolName: toolName(tool.kind),
          result: toolOutput(update),
          isError: update.status === "failed",
          dynamic: true,
        })
      }

      const unlisten = agent.listen(session.id, (update) => {
        switch (update.sessionUpdate) {
          case "agent_message_chunk": {
            const text = contentText(update.content)
            reply += text
            write("text", text)
            break
          }
            break
          case "agent_thought_chunk":
            write("reasoning", contentText(update.content))
            break
          case "tool_call":
          case "tool_call_update":
            toolCall(update)
            break
          case "plan":
            write(
              "reasoning",
              `\n\nPlan:\n${update.entries.map((entry) => `- [${entry.status === "completed" ? "x" : " "}] ${entry.content}`).join("\n")}\n\n`,
            )
            break
        }
      })

      const finish = () => {
        unlisten()
        if (oneOff) void agent.close(session)
      }
      const abort = () => {
        void agent.cancel(session)
      }
      options.abortSignal?.addEventListener("abort", abort, { once: true })
      stop = () => {
        closed = true
        finish()
        options.abortSignal?.removeEventListener("abort", abort)
      }

      emit({ type: "stream-start", warnings: [] })
      emit({ type: "response-metadata", id: session.id, modelId: undefined, timestamp: new Date() })
      agent.prompt(session, blocks).then(
        (response) => {
          settled = true
          end()
          // Agents that never report a tool's end leave it pending; close it so the transcript settles.
          for (const [id, tool] of tools)
            if (!tool.done)
              emit({
                type: "tool-result",
                toolCallId: id,
                toolName: toolName(tool.kind),
                result: "",
                dynamic: true,
              })
          emit({ type: "finish", finishReason: finishReason(response.stopReason), usage: usage(response, session) })
          if (closed) return
          stop()
          controller.close()
          void done?.(reply).catch(() => {})
        },
        (error) => {
          settled = true
          if (closed) return
          end()
          stop()
          controller.error(options.abortSignal?.aborted ? options.abortSignal.reason : new Error(message(error)))
        },
      )
    },
    cancel() {
      if (!settled) void agent.cancel(session)
      stop()
    },
  })
}

function toolName(kind: string | null | undefined) {
  return `acp_${kind ?? "other"}`
}

function toolOutput(update: acp.ToolCall | acp.ToolCallUpdate) {
  const parts: string[] = []
  for (const item of update.content ?? []) {
    if (item.type === "content") parts.push(contentText(item.content))
    else if (item.type === "diff") parts.push(`--- ${item.path}\n${item.newText}`)
    else if (item.type === "terminal") parts.push(`[terminal ${item.terminalId}]`)
  }
  if (parts.length === 0 && update.rawOutput !== undefined)
    parts.push(typeof update.rawOutput === "string" ? update.rawOutput : JSON.stringify(update.rawOutput))
  return parts.join("\n")
}

function contentText(content: acp.ContentBlock) {
  switch (content.type) {
    case "text":
      return content.text
    case "resource_link":
      return `[${content.name}](${content.uri})`
    case "resource":
      return "text" in content.resource ? content.resource.text : `[${content.resource.uri}]`
    default:
      return ""
  }
}

function finishReason(reason: acp.StopReason): LanguageModelV3FinishReason {
  const unified =
    reason === "end_turn"
      ? "stop"
      : reason === "max_tokens" || reason === "max_turn_requests"
        ? "length"
        : reason === "refusal"
          ? "content-filter"
          : "other"
  return { unified, raw: reason }
}

function usage(response: acp.PromptResponse, session: AcpSession): LanguageModelV3Usage {
  const reported = response.usage
  if (!reported) {
    const used = session.usage?.used
    return { ...emptyUsage(), inputTokens: { total: used, noCache: used, cacheRead: undefined, cacheWrite: undefined } }
  }
  const cacheRead = reported.cachedReadTokens ?? undefined
  const cacheWrite = reported.cachedWriteTokens ?? undefined
  return {
    inputTokens: {
      total: reported.inputTokens,
      noCache: reported.inputTokens - (cacheRead ?? 0) - (cacheWrite ?? 0),
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: reported.outputTokens,
      text: reported.outputTokens - (reported.thoughtTokens ?? 0),
      reasoning: reported.thoughtTokens ?? undefined,
    },
  }
}

function emptyUsage(): LanguageModelV3Usage {
  return {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  }
}

/**
 * The ACP agent keeps its own conversation, so a turn sends only the user input after the last assistant reply.
 * A fresh ACP session also gets the earlier OpenCode transcript so it can pick up where the session left off.
 */
export function toPrompt(
  prompt: LanguageModelV3Prompt,
  fresh: boolean,
  marker: string | undefined,
  capabilities: acp.PromptCapabilities,
): acp.ContentBlock[] {
  const messages = prompt.filter((entry) => entry.role !== "system")
  let last = messages.length
  while (last > 0 && messages[last - 1]!.role === "user") last--
  const history = messages.slice(0, last)
  const current = messages.slice(last)

  const blocks: acp.ContentBlock[] = []
  if (fresh && history.length > 0) {
    blocks.push({
      type: "text",
      text:
        "This conversation started earlier, before you joined it. Here is the transcript so far; continue from it.\n\n" +
        "<transcript>\n" +
        history.map(transcript).filter(Boolean).join("\n\n") +
        "\n</transcript>",
    })
  } else if (marker) {
    // Turns answered by another model since this agent's last reply.
    const index = history.findLastIndex((entry) => entry.role === "assistant" && textOf(entry).includes(marker))
    const missed = index === -1 ? [] : history.slice(index + 1)
    if (missed.some((entry) => entry.role === "assistant")) {
      blocks.push({
        type: "text",
        text:
          "Since your last reply, the conversation continued with another assistant. Here is what you missed.\n\n" +
          "<transcript>\n" +
          missed.map(transcript).filter(Boolean).join("\n\n") +
          "\n</transcript>",
      })
    }
  }
  for (const entry of current) {
    if (entry.role !== "user") continue
    for (const part of entry.content) {
      if (part.type === "text") {
        if (part.text) blocks.push({ type: "text", text: part.text })
        continue
      }
      blocks.push(file(part, capabilities))
    }
  }
  if (blocks.length === 0) blocks.push({ type: "text", text: "Continue." })
  return blocks
}

function textOf(entry: LanguageModelV3Prompt[number]) {
  if (typeof entry.content === "string") return entry.content
  return (entry.content as { type: string; text?: string }[])
    .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
    .join("")
}

function transcript(entry: LanguageModelV3Prompt[number]) {
  if (entry.role === "system") return ""
  const lines: string[] = []
  for (const part of entry.content as any[]) {
    if (part.type === "text" && part.text) lines.push(part.text)
    else if (part.type === "file") lines.push(`[attached ${part.filename ?? part.mediaType}]`)
    else if (part.type === "tool-call") lines.push(`[tool ${part.toolName}: ${truncate(JSON.stringify(part.input), 400)}]`)
    else if (part.type === "tool-result")
      lines.push(`[tool result ${part.toolName}: ${truncate(JSON.stringify(part.output ?? part.result), 800)}]`)
  }
  if (lines.length === 0) return ""
  const role = entry.role === "assistant" ? "Assistant" : entry.role === "tool" ? "Tool" : "User"
  return `${role}:\n${lines.join("\n")}`
}

function truncate(text: string | undefined, length: number) {
  if (!text) return ""
  return text.length > length ? `${text.slice(0, length)}…` : text
}

type FilePart = Extract<Extract<LanguageModelV3Prompt[number], { role: "user" }>["content"][number], { type: "file" }>

function file(part: FilePart, capabilities: acp.PromptCapabilities): acp.ContentBlock {
  const name = part.filename ?? "attachment"
  if (part.data instanceof URL) {
    const uri = part.data.href
    return { type: "resource_link", uri, name: part.filename ?? uri, mimeType: part.mediaType }
  }
  const bytes = typeof part.data === "string" ? Buffer.from(part.data, "base64") : Buffer.from(part.data)
  if (part.mediaType.startsWith("image/") && capabilities.image)
    return { type: "image", mimeType: part.mediaType, data: bytes.toString("base64") }
  const uri = `attachment:///${encodeURIComponent(name)}`
  const textual = /^text\/|json|xml|yaml|javascript|typescript/.test(part.mediaType)
  if (capabilities.embeddedContext) {
    return textual
      ? { type: "resource", resource: { uri, mimeType: part.mediaType, text: bytes.toString("utf8") } }
      : { type: "resource", resource: { uri, mimeType: part.mediaType, blob: bytes.toString("base64") } }
  }
  return textual
    ? { type: "text", text: `${name}:\n${bytes.toString("utf8")}` }
    : { type: "text", text: `[${name} (${part.mediaType}) was attached but this agent cannot receive files]` }
}
