/**
 * A server-sent-events (text/event-stream) reader, for the API's realtime stream.
 *
 * Follows the WHATWG EventSource parsing rules: lines end in LF, CR or CRLF (a CRLF can be split
 * across chunks), a line starting with ':' is a comment, `field: value` drops one leading space,
 * several `data` lines join with '\n', and a blank line dispatches the message. A message with no
 * data is dropped, and so is an unfinished one when the stream ends. Unlike EventSource, `id` is
 * the message's own id field, not the last id seen, so a message without one has no id.
 */

export interface SseMessage {
  /** The `event` field, or 'message' when there is none. */
  event: string;
  data: string;
  id?: string;
}

type Reader = ReadableStreamDefaultReader<Uint8Array>;

/**
 * The messages in a stream, in order. Returning early (a `break` or `return` in a for-await loop)
 * cancels the reader, which closes the connection; so does calling `reader.cancel()` from outside,
 * which ends the loop.
 */
export async function* sseMessages(reader: Reader): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let data: string[] = [];
  let id: string | undefined;
  let hasData = false;

  const takeLine = (line: string): SseMessage | null => {
    if (line === '') {
      const message = hasData ? { event: event || 'message', data: data.join('\n'), ...(id !== undefined ? { id } : {}) } : null;
      event = '';
      data = [];
      id = undefined;
      hasData = false;
      return message;
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') {
      data.push(value);
      hasData = true;
    } else if (field === 'id' && !value.includes('\0')) id = value;
    return null;
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch !== '\n' && ch !== '\r') continue;
        // A CR at the end of the buffer may be the first half of a CRLF: wait for the next chunk.
        if (ch === '\r' && i === buffer.length - 1 && !done) break;
        const line = buffer.slice(start, i);
        if (ch === '\r' && buffer[i + 1] === '\n') i++;
        start = i + 1;
        const message = takeLine(line);
        if (message) yield message;
      }
      buffer = buffer.slice(start);
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
