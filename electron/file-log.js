// Engine output can split a line between writes. App events always start a fresh line.
const fs = require('node:fs');
const MAX_BYTES = 5 * 1024 * 1024;

function fileLog(file, now = () => new Date()) {
  let fd;
  let atStart = true;
  let afterCR = false;
  function write(chunk, newLine = false) {
    try {
      if (fd === undefined) {
        fd = fs.openSync(file, 'a+');
        const size = fs.fstatSync(fd).size;
        if (size > MAX_BYTES) fs.ftruncateSync(fd, 0);
        else if (size) {
          const last = Buffer.alloc(1);
          fs.readSync(fd, last, 0, 1, size - 1);
          if (last[0] !== 10) fs.writeSync(fd, '\n');
        }
      }
      let text = String(chunk);
      if (!text) return;
      if (afterCR && text.startsWith('\n')) text = text.slice(1);
      afterCR = text.endsWith('\r');
      text = text.replace(/\r\n?/g, '\n');
      if (!text) return;
      const date = now();
      const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, -1).replace('T', ' ');
      let output = newLine && !atStart ? '\n' : '';
      if (newLine) atStart = true;
      for (const part of text.match(/[^\n]*\n|[^\n]+$/g)) {
        output += (atStart ? `${local} ` : '') + part;
        atStart = part.endsWith('\n');
      }
      fs.writeSync(fd, output);
    } catch { /* A log cannot keep an engine from running. */ }
  }
  write.line = (text) => write(`${text.replace(/[\r\n]+/g, ' ')}\n`, true);
  return write;
}

module.exports = { fileLog };
