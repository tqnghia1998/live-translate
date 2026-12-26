import WebSocket from 'ws';
import { CLIENT_BUFFER_LIMIT, parseMessage, SERVER_MESSAGE_LIMIT, socketUrl } from './protocol';

export function openStream(origin: string, pathname: string, hello: object | (() => object)): WebSocket {
  const ws = new WebSocket(socketUrl(origin, pathname), {
    perMessageDeflate: false, handshakeTimeout: 5000, maxPayload: SERVER_MESSAGE_LIMIT,
  });
  ws.on('error', () => {});
  ws.once('open', () => sendStream(ws, typeof hello === 'function' ? hello() : hello));
  return ws;
}

export function sendStream(ws: WebSocket, message: object | Buffer): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > CLIENT_BUFFER_LIMIT) {
    ws.terminate();
    return false;
  }
  ws.send(Buffer.isBuffer(message) ? message : JSON.stringify(message));
  return true;
}

export function requestStream(origin: string, pathname: string, hello: object, replyType: string, command?: object) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const ws = openStream(origin, pathname, hello);
    const timer = setTimeout(() => { reject(new Error('Server did not reply.')); ws.terminate(); }, 6000);
    ws.on('message', (raw, binary) => {
      if (binary || !Buffer.isBuffer(raw)) return;
      const msg = parseMessage(raw);
      if (msg?.type === 'joined' && command) sendStream(ws, command);
      if (msg?.type !== replyType) return;
      clearTimeout(timer);
      resolve(msg);
      ws.close();
    });
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      reject(new Error(code === 1008 || code === 1013 ? reason.toString() || 'Access denied.' : 'Could not reach the server.'));
    });
  });
}
