import RpcEngine from 'rpc-engine'
import devtoolsActivePort from 'devtools-active-port'

class Chrome extends RpcEngine {
	constructor (opts = {}) {
		super(opts)
		this.host = opts.host || '127.0.0.1'
		this.port = opts.port || null
		this.path = opts.path || ''
		this.browser = opts.browser || null
		this.userDataDir = opts.userDataDir || null
		this.timeout = opts.timeout === undefined ? 30000 : opts.timeout
		if (!Number.isInteger(this.timeout) || this.timeout < 0) {
			throw new TypeError('timeout must be a non-negative integer')
		}
		this.serialize = JSON.stringify
		this.deserialize = JSON.parse
		this.ws = null
		this.sessions = new Map()
		this.addEventListener('Target.detachedFromTarget', evt => {
			const sessionId = evt.data?.sessionId
			if (!sessionId) return
			for (const [tid, sid] of this.sessions.entries()) {
				if (sid === sessionId) {
					this.sessions.delete(tid)
					break
				}
			}
		})
	}

	get connected () {
		return this.ws?.readyState === WebSocket.OPEN
	}

	async connect () {
		if (this.connected) return
		if (this.ws) {
			const ws = this.ws
			this.ws = null
			ws.close()
		}
		if (!this.port) {
			const info = devtoolsActivePort({ browser: this.browser, userDataDir: this.userDataDir })
			if (info) {
				this.port = info.port
				this.path = info.path
			} else {
				this.port = 9222
			}
		}
		if (this.path && !this.path.startsWith('/')) {
			this.path = `/${this.path}`
		}
		const url = `ws://${this.host}:${this.port}${this.path}`
		return new Promise((resolve, reject) => {
			const ws = this.ws = new WebSocket(url)
			this.send = ws.send.bind(ws)
			ws.onopen = resolve
			ws.onerror = evt => reject(evt?.error?.message ? evt.error : new Error(`WebSocket connection failed (${url})`))
			ws.onmessage = evt => this.receive(evt.data)
			ws.onclose = () => {
				if (ws !== this.ws) return
				this.sessions.clear()
				this.close(new Error('Browser connection closed'))
				this.ws = null
			}
		})
	}

	disconnect () {
		if (this.ws) {
			const ws = this.ws
			this.ws = null
			ws.close()
			this.sessions.clear()
			this.close(new Error('Browser disconnected'))
		}
	}

	async listTabs (opts = {}) {
		const tabs = (await this.call('Target.getTargets', { filter: [{ type: 'tab' }] })).targetInfos
		if (opts.query) {
			const q = opts.query.toLowerCase()
			return tabs.filter(t => t.title?.toLowerCase().includes(q) || t.url?.toLowerCase().includes(q))
		}
		if (opts.all) return tabs
		return tabs.filter(t => t.embedderData?.tabActive)
	}

	attachTab (targetId, opts = {}) {
		if (this.sessions.has(targetId)) return Promise.resolve(this.sessions.get(targetId))
		const timeout = opts.timeout === undefined ? this.timeout : opts.timeout
		if (!Number.isInteger(timeout) || timeout < 0) {
			return Promise.reject(new TypeError('timeout must be a non-negative integer'))
		}
		const signal = opts.signal
		if (signal !== undefined && (typeof signal?.addEventListener !== 'function' || typeof signal?.removeEventListener !== 'function')) {
			return Promise.reject(new TypeError('signal must be an AbortSignal'))
		}
		if (signal?.aborted) return Promise.reject(signal.reason)
		return new Promise(async (resolve, reject) => {
			let tabSessionId
			let settled = false
			let aborted = false
			let attachingPage = false
			const controller = new AbortController()
			const callOpts = { timeout: 0, signal: controller.signal }
			const detachTab = () => {
				this.removeEventListener('Target.attachedToTarget', onattached)
				if (tabSessionId) {
					const sid = tabSessionId
					tabSessionId = undefined
					this.call('Target.detachFromTarget', { sessionId: sid }).catch(() => {})
				}
			}
			const teardown = () => {
				clearTimeout(timer)
				signal?.removeEventListener('abort', onAbort)
				detachTab()
			}
			const fail = err => {
				if (settled) return
				settled = true
				aborted = true
				controller.abort(err)
				teardown()
				reject(err)
			}
			const succeed = sessionId => {
				if (settled) return
				settled = true
				teardown()
				this.sessions.set(targetId, sessionId)
				resolve(sessionId)
			}
			const onAbort = () => fail(signal.reason)
			const timer = timeout ? setTimeout(() => fail(new Error('Timed out')), timeout) : null
			timer?.unref?.()
			signal?.addEventListener('abort', onAbort, { once: true })
			const onattached = async evt => {
				const { targetInfo, sessionId, _sessionId } = evt.data
				if (targetInfo.type !== 'page' || targetInfo.subtype) return
				const pageTargetId = targetInfo.targetId
				if (pageTargetId === targetId) return succeed(sessionId)
				if (!tabSessionId || _sessionId !== tabSessionId) return
				attachingPage = true
				detachTab()
				try {
					const res = await this.call('Target.attachToTarget', { targetId: pageTargetId, flatten: true }, callOpts)
					if (aborted) {
						this.call('Target.detachFromTarget', { sessionId: res.sessionId }).catch(() => {})
						return
					}
					succeed(res.sessionId)
				} catch (err) {
					fail(err)
				}
			}
			try {
				this.addEventListener('Target.attachedToTarget', onattached)
				const res = await this.call('Target.attachToTarget', { targetId, flatten: true }, callOpts)
				if (aborted) {
					this.call('Target.detachFromTarget', { sessionId: res.sessionId }).catch(() => {})
					return
				}
				if (settled) return
				tabSessionId = res.sessionId
				await this.call('Target.setAutoAttach', {
					autoAttach: true,
					waitForDebuggerOnStart: false,
					filter: [{ type: 'page' }],
					flatten: true
				}, { sessionId: tabSessionId, timeout: 0, signal: controller.signal })
			} catch (err) {
				if (!attachingPage) fail(err)
			}
		})
	}

	_send (message, opts) {
		if (opts?.sessionId) {
			message.sessionId = opts.sessionId
		}
		return super._send(message, opts)
	}

	async _handleRequest (name, message, send) {
		if (message.sessionId) {
			message = { ...message, params: { ...message.params, _sessionId: message.sessionId } }
		}
		return super._handleRequest(name, message, send)
	}
}

export default Chrome
