/** Incremental Server-Sent Events parser. Feed decoded text chunks; get complete messages. Comments are ignored. */
export interface SseMessage {
  id?: string;
  event: string;
  data: string;
}

export class SseParser {
  private buf = "";
  private id: string | undefined;
  private event = "";
  private data: string[] = [];

  feed(chunk: string): SseMessage[] {
    this.buf += chunk;
    const out: SseMessage[] = [];
    let nl: number;
    while ((nl = this.buf.search(/\r\n|\n|\r/)) >= 0) {
      const sepLen = this.buf.startsWith("\r\n", nl) ? 2 : 1;
      // a lone trailing \r may be the first half of \r\n: wait for more input
      if (this.buf[nl] === "\r" && nl + 1 === this.buf.length) break;
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + sepLen);
      const m = this.line(line);
      if (m) out.push(m);
    }
    return out;
  }

  private line(line: string): SseMessage | null {
    if (line === "") {
      if (this.data.length === 0) {
        this.event = "";
        return null;
      }
      const msg: SseMessage = { event: this.event || "message", data: this.data.join("\n") };
      if (this.id !== undefined) msg.id = this.id;
      this.event = "";
      this.data = [];
      return msg;
    }
    if (line.startsWith(":")) return null;
    const c = line.indexOf(":");
    const field = c < 0 ? line : line.slice(0, c);
    let value = c < 0 ? "" : line.slice(c + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.data.push(value);
    else if (field === "event") this.event = value;
    else if (field === "id") this.id = value;
    return null;
  }
}
