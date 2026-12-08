/** As many as one drop may carry, so a folder emptied onto the window cannot flood a prompt. */
export const MAX_DROPPED_FILES = 8;

/**
 * Whether a drag is carrying files, as opposed to text or a link or nothing at all.
 *
 * `types` rather than `files`, because during a drag the browser says what is being carried but
 * not what it is: `dataTransfer.files` is empty until the drop actually happens. Reading `types`
 * is the only way to light the window up before the file is let go.
 */
export function dragCarriesFiles(types: readonly string[] | undefined): boolean {
  return (types ?? []).includes('Files');
}

/** What a drag is worth taking, or nothing when it carries neither files nor text. */
export type Carried = 'files' | 'text';

/**
 * Files win over text, because a drag of a file from Finder carries its name as text as well.
 * Taking the text there would put a bare filename at the prompt instead of a usable path.
 */
export function whatIsCarried(types: readonly string[] | undefined): Carried | null {
  /*
   * A pane being dragged onto another pane is not a drop this window has any business in.
   *
   * It carries its own type and nothing else, so it is refused here rather than being matched
   * as text further down. Without this, dragging a pane across the window lit the whole window
   * up as a drop target and letting go staged something at a prompt, which is the same failure
   * the path box produced and is the reason this function exists at all.
   */
  const has = types ?? [];
  if (has.includes(PANE_DRAG_TYPE)) return null;
  if (dragCarriesFiles(types)) return 'files';
  return has.includes('text/plain') || has.includes('text/uri-list') ? 'text' : null;
}

/** Kept here as well as in the split view, so this module depends on nothing that draws. */
export const PANE_DRAG_TYPE = 'application/x-tabterm-pane';

/**
 * Whether something inside the window is a better target for this drop than the window is.
 *
 * The launcher's path box takes a dropped path itself, and did so before any of this existed. The
 * window listens on the way up, so both ran: the box took the path **and** the same text was staged
 * at the prompt of the pane behind the start screen, where it sat until the next thing typed there
 * carried it along. That produced `/Users/halvis82cd ~/Downloads/` and is exactly the kind of
 * failure a window-wide handler invites. A text field is a drop target already, and a better one.
 */
export function hasItsOwnDropTarget(
  target: { closest(selector: string): unknown } | null,
): boolean {
  if (!target) return false;
  return target.closest('input, textarea, [contenteditable="true"]') !== null;
}

/** What the window says letting go will do. */
export const DROP_LABEL: Record<Carried, string> = {
  files: 'Drop to paste the path',
  text: 'Drop to put the text at the prompt',
};

/**
 * Whether the window should be showing that it will take a drop.
 *
 * Counted rather than set and cleared, because `dragleave` fires every time the pointer crosses
 * into a child element, and a window with a terminal and a launcher in it is nothing but child
 * elements. Set and cleared, the highlight flickered off at every boundary the pointer crossed.
 */
export class DragDepth {
  #depth = 0;

  enter(): boolean {
    this.#depth++;
    return this.#depth === 1;
  }

  leave(): boolean {
    this.#depth = Math.max(0, this.#depth - 1);
    return this.#depth === 0;
  }

  /** A drop, or a drag that left the window entirely, ends it whatever the count says. */
  end(): void {
    this.#depth = 0;
  }

  get active(): boolean {
    return this.#depth > 0;
  }
}

/** Control characters, minus the newlines handled separately. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * What a drop of plain text should stage.
 *
 * The same rule the context menu follows, and for the same reason: one line, no trailing newline,
 * so it is staged rather than run. A newline in dropped text would otherwise run whatever came
 * after it before anybody had read it, and an escape sequence could make the screen disagree with
 * what is about to run. See docs/05-security.md.
 */
export function droppedText(raw: string): string | null {
  const cleaned = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(CONTROL, '')
    .trim();
  return cleaned === '' ? null : cleaned.slice(0, 4000);
}

/** Paths containing terminal control characters cannot be staged as literal bytes. */
export function safeDroppedPath(path: string): boolean {
  // eslint-disable-next-line no-control-regex
  return path.length <= 4096 && path.startsWith('/') && !/[\u0000-\u001f\u007f-\u009f]/u.test(path);
}

/** A source that explicitly supplies file URLs can give us the actual path. */
export function filePathsFromDrop(raw: string): string[] | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  if (lines.length === 0) return null;
  const paths: string[] = [];
  for (const line of lines) {
    try {
      const url = new URL(line);
      if (url.protocol !== 'file:' || url.host || url.search || url.hash) return null;
      const path = decodeURIComponent(url.pathname);
      if (!safeDroppedPath(path)) return null;
      paths.push(path);
    } catch {
      return null;
    }
  }
  return paths;
}
