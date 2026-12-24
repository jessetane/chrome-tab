import test from 'node:test'
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import readline from 'node:readline'
import Chrome from './index.js'

function createMockBrowser (opts = {}) {
	const browser = new Chrome({ timeout: 100, ...opts })
	const sent = []
	const handlers = {}
	browser.send = message => {
		const msg = typeof message === 'string' ? JSON.parse(message) : message
		sent.push(msg)
		if (handlers[msg.method]) {
			setTimeout(async () => {
				try {
					const res = await handlers[msg.method](msg.params, msg.sessionId)
					browser.receive(JSON.stringify({ id: msg.id, result: res }))
				} catch (err) {
					browser.receive(JSON.stringify({ id: msg.id, error: { message: err.message, code: -32000 } }))
				}
			})
		}
	}
	browser.onMethod = (method, handler) => {
		handlers[method] = handler
	}
	browser.emitEvent = (method, params, sessionId) => {
		const msg = { method, params: params || {} }
		if (sessionId) msg.sessionId = sessionId
		browser.receive(JSON.stringify(msg))
	}
	browser.sent = sent
	return browser
}

test('listTabs filters active tabs by default', async t => {
	const browser = createMockBrowser()
	browser.onMethod('Target.getTargets', () => ({
		targetInfos: [
			{ targetId: 'tab-1', title: 'Active Tab', url: 'https://example.com/1', embedderData: { tabActive: true } },
			{ targetId: 'tab-2', title: 'Background Tab', url: 'https://example.com/2', embedderData: { tabActive: false } }
		]
	}))
	const tabs = await browser.listTabs()
	t.assert.equal(tabs.length, 1)
	t.assert.equal(tabs[0].targetId, 'tab-1')
})

test('listTabs returns all tabs when all: true', async t => {
	const browser = createMockBrowser()
	browser.onMethod('Target.getTargets', () => ({
		targetInfos: [
			{ targetId: 'tab-1', title: 'Tab 1', url: 'https://example.com/1', embedderData: { tabActive: true } },
			{ targetId: 'tab-2', title: 'Tab 2', url: 'https://example.com/2', embedderData: { tabActive: false } }
		]
	}))
	const tabs = await browser.listTabs({ all: true })
	t.assert.equal(tabs.length, 2)
})

test('listTabs filters by search query on title or url', async t => {
	const browser = createMockBrowser()
	browser.onMethod('Target.getTargets', () => ({
		targetInfos: [
			{ targetId: 'tab-1', title: 'GitHub', url: 'https://github.com' },
			{ targetId: 'tab-2', title: 'Google Search', url: 'https://google.com' },
			{ targetId: 'tab-3', title: 'Docs', url: 'https://developer.mozilla.org' }
		]
	}))
	const githubTabs = await browser.listTabs({ query: 'github' })
	t.assert.equal(githubTabs.length, 1)
	t.assert.equal(githubTabs[0].targetId, 'tab-1')
	const mozillaTabs = await browser.listTabs({ query: 'mozilla' })
	t.assert.equal(mozillaTabs.length, 1)
	t.assert.equal(mozillaTabs[0].targetId, 'tab-3')
})

test('attachTab performs tab-to-page session attach sequence', async t => {
	const browser = createMockBrowser({ timeout: 500 })
	let tabAttached = false
	let autoAttachSet = false
	let tabDetached = false
	browser.onMethod('Target.attachToTarget', params => {
		if (params.targetId === 'tab-target-123') {
			tabAttached = true
			browser.emitEvent('Target.attachedToTarget', {
				targetInfo: { targetId: 'tab-target-123', type: 'tab' }
			})
			return new Promise(r => setTimeout(() => r({ sessionId: 'tab-session-1' }), 10))
		}
		if (params.targetId === 'page-target-456') {
			t.assert.ok(tabDetached)
			return { sessionId: 'page-session-final' }
		}
	})
	browser.onMethod('Target.setAutoAttach', (params, sessionId) => {
		t.assert.equal(sessionId, 'tab-session-1')
		autoAttachSet = true
		setTimeout(() => {
			browser.emitEvent('Target.attachedToTarget', {
				targetInfo: { targetId: 'page-target-456', type: 'page' }
			}, 'tab-session-1')
		})
		return {}
	})
	browser.onMethod('Target.detachFromTarget', params => {
		if (!params.sessionId) {
			throw new Error('Session id must be specified')
		}
		if (params.sessionId === 'tab-session-1') {
			tabDetached = true
			return {}
		}
	})
	const sessionId = await browser.attachTab('tab-target-123')
	t.assert.ok(tabAttached)
	t.assert.ok(autoAttachSet)
	t.assert.ok(tabDetached)
	t.assert.equal(sessionId, 'page-session-final')
})

test('attachTab attaches directly when target is already a page', async t => {
	const browser = createMockBrowser()
	let pageAttached = false
	browser.onMethod('Target.attachToTarget', params => {
		t.assert.equal(params.targetId, 'page-target-direct')
		t.assert.equal(params.flatten, true)
		pageAttached = true
		browser.emitEvent('Target.attachedToTarget', {
			sessionId: 'page-session-direct',
			targetInfo: { targetId: 'page-target-direct', type: 'page' }
		})
		return { sessionId: 'page-session-direct' }
	})
	const sessionId = await browser.attachTab('page-target-direct')
	t.assert.ok(pageAttached)
	t.assert.equal(sessionId, 'page-session-direct')
})

test('attachTab skips prerender pages and attaches to the real page', async t => {
	const browser = createMockBrowser({ timeout: 500 })
	browser.onMethod('Target.attachToTarget', params => {
		if (params.targetId === 'tab-1') return { sessionId: 'tab-session-1' }
		if (params.targetId === 'page-prerender') throw new Error('Should not attach to prerender')
		if (params.targetId === 'page-real') return { sessionId: 'page-session-real' }
	})
	browser.onMethod('Target.setAutoAttach', (params, sessionId) => {
		setTimeout(() => {
			browser.emitEvent('Target.attachedToTarget', {
				targetInfo: { targetId: 'page-prerender', type: 'page', subtype: 'prerender' }
			}, sessionId)
			browser.emitEvent('Target.attachedToTarget', {
				targetInfo: { targetId: 'page-real', type: 'page' }
			}, sessionId)
		})
		return {}
	})
	browser.onMethod('Target.detachFromTarget', () => ({}))
	const sessionId = await browser.attachTab('tab-1')
	t.assert.equal(sessionId, 'page-session-real')
})

test('attachTab scopes attachedToTarget events to its own tab session', async t => {
	const browser = createMockBrowser({ timeout: 500 })
	browser.onMethod('Target.attachToTarget', params => {
		if (params.targetId === 'tab-a') return { sessionId: 'tab-session-a' }
		if (params.targetId === 'tab-b') return { sessionId: 'tab-session-b' }
		if (params.targetId === 'page-a') return { sessionId: 'page-session-a' }
		if (params.targetId === 'page-b') return { sessionId: 'page-session-b' }
	})
	browser.onMethod('Target.setAutoAttach', (params, sessionId) => {
		if (sessionId === 'tab-session-b') {
			setTimeout(() => {
				browser.emitEvent('Target.attachedToTarget', {
					targetInfo: { targetId: 'page-b', type: 'page' }
				}, 'tab-session-b')
			}, 5)
		}
		if (sessionId === 'tab-session-a') {
			setTimeout(() => {
				browser.emitEvent('Target.attachedToTarget', {
					targetInfo: { targetId: 'page-a', type: 'page' }
				}, 'tab-session-a')
			}, 25)
		}
		return {}
	})
	browser.onMethod('Target.detachFromTarget', () => ({}))
	const [sessionA, sessionB] = await Promise.all([
		browser.attachTab('tab-a'),
		browser.attachTab('tab-b')
	])
	t.assert.equal(sessionA, 'page-session-a')
	t.assert.equal(sessionB, 'page-session-b')
})

test('attachTab times out if attachedToTarget event is not received', async t => {
	const browser = createMockBrowser({ timeout: 50 })
	let detached = false
	browser.onMethod('Target.attachToTarget', () => ({ sessionId: 'tab-session-timeout' }))
	browser.onMethod('Target.setAutoAttach', () => ({}))
	browser.onMethod('Target.detachFromTarget', params => {
		if (params.sessionId === 'tab-session-timeout') {
			detached = true
			return {}
		}
	})
	let error
	try {
		await browser.attachTab('tab-timeout')
	} catch (err) {
		error = err
	}
	t.assert.ok(error)
	t.assert.equal(error.message, 'Timed out')
	await new Promise(r => setTimeout(r, 20))
	t.assert.ok(detached)
})

test('session ID routing in _send and _handleRequest', async t => {
	const browser = createMockBrowser()
	browser.onMethod('Runtime.evaluate', (params, sessionId) => {
		return { value: `session was ${sessionId}` }
	})
	const res = await browser.call('Runtime.evaluate', { expression: '1+1' }, { sessionId: 'page-session-xyz' })
	t.assert.equal(browser.sent[0].sessionId, 'page-session-xyz')
	t.assert.equal(res.value, 'session was page-session-xyz')
	let eventPayload
	browser.addEventListener('Page.loadEventFired', evt => {
		eventPayload = evt.data
	})
	browser.emitEvent('Page.loadEventFired', { timestamp: 12345 }, 'page-session-xyz')
	await new Promise(r => setTimeout(r, 10))
	t.assert.equal(eventPayload._sessionId, 'page-session-xyz')
	t.assert.equal(eventPayload.timestamp, 12345)
})

test('timeout defaults to 30000, allows 0, and rejects invalid values', t => {
	t.assert.equal(new Chrome().timeout, 30000)
	t.assert.equal(new Chrome({ timeout: 0 }).timeout, 0)
	for (const bad of [-1, 1.5, NaN, '100', null]) {
		t.assert.throws(() => new Chrome({ timeout: bad }), TypeError)
	}
})

test('attachTab honors opts.signal and detaches late attach responses', async t => {
	const browser = createMockBrowser({ timeout: 500 })
	let setAutoAttachCalled = false
	let detached = false
	const errors = []
	browser.addEventListener('error', evt => errors.push(evt.message))
	const controller = new AbortController()
	browser.onMethod('Target.attachToTarget', () => new Promise(r => setTimeout(() => r({ sessionId: 'late-tab-session' }), 30)))
	browser.onMethod('Target.setAutoAttach', () => {
		setAutoAttachCalled = true
		return {}
	})
	browser.onMethod('Target.detachFromTarget', params => {
		if (params.sessionId === 'late-tab-session') detached = true
		return {}
	})
	const attachPromise = browser.attachTab('tab-abort', { signal: controller.signal })
	setTimeout(() => controller.abort(new Error('Cancelled')), 10)
	await t.assert.rejects(attachPromise, { message: 'Cancelled' })
	await new Promise(r => setTimeout(r, 50))
	t.assert.equal(setAutoAttachCalled, false)
	t.assert.ok(detached)
	t.assert.deepEqual(errors, [])
})

test('connect and disconnect lifecycle with mock WebSocket', async t => {
	const originalWs = globalThis.WebSocket
	class MockWebSocket extends EventTarget {
		static OPEN = 1
		constructor (url) {
			super()
			this.url = url
			this.readyState = 0
			setTimeout(() => {
				this.readyState = MockWebSocket.OPEN
				this.onopen?.()
			})
		}
		send () {}
		close () {
			this.readyState = 3
			this.onclose?.()
		}
	}
	globalThis.WebSocket = MockWebSocket
	try {
		const browser = new Chrome({ port: 9222 })
		t.assert.equal(browser.connected, false)
		await browser.connect()
		t.assert.equal(browser.connected, true)
		browser.disconnect()
		t.assert.equal(browser.connected, false)
	} finally {
		globalThis.WebSocket = originalWs
	}
})

test('connect rejects with descriptive error when WebSocket error has empty message', async t => {
	const originalWs = globalThis.WebSocket
	class FailingWebSocket extends EventTarget {
		static OPEN = 1
		constructor () {
			super()
			setTimeout(() => {
				this.onerror?.({ error: new TypeError('') })
			})
		}
		send () {}
		close () {}
	}
	globalThis.WebSocket = FailingWebSocket
	try {
		const browser = new Chrome({ port: 9222 })
		let error
		try {
			await browser.connect()
		} catch (err) {
			error = err
		}
		t.assert.ok(error)
		t.assert.equal(error.message, 'WebSocket connection failed (ws://127.0.0.1:9222)')
	} finally {
		globalThis.WebSocket = originalWs
	}
})

function encodeWsText (str) {
	const buf = Buffer.from(str)
	if (buf.length < 126) return Buffer.concat([Buffer.from([0x81, buf.length]), buf])
	const hdr = Buffer.alloc(4)
	hdr[0] = 0x81
	hdr[1] = 126
	hdr.writeUInt16BE(buf.length, 2)
	return Buffer.concat([hdr, buf])
}

async function createMockCdpServer (handler) {
	const sockets = []
	const state = { connections: 0 }
	const server = http.createServer()
	server.on('upgrade', (req, socket) => {
		state.connections++
		sockets.push(socket)
		const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
		socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
		let buf = Buffer.alloc(0)
		socket.on('data', chunk => {
			buf = Buffer.concat([buf, chunk])
			while (buf.length >= 2) {
				const opcode = buf[0] & 0x0f
				const lenByte = buf[1] & 0x7f
				let off = 2
				let len = lenByte
				if (lenByte === 126) {
					if (buf.length < 4) return
					len = buf.readUInt16BE(2)
					off = 4
				}
				if (buf.length < off + 4 + len) return
				const mask = buf.subarray(off, off + 4)
				const data = Buffer.from(buf.subarray(off + 4, off + 4 + len))
				for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3]
				buf = buf.subarray(off + 4 + len)
				if (opcode === 8) return socket.end()
				const msg = JSON.parse(data.toString('utf8'))
				Promise.resolve().then(async () => {
					try {
						const res = await handler(msg, socket)
						if (res !== undefined && !socket.destroyed) {
							socket.write(encodeWsText(JSON.stringify({ id: msg.id, result: res })))
						}
					} catch (err) {
						if (!socket.destroyed) {
							socket.write(encodeWsText(JSON.stringify({ id: msg.id, error: { message: err.message, code: -32000 } })))
						}
					}
				})
			}
		})
	})
	await new Promise(r => server.listen(0, '127.0.0.1', r))
	return {
		port: server.address().port,
		get connections () {
			return state.connections
		},
		sendEvent (method, params, sessionId) {
			const socket = sockets.at(-1)
			const msg = { method, params: params || {} }
			if (sessionId) msg.sessionId = sessionId
			socket.write(encodeWsText(JSON.stringify(msg)))
		},
		closeLast () {
			sockets.at(-1)?.destroy()
		},
		async close () {
			for (const s of sockets) s.destroy()
			await new Promise(r => server.close(r))
		}
	}
}

function spawnMcp (args = [], env = {}) {
	const child = spawn('node', ['mcp.js', ...args], {
		env: { ...process.env, ...env },
		stdio: ['pipe', 'pipe', 'pipe']
	})
	let nextId = 0
	const pending = new Map()
	readline.createInterface({ input: child.stdout }).on('line', line => {
		const msg = JSON.parse(line)
		const resolve = pending.get(msg.id)
		if (resolve) {
			pending.delete(msg.id)
			resolve(msg)
		}
	})
	return {
		request (method, params) {
			const id = ++nextId
			return new Promise(resolve => {
				pending.set(id, resolve)
				child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
			})
		},
		async close () {
			child.stdin.end()
			if (child.exitCode === null) {
				await new Promise(r => child.once('exit', r))
			}
		}
	}
}

test('mcp rejects invalid --timeout and CHROME_TIMEOUT values', t => {
	const cases = [
		[['--timeout', '30s'], {}],
		[['--timeout', '-1'], {}],
		[['--timeout', '1.5'], {}],
		[['--timeout', ''], { CHROME_TIMEOUT: '5000' }],
		[[], { CHROME_TIMEOUT: 'abc' }]
	]
	for (const [args, env] of cases) {
		const res = spawnSync('node', ['mcp.js', ...args], {
			env: { ...process.env, ...env },
			input: '',
			encoding: 'utf8'
		})
		t.assert.notEqual(res.status, 0)
		t.assert.match(res.stderr, /must be a non-negative integer/)
	}
})

test('mcp validates tool arguments and exposes expected schemas', async t => {
	const mcp = spawnMcp(['--port', '1'])
	t.after(() => mcp.close())
	const list = await mcp.request('tools/list')
	t.assert.equal(list.jsonrpc, '2.0')
	t.assert.deepEqual(
		list.result.tools.filter(tool => tool.inputSchema.properties.timeout).map(tool => tool.name),
		['eval', 'call']
	)
	const cases = [
		[{ name: 'bogus' }, 'Error: Unknown tool: bogus'],
		[{ name: 'list_tabs', arguments: null }, 'Error: Arguments for list_tabs must be an object'],
		[{ name: 'eval', arguments: 'foo' }, 'Error: Arguments for eval must be an object'],
		[{ name: 'eval', arguments: [] }, 'Error: Arguments for eval must be an object'],
		[{ name: 'list_tabs', arguments: 123 }, 'Error: Arguments for list_tabs must be an object'],
		[{ name: 'eval', arguments: {} }, 'Error: Missing required argument for eval: expression'],
		[{ name: 'call', arguments: {} }, 'Error: Missing required argument for call: method'],
		[{ name: 'eval', arguments: { targetId: 'x' } }, 'Error: Unknown argument for eval: targetId. Valid arguments: expression, wait, sessionId, timeout']
	]
	for (const [params, expected] of cases) {
		const res = await mcp.request('tools/call', params)
		t.assert.equal(res.jsonrpc, '2.0')
		t.assert.equal(res.result.isError, true)
		t.assert.equal(res.result.content[0].text, expected)
	}
})

test('mcp dedupes connects, drops helpers, honors per-call timeout, and clears stale session', async t => {
	const expressions = []
	const server = await createMockCdpServer((msg, socket) => {
		if (msg.method === 'Target.getTargets') {
			return { targetInfos: [{ targetId: 'tab-1', title: 'Test', url: 'https://example.com', embedderData: { tabActive: true } }] }
		}
		if (msg.method === 'Target.attachToTarget') {
			return { sessionId: msg.params.targetId === 'tab-1' ? 'tab-session-1' : 'page-session-1' }
		}
		if (msg.method === 'Target.setAutoAttach') {
			setTimeout(() => {
				if (!socket.destroyed) {
					socket.write(encodeWsText(JSON.stringify({
						method: 'Target.attachedToTarget',
						sessionId: 'tab-session-1',
						params: { targetInfo: { targetId: 'page-1', type: 'page' } }
					})))
				}
			}, 5)
			return {}
		}
		if (msg.method === 'Target.detachFromTarget') return {}
		if (msg.method === 'Runtime.evaluate') {
			expressions.push(msg.params.expression)
			if (msg.params.expression === 'slow') return undefined
			return { result: { type: 'string', value: 'ok' } }
		}
		if (msg.method === 'Page.reload') return undefined
	})
	const mcp = spawnMcp(['--port', String(server.port), '--timeout', '0'])
	t.after(async () => {
		await mcp.close()
		await server.close()
	})
	const [r1, r2] = await Promise.all([
		mcp.request('tools/call', { name: 'list_tabs' }),
		mcp.request('tools/call', { name: 'list_tabs' })
	])
	t.assert.equal(server.connections, 1)
	t.assert.equal(r1.result.isError, undefined)
	t.assert.equal(r2.result.isError, undefined)
	const attach1 = await mcp.request('tools/call', { name: 'attach_tab', arguments: { targetId: 'tab-1' } })
	t.assert.deepEqual(JSON.parse(attach1.result.content[0].text), { sessionId: 'page-session-1' })
	const evalOk = await mcp.request('tools/call', { name: 'eval', arguments: { expression: '$("a")' } })
	t.assert.equal(evalOk.result.content[0].text, 'ok')
	t.assert.equal(expressions[0], '$("a")')
	const evalTimeout = await mcp.request('tools/call', { name: 'eval', arguments: { expression: 'slow', timeout: 25 } })
	t.assert.equal(evalTimeout.result.isError, true)
	t.assert.match(evalTimeout.result.content[0].text, /timed out/)
	const callTimeout = await mcp.request('tools/call', { name: 'call', arguments: { method: 'Page.reload', timeout: 25 } })
	t.assert.equal(callTimeout.result.isError, true)
	t.assert.match(callTimeout.result.content[0].text, /timed out/)
	server.sendEvent('Target.detachedFromTarget', { sessionId: 'page-session-1' })
	await new Promise(r => setTimeout(r, 20))
	const afterDetach = await mcp.request('tools/call', { name: 'eval', arguments: { expression: '1' } })
	t.assert.equal(afterDetach.result.isError, true)
	t.assert.match(afterDetach.result.content[0].text, /No tab session available/)
	await mcp.request('tools/call', { name: 'attach_tab', arguments: { targetId: 'tab-1' } })
	server.closeLast()
	await new Promise(r => setTimeout(r, 20))
	const afterReconnect = await mcp.request('tools/call', { name: 'eval', arguments: { expression: '1' } })
	t.assert.equal(server.connections, 2)
	t.assert.equal(afterReconnect.result.isError, true)
	t.assert.match(afterReconnect.result.content[0].text, /No tab session available/)
})
