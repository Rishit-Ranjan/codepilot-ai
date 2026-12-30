# CodePilot Coder

CodePilot Coder is a privacy-first AI coding assistant for Visual Studio Code. It combines workspace-aware chat, planning, agent tools, inline editing, and code autocomplete in a single sidebar.

Built with JavaScript and the VS Code Extension API, it supports local Ollama models and popular cloud providers while keeping API keys in VS Code `SecretStorage`.

## Features

- **Chat, Plan, and Agent modes** for conversational help, read-only planning, and tool-assisted work
- **External CLI workspace** for running Claude Code, Gemini CLI, and Antigravity CLI in a dedicated sidebar tab
- **Multi-role model configuration** for Chat, Autocomplete, Edit, Apply, Embed, and Rerank tasks
- **Local and cloud model providers**, including Ollama, OpenAI, Anthropic, Gemini, OpenRouter, and OpenAI-compatible endpoints
- **Context attachments** through `@`:
  - Files
  - Workspace symbols and code
  - Folders
  - Active editor file
  - Git diff
  - Terminal context
  - Workspace problems
  - Rules
  - Indexed codebase
  - Indexed documentation
- **Image and video attachments** in chat; videos are analyzed as up to 4 sampled frames (no audio)
- **Local codebase indexing** with `.gitignore` support, symbol extraction, BM25 search, and optional embeddings
- **Documentation indexing** for local Markdown/text files and URLs
- **Reusable skills** with custom instructions and trigger phrases
- **Workspace rules** injected into model prompts
- **Configuration profiles** for separating model, rule, skill, and tool settings
- **Built-in agent tools** with configurable `Automatic`, `Ask First`, and `Excluded` permissions
- **MCP client support** for local stdio and remote Streamable HTTP tool servers, with approval for every MCP call
- **Inline editing** for selected code
- **Inline autocomplete** for ghost-text suggestions
- **Code block actions** for copying, editing, and applying generated code
- **Chat sessions** with workspace-local history
- **Secure API-key storage** using VS Code `SecretStorage`

## Requirements

- Visual Studio Code 1.85.0 or later
- A model provider:
  - An API key for a supported cloud provider
  - Or Ollama running locally
- Internet access for cloud models
- A workspace folder for codebase, file, folder, Git, terminal, and diagnostics context

## Installation

### Install a packaged release

1. Download the latest `.vsix` release.
2. Open VS Code.
3. Open **Extensions**.
4. Open the Extensions menu and select **Install from VSIX...**.
5. Choose the downloaded `.vsix` file.
6. Reload VS Code after installation (if prompted): If the CodePilot view is blank
     - especially after reinstalling while it's in secondary side bar
     - run **Developer: Reload Window** from the Command Palette.

### Run from source

```powershell
git clone https://github.com/Rishit-Ranjan/codepilot-ai.git
cd codepilot-ai
npm install
npm run compile
```

Open the project folder in VS Code, then press `F5` to launch an Extension Development Host.

## Quick Start

1. Open the **CodePilot Coder** icon in the Activity Bar.
2. Select a mode: **Chat**, **Plan**, or **Agent**.
3. Select or configure a chat model.
4. Enter a prompt.
5. Press `Enter` to send, or `Shift+Enter` to insert a new line.

To include workspace context, type `@` in the composer or use the **@** button. Select context sources and start another request.

To attach the active editor file without opening the context menu, use **Active file** or press `Ctrl+Enter`.

Use the image or video button beside the `@` button to add media. You can also paste images from the clipboard. Images support PNG, JPEG, WebP, or GIF (up to 4 still images, 4 MB each, and 8 MB total). Videos support browser-compatible MP4 and WebM files up to 20 MB and 2 minutes; CodePilot samples up to 4 frames and sends them to the selected vision model. Video audio is not sent. Video analysis therefore depends on the model's image/vision support. Click a preview to enlarge it or play the clip. Queued prompts show their text and media previews while they wait. Media data is sent to the provider for the current request, but only attachment names—not image or video bytes—are saved in chat history. Previews are available only in the current webview session.

## External CLI

Open the **CLI** tab beside Chat to use Claude Code, Gemini CLI, or Antigravity CLI directly in the current workspace. Install and authenticate the CLI you want to use separately, and ensure its executable is available on `PATH`:

- [Claude Code installation and authentication](https://code.claude.com/docs/en/setup)
- [Gemini CLI installation and authentication](https://geminicli.com/docs/get-started/)
- [Antigravity CLI installation and documentation](https://antigravity.google/docs/getting-started/?tab=cli)

The CLI tab runs the selected tool as a local process, streams its output, and resumes its session for follow-up prompts. **Read-only suggestions** is the default: it uses the CLI's plan mode; Claude Code additionally restricts built-in tools to `Read`, `Glob`, and `Grep`, and skips configured MCP servers. **Allow edits** uses the CLI's documented edit-approval mode, which can apply file edits automatically. Neither option is a security sandbox: review configured hooks and extensions, which may have independent side effects. CodePilot does not add flags that approve every tool or command.

For Gemini CLI headless runs, CodePilot requests VS Code workspace trust if needed and passes `--skip-trust` only after VS Code reports the workspace as trusted. If trust is declined, Gemini CLI is not started.

Antigravity CLI must complete its first-run interactive setup, including sign-in and workspace trust, before CodePilot can use its headless interface.

Use the history button in the CLI tab to switch between saved CLI conversations or delete a CodePilot history entry. Deleting an entry removes CodePilot's transcript and resume link, but does not erase the CLI's own local session history.

Other CLIs are not integrated yet; their command-line and streaming interfaces must be verified before they can be safely supported.

## Smart Control

CodePilot Coder includes Smart Control, which governs how the assistant uses built-in workspace tools across **Chat**, **Plan**, and **Agent** modes. Every tool is assigned one of three configurable permission levels in the active profile:

- **Automatic**: Runs without prompting (read-only operations such as `read_file`, `grep_search`, and `codebase_search`).
- **Ask First**: Requires explicit approval in chat before execution (e.g., `create_new_file`, `edit_existing_file`, `run_terminal_command`, `read_currently_open_file`, and `fetch_url`).
- **Excluded**: Disabled and never exposed to the model (e.g., `create_rule_block` and `search_web` by default).

### Built-in Tools & Default Permissions

| Tool                       | Description                                                | Default Permission |
| -------------------------- | ---------------------------------------------------------- | ------------------ |
| `read_file`                | View the contents of an existing workspace file            | Automatic          |
| `file_glob_search`         | Find files recursively using glob patterns                 | Automatic          |
| `grep_search`              | Search workspace files for text or regex matches           | Automatic          |
| `view_diff`                | View the current Git diff of working changes               | Automatic          |
| `ls`                       | List files and folders in a workspace directory            | Automatic          |
| `view_problems`            | Inspect active compiler, linter, and diagnostics           | Automatic          |
| `codebase_search`          | Search the local indexed `@codebase`                       | Automatic          |
| `read_terminal`            | List open integrated terminal names                        | Automatic          |
| `read_currently_open_file` | Read the currently active open file in the editor          | Ask First          |
| `create_new_file`          | Create a new file in the workspace                         | Ask First          |
| `edit_existing_file`       | Modify an existing file by replacing targeted code blocks  | Ask First          |
| `run_terminal_command`     | Run a terminal command in the workspace directory          | Ask First          |
| `fetch_url`                | Fetch readable text from an external HTTP/HTTPS URL        | Ask First          |
| `create_rule_block`        | Create a reusable rule for future prompts                  | Excluded           |
| `search_web`               | Search the web for documentation or error references       | Excluded           |

> **Note:** Always review suggested edits and commands in chat before approving them. CodePilot Coder does not run in a sandboxed environment; tool execution has the same permissions as your VS Code instance. In addition, MCP server tool calls always require explicit approval in **Agent** mode regardless of built-in tool permission settings.

## Configure Models

Open **Models** in the sidebar settings. CodePilot Coder supports separate model roles:

| Role         | Purpose                                           |
| ------------ | ------------------------------------------------- |
| Chat         | Chat, Plan, and normal Agent responses            |
| Autocomplete | Inline ghost-text suggestions                     |
| Edit         | Inline transformations and code edits             |
| Apply        | Merging generated code into the active file       |
| Embed        | Generating codebase and documentation embeddings  |
| Rerank       | Ranking codebase and documentation search results |

Supported provider types include:

- Ollama
- LM Studio
- Hugging Face Inference Providers
- OpenAI
- Anthropic
- Google Gemini
- OpenRouter
- Voyage AI
- Cohere
- Jina AI
- Custom OpenAI-compatible endpoints

API keys are saved using VS Code `SecretStorage`. They are not stored in `settings.json` or workspace configuration files.

When adding a cloud model, enter its API key and choose **Load Models** to browse the provider's available model IDs. For Anthropic, loading the catalog automatically selects the newest active Claude model if the Model ID field is empty. The Model ID field remains editable, so you can select another listed model or enter a custom ID. If a provider does not expose a model catalog, enter the ID manually and choose **Test Model ID** to send a small request to that provider's endpoint. This verifies whether the endpoint accepts the model ID without saving the model or API key. The provider may charge for the request. Some providers only support testing IDs for specific roles, such as embedding or reranking. Test errors are summarized with guidance for common issues such as unsupported IDs, API-key access, rate limits, and temporary outages.

Each model can have provider-specific generation settings, such as temperature, maximum output tokens, top-p, penalties, or context length.

Use **Test Model** in the Models settings to verify a role before using it.

### Ollama

Install and start Ollama, then download a chat model:

```powershell
ollama pull llama3.1:8b
ollama run llama3.1:8b
```

Configure the Ollama model with:

- API Base URL: `http://localhost:11434/v1`
- Model: `llama3.1:8b`

The default configuration also includes a local `nomic-embed-text` embedding model. Install it if codebase embeddings are enabled:

```powershell
ollama pull nomic-embed-text
```

### LM Studio

Start a model in LM Studio and enable its local server. The default OpenAI-compatible API URL is `http://localhost:1234/v1`; select **LM Studio (Local)** and load the model catalog or enter a model ID manually. No API key is required.

### Hugging Face Inference Providers

Create a Hugging Face access token with **Inference Providers** permission. Select **Hugging Face**, enter the token, and load the catalog or enter a supported model ID. The default OpenAI-compatible API URL is `https://router.huggingface.co/v1`. The token is stored in VS Code `SecretStorage`.

## MCP Servers

Open **MCP Servers** in sidebar settings and add a local stdio process or a remote Streamable HTTP endpoint. Use **Test Connection** to check the current form without saving it. **Connect & Save** saves the configuration and connects to the server; uncheck **Enable this server** to save it without connecting. MCP servers are available to the model in **Agent** mode only. CodePilot asks for your approval before every MCP tool call; built-in tool permission settings do not change this requirement.

For stdio servers, provide the executable command, a JSON array of arguments, and optional working directory and environment-variable JSON. The configured command runs as a local child process without a shell. Only configure commands and servers you trust. Environment values and remote bearer tokens are stored in VS Code `SecretStorage`; they are not included in the model prompt or persisted in the ordinary configuration.

For Streamable HTTP servers, provide an `http://` or `https://` endpoint and, if required, its bearer token. OAuth sign-in flows are not currently supported. Connection state and discovered tool counts appear in MCP settings; use **Reconnect** after changing a server outside CodePilot.

## Modes

### Chat

Use Chat for direct questions and conversational coding assistance.

### Plan

Use Plan for implementation planning and analysis. This mode is intended to avoid workspace modifications.

### Agent

Use Agent for tasks that may need workspace tools. Tool permissions determine whether CodePilot Coder runs actions automatically, asks for approval, or excludes a tool.

## Context and Search

The composer supports:

- `@Files`
- `@Code`
- `@Folder`
- `@Current File`
- `@Git Diff`
- `@Terminal`
- `@Problems`
- `@Rules`
- `@Codebase`
- `@Docs`

For `@Codebase` and `@Docs`, run the index operation from settings or use the re-index command. The indexer respects workspace ignore rules and stores generated index data in extension storage.

`@Terminal` identifies the active terminal, but does not include its scrollback: the VS Code API does not expose existing terminal output to extensions.

## Rules, Skills, and Profiles

### Rules

Rules are persistent instructions for the active configuration profile. They can define coding style, language preferences, test conventions, or project-specific constraints.

### Skills

Skills are reusable instruction modules with optional trigger phrases. A matching skill can be activated automatically from a prompt, or selected manually in the composer.

### Profiles

Profiles isolate configuration such as:

- Model assignments
- Model generation options
- Rules
- Skills
- Tool permissions

Create or switch profiles from General settings.

## Agent Tools

Agent tools can read and search workspace files, create or edit files, inspect problems, and run terminal commands. Tool availability is controlled by permissions:

- **Automatic**: run without prompting
- **Ask First**: request approval in chat
- **Excluded**: do not make the tool available

Review tool calls and use ask-first permissions when working in unfamiliar repositories.

## Commands and Shortcuts

| Action                      | Windows/Linux   | macOS           |
| --------------------------- | --------------- | --------------- |
| Focus chat / send selection | `Ctrl+L`      | `Cmd+L`       |
| Inline edit selection       | `Ctrl+I`      | `Cmd+I`       |
| Cycle Chat / Plan / Agent   | `Ctrl+.`      | `Cmd+.`       |
| Toggle chat model           | `Ctrl+'`      | `Cmd+'`       |
| Send prompt                 | `Enter`       | `Enter`       |
| Insert newline              | `Shift+Enter` | `Shift+Enter` |
| Send with active file       | `Ctrl+Enter`  | `Cmd+Enter`   |

Additional commands are available from the VS Code Command Palette:

- `CodePilot Coder: New Chat Session`
- `CodePilot Coder: Re-index Codebase`
- `CodePilot Coder: Open Settings`

## Privacy and Storage

CodePilot Coder does not require API keys to be placed in source files or workspace settings.

- API keys are stored in VS Code `SecretStorage`
- Chat sessions are stored through VS Code workspace state
- Configuration profiles and settings use VS Code global/workspace state
- Codebase index data is stored in extension storage
- Requests to cloud providers are sent directly to the configured provider endpoint

Review provider privacy terms before sending proprietary or sensitive code to cloud models.

## Development

Run the verification suite:

```powershell
npm test
```

Package the extension:

```powershell
npx vsce package
```

## Repository

- GitHub: https://github.com/Rishit-Ranjan/codepilot-ai
- Marketplace publisher: `codepilot-ai`

## License

This project is licensed under the [Apache License 2.0](./LICENSE).
