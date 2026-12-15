import { format } from 'node:util';

// Text from the node must not move the cursor, hide text or start a new line.
export const oneLine = (text) => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?');

const write = console.log.bind(console);

// The only way this tool writes to the terminal.
export const print = (text) => write(text.split('\n').map(oneLine).join('\n'));

// Libraries log text from the node, for example the reason it closes a connection.
let muted = false;
export const muteLibraries = (on) => {
  muted = on;
};
for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace'])
  console[level] = (...parts) => muted || process.stderr.write(`${oneLine(format(...parts))}\n`);
