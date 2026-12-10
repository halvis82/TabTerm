// Keep the mouse like Codex does and report the button and keyboard bytes that reach the PTY.
import { writeFileSync } from 'node:fs';

process.stdin.setRawMode(true);
process.stdout.write(
  '\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[3;1HSelect these terminal words\x1b[5;1Hbuttons:0 keys:' +
    '\x1b[7;1Hhttps://example.com/selection',
);
let buttons = 0;
let text = '';
process.stdin.on('data', (chunk) => {
  const input = chunk.toString();
  // eslint-disable-next-line no-control-regex -- xterm's SGR mouse reports start with ESC.
  for (const [, button] of input.matchAll(/\x1b\[<(\d+);\d+;\d+[Mm]/g)) {
    if (Number(button) === 0) buttons++;
  }
  const keys = input.match(/[wk]/g)?.join('');
  if (keys) {
    text += keys;
    writeFileSync(process.argv[2], text);
  }
  process.stdout.write(`\x1b[5;1H\x1b[2Kbuttons:${buttons} keys:${text}`);
});
