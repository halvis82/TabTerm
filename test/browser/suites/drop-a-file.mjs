// Exercise file metadata and explicit path drops through Chrome and an isolated companion.
import { openTerminal, evaluate, sleep, finish, waitFor, waitUntil, type } from '../helpers.mjs';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reporter } from '../cdp.mjs';

const r = reporter();
const { client } = await openTerminal();
await waitFor(client, "document.querySelector('.launcher-input')");
await sleep(1200);

/**
 * Drag a real file over the window, in the browser rather than through the driver.
 *
 * CDP can drive a drag from outside the page, but not one that starts in the operating system,
 * which is the only kind that carries a file. So the events are built and dispatched with a
 * DataTransfer of our own, which is what the page actually reads.
 */
const drag = (type, withFile) => `(() => {
  const dt = new DataTransfer();
  ${withFile ? "dt.items.add(new File([new Uint8Array([1, 2, 3, 4])], 'my photo (1).png', { type: 'image/png' }));" : "dt.setData('text/plain', 'not a file');"}
  window.dispatchEvent(new DragEvent(${JSON.stringify(type)}, { dataTransfer: dt, bubbles: true, cancelable: true }));
  return true;
})()`;

const overlayShown = () =>
  evaluate(
    client,
    `(() => { const d = document.getElementById('drop'); return !!d && !d.hidden; })()`,
  );

r.ok('nothing is showing before a drag', !(await overlayShown()), 'overlay was already up');

await evaluate(client, drag('dragenter', true));
await sleep(200);
r.ok('the window lights up when a file is dragged over it', await overlayShown(), 'no overlay');

// A pane inside the window is a child element, and dragleave fires on every boundary crossed.
await evaluate(client, drag('dragenter', true));
await evaluate(client, drag('dragleave', true));
await sleep(200);
r.ok(
  'and stays lit while the pointer crosses what is inside it',
  await overlayShown(),
  'overlay flickered off',
);

await evaluate(client, drag('dragleave', true));
await sleep(200);
r.ok('and goes out when the drag leaves', !(await overlayShown()), 'overlay stayed up');

// Dragged text is taken too, and the window says which of the two it is about to do.
await evaluate(client, drag('dragenter', false));
await sleep(200);
const textLabel = String(
  await evaluate(client, `document.querySelector('#drop span')?.textContent ?? ''`),
);
r.ok('dragged text lights the window up as well', await overlayShown(), 'no overlay for text');
r.ok('and it says the text is going to the prompt', /text/i.test(textLabel), textLabel);
await evaluate(client, drag('dragleave', false));
await sleep(200);

await evaluate(client, drag('dragenter', true));
await evaluate(client, drag('drop', true));
r.ok('the overlay goes out on the drop', !(await overlayShown()), 'overlay stayed up');
r.ok(
  'an unresolved file explains how to copy the original path in Finder',
  await waitFor(client, "document.querySelector('#status')?.textContent.includes('⌘⌥C')"),
);
r.ok(
  'no copy was staged at the prompt',
  !(await evaluate(client, '(window.__tabterm.readScreen() ?? "").includes("/dropped/")')),
);

// Dragged text pastes as text. Asked for as "why wouldn't that work".
await evaluate(
  client,
  `(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'some dragged words');
    for (const type of ['dragenter', 'drop']) {
      window.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
    return true;
  })()`,
);
await sleep(1200);
const afterText = String(await evaluate(client, 'window.__tabterm.readScreen() ?? ""'));
r.ok(
  'dragged text lands at the prompt',
  afterText.split('some dragged words').length === 2,
  afterText
    .split(String.fromCharCode(10))
    .filter((l) => l.trim())
    .slice(-1)[0] ?? '',
);
r.ok('and it is staged rather than run', !afterText.includes('command not found'), 'it ran');

/*
 * A drop on the launcher's path box belongs to the box, not to the window.
 *
 * Reported: dropping a path there put it in the box and staged the same text at the prompt of the
 * pane behind the start screen, where it waited to be carried along by the next thing typed. What
 * came out was `/Users/halvis82cd ~/Downloads/`.
 */
const onTheBox = await evaluate(
  client,
  `(() => {
    const input = document.querySelector('.launcher-input');
    if (!input) return JSON.stringify({ value: 'no path box' });
    const before = window.__tabterm.readScreen();
    const dt = new DataTransfer();
    dt.setData('text/plain', '/Users/somebody/a-dropped-path');
    for (const type of ['dragenter', 'dragover', 'drop']) {
      input.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
    return JSON.stringify({ value: input.value });
  })()`,
);
await sleep(900);
const parsed = JSON.parse(String(onTheBox));
r.ok('the path box takes the drop', parsed.value.includes('a-dropped-path'), String(parsed.value));
const afterBox = String(await evaluate(client, 'window.__tabterm.readScreen() ?? ""'));
r.ok(
  'and the terminal behind it is left alone',
  !afterBox.includes('a-dropped-path'),
  afterBox
    .split(String.fromCharCode(10))
    .filter((l) => l.trim())
    .slice(-1)[0] ?? '',
);

const where = mkdtempSync(join(tmpdir(), 'tt-drop-'));
try {
  const fresh = await openTerminal();
  const program = fileURLToPath(new URL('../fixtures/drop-input.mjs', import.meta.url));
  const name = "a big archive's name.zip";
  const path = join(where, name);
  writeFileSync(path, '');
  truncateSync(path, 298 * 1024 * 1024);
  mkdirSync(join(where, 'a folder'));
  const command = `cd ${JSON.stringify(where)} && node ${JSON.stringify(program)}`;
  await type(fresh.client, command, { submit: false });
  // Scanning the echoed pathname can cache the shell's cwd before the command changes it.
  r.ok(
    'the daemon has resolved a path while the shell is still in its old directory',
    await waitFor(
      fresh.client,
      `window.__tabterm.resolvedPaths().some(({ candidate, exists }) => candidate === ${JSON.stringify(where)} && exists)`,
    ),
  );
  await type(fresh.client, '');
  const screen = async () =>
    String(await evaluate(fresh.client, 'window.__tabterm.readScreen() ?? ""')).replace(/\n/g, '');
  r.ok(
    'the raw terminal program is ready',
    await waitUntil(async () => (await screen()).includes('DROP-READY')),
  );

  // Drive Chromium's file transfer path so File.size and directory entries come from disk.
  const dragFiles = async (files) => {
    const geometry = JSON.parse(
      String(await evaluate(fresh.client, 'JSON.stringify(window.__tabterm.geometry())')),
    );
    const x = Math.round(geometry.left + 5 * geometry.cellWidth);
    const y = Math.round(geometry.top + 8 * geometry.cellHeight);
    const data = { items: [], files, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await fresh.client.send('Input.dispatchDragEvent', { type, x, y, data });
    }
  };

  await dragFiles([path, join(where, 'a folder')]);
  const folder = `${where.split('/').pop()}/a folder`;
  r.ok(
    'a local file and folder arrive as their original paths in drop order',
    await waitUntil(async () => (await screen()).includes(folder), 10000),
    (await screen()).slice(-240),
  );
  const received = (await screen()).split('DROP-READY').at(-1);
  const escapedName = "a big archive'\\''s name.zip";
  r.ok(
    'the raw program receives one shell-quoted path for the file',
    received.split(escapedName).length === 2 &&
      received.indexOf(escapedName) < received.indexOf(folder),
    received.slice(-240),
  );
  r.ok(
    'the raw program receives one path for the folder and no Enter or clipboard key',
    received.split(folder).length === 2 && !/ENTER|CLIPBOARD|\/dropped\//.test(received),
    received.slice(-240),
  );

  const uri = 'file:///tmp/a%20path.txt';
  await evaluate(
    fresh.client,
    `(() => {
    const data = new DataTransfer();
    data.items.add(new File([], 'a path.txt'));
    data.setData('text/plain', 'a path.txt');
    data.setData('text/uri-list', ${JSON.stringify(uri)});
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
    return true;
  })()`,
  );
  const explicit = "'/tmp/a path.txt'";
  r.ok(
    'a drag carrying a path and a file stages the supplied path once',
    await waitUntil(async () => (await screen()).includes(explicit)),
    (await screen()).slice(-240),
  );
  r.ok('the supplied path was sent only once', (await screen()).split(explicit).length === 2);
  const home = process.env.TT_DAEMON_HOME;
  if (!home) throw new Error('run this suite with the isolated browser harness');
  const dropped = join(home, '.local', 'state', 'tabterm', 'dropped');
  r.ok(
    'the isolated daemon created no copies',
    !existsSync(dropped) || readdirSync(dropped).length === 0,
  );
} finally {
  await finish();
  rmSync(where, { recursive: true, force: true });
}
r.done();
