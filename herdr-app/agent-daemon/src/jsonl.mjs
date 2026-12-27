import { StringDecoder } from "node:string_decoder";

export function serializeJsonLine(value) {
  return `${JSON.stringify(value)}\n`;
}

// Strict LF-only JSONL framing: Node readline also splits on U+2028/U+2029,
// which are legal characters inside JSON string payloads.
export function attachJsonlLineReader(stream, onLine) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const emitLine = (line) => {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (clean.length > 0) onLine(clean);
  };

  const onData = (chunk) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
      const line = buffer + text.slice(start, nl);
      buffer = "";
      start = nl + 1;
      emitLine(line);
    }
    buffer += text.slice(start);
  };

  const onEnd = () => {
    const tail = buffer + decoder.end();
    buffer = "";
    if (tail.length > 0) emitLine(tail);
  };

  stream.on("data", onData);
  stream.on("end", onEnd);

  return () => {
    stream.off("data", onData);
    stream.off("end", onEnd);
  };
}
