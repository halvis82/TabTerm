// Echo the bytes seen by a raw terminal app, including accidental execution or image paste keys.
process.stdin.setRawMode(true);
process.stdout.write('DROP-READY\r\n');
process.stdin.on('data', (chunk) => {
  process.stdout.write(chunk.toString().replaceAll('\r', 'ENTER').replaceAll('\x16', 'CLIPBOARD'));
});
