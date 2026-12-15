// No control codes, no hidden characters, no new lines.
export const oneLine = (text) => String(text).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?');

// For text that the node can write (errors). It must not pass for a summary, or for the page to open.
export const fromOutside = (text) => String(text).replace(/[^\x20-\x7e]/g, '?').replace(/ +/g, ' ').replaceAll('://', ': ').slice(0, 600);

const write = console.log.bind(console);

// The only way this tool writes to the terminal. Each item is exactly 1 line, so no value inside an item can add one.
export const print = (...lines) => lines.forEach((line) => write(oneLine(line)));

// Libraries log text from the node, for example the reason it closes a connection. This tool reports errors itself.
for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace']) console[level] = () => {};
