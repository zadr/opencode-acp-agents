# opencode-acp-agents

This plugin connects OpenCode to [Agent Client Protocol](https://agentclientprotocol.com) (ACP) agents. OpenCode is
the ACP client. The agent does the work of each turn with its own tools. OpenCode shows the result in the session.

Each agent that you configure becomes an OpenCode provider. You select its models in the same way as other models.

## Install

1. Clone this repository.
2. In the repository directory, run `npm install`.
3. Add the plugin to `plugins` in your `opencode.jsonc` file. Use the procedure in [Configure](#configure).

## Configure

Add one entry to `agents` for each ACP agent:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/opt/opencode-plugins/opencode-acp-agents",
      "options": {
        "agents": {
          "acme": { "name": "Acme Agent", "command": "/opt/acme/bin/acme-agent", "args": ["acp"] },
        },
      },
    },
  ],
}
```

| Field     | Description                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------- |
| `command` | The program that starts the agent. The program must use ACP on stdio. Use an absolute path, because the OpenCode service can have a different `PATH`. |
| `args`    | The arguments for the program, for example `["acp"]`.                                               |
| `env`     | More environment variables for the program.                                                         |
| `name`    | The provider name in the model list. If you do not set it, the plugin uses the name from the agent. |
| `modes`   | A map from an OpenCode agent ID to an ACP mode ID, for example `{ "build": "auto" }`. If an ACP mode has the same ID as the OpenCode agent, the plugin uses that mode. You do not need an entry for it. |

The agent ID must contain only letters, digits, `_`, and `-`.

When the plugin loads, it starts each agent to read the list of models. To prevent this, set `"discover": false` in
`options`. If you do this, only the `default` model is available.

## Use

The agent `acme` becomes the provider `acp-acme`. The models come from the `model` option of the agent. The `default`
model uses the model that the agent selects.

```sh
opencode run -m acp-acme/default "Explain this repo"
opencode run -m acp-acme/acme-large "Fix the failing test"
opencode run -m 'acp-acme/acme-large#high' "Plan the migration"
```

### Effort

The effort levels come from the `thought_level` option of the agent. Each level is a variant of the model. You select
a variant in the same way as for other providers. Each model shows only the levels that the agent gives for it.

If you do not select a variant, the plugin uses the level that a new agent session starts with. The plugin does this
only if the model has that level.

### Cache

The plugin reads the models and effort levels one time each time it loads. It keeps them in its storage. On the next
load, the models are available immediately.

All OpenCode locations that load at the same time in one server use one read. After the read, the agent process
stops if no session uses it. The process starts again when a session needs it.

## Operation

### Sessions

- Each OpenCode session has its own ACP session. The ACP session uses the directory of the OpenCode session.
- The plugin keeps a record of each ACP session. After a restart, the plugin connects to the same ACP session again
  with `session/resume` or `session/load`.
- The agent keeps its own context. Thus, each turn sends only the new user input.
- A new ACP session first gets the earlier OpenCode transcript.
- If a different model answered turns in the session, the plugin sends those turns to the agent.

### Transcript

- The text from the agent shows as text.
- The thoughts from the agent show as reasoning.
- Plans show as reasoning.
- Tool calls show as `acp_<kind>` tool parts, for example `acp_read`, `acp_edit`, and `acp_execute`. Each part
  shows the input and the output.

### Permissions

- The plugin sends each `session/request_permission` request to the OpenCode permission system.
- The plugin uses these OpenCode actions: `read`, `edit`, `shell`, `grep`, and `webfetch`. For other tool kinds, it
  uses the action `acp`.
- The resource is the path or the command. A path in the session directory is relative to that directory.
- Your `permissions` rules, your saved approvals, and the permission prompts apply.
- The agent decides which actions need permission.

### Files and commands

- The plugin gives the agent `fs/read_text_file` and `fs/write_text_file`.
- The plugin does not give the agent terminals. The agent runs commands itself.

### Cancel

- When you stop the session, the plugin sends `session/cancel`.
- The next turn waits until the agent stops. Thus, output from the stopped turn does not go into the next turn.

### Titles and compaction

- The session uses the title that the agent gives.
- OpenCode does not use an agent turn to make a title.
- Compaction only adds a marker. The agent controls its own context.

### Other requests

- `generate` requests and other secondary requests use a temporary ACP session.
- The plugin closes the temporary session after the request.

## Limits

- The plugin does not send OpenCode tools, MCP servers, or system instructions to the agent. The agent uses its own.
- Token usage comes from the agent at the end of a turn, if the agent sends it.
- The plugin does not show cost.
- Each OpenCode location has its own agent process. The process stops when the plugin unloads. It also stops after
  the model read if no session uses it.

## Development

```sh
npm install
npm run typecheck
```
