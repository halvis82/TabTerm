// A backgrounded terminal retains its conversation, text selection and keyboard input.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activateTab, closeTab, newTab, reporter } from '../cdp.mjs';
import { evaluate, finish, openTerminal, type, waitFor, waitUntil } from '../helpers.mjs';

const r = reporter();
const { client, tab } = await openTerminal();
const program = fileURLToPath(new URL('../fixtures/wake-input.mjs', import.meta.url));
const receivedKeys = join(process.env.TT_DAEMON_HOME, 'wake-input-keys');
let other;
const shown = (word) =>
  waitFor(client, `window.__tabterm.readScreen().includes(${JSON.stringify(word)})`, 5000);
// Reattach may replay an older screen after the program has received and echoed a key.
const received = (keys) =>
  waitUntil(async () => (await readFile(receivedKeys, 'utf8')) === keys, 5000);
const key = async (text) => {
  const params = {
    key: text,
    code: `Key${text.toUpperCase()}`,
    windowsVirtualKeyCode: text.toUpperCase().charCodeAt(0),
  };
  await client.send('Input.dispatchKeyEvent', { ...params, type: 'rawKeyDown' });
  await client.send('Input.dispatchKeyEvent', {
    ...params,
    type: 'char',
    text,
    unmodifiedText: text,
  });
  await client.send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
};
const telemetry = () =>
  evaluate(
    client,
    `JSON.stringify({
  focus: document.hasFocus(),
  active: document.activeElement?.className,
  input: window.__tabterm.inputSeen(),
  screen: window.__tabterm.readScreen().trim(),
  selection: window.__tabterm.selection(),
  transport: JSON.parse(window.__tabterm.transport())
})`,
  );

try {
  await type(client, `node ${JSON.stringify(program)} ${JSON.stringify(receivedKeys)}`);
  r.ok('the mouse-tracking program drew its screen', await shown('Select these terminal words'));
  const original = await evaluate(client, 'JSON.stringify(window.__tabterm.paneSessions())');
  const sessionId = JSON.parse(String(original))[0].sessionId;
  const hook = await fetch(
    `http://127.0.0.1:${Number(process.env.TT_DAEMON_PORT) + 1}/agent-event`,
    {
      method: 'POST',
      headers: {
        'x-tabterm-token': process.env.TT_DAEMON_TOKEN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        hook: 'UserPromptSubmit',
        sessionId,
        agentSessionId: 'wake-codex-fixture',
        agent: 'codex',
      }),
    },
  );
  r.ok(
    'the session is recognized as Codex',
    hook.status === 204 &&
      (await waitFor(client, "window.__tabterm.faviconNow().showing === 'running'")),
  );
  other = await newTab('about:blank');
  await activateTab(other.id);
  r.ok(
    'Chrome hid the terminal tab',
    await waitFor(client, "document.visibilityState === 'hidden'"),
  );
  r.ok(
    'the hidden tab released its renderer',
    await waitFor(client, 'window.__tabterm.rendererHandbacksForTest() > 0', 8000),
  );
  await client.send('Page.setWebLifecycleState', { state: 'frozen' });
  await client.send('Page.setWebLifecycleState', { state: 'active' });
  await activateTab(tab.id);
  await client.send('Page.bringToFront');
  r.ok(
    'Chrome made the terminal visible again',
    await waitFor(client, "document.visibilityState === 'visible'"),
  );
  const beforeKey = await telemetry();
  await key('w');
  r.ok(
    'the PTY received the first key',
    await received('w'),
    `${beforeKey} -> ${await telemetry()}`,
  );

  const geo = JSON.parse(
    String(await evaluate(client, 'JSON.stringify(window.__tabterm.geometry())')),
  );
  const mouse = (type, col, buttons = type === 'mouseReleased' ? 0 : 1) =>
    client.send('Input.dispatchMouseEvent', {
      type,
      x: Math.round(geo.left + geo.cellWidth * col),
      y: Math.round(geo.top + geo.cellHeight * 2.5),
      button: type === 'mouseMoved' ? 'none' : 'left',
      buttons,
      clickCount: 1,
    });
  await mouse('mousePressed', 0.1);
  await mouse('mouseMoved', 24.5);
  await mouse('mouseReleased', 24.5);
  r.ok(
    'dragging in Codex selects plain text after the tab wakes',
    await waitFor(client, "window.__tabterm.selection().includes('these terminal')"),
    await telemetry(),
  );
  r.ok('the drag sends no button events to Codex', await shown('buttons:0'));
  const selected = await evaluate(client, 'window.__tabterm.selection()');
  await mouse('mouseMoved', 0.1, 0);
  r.ok(
    'moving the mouse with the button released keeps the exact selection',
    String(selected).includes('these terminal') &&
      (await evaluate(client, 'window.__tabterm.selection()')) === selected,
    await telemetry(),
  );
  await evaluate(client, "navigator.clipboard.writeText('before-codex-copy')");
  const copy = { key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers: 4 };
  await client.send('Input.dispatchKeyEvent', { ...copy, type: 'rawKeyDown' });
  await client.send('Input.dispatchKeyEvent', { ...copy, type: 'keyUp' });
  r.ok(
    'Command-C copies the selected text after the pointer moves',
    String(selected).includes('these terminal') &&
      (await waitUntil(
        async () => (await evaluate(client, 'navigator.clipboard.readText()')) === selected,
        5000,
      )),
  );
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: Math.round(geo.left + geo.cellWidth * 9.5),
    y: Math.round(geo.top + geo.cellHeight * 6.5),
    modifiers: 4,
  });
  r.ok(
    'Command-hover still finds links without clearing the selection',
    (await waitFor(client, 'window.__tabterm.linkCopy().shown', 5000)) &&
      (await evaluate(client, 'window.__tabterm.selection()')) === selected,
    await telemetry(),
  );
  await mouse('mousePressed', 3.5);
  await mouse('mouseReleased', 3.5);
  r.ok('a click still sends a press and release to Codex', await shown('buttons:2'));

  // Leave the old socket apparently open while dropping its outgoing frames. Only a successful
  // round trip can distinguish this from an idle session after a sleep.
  await evaluate(
    client,
    `(() => {
    const send = WebSocket.prototype.send;
    let stale;
    window.wakeReconnects = 0;
    WebSocket.prototype.send = function(data) {
      stale ??= this;
      if (stale === this) return;
      if (data instanceof Uint8Array && new TextDecoder().decode(data).includes('"t":"auth"')) {
        window.wakeReconnects++;
        this.addEventListener('message', ({ data: frame }) => {
          if (frame instanceof ArrayBuffer && new TextDecoder().decode(frame).includes('"t":"workspace-attached"')) {
            window.wakeAttached = true;
          }
        });
      }
      return send.call(this, data);
    };
    return true;
  })()`,
  );
  await activateTab(other.id);
  await waitFor(client, "document.visibilityState === 'hidden'");
  await activateTab(tab.id);
  await client.send('Page.bringToFront');
  await waitFor(client, "document.visibilityState === 'visible'");
  await key('k');
  r.ok(
    'wake reconnects a socket that stays open but cannot answer',
    await waitFor(client, 'window.wakeReconnects === 1', 8000),
  );
  r.ok(
    'the same PTY reattaches without refreshing the tab',
    await waitFor(
      client,
      `JSON.stringify(window.__tabterm.paneSessions()) === ${JSON.stringify(original)} && window.wakeAttached === true`,
      6000,
    ),
  );
  r.ok(
    'keyboard input reaches the original program after recovery',
    await received('wk'),
    await telemetry(),
  );
} finally {
  if (other) await closeTab(other.id);
  await finish();
}
r.done();
