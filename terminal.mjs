import { format } from 'node:util';

// Text from the node must not move the cursor, hide text or start a new line.
export const oneLine = (text) => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?');

// Errors, results and library logs can hold text that the node wrote: it must not pass for the page to open.
export const fromOutside = (text) => oneLine(text).replaceAll('://', ': ');

const write = console.log.bind(console);

// The only way this tool writes to the terminal.
export const print = (text) => write(text.split('\n').map(oneLine).join('\n'));

// Libraries log text from the node, for example the reason it closes a connection.
let muted = false;
export const muteLibraries = (on) => {
  muted = on;
};
for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace'])
  console[level] = (...parts) => muted || process.stderr.write(`${fromOutside(format(...parts))}\n`);
