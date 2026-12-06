import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { NativeBridge } from '../electron/native';

class FakeChild extends EventEmitter {
  stdout = new PassThrough(); stderr = new PassThrough(); killed = false; written: any[] = [];
  stdin = { write: (line: string, cb?: (e?: Error) => void) => { this.written.push(JSON.parse(line)); cb?.(); return true; } };
  kill() { this.killed = true; this.emit('exit'); }
  reply(message: object) { this.stdout.write(`${JSON.stringify(message)}\n`); }
}
function setup() {
  const children: FakeChild[] = [];
  const spawn = vi.fn(() => { const child = new FakeChild(); children.push(child); return child; });
  const bridge = new NativeBridge('/native', 'darwin', spawn as any, () => true);
  return { bridge, children, spawn };
}
afterEach(() => vi.useRealTimers());

it('rejects only the timed-out request and keeps the helper alive', async () => {
  vi.useFakeTimers(); const { bridge, children, spawn } = setup();
  const slow = bridge.request('audioStatus'); const caught = slow.catch(e => e as Error);
  await vi.advanceTimersByTimeAsync(12000);
  expect((await caught).message).toMatch(/taking too long/);
  expect(children[0].killed).toBe(false);
  const next = bridge.request('list'); await vi.advanceTimersByTimeAsync(0);
  children[0].reply({ id: 2, result: [] });
  expect(await next).toEqual([]); expect(spawn).toHaveBeenCalledTimes(1);
});
it('restarts the helper after three consecutive timeouts, and a success resets the count', async () => {
  vi.useFakeTimers(); const { bridge, children, spawn } = setup();
  const timeout = async () => { const p = bridge.request('audioStatus').catch(e => e); await vi.advanceTimersByTimeAsync(12000); await p; };
  await timeout(); await timeout();
  const ok = bridge.request('list'); await vi.advanceTimersByTimeAsync(0); children[0].reply({ id: 3, result: 1 }); await ok;
  await timeout(); await timeout();
  expect(children[0].killed).toBe(false);
  await timeout();
  expect(children[0].killed).toBe(true);
  const again = bridge.request('list'); await vi.advanceTimersByTimeAsync(0);
  expect(spawn).toHaveBeenCalledTimes(2); children[1].reply({ id: 7, result: 'x' }); expect(await again).toBe('x');
});
it('restarts the helper when it has produced no output for a long time while requests are pending', async () => {
  vi.useFakeTimers(); const { bridge, children } = setup();
  const long = bridge.request('connect').catch(e => e);
  await vi.advanceTimersByTimeAsync(61000);
  const quick = bridge.request('list').catch(e => e); await vi.advanceTimersByTimeAsync(12000);
  await quick;
  expect(children[0].killed).toBe(true); expect((await long as Error).message).toBeTruthy();
});
it('forwards Bluetooth power changes from the helper and ignores malformed ones', async () => {
  const { bridge, children } = setup(); const events: unknown[] = [];
  bridge.on('adapter', event => events.push(event));
  const ready = bridge.request('adapter'); children[0].reply({ id: 1, result: { present: true, poweredOn: true } });
  expect(await ready).toEqual({ present: true, poweredOn: true });
  children[0].reply({ event: 'adapter', present: true, poweredOn: false });
  children[0].reply({ event: 'adapter', present: true, poweredOn: 'no' });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(events).toEqual([{ present: true, poweredOn: false }]);
});
