// Whether a daemon answers on a socket (issue #712). A client asks before it
// starts a daemon, so this lives apart from server.ts, which an adapter must
// not load.
import fs from 'node:fs';
import net from 'node:net';

/** Whether something answers on the socket, used to spot a live daemon. */
export async function canConnect(socketPath: string): Promise<boolean> {
  if (!fs.existsSync(socketPath)) return false;
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    const done = (value: boolean): void => {
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    setTimeout(() => done(false), 300).unref?.();
  });
}
