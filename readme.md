# chrome-tab
Sugar for Chrome's devtools protocol.

## Why
[chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) crashed my machine. The issue appears to worsen with the number of tabs, and I have far too many of those. Raw CDP isn't smooth either as there is currently no straightforward way to get a page session for an active tab, also Chrome's JSON-RPC layer diverged from [spec](https://www.jsonrpc.org/specification) (`sessionId` outside params, demanding numeric message IDs, etc).

## How
* Auto-discovers your running Chromium-based browser on macOS, Linux, and Windows. No flags or restarts.
* Workaround for cleanly finding active tabs / pages / sessionIds.
* stdio based MCP server with just a pinch of sugar, dumb proxy for everything else.

## Usage
```javascript
import Chrome from 'chrome-tab'

// Connect to Chrome's root debugging port (auto-discovers port or defaults to 9222)
const browser = new Chrome()
await browser.connect()

// List open active tabs (default)
const tabs = await browser.listTabs()
const targetId = tabs[0].targetId

// Attach to the tab to obtain its page sessionId
const sessionId = await browser.attachTab(targetId)

// Run JavaScript in that tab session
const { result } = await browser.call('Runtime.evaluate', {
	expression: 'document.title',
	returnByValue: true
}, { sessionId })

// Navigate that tab session
await browser.call('Page.navigate', { url: 'https://github.com' }, { sessionId })

// Capture screenshot
const { data } = await browser.call('Page.captureScreenshot', {}, { sessionId })
```

## MCP

### Config
```json
{
	"mcpServers": {
		"chrome-tab": {
			"command": "npx",
			"args": ["-y", "chrome-tab"]
		}
	}
}
```

### Options
- `--browser`, `-b` or `CHROME_BROWSER`: Target a specific browser flavor (chrome, canary, chromium, edge, brave, arc, vivaldi, opera).
- `--user-data-dir` or `CHROME_USER_DATA_DIR`: Discover the active port from a specific user data directory (overrides --browser).
- `--port`, `-p` or `CHROME_PORT`: Connect directly to an explicit port (overrides --user-data-dir and --browser).
- `--host`, `-h` or `CHROME_HOST`: Host to connect to (default: 127.0.0.1).
- `--path` or `CHROME_PATH`: Custom WebSocket path.
- `--timeout` or `CHROME_TIMEOUT`: RPC timeout in ms (default: 30000; 0 disables).

### Tools
- `list_tabs({ query? })` - Lists active tabs (one per window); pass `query` to search all including background tabs.
- `attach_tab({ targetId?, url? })` - Attaches to a tab by `targetId`, or pass `url` to open and attach. Sets it as default target.
- `eval({ expression, wait?, sessionId?, timeout? })` - Evaluates JavaScript in REPL mode and returns the trailing expression value.
- `screenshot({ format?, quality?, sessionId? })` - Captures a screenshot of the tab.
- `call({ method, params?, sessionId?, timeout? })` - Universal CDP passthrough for raw commands.

## Security
Because chrome-tab attaches to your live browser and grants raw CDP access, it automatically inherits all of your authenticated sessions, cookies and other local storage along with full code execution privileges. Treat agent browser access like you would shell access. Hallucinations, mistakes and prompt injection are real, you've been warned!

## Releases

- 5.0.0
	- Drop injected `$/$$` helpers from `eval` (avoids re-declaration collisions with page scripts and libraries)
	- Upgrade to `rpc-engine` 13: `call(method, params, { sessionId, timeout, signal })` replaces bare `sessionId` arg
	- Raise default timeout to 30s and add `--timeout` / `CHROME_TIMEOUT` plus per-call/eval `timeout`
	- Stricter tool argument validation plus attach, reconnect, and error-reporting fixes
- 4.0.0
	- Switch `eval` param to `expression` with REPL mode, helpers, and session defaults
- 3.1.0
	- Support `browser` and `user-data-dir` options
- 3.0.0
	- Remove `list_tabs(all)`
- 2.1.0
	- Cross-platform port auto-discovery via `devtools-active-port`
- 2.0.0
	- Modernize for Node/CDP and add stdio MCP server
- 1.0.0
	- Initial release

## License
MIT
