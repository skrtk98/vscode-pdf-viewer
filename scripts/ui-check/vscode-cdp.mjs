// Sends real mouse and keyboard input to a running VS Code through the Chrome DevTools Protocol.
// See docs/ui-check.md for how to start VS Code and for examples.
//
// Usage: node scripts/ui-check/vscode-cdp.mjs '<JSON array of actions>'
//   {"click":[x,y],"mods":2,"count":2}          mods: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift
//   {"key":"Enter","code":"Enter","vk":13,"mods":0}
//   {"type":"text"}   {"wait":ms}   {"shot":"file.png"}
// Coordinates are CSS pixels of the VS Code window, the same as in the screenshots.
import { writeFileSync } from 'node:fs';

const actions = JSON.parse(process.argv[2] ?? '[]');
const port = process.env.VSCODE_CDP_PORT ?? '9333';
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = targets.find((target) => target.type === 'page');
if (!page) throw new Error('No VS Code window found.');

const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.onopen = resolve;
  socket.onerror = () => reject(new Error('Cannot connect to VS Code.'));
});
let lastId = 0;
const pending = new Map();
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  if (message.error) request.reject(new Error(message.error.message));
  else request.resolve(message.result);
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++lastId;
  pending.set(id, { resolve, reject });
  socket.send(JSON.stringify({ id, method, params }));
});

for (const action of actions) {
  const modifiers = action.mods ?? 0;
  if (action.click) {
    const [x, y] = action.click;
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
    for (let clickCount = 1; clickCount <= (action.count ?? 1); clickCount++) {
      const button = { x, y, button: 'left', clickCount, modifiers };
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...button });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...button });
    }
  } else if (action.key) {
    const key = { key: action.key, code: action.code, modifiers, windowsVirtualKeyCode: action.vk };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  } else if (action.type !== undefined) {
    await send('Input.insertText', { text: action.type });
  } else if (action.wait !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, action.wait));
  } else if (action.shot) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(action.shot, Buffer.from(data, 'base64'));
  } else {
    throw new Error(`Unknown action: ${JSON.stringify(action)}`);
  }
}
socket.close();
