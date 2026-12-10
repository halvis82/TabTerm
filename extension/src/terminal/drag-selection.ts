const DRAG_DISTANCE = 4;

/**
 * Keep Codex's mouse clicks and reserve a plain drag for terminal selection.
 *
 * xterm normally gives both gestures to a mouse-tracking program. Wait for enough motion to
 * distinguish a drag, then enter xterm's existing Option-selection path from the original cell.
 */
export function bindDragSelection(
  terminal: HTMLElement,
  enabled: () => boolean,
  keepSelectionOnHover: () => boolean,
): () => void {
  const screen = terminal.querySelector<HTMLElement>('.xterm-screen');
  const listeners = new AbortController();
  let gesture: AbortController | undefined;
  const cancel = (): void => {
    gesture?.abort();
    gesture = undefined;
  };

  // xterm counts an all-motion report as user input, which clears selected text.
  const pauseHover = (event: MouseEvent): boolean =>
    event.buttons === 0 && keepSelectionOnHover() && enabled();
  // Let xterm's linkifier on the screen see the hover before stopping its mouse report
  // at the parent terminal. Catch moves over the rest of the terminal on the way in.
  screen?.addEventListener(
    'mousemove',
    (event) => {
      if (pauseHover(event)) event.stopPropagation();
    },
    { signal: listeners.signal },
  );
  terminal.addEventListener(
    'mousemove',
    (event) => {
      if (pauseHover(event) && (!screen || !event.composedPath().includes(screen))) {
        event.stopImmediatePropagation();
      }
    },
    { capture: true, signal: listeners.signal },
  );

  terminal.addEventListener(
    'mousedown',
    (down) => {
      if (
        !down.isTrusted ||
        down.button !== 0 ||
        down.altKey ||
        down.shiftKey ||
        down.ctrlKey ||
        down.metaKey ||
        !enabled()
      ) {
        return;
      }
      const target = down.target;
      if (!(target instanceof Element) || !screen?.contains(target)) return;
      down.preventDefault();
      down.stopImmediatePropagation();
      cancel();

      gesture = new AbortController();
      const options = { capture: true, signal: gesture.signal };
      const dispatch = (event: MouseEvent, select = false): void => {
        target.dispatchEvent(new MouseEvent(event.type, select ? mouseForSelection(event) : event));
      };
      document.addEventListener(
        'mousemove',
        (event) => {
          if (!(event.buttons & 1)) {
            cancel();
            return;
          }
          if (
            Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < DRAG_DISTANCE
          )
            return;

          cancel();
          dispatch(down, true);
          dispatch(event, true);
        },
        options,
      );
      document.addEventListener(
        'mouseup',
        (event) => {
          if (event.button !== 0) return;
          cancel();
          event.stopImmediatePropagation();
          if (event.target instanceof Node && terminal.contains(event.target)) {
            dispatch(down);
            dispatch(event);
          }
        },
        options,
      );
      window.addEventListener('blur', cancel, options);
    },
    { capture: true, signal: listeners.signal },
  );

  return () => {
    cancel();
    listeners.abort();
  };
}

// The browser event's properties are accessors, so spreading it loses the coordinates.
function mouseForSelection(event: MouseEvent): MouseEventInit {
  return {
    altKey: true,
    bubbles: true,
    cancelable: true,
    view: event.view,
    detail: event.detail,
    button: event.button,
    buttons: event.buttons,
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
  };
}
