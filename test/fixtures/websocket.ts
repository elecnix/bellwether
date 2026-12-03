// The server side of a WebSocket, as small as a fake needs: the handshake, a
// text frame, a close frame with a code, and the frames a client sends, which
// a client always masks. The fake Slack and the fake inbox share it.
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

/** Answer the upgrade request, which opens the socket. */
export function acceptUpgrade(request: IncomingMessage, socket: Socket): void {
  const key = String(request.headers['sec-websocket-key'] ?? '');
  const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
}

function frame(opcode: number, body: Buffer): Buffer {
  const first = 0x80 | opcode;
  if (body.length < 126) return Buffer.concat([Buffer.from([first, body.length]), body]);
  if (body.length < 65_536) return Buffer.concat([Buffer.from([first, 126, body.length >> 8, body.length & 0xff]), body]);
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(body.length));
  return Buffer.concat([Buffer.from([first, 127]), length, body]);
}

/** One WebSocket text frame from the server: never masked. */
export function textFrame(text: string): Buffer {
  return frame(0x1, Buffer.from(text));
}

/** A close frame with a code and a reason. */
export function closeFrame(code: number, reason = ''): Buffer {
  const body = Buffer.alloc(2 + Buffer.byteLength(reason));
  body.writeUInt16BE(code, 0);
  body.write(reason, 2);
  return frame(0x8, body);
}

/** The client frames in a buffer, which a client always masks, and what is left over. */
export function readFrames(buffer: Buffer): { frames: { opcode: number; text: string }[]; rest: Buffer } {
  const frames: { opcode: number; text: string }[] = [];
  let at = 0;
  for (;;) {
    if (buffer.length - at < 2) break;
    const opcode = (buffer[at] ?? 0) & 0x0f;
    let length = (buffer[at + 1] ?? 0) & 0x7f;
    let offset = at + 2;
    if (length === 126) {
      if (buffer.length < offset + 2) break;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) break;
      length = Number(buffer.readBigUInt64BE(offset));
      offset += 8;
    }
    if (buffer.length < offset + 4 + length) break;
    const mask = buffer.subarray(offset, offset + 4);
    const body = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < body.length; i += 1) body[i] = (body[i] ?? 0) ^ (mask[i % 4] ?? 0);
    frames.push({ opcode, text: body.toString('utf8') });
    at = offset + 4 + length;
  }
  return { frames, rest: buffer.subarray(at) };
}
