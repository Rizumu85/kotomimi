// Engine output can split a line between writes. App events always start a fresh line.
const fs = require('node:fs');
const MAX_BYTES = 5 * 1024 * 1024;

function fileLog(file, now = () => new Date()) {
  let fd;
  let atStart = true;
  let afterCR = false;
  const rotated = `${file}.1`;

  function open() {
    fd = fs.openSync(file, 'a+');
    const size = fs.fstatSync(fd).size;
    if (size > MAX_BYTES) fs.ftruncateSync(fd, 0);
    else if (size) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 10) fs.writeSync(fd, '\n');
    }
  }

  function rotate() {
    fs.closeSync(fd);
    fd = undefined;
    fs.rmSync(rotated, { force: true });
    fs.renameSync(file, rotated);
    open();
    atStart = true;
  }

  function append(piece) {
    if (!piece) return;
    if (atStart && fs.fstatSync(fd).size > 0 && fs.fstatSync(fd).size + Buffer.byteLength(piece) > MAX_BYTES) rotate();
    fs.writeSync(fd, piece);
    atStart = piece.endsWith('\n');
  }

  function write(chunk, newLine = false) {
    try {
      if (fd === undefined) open();
      let text = String(chunk);
      if (!text) return;
      if (afterCR && text.startsWith('\n')) text = text.slice(1);
      afterCR = text.endsWith('\r');
      text = text.replace(/\r\n?/g, '\n');
      if (!text) return;
      const date = now();
      const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, -1).replace('T', ' ');
      if (newLine && !atStart) append('\n');
      if (newLine) atStart = true;
      for (const part of text.match(/[^\n]*\n|[^\n]+$/g)) append((atStart ? `${local} ` : '') + part);
    } catch { /* A log cannot keep an engine from running. */ }
  }
  write.line = (text) => write(`${text.replace(/[\r\n]+/g, ' ')}\n`, true);
  return write;
}

module.exports = { fileLog };
