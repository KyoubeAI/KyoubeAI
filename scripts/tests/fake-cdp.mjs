// scripts/tests/fake-cdp.mjs
// A stand-in for Chrome's DevTools WebSocket, for the tests of scripts/lib/cdp.mjs: a plain HTTP
// server that accepts the WebSocket upgrade and speaks just enough of RFC 6455 (unfragmented text
// frames, close, ping) for Node's WebSocket client. Each command the client sends is handed to
// `onCommand(message, connection)`, which answers with `connection.reply(...)`, or never does.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(opcode, payload) {
  const length = payload.length;
  const header = length < 126
    ? Buffer.from([0x80 | opcode, length])
    : length < 65_536
      ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
      : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b; })()]);
  return Buffer.concat([header, payload]);
}

/** Starts the server on a free localhost port; resolves `{ url, connections, close }`. */
export async function startFakeCdp({ onCommand = () => {} } = {}) {
  const connections = new Set();
  const server = createServer((_request, response) => { response.writeHead(404).end(); });
  server.on("upgrade", (request, socket) => {
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}${GUID}`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const connection = {
      received: [],
      reply(message) { if (!socket.destroyed) socket.write(frame(0x1, Buffer.from(JSON.stringify(message)))); },
      /** Closes as a browser that quits does: a close frame, then the end of the connection. */
      close(code = 1001) { if (!socket.destroyed) { socket.write(frame(0x8, Buffer.from([code >> 8, code & 0xff]))); socket.end(); } },
      /** Drops the connection with no close frame, as a browser that crashed does. */
      drop() { socket.destroy(); },
    };
    connections.add(connection);
    socket.on("close", () => connections.delete(connection));
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = buffer[0] & 0x0f;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        const masked = (buffer[1] & 0x80) !== 0;
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        if (masked) offset += 4;
        if (buffer.length < offset + length) return;
        const payload = Buffer.from(buffer.subarray(offset, offset + length));
        if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        buffer = buffer.subarray(offset + length);
        if (opcode === 0x8) { if (!socket.destroyed) { socket.write(frame(0x8, payload.subarray(0, 2))); socket.end(); } return; }
        if (opcode === 0x9) { socket.write(frame(0xa, payload)); continue; }
        if (opcode !== 0x1) continue;
        const message = JSON.parse(payload.toString("utf8"));
        connection.received.push(message);
        onCommand(message, connection);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `ws://127.0.0.1:${port}/devtools/browser/fake`,
    connections,
    async close() {
      for (const connection of connections) connection.drop();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Answers the commands `Page.open` sends as Chrome would, so a test can get a Page; calls
 * `otherwise(message, connection)` for anything else.
 */
export function answeringPageOpen(otherwise = () => {}) {
  let pages = 0;
  return (message, connection) => {
    // Each page gets a target and a session of its own, as in Chrome.
    if (message.method === "Target.createTarget") connection.reply({ id: message.id, result: { targetId: `target-${++pages}` } });
    else if (message.method === "Target.attachToTarget") connection.reply({ id: message.id, result: { sessionId: message.params.targetId.replace("target", "session") } });
    else if (["Page.enable", "Runtime.enable", "Network.enable", "Emulation.setDeviceMetricsOverride"].includes(message.method)) connection.reply({ id: message.id, result: {} });
    else otherwise(message, connection);
  };
}
