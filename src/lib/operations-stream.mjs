import { MAX_COMMAND_BYTES } from './operations-actions.mjs';

// Enforce the wire budget before decoding. Join fragmented lines only once;
// consume the next command only after the caller has handled the current one.
export async function* operationCommandLines(input, maxBytes = MAX_COMMAND_BYTES) {
  const parts = [];
  let size = 0;
  function takeLine() {
    const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
    parts.length = size = 0;
    return bytes.toString('utf8').replace(/\r$/u, '');
  }
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let offset = 0; offset < bytes.length;) {
      const newline = bytes.indexOf(10, offset);
      const part = bytes.subarray(offset, newline < 0 ? bytes.length : newline);
      size += part.length;
      if (size > maxBytes) throw Object.assign(new Error(`Operation command line exceeds ${maxBytes} bytes`), { code: 'COMMAND_TOO_LARGE' });
      parts.push(part);
      if (newline < 0) break;
      yield takeLine();
      offset = newline + 1;
    }
  }
  if (size) yield takeLine();
}
