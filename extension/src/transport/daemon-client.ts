import {
  PROTOCOL_VERSION,
  ackFrame,
  controlFrame,
  decodeFrame,
  inputFrame,
  type ClientMessage,
  type ServerMessage,
} from '@tabterm/shared';

/**
 * A connection to the daemon.
 *
 * Terminal pages hold their own data connection so its lifetime matches the renderer that
 * consumes it. The offscreen document holds the control connection because neither the
 * service worker nor a terminal page can survive long enough.
 * See docs/01-architecture.md.
 */
export interface DaemonClientOptions {
  port: number;
  token: string;
  clientId: string;
  role: 'control' | 'data';
  onControl: (msg: ServerMessage) => void;
  /** Something arrived that could not be read or handled. Reported, never swallowed. */
  onProtocolError?: (detail: string) => void;
  /** The daemon refused these credentials. Fetch them again rather than retrying the same. */
  onAuthRefused?: () => void;
  onOutput: (streamId: number, data: Uint8Array) => void;
  onStatus: (status: ConnectionStatus) => void;
}

export type ConnectionStatus = 'connecting' | 'authenticating' | 'ready' | 'retrying' | 'closed';

const BACKOFF_MIN_MS = 250;
const BACKOFF_MAX_MS = 10_000;
const WAKE_REPLY_MS = 2000;

export class DaemonClient {
  #ws: WebSocket | null = null;
  #opts: DaemonClientOptions;
  #backoff = BACKOFF_MIN_MS;
  #stopped = false;
  #ready = false;
  #wakeProbe: number | undefined;
  #retry: number | undefined;
  /** Set when a token is replaced after being refused. See `setToken`. */
  #token: string | null = null;

  constructor(opts: DaemonClientOptions) {
    this.#opts = opts;
  }

  get ready(): boolean {
    return this.#ready;
  }

  connect(): void {
    if (this.#stopped || this.#ws !== null) return;
    clearTimeout(this.#retry);
    this.#opts.onStatus('connecting');

    const ws = new WebSocket(`ws://127.0.0.1:${String(this.#opts.port)}`);
    ws.binaryType = 'arraybuffer';
    this.#ws = ws;

    ws.onopen = () => {
      if (this.#ws !== ws) return;
      this.#opts.onStatus('authenticating');
      ws.send(
        controlFrame({
          t: 'auth',
          v: PROTOCOL_VERSION,
          role: this.#opts.role,
          token: this.#tokenNow(),
          clientId: this.#opts.clientId,
        }),
      );
    };

    ws.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
      if (this.#ws !== ws) return;
      /**
       * One bad message must not take the terminal with it.
       *
       * Decoding can throw on a malformed frame, and a handler can throw on a message shape it
       * did not expect. Neither is a reason to stop rendering a session that is running
       * perfectly well, so both are contained and reported rather than left to escape into an
       * event handler where they become an unexplained tab that stopped updating.
       */
      let frame;
      try {
        frame = decodeFrame(new Uint8Array(ev.data));
      } catch (e: unknown) {
        this.#opts.onProtocolError?.(`a message could not be read: ${String(e)}`);
        return;
      }

      try {
        if (frame.kind === 'control') {
          if (frame.message.t === 'update-health') this.#clearWakeProbe();
          if (frame.message.t === 'auth-ok') {
            this.#ready = true;
            this.#backoff = BACKOFF_MIN_MS;
            this.#opts.onStatus('ready');
          }
          /**
           * A token the daemon will not accept is a token to stop using.
           *
           * Retrying with it forever is what happened: the connection reconnected on its own
           * schedule, offered the same rejected token every time, and the extension stayed
           * broken until the browser was restarted. A token can genuinely change, when a daemon
           * is reinstalled or its state directory is cleared, and this is that case.
           *
           * The caller is told rather than this fetching a new one itself: only it knows where
           * its credentials come from.
           */
          if (frame.message.t === 'auth-fail') {
            this.#opts.onAuthRefused?.();
          }
          this.#opts.onControl(frame.message as ServerMessage);
          return;
        }
        if (frame.kind === 'output') {
          this.#opts.onOutput(frame.streamId, frame.data);
        }
      } catch (e: unknown) {
        this.#opts.onProtocolError?.(`a message could not be handled: ${String(e)}`);
      }
    };

    ws.onclose = () => {
      if (this.#ws !== ws) return;
      this.#clearWakeProbe();
      this.#ready = false;
      this.#ws = null;
      if (this.#stopped) {
        this.#opts.onStatus('closed');
        return;
      }
      // The daemon and Chrome race at login. Retrying is the normal path, not an error path.
      this.#opts.onStatus('retrying');
      this.#retry = window.setTimeout(() => this.connect(), this.#backoff);
      this.#backoff = Math.min(BACKOFF_MAX_MS, this.#backoff * 2);
    };

    ws.onerror = () => {
      /* onclose always follows, and does the reconnect */
    };
  }

  /** Chrome can resume a tab whose locally open socket no longer answers requests. */
  checkAfterWake(): void {
    const ws = this.#ws;
    if (!ws) {
      this.connect();
      return;
    }
    if (!this.#ready || ws.readyState !== WebSocket.OPEN || this.#wakeProbe !== undefined) return;
    this.#wakeProbe = window.setTimeout(() => {
      this.#clearWakeProbe();
      // Use the ordinary close and attach path so the workspace and PTY stay in place.
      if (this.#ws === ws) ws.close();
    }, WAKE_REPLY_MS);
    this.send({ t: 'update-health' });
  }

  #clearWakeProbe(): void {
    clearTimeout(this.#wakeProbe);
    this.#wakeProbe = undefined;
  }

  /**
   * Whether a message sent right now would actually leave.
   *
   * `send` drops silently when the socket is not open, which is the right behaviour for a
   * terminal keystroke and the wrong one for a caller that has to know, such as the report of
   * which tabs exist: dropping that one ends terminals.
   */
  /**
   * Use a different token from the next attempt onwards.
   *
   * The token is not a property of the connection, it is a property of the installation, and it
   * can change under a running page: a daemon reinstalled, a state directory cleared. Without
   * this the only way to pick up a new one was to build another client.
   */
  setToken(token: string): void {
    this.#token = token;
  }

  /** The token to authenticate with: whatever it was last set to, or the one it was built with. */
  #tokenNow(): string {
    return this.#token ?? this.#opts.token;
  }

  get connected(): boolean {
    return this.#ws?.readyState === WebSocket.OPEN;
  }

  send(msg: ClientMessage): void {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(controlFrame(msg));
  }

  /** How much input this page has sent, for measuring what a gesture costs. */
  readonly sent = { writes: 0, bytes: 0 };

  write(streamId: number, data: Uint8Array): void {
    this.sent.writes += 1;
    this.sent.bytes += data.byteLength;
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(inputFrame(streamId, data));
  }

  /** Acked from the renderer's write callback, after parsing rather than after queueing. */
  ack(streamId: number, bytes: number): void {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(ackFrame(streamId, bytes));
  }

  close(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
    this.#clearWakeProbe();
    this.#ws?.close();
  }

  /**
   * Lose the socket the way a network does, rather than the way a shutdown does.
   *
   * `close` is deliberate and permanent: it stops the client for good, which is right when a page
   * is going away and useless for asking what survives a blip. This drops the socket and leaves
   * the reconnect to the same code that handles a real one.
   */
  dropForTest(): void {
    this.#ws?.close();
  }
}
