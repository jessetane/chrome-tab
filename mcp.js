#!/usr/bin/env node

import { createInterface } from 'readline'
import { parseArgs } from 'util'
import RpcEngine from 'rpc-engine'
import Chrome from './index.js'
import pkg from './package.json' with { type: 'json' }

const { values: args } = parseArgs({
	args: process.argv.slice(2),
	options: {
		port: { type: 'string', short: 'p' },
		host: { type: 'string', short: 'h' },
		path: { type: 'string' },
		browser: { type: 'string', short: 'b' },
		'user-data-dir': { type: 'string' },
		timeout: { type: 'string' }
	},
	strict: false
})

function parseTimeout (raw, label) {
	if (raw === undefined) return undefined
	if (!/^\d+$/.test(raw)) {
		throw new Error(`${label} must be a non-negative integer`)
	}
	return Number(raw)
}

const port = args.port ? parseInt(args.port, 10) : (process.env.CHROME_PORT ? parseInt(process.env.CHROME_PORT, 10) : null)
const host = args.host || process.env.CHROME_HOST || '127.0.0.1'
const path = args.path || process.env.CHROME_PATH || ''
const browserName = args.browser || process.env.CHROME_BROWSER || ''
const userDataDir = args['user-data-dir'] || process.env.CHROME_USER_DATA_DIR || ''
const timeout = args.timeout !== undefined ? parseTimeout(args.timeout, '--timeout') : parseTimeout(process.env.CHROME_TIMEOUT, 'CHROME_TIMEOUT')

const tools = [
	{
		name: 'list_tabs',
		description: 'Lists active tabs (one per window). Pass query to search ALL tabs including background tabs.',
		inputSchema: {
			type: 'object',
			properties: {
				query: {
					type: 'string',
					description: 'Search all open tabs by title or URL (including background tabs)'
				}
			}
		}
	}, {
		name: 'attach_tab',
		description: 'Attaches to a tab by targetId, or pass url to open and attach. Sets it as default target.',
		inputSchema: {
			type: 'object',
			properties: {
				targetId: {
					type: 'string',
					description: 'Target ID from list_tabs'
				},
				url: {
					type: 'string',
					description: 'URL to open and attach to'
				}
			}
		}
	}, {
		name: 'eval',
		description: 'Evaluates JavaScript in REPL mode and returns the trailing expression value.',
		inputSchema: {
			type: 'object',
			properties: {
				expression: {
					type: 'string',
					description: 'JavaScript expression or multi-line statements to evaluate. Trailing expression value is returned. Supports let re-declaration and top-level await. Un-awaited Promises return {}.'
				},
				wait: {
					type: 'number',
					description: 'Optional ms to pause before evaluating expression'
				},
				sessionId: {
					type: 'string',
					description: 'Defaults to the most recently attached tab; omit unless targeting a specific background session'
				},
				timeout: {
					type: 'number',
					description: 'Optional timeout in ms (default: server timeout; 0 disables)'
				}
			},
			required: ['expression']
		}
	}, {
		name: 'screenshot',
		description: 'Captures a screenshot of the tab as a base64 image.',
		inputSchema: {
			type: 'object',
			properties: {
				format: {
					type: 'string',
					enum: ['png', 'jpeg', 'webp'],
					description: 'Image format (default: png)'
				},
				quality: {
					type: 'number',
					description: 'Quality 0-100 (jpeg/webp)'
				},
				sessionId: {
					type: 'string',
					description: 'Defaults to the most recently attached tab; omit unless targeting a specific background session'
				}
			}
		}
	}, {
		name: 'call',
		description: 'Raw CDP passthrough. Calls any Chrome DevTools Protocol method.',
		inputSchema: {
			type: 'object',
			properties: {
				method: {
					type: 'string',
					description: 'CDP method (e.g. Page.navigate, Input.dispatchMouseEvent)'
				},
				params: {
					type: 'object',
					description: 'CDP parameters'
				},
				sessionId: {
					type: 'string',
					description: 'Defaults to the most recently attached tab for page methods; omit for browser methods'
				},
				timeout: {
					type: 'number',
					description: 'Optional timeout in ms (default: server timeout; 0 disables)'
				}
			},
			required: ['method']
		}
	}
]

const methods = {
	ping: () => ({}),
	'tools/list': () => ({ tools }),
	'notifications/initialized': () => ({}),
	initialize: params => {
		return {
			protocolVersion: params?.protocolVersion || '2024-11-05',
			capabilities: { tools: {} },
			serverInfo: { name: pkg.name, version: pkg.version }
		}
	},
	'tools/call': async params => {
		const name = params?.name
		try {
			const tool = tools.find(t => t.name === name)
			if (!tool) throw new Error(`Unknown tool: ${name}`)
			const rawArgs = params?.arguments
			if (rawArgs !== undefined && (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
				throw new Error(`Arguments for ${name} must be an object`)
			}
			const args = rawArgs || {}
			const validArgs = Object.keys(tool.inputSchema.properties)
			const unknownArgs = Object.keys(args).filter(k => !validArgs.includes(k))
			if (unknownArgs.length) {
				throw new Error(`Unknown argument${unknownArgs.length > 1 ? 's' : ''} for ${name}: ${unknownArgs.join(', ')}. Valid arguments: ${validArgs.join(', ')}`)
			}
			const missingArgs = (tool.inputSchema.required || []).filter(k => args[k] === undefined)
			if (missingArgs.length) {
				throw new Error(`Missing required argument${missingArgs.length > 1 ? 's' : ''} for ${name}: ${missingArgs.join(', ')}`)
			}
			const b = await getBrowser()
			if (name === 'list_tabs') {
				const tabs = await b.listTabs({ query: args.query })
				const summary = (tabs || []).map(t => ({
					targetId: t.targetId,
					title: t.title,
					url: t.url,
					active: !!t.embedderData?.tabActive
				}))
				return { content: [{ type: 'text', text: JSON.stringify(summary) }] }
			} else if (name === 'attach_tab') {
				let targetId = args.targetId
				const urlArg = args.url
				if (urlArg) {
					const url = typeof urlArg === 'string' ? urlArg : 'about:blank'
					const res = await b.call('Target.createTarget', { url })
					targetId = res.targetId
				}
				if (!targetId) throw new Error('targetId or url is required')
				const sessionId = await b.attachTab(targetId)
				currentSessionId = sessionId
				return { content: [{ type: 'text', text: JSON.stringify({ sessionId }) }] }
			} else if (name === 'eval') {
				const sessionId = args.sessionId || currentSessionId
				if (!sessionId) throw new Error('No tab session available. Call attach_tab first.')
				if (args.wait > 0) {
					await new Promise(r => setTimeout(r, Math.min(Number(args.wait), 30000)))
				}
				const callOpts = { sessionId }
				if (args.timeout !== undefined) callOpts.timeout = args.timeout
				const res = await b.call('Runtime.evaluate', {
					expression: args.expression,
					returnByValue: true,
					userGesture: true,
					replMode: true
				}, callOpts)
				if (res?.exceptionDetails) {
					const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text
					throw new Error(desc)
				}
				let text
				if (res?.result?.type === 'undefined') {
					text = 'undefined'
				} else if (res?.result?.unserializableValue) {
					text = res.result.unserializableValue
				} else if (typeof res?.result?.value === 'string') {
					text = res.result.value
				} else {
					text = JSON.stringify(res?.result?.value ?? null)
				}
				return { content: [{ type: 'text', text }] }
			} else if (name === 'screenshot') {
				const sessionId = args.sessionId || currentSessionId
				if (!sessionId) throw new Error('No tab session available. Call attach_tab first.')
				const cdpParams = {}
				if (args.format) cdpParams.format = args.format
				if (args.quality !== undefined) cdpParams.quality = args.quality
				const res = await b.call('Page.captureScreenshot', cdpParams, { sessionId })
				const mimeType = args.format === 'jpeg' ? 'image/jpeg' : (args.format === 'webp' ? 'image/webp' : 'image/png')
				return {
					content: [{ type: 'image', data: res.data, mimeType }]
				}
			} else if (name === 'call') {
				const isBrowserMethod = args.method?.startsWith('Browser.') || args.method?.startsWith('Target.')
				const sessionId = args.sessionId !== undefined ? args.sessionId : (!isBrowserMethod ? currentSessionId : undefined)
				const callOpts = {}
				if (sessionId !== undefined) callOpts.sessionId = sessionId
				if (args.timeout !== undefined) callOpts.timeout = args.timeout
				const res = await b.call(args.method, args.params || {}, callOpts)
				return { content: [{ type: 'text', text: JSON.stringify(res ?? null) }] }
			}
		} catch (err) {
			return {
				isError: true,
				content: [{ type: 'text', text: `Error: ${err.message}` }]
			}
		}
	}
}

const mcp = new RpcEngine({
	methods,
	envelope: { jsonrpc: '2.0' },
	send: msg => process.stdout.write(msg + '\n'),
	deserialize: JSON.parse,
	serialize: JSON.stringify
})

let browser, currentSessionId, connecting

async function getBrowser () {
	if (browser?.connected) return browser
	if (connecting) return connecting
	connecting = (async () => {
		try {
			browser?.disconnect()
			currentSessionId = undefined
			const next = new Chrome({ host, port, path, browser: browserName, userDataDir, timeout })
			next.addEventListener('Target.detachedFromTarget', evt => {
				if (browser === next && evt.data?.sessionId === currentSessionId) {
					currentSessionId = undefined
				}
			})
			await next.connect()
			browser = next
			return next
		} finally {
			connecting = undefined
		}
	})()
	return connecting
}

function shutdown () {
	browser?.disconnect()
	process.exit(0)
}

const rl = createInterface({ input: process.stdin, terminal: false })
rl.on('line', line => {
	if (!line.trim()) return
	mcp.receive(line)
})
rl.on('close', shutdown)
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
