export type Rect = { x: number; y: number; width: number; height: number }

export type SourceNode = {
  type: string
  label?: string | null
  name?: string | null
  value?: string | null
  rect: Rect
  isEnabled?: boolean | string
  isVisible?: boolean | string
  children?: SourceNode[]
}

export type ActiveApp = { bundleId: string; name?: string; pid?: number }

const NOT_AUTHORIZED = 'Not authorized for performing UI testing actions'
export const UNAUTHORIZED_HINT =
  'the phone revoked UI automation: unlock it, check Settings > Developer > Enable UI Automation, then restart the runner'

/** A touch or app command, with when it was sent to WDA and when WDA confirmed it (unix ms). */
export type GestureEvent = { action: string; input: Record<string, unknown>; sent: number; acked: number }
export const gestureListeners: Array<(e: GestureEvent) => void> = []

export class WdaClient {
  readonly base: string
  #session: string | undefined

  constructor(base: string) {
    this.base = base
  }

  async #call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await fetch(this.base + path, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      })
    } catch (err) {
      throw new Error(`WebDriverAgent is not reachable on ${this.base} (run \`device-mcp start\`): ${(err as Error).message}`)
    }
    const json = (await res.json().catch(() => ({}))) as { value?: unknown; sessionId?: string }
    const value = json.value as { error?: string; message?: string } | undefined
    if (!res.ok || (value && typeof value === 'object' && 'error' in value && value.error)) {
      const message = String(value?.message ?? value?.error ?? res.status)
      const hint = message.includes(NOT_AUTHORIZED) ? ` (${UNAUTHORIZED_HINT})` : ''
      const err = new Error(`${method} ${path}: ${message}${hint}`) as Error & { wda?: string }
      err.wda = value?.error
      throw err
    }
    return json as T
  }

  async ready(): Promise<boolean> {
    try {
      const res = await fetch(`${this.base}/status`, { signal: AbortSignal.timeout(2000) })
      return res.ok
    } catch {
      return false
    }
  }

  /** False when the runner answers but iOS refuses UI automation (it then reports no foreground app, pid 0). */
  async authorized(): Promise<boolean> {
    const app = await this.activeApp().catch(() => undefined)
    return !!app && app.pid !== 0
  }

  async #sessionId(): Promise<string> {
    if (this.#session) return this.#session
    const res = await this.#call<{ sessionId?: string; value: { sessionId?: string } }>('POST', '/session', {
      capabilities: { alwaysMatch: {} },
    })
    const id = res.sessionId ?? res.value.sessionId
    if (!id) throw new Error('WebDriverAgent returned no session id')
    this.#session = id
    return id
  }

  async #inSession<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    try {
      return await this.#call<T>(method, `/session/${await this.#sessionId()}${path}`, body)
    } catch (err) {
      if ((err as { wda?: string }).wda !== 'invalid session id') throw err
      this.#session = undefined
      return this.#call<T>(method, `/session/${await this.#sessionId()}${path}`, body)
    }
  }

  async #gesture(action: string, input: Record<string, unknown>, path: string, body: unknown): Promise<unknown> {
    await this.#sessionId() // a first session request shouldn't count as touch latency
    const sent = Date.now()
    const res = await this.#inSession('POST', path, body)
    const acked = Date.now()
    for (const listener of gestureListeners) listener({ action, input, sent, acked })
    return res
  }

  async screenshotPng(): Promise<Buffer> {
    const res = await this.#call<{ value: string }>('GET', '/screenshot')
    return Buffer.from(res.value, 'base64')
  }

  async source(): Promise<SourceNode> {
    const res = await this.#call<{ value: SourceNode }>('GET', '/source?format=json')
    return res.value
  }

  async screen(): Promise<{ width: number; height: number; scale: number }> {
    const res = await this.#call<{ value: { screenSize: { width: number; height: number }; scale: number } }>('GET', '/wda/screen')
    return { ...res.value.screenSize, scale: res.value.scale }
  }

  async activeApp(): Promise<ActiveApp> {
    const res = await this.#call<{ value: ActiveApp }>('GET', '/wda/activeAppInfo')
    return res.value
  }

  /** note: what was tapped, kept with the gesture event (e.g. the element TapText matched) */
  tap(x: number, y: number, note?: string) {
    return this.#gesture('tap', { x, y, ...(note ? { element: note } : {}) }, '/wda/tap', { x, y })
  }

  doubleTap(x: number, y: number) {
    return this.#gesture('doubleTap', { x, y }, '/wda/doubleTap', { x, y })
  }

  longPress(x: number, y: number, duration: number) {
    return this.#gesture('longPress', { x, y, duration }, '/wda/touchAndHold', { x, y, duration })
  }

  drag(fromX: number, fromY: number, toX: number, toY: number, duration: number) {
    const body = { fromX, fromY, toX, toY, duration }
    return this.#gesture('swipe', body, '/wda/dragfromtoforduration', body)
  }

  type(text: string) {
    return this.#gesture('type', { length: text.length }, '/wda/keys', { value: [...text] })
  }

  pressButton(name: 'home' | 'volumeUp' | 'volumeDown') {
    return this.#gesture('pressButton', { name }, '/wda/pressButton', { name })
  }

  launch(bundleId: string) {
    return this.#gesture('launch', { bundleId }, '/wda/apps/launch', { bundleId })
  }

  activate(bundleId: string) {
    return this.#gesture('activate', { bundleId }, '/wda/apps/activate', { bundleId })
  }

  terminate(bundleId: string) {
    return this.#gesture('terminate', { bundleId }, '/wda/apps/terminate', { bundleId })
  }
}
