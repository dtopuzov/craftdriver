import { HttpClient } from './http.js';
import type {
  Capabilities,
  SessionResponse,
  WebDriverEndpoint,
  CommandResponse,
  ClassicCookie,
  ClassicCookieInput,
} from './types.js';
import { By } from './by.js';
import { WebElement, W3C_ELEMENT_KEY, LEGACY_ELEMENT_KEY } from './webelement.js';
import { ClassicShadowRoot, W3C_SHADOW_ROOT_KEY } from './shadowRoot.js';
import { WebDriverWait, type Condition, type WaitOptions } from './wait.js';
import { CraftdriverError, ErrorCode } from './errors.js';
import { SESSION_CREATE_TIMEOUT_MS } from './timing.js';

function isMoveTargetOutOfBounds(err: unknown): boolean {
  if (!CraftdriverError.is(err, ErrorCode.DRIVER_ERROR)) return false;
  return err.detail?.webDriverError === 'move target out of bounds';
}

export class Driver {
  /** BiDi WebSocket URL if available */
  public __wsUrl?: string;
  private bidiShadowQueriesSupported = true;
  /** safaridriver drops early keystrokes unless the field is focused first. */
  private focusBeforeSendKeys = false;

  constructor(
    private endpoint: WebDriverEndpoint,
    private sessionId: string
  ) { }

  /**
   * True for sessions created against a remote WebDriver endpoint.
   * `poolKey` is only ever stamped by `parseRemoteEndpoint()` (`remote.ts`),
   * never by a local `DriverService` endpoint, so its presence is a reliable
   * signal — used by callers with no direct `Browser` reference (e.g.
   * `ElementHandle`) that still need a remote/local branch.
   */
  isRemote(): boolean {
    return this.endpoint.poolKey !== undefined;
  }

  /** Session-wide capability cache for the optional BiDi shadow adapter. */
  canUseBiDiShadowQueries(): boolean {
    return this.bidiShadowQueriesSupported;
  }

  /** Disable BiDi shadow lookup after a conclusive protocol/interoperability failure. */
  disableBiDiShadowQueries(): boolean {
    if (!this.bidiShadowQueriesSupported) return false;
    this.bidiShadowQueriesSupported = false;
    return true;
  }

  /** Build a Classic element wrapper from a W3C/BiDi shared node id. */
  webElementFromId(elementId: string): WebElement {
    return new WebElement(this.endpoint, this.sessionId, elementId, {
      focusBeforeSendKeys: this.focusBeforeSendKeys,
    });
  }

  /** Build an internal Classic shadow-root wrapper from its W3C id. */
  shadowRootFromId(shadowRootId: string): ClassicShadowRoot {
    return new ClassicShadowRoot(this, shadowRootId);
  }

  /**
   * Recursively deserialize W3C element and shadow-root references.
   * Execute Script can return either reference at any depth.
   */
  deserializeWireValue<T = unknown>(value: unknown): T {
    if (Array.isArray(value)) {
      return value.map((item) => this.deserializeWireValue(item)) as T;
    }
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      const elementId = record[W3C_ELEMENT_KEY] ?? record[LEGACY_ELEMENT_KEY];
      if (typeof elementId === 'string') return this.webElementFromId(elementId) as T;
      const shadowRootId = record[W3C_SHADOW_ROOT_KEY];
      if (typeof shadowRootId === 'string') return this.shadowRootFromId(shadowRootId) as T;
      return Object.fromEntries(
        Object.entries(record).map(([key, item]) => [key, this.deserializeWireValue(item)])
      ) as T;
    }
    return value as T;
  }

  static async create(
    endpoint: WebDriverEndpoint,
    caps: Capabilities,
    options?: { timeoutMs?: number }
  ): Promise<Driver> {
    const client = new HttpClient(endpoint);
    let res: CommandResponse<SessionResponse>;
    try {
      res = await client.send<SessionResponse>({
        method: 'POST',
        path: '/session',
        body: { capabilities: { alwaysMatch: caps } },
        timeoutMs: options?.timeoutMs ?? SESSION_CREATE_TIMEOUT_MS,
      });
    } catch (err) {
      client.close();
      throw err;
    }
    const value =
      (res as CommandResponse<SessionResponse>)?.value ?? (res as unknown as SessionResponse);
    const sessionId = (value as SessionResponse)?.sessionId || (res as any)?.sessionId;
    if (!sessionId) {
      const v: any = value as any;
      const err = v?.error;
      const msg = v?.message || v?.data || JSON.stringify(res);
      client.close();
      throw new Error(`Failed to create session${err ? ` [${err}]` : ''}: ${msg}`);
    }

    const driver = new Driver(endpoint, sessionId);

    // Capture BiDi WebSocket URL from capabilities if available
    const capabilities = (value as any)?.capabilities || (res as any)?.capabilities;
    if (capabilities?.webSocketUrl) {
      driver.__wsUrl = capabilities.webSocketUrl;
    }
    // Keyed on the browser the remote end reports (safaridriver answers
    // "Safari"), so a remote Safari session on a grid is covered too.
    if (String(capabilities?.browserName ?? '').toLowerCase() === 'safari') {
      driver.focusBeforeSendKeys = true;
    }

    return driver;
  }

  async navigateTo(url: string): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({ method: 'POST', path: `/session/${this.sessionId}/url`, body: { url } });
  }

  /** W3C `POST /session/{id}/back` — navigate the current top-level browsing context back one step. */
  async back(): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({ method: 'POST', path: `/session/${this.sessionId}/back`, body: {} });
  }

  /** W3C `POST /session/{id}/forward` — navigate forward one step in the joint session history. */
  async forward(): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({ method: 'POST', path: `/session/${this.sessionId}/forward`, body: {} });
  }

  /** W3C `POST /session/{id}/refresh` — reload the current top-level browsing context. */
  async refresh(): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({ method: 'POST', path: `/session/${this.sessionId}/refresh`, body: {} });
  }

  async quit(): Promise<void> {
    const client = new HttpClient(this.endpoint);
    try {
      await client.send({ method: 'DELETE', path: `/session/${this.sessionId}` });
    } finally {
      // Destroy the keep-alive agent for this endpoint so pooled sockets
      // don't keep the Node process alive after the session ends.
      client.close();
    }
  }

  /**
   * Upload a base64-encoded zip through Selenium's `se/file` extension (Grid
   * nodes and BrowserStack both accept it) and return the file's path on the
   * remote node — pass that to a subsequent `sendKeys()` on the file input.
   */
  async uploadFile(base64Zip: string): Promise<string> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<string>({
      method: 'POST',
      path: `/session/${this.sessionId}/se/file`,
      body: { file: base64Zip },
    });
    const value = (res as CommandResponse<string>)?.value ?? (res as unknown as string);
    return String(value ?? '');
  }

  async getCurrentUrl(): Promise<string> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<string>({
      method: 'GET',
      path: `/session/${this.sessionId}/url`,
    });
    const v = (res as CommandResponse<string>)?.value ?? (res as unknown as string);
    return String(v ?? '');
  }

  async getTitle(): Promise<string> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<string>({
      method: 'GET',
      path: `/session/${this.sessionId}/title`,
    });
    const v = (res as CommandResponse<string>)?.value ?? (res as unknown as string);
    return String(v ?? '');
  }

  async findElement(locator: By): Promise<WebElement> {
    if (locator.descriptor?.kind === 'ref') {
      const elements = await this.findElements(locator);
      if (elements[0]) return elements[0];
      throw new CraftdriverError(
        ErrorCode.NO_MATCH,
        `Snapshot ref ${locator.descriptor.value} does not identify a live element`,
        { detail: { ref: locator.descriptor.value } }
      );
    }
    const client = new HttpClient(this.endpoint);
    const res = await client.send<Record<string, string>>({
      method: 'POST',
      path: `/session/${this.sessionId}/element`,
      body: { using: locator.using, value: locator.value },
    });
    const value =
      (res as CommandResponse<Record<string, string>>)?.value ??
      (res as unknown as Record<string, string>);
    const elId = (value as any)?.[W3C_ELEMENT_KEY] || (value as any)?.[LEGACY_ELEMENT_KEY];
    if (!elId) throw new Error(`findElement failed: ${JSON.stringify(res)}`);
    return this.webElementFromId(elId);
  }

  async findElements(locator: By): Promise<WebElement[]> {
    if (locator.descriptor?.kind === 'ref') {
      const element = await this.executeScript<WebElement | null>(
        `
const reg = window.__craftdriverRefs;
const el = reg && reg.map ? reg.map.get(arguments[0]) : null;
return el && el.isConnected && el.ownerDocument === document ? el : null;
`,
        [locator.descriptor.value]
      );
      return element instanceof WebElement ? [element] : [];
    }
    const client = new HttpClient(this.endpoint);
    const res = await client.send<Array<Record<string, string>> | Record<string, string>>({
      method: 'POST',
      path: `/session/${this.sessionId}/elements`,
      body: { using: locator.using, value: locator.value },
    });
    const arr = ((res as CommandResponse<Array<Record<string, string>>>)?.value ??
      (res as unknown as Array<Record<string, string>>)) as Array<Record<string, string>>;
    return (arr || [])
      .map((v) => {
        const elId = (v as any)?.[W3C_ELEMENT_KEY] || (v as any)?.[LEGACY_ELEMENT_KEY];
        if (!elId) return undefined;
        return this.webElementFromId(elId);
      })
      .filter(Boolean) as WebElement[];
  }

  async executeScript<T = unknown>(script: string, args: unknown[] = []): Promise<T> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<T>({
      method: 'POST',
      path: `/session/${this.sessionId}/execute/sync`,
      body: { script, args },
    });
    // `null` is a meaningful script result (notably for `host.shadowRoot` on
    // missing or closed roots). Nullish coalescing would replace it with the
    // whole `{ value: null }` response and make callers think an object was
    // returned, so unwrap by field presence instead.
    const value = res && typeof res === 'object' && 'value' in res
      ? (res as CommandResponse<T>).value
      : (res as unknown as T);
    return this.deserializeWireValue<T>(value);
  }

  /**
   * Execute an asynchronous script. The script receives a callback as its
   * last argument and must invoke it with the result (or with no argument
   * for `undefined`). Resolves with the value passed to the callback.
   */
  async executeAsyncScript<T = unknown>(script: string, args: unknown[] = []): Promise<T> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<T>({
      method: 'POST',
      path: `/session/${this.sessionId}/execute/async`,
      body: { script, args },
    });
    const value = res && typeof res === 'object' && 'value' in res
      ? (res as CommandResponse<T>).value
      : (res as unknown as T);
    return this.deserializeWireValue<T>(value);
  }

  /** W3C Get Element Shadow Root command. Open-only policy is enforced by the query layer. */
  async getElementShadowRoot(element: WebElement): Promise<ClassicShadowRoot> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<Record<string, string>>({
      method: 'GET',
      path: `/session/${this.sessionId}/element/${element.getId()}/shadow`,
    });
    const value =
      (res as CommandResponse<Record<string, string>>)?.value ??
      (res as unknown as Record<string, string>);
    const id = value?.[W3C_SHADOW_ROOT_KEY];
    if (!id) throw new Error(`getElementShadowRoot failed: ${JSON.stringify(res)}`);
    return this.shadowRootFromId(id);
  }

  async findElementFromShadowRoot(shadowRootId: string, locator: By): Promise<WebElement> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<Record<string, string>>({
      method: 'POST',
      path: `/session/${this.sessionId}/shadow/${shadowRootId}/element`,
      body: { using: locator.using, value: locator.value },
    });
    const value =
      (res as CommandResponse<Record<string, string>>)?.value ??
      (res as unknown as Record<string, string>);
    const id = value?.[W3C_ELEMENT_KEY] ?? value?.[LEGACY_ELEMENT_KEY];
    if (!id) throw new Error(`findElementFromShadowRoot failed: ${JSON.stringify(res)}`);
    return this.webElementFromId(id);
  }

  async findElementsFromShadowRoot(shadowRootId: string, locator: By): Promise<WebElement[]> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<Array<Record<string, string>>>({
      method: 'POST',
      path: `/session/${this.sessionId}/shadow/${shadowRootId}/elements`,
      body: { using: locator.using, value: locator.value },
    });
    const value =
      (res as CommandResponse<Array<Record<string, string>>>)?.value ??
      (res as unknown as Array<Record<string, string>>);
    return (value ?? [])
      .map((item) => item?.[W3C_ELEMENT_KEY] ?? item?.[LEGACY_ELEMENT_KEY])
      .filter((id): id is string => typeof id === 'string')
      .map((id) => this.webElementFromId(id));
  }

  /** Configure the script (and async-script) timeout in milliseconds. */
  async setScriptTimeout(ms: number): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/timeouts`,
      body: { script: ms },
    });
  }

  wait<T>(condition: Condition<T>, options?: WaitOptions & { message?: string }): Promise<T>;
  wait<T>(
    condition: Condition<T>,
    timeoutMs?: number,
    intervalMs?: number,
    message?: string
  ): Promise<T>;
  wait<T>(condition: Condition<T>, a?: any, b?: any, c?: any): Promise<T> {
    // Overload: prefer options object, but accept legacy positional args
    if (typeof a === 'object') {
      const { timeout, interval, timeoutMsg, message } = a as WaitOptions & { message?: string };
      return new WebDriverWait(this, { timeout, interval, timeoutMsg }).until(condition, message);
    }
    return new WebDriverWait(this, a as number | undefined, b as number | undefined).until(
      condition,
      c as string | undefined
    );
  }

  // New helpers for simplified API
  // Note: string-based keyPress removed; use Key via keyboard controller.

  async keyPressCode(code: string, repeat: number = 1): Promise<void> {
    const client = new HttpClient(this.endpoint);
    for (let i = 0; i < repeat; i++) {
      await client.send({
        method: 'POST',
        path: `/session/${this.sessionId}/actions`,
        body: {
          actions: [
            {
              type: 'key',
              id: 'keyboard',
              actions: [
                { type: 'keyDown', value: code },
                { type: 'keyUp', value: code },
              ],
            },
          ],
        },
      });
    }
  }

  async keyDownCode(code: string): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: {
        actions: [{ type: 'key', id: 'keyboard', actions: [{ type: 'keyDown', value: code }] }],
      },
    });
  }

  async keyUpCode(code: string): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: {
        actions: [{ type: 'key', id: 'keyboard', actions: [{ type: 'keyUp', value: code }] }],
      },
    });
  }

  async typeText(text: string): Promise<void> {
    const client = new HttpClient(this.endpoint);
    const actions = Array.from(text).flatMap((ch) => [
      { type: 'keyDown', value: ch },
      { type: 'keyUp', value: ch },
    ]);
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: { actions: [{ type: 'key', id: 'keyboard', actions }] },
    });
  }

  // Pointer/mouse helpers
  async pointerMoveTo(
    originElement?: WebElement,
    x?: number,
    y?: number,
    duration: number = 0
  ): Promise<void> {
    const client = new HttpClient(this.endpoint);
    const pointerMove: Record<string, unknown> = { type: 'pointerMove', duration };
    if (originElement) {
      pointerMove.origin = originElement.toJSON();
      // Always include x/y; default to 0,0 which for element origin is the element's center
      pointerMove.x = typeof x === 'number' ? x : 0;
      pointerMove.y = typeof y === 'number' ? y : 0;
    } else {
      pointerMove.origin = 'viewport';
      pointerMove.x = x ?? 0;
      pointerMove.y = y ?? 0;
    }
    const sendMove = () => client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: {
        actions: [
          {
            type: 'pointer',
            id: 'mouse',
            parameters: { pointerType: 'mouse' },
            actions: [pointerMove],
          },
        ],
      },
    });

    try {
      await sendMove();
    } catch (err) {
      if (!originElement || !isMoveTargetOutOfBounds(err)) throw err;
      // Chromedriver scrolls element-origin moves; geckodriver may require it explicitly.
      await this.executeScript(
        `arguments[0].scrollIntoView({ block: 'center', inline: 'center' });`,
        [originElement]
      );
      await sendMove();
    }
  }

  async mouseDown(button: number = 0): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: {
        actions: [
          {
            type: 'pointer',
            id: 'mouse',
            parameters: { pointerType: 'mouse' },
            actions: [{ type: 'pointerDown', button }],
          },
        ],
      },
    });
  }

  async mouseUp(button: number = 0): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: {
        actions: [
          {
            type: 'pointer',
            id: 'mouse',
            parameters: { pointerType: 'mouse' },
            actions: [{ type: 'pointerUp', button }],
          },
        ],
      },
    });
  }

  async pointerClick(
    originElement?: WebElement,
    x?: number,
    y?: number,
    button: number = 0,
    count: number = 1,
    moveDuration: number = 50
  ): Promise<void> {
    const client = new HttpClient(this.endpoint);
    const pointerMove: Record<string, unknown> = { type: 'pointerMove', duration: moveDuration };
    if (originElement) {
      pointerMove.origin = originElement.toJSON();
      pointerMove.x = typeof x === 'number' ? x : 0;
      pointerMove.y = typeof y === 'number' ? y : 0;
    } else {
      pointerMove.origin = 'viewport';
      pointerMove.x = x ?? 0;
      pointerMove.y = y ?? 0;
    }
    const singleClick = [
      pointerMove,
      { type: 'pointerDown', button },
      { type: 'pointerUp', button },
    ];
    const actions = Array.from({ length: Math.max(1, count) }, () => singleClick).flat();
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: {
        actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions }],
      },
    });
  }

  async wheelScroll(
    deltaX: number,
    deltaY: number,
    x: number = 0,
    y: number = 0,
    duration: number = 0
  ): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: {
        actions: [
          {
            type: 'wheel',
            id: 'wheel',
            actions: [{ type: 'scroll', x, y, deltaX, deltaY, duration }],
          },
        ],
      },
    });
  }

  async performTouchSwipe(
    from: [number, number],
    to: [number, number],
    durationMs = 300
  ): Promise<void> {
    const client = new HttpClient(this.endpoint);
    const [x1, y1] = from;
    const [x2, y2] = to;
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: {
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', x: x1, y: y1, duration: 0 },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerMove', x: x2, y: y2, duration: durationMs },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      },
    });
  }

  async performTouchPinch(
    center: [number, number],
    scale = 0.5,
    distance = 100,
    durationMs = 250
  ): Promise<void> {
    const client = new HttpClient(this.endpoint);
    const [cx, cy] = center;
    const dx = distance / 2;
    const dy = 0;
    const start1 = [cx - dx, cy - dy] as const;
    const start2 = [cx + dx, cy + dy] as const;
    const end1 = [cx - dx * scale, cy - dy * scale] as const;
    const end2 = [cx + dx * scale, cy + dy * scale] as const;
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: {
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', x: start1[0], y: start1[1], duration: 0 },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerMove', x: end1[0], y: end1[1], duration: durationMs },
              { type: 'pointerUp', button: 0 },
            ],
          },
          {
            type: 'pointer',
            id: 'finger2',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', x: start2[0], y: start2[1], duration: 0 },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerMove', x: end2[0], y: end2[1], duration: durationMs },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      },
    });
  }

  async screenshotBase64(): Promise<string> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<any>({
      method: 'GET',
      path: `/session/${this.sessionId}/screenshot`,
    });
    return String((res as any)?.value ?? res ?? '');
  }

  /**
   * W3C `POST /session/{id}/window/rect` — resize / reposition the
   * current top-level browsing context's window. Approximates a
   * viewport resize when BiDi's `browsingContext.setViewport` is not
   * available.
   */
  async setWindowRect(rect: { width: number; height: number; x?: number; y?: number }): Promise<void> {
    const client = new HttpClient(this.endpoint);
    const body: Record<string, number> = { width: rect.width, height: rect.height };
    if (rect.x !== undefined) body.x = rect.x;
    if (rect.y !== undefined) body.y = rect.y;
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/window/rect`,
      body,
    });
  }

  // --- Alert / dialog endpoints (W3C Classic WebDriver) ---

  async getAlertText(): Promise<string> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<string>({
      method: 'GET',
      path: `/session/${this.sessionId}/alert/text`,
    });
    return String((res as any)?.value ?? res ?? '');
  }

  async acceptAlert(): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({ method: 'POST', path: `/session/${this.sessionId}/alert/accept`, body: {} });
  }

  async dismissAlert(): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({ method: 'POST', path: `/session/${this.sessionId}/alert/dismiss`, body: {} });
  }

  async sendAlertText(text: string): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/alert/text`,
      body: { text },
    });
  }

  // --- Cookies (W3C Classic WebDriver) ---
  //
  // These hit the browser's native cookie store, so — unlike `document.cookie`
  // script injection — they see `HttpOnly` cookies and report real
  // `secure`/`sameSite`/`path`/`expiry` values. `SessionStateManager`'s
  // Classic-mode branches are built on top of these.

  /** W3C `GET /session/{id}/cookie` — all cookies visible to the current browsing context. */
  async getCookies(): Promise<ClassicCookie[]> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<ClassicCookie[]>({
      method: 'GET',
      path: `/session/${this.sessionId}/cookie`,
    });
    const v = (res as CommandResponse<ClassicCookie[]>)?.value ?? (res as unknown as ClassicCookie[]);
    return Array.isArray(v) ? v : [];
  }

  /**
   * W3C `GET /session/{id}/cookie/{name}` — a single cookie by name.
   * Returns `null` (rather than throwing) when the spec's `no such cookie`
   * error comes back, matching how the codebase treats other "might not exist"
   * lookups (`no such element` → recoverable, see `wait.ts`/`clearFastPath.ts`).
   */
  async getCookie(name: string): Promise<ClassicCookie | null> {
    const client = new HttpClient(this.endpoint);
    try {
      const res = await client.send<ClassicCookie>({
        method: 'GET',
        path: `/session/${this.sessionId}/cookie/${encodeURIComponent(name)}`,
      });
      const v = (res as CommandResponse<ClassicCookie>)?.value ?? (res as unknown as ClassicCookie);
      return v ?? null;
    } catch (err) {
      if (CraftdriverError.is(err, ErrorCode.DRIVER_ERROR) && err.detail?.webDriverError === 'no such cookie') {
        return null;
      }
      throw err;
    }
  }

  /** W3C `POST /session/{id}/cookie` — add a cookie to the current browsing context. */
  async addCookie(cookie: ClassicCookieInput): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/cookie`,
      body: { cookie },
    });
  }

  /** W3C `DELETE /session/{id}/cookie/{name}` — delete a single cookie by name. */
  async deleteCookie(name: string): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'DELETE',
      path: `/session/${this.sessionId}/cookie/${encodeURIComponent(name)}`,
    });
  }

  /** W3C `DELETE /session/{id}/cookie` — delete every cookie in the current browsing context. */
  async deleteAllCookies(): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'DELETE',
      path: `/session/${this.sessionId}/cookie`,
    });
  }

  // Internal helper for ActionsBuilder to send combined payloads
  async __sendActions(actions: any[]): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({
      method: 'POST',
      path: `/session/${this.sessionId}/actions`,
      body: { actions },
    });
  }

  // --- Frame / window switching (W3C Classic WebDriver) ---

  /**
   * Switch to an iframe by null (top-level), numeric index, or element reference.
   * Pass `null` to switch back to the top-level browsing context.
   */
  async switchToFrame(id: null | number | { elementId: string }): Promise<void> {
    const client = new HttpClient(this.endpoint);
    let bodyId: unknown;
    if (id === null) {
      bodyId = null;
    } else if (typeof id === 'number') {
      bodyId = id;
    } else {
      bodyId = { [W3C_ELEMENT_KEY]: id.elementId, [LEGACY_ELEMENT_KEY]: id.elementId };
    }
    await client.send({ method: 'POST', path: `/session/${this.sessionId}/frame`, body: { id: bodyId } });
  }

  /** Return all window handles for the current session. */
  async getWindowHandles(): Promise<string[]> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<string[]>({ method: 'GET', path: `/session/${this.sessionId}/window/handles` });
    const v = (res as CommandResponse<string[]>)?.value ?? (res as unknown as string[]);
    return Array.isArray(v) ? v : [];
  }

  /** Switch focus to the window with the given handle. */
  async switchToWindow(handle: string): Promise<void> {
    const client = new HttpClient(this.endpoint);
    await client.send({ method: 'POST', path: `/session/${this.sessionId}/window`, body: { handle } });
  }

  /**
   * Close the currently focused window and return the remaining handles.
   *
   * W3C leaves no window focused afterwards, so the caller must switch to
   * one of the returned handles before issuing further commands.
   */
  async closeWindow(): Promise<string[]> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<string[]>({ method: 'DELETE', path: `/session/${this.sessionId}/window` });
    const v = (res as CommandResponse<string[]>)?.value ?? (res as unknown as string[]);
    return Array.isArray(v) ? v : [];
  }

  /** Return the handle for the currently focused window. */
  async getCurrentWindowHandle(): Promise<string> {
    const client = new HttpClient(this.endpoint);
    const res = await client.send<string>({ method: 'GET', path: `/session/${this.sessionId}/window` });
    const v = (res as CommandResponse<string>)?.value ?? (res as unknown as string);
    return String(v ?? '');
  }
}
