/**
 * A server-sent-events (text/event-stream) reader, for the API's realtime stream.
 *
 * Follows the WHATWG EventSource parsing rules: lines end in LF, CR or CRLF (a CRLF can be split
 * across chunks), a line starting with ':' is a comment, `field: value` drops one leading space,
 * several `data` lines join with '\n', and a blank line dispatches the message. A message with no
 * data is dropped, and so is an unfinished one when the stream ends. Unlike EventSource, `id` is
 * the message's own id field, not the last id seen, so a message without one has no id.
 */

/**
 * The longest line, and the most data one message may carry, in UTF-16 code units (about 1 MiB of
 * ASCII). The API's messages are a few hundred bytes; past this the stream is not one to trust.
 */
export const MAX_SSE_LENGTH = 1024 * 1024;

/** Thrown when a line or a message's data passes MAX_SSE_LENGTH. The reader is cancelled first. */
export class SseLimitError extends Error {
  constructor(what: string) {
    super(`Stopped reading the event stream: ${what} was over ${MAX_SSE_LENGTH} characters`);
    this.name = 'SseLimitError';
  }
}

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
 * which ends the loop. A line or a message's data over MAX_SSE_LENGTH throws SseLimitError.
 */
export async function* sseMessages(reader: Reader): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  // The unfinished line, as the pieces it arrived in: each chunk is scanned once and the pieces are
  // joined once, at the line's end, however many chunks a long line takes.
  let pending: string[] = [];
  let pendingLength = 0;
  // The last chunk ended in CR, and its line has been read: skip an LF that starts the next one.
  let skipLf = false;
  let event = '';
  let data: string[] = [];
  let dataLength = 0;
  let id: string | undefined;
  let hasData = false;

  const takeLine = (line: string): SseMessage | null => {
    if (line === '') {
      const message = hasData ? { event: event || 'message', data: data.join('\n'), ...(id !== undefined ? { id } : {}) } : null;
      event = '';
      data = [];
      dataLength = 0;
      id = undefined;
      hasData = false;
      return message;
    }
    if (line.length > MAX_SSE_LENGTH) throw new SseLimitError('a line');
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') {
      dataLength += value.length + 1;
      if (dataLength > MAX_SSE_LENGTH) throw new SseLimitError('a message');
      data.push(value);
      hasData = true;
    } else if (field === 'id' && !value.includes('\0')) id = value;
    return null;
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      let start = 0;
      if (skipLf && text.length > 0) {
        if (text[0] === '\n') start = 1;
        skipLf = false;
      }
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (ch !== '\n' && ch !== '\r') continue;
        const piece = text.slice(start, i);
        const line = pending.length > 0 ? pending.join('') + piece : piece;
        pending = [];
        pendingLength = 0;
        if (ch === '\r') {
          if (i + 1 === text.length) skipLf = true; // a CRLF split between chunks
          else if (text[i + 1] === '\n') i++;
        }
        start = i + 1;
        const message = takeLine(line);
        if (message) yield message;
      }
      if (start < text.length) {
        pending.push(text.slice(start));
        pendingLength += text.length - start;
        if (pendingLength > MAX_SSE_LENGTH) throw new SseLimitError('a line');
      }
      // An unfinished line at the end is dropped, and so is the message it belonged to.
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
