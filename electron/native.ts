import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { existsSync } from 'node:fs';

export class NativeBridge extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 0;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private timeouts = 0;
  private lastOutput = Date.now();
  constructor(private root: string, private platform = process.platform, private spawnProcess: typeof spawn = spawn, private fileExists: (file: string) => boolean = existsSync) { super(); }
  private start() {
    if (this.child) return;
    const executable = path.join(this.root, this.platform === 'win32' ? 'MomoBose.Bluetooth.exe' : 'momobose-bluetooth');
    if (!this.fileExists(executable)) throw new Error('Bluetooth helper is missing. Build the native helper or reinstall MomoBose.');
    this.lastOutput = Date.now(); this.timeouts = 0;
    const child = this.spawnProcess(executable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    createInterface({ input: child.stdout }).on('line', line => {
      this.lastOutput = Date.now();
      try {
        const message = JSON.parse(line);
        if (message.event) {
          if (message.event === 'data' && typeof message.hex === 'string' && /^[a-f0-9]*$/i.test(message.hex)) this.emit('data', message.hex);
          if (message.event === 'disconnected') this.emit('disconnected');
          if (message.event === 'adapter' && typeof message.poweredOn === 'boolean') this.emit('adapter', { present: message.present !== false, poweredOn: message.poweredOn });
          return;
        }
        // Any reply, even a late one for a timed-out request, proves the helper is alive.
        if (typeof message.id === 'number') this.timeouts = 0;
        const pending = this.waiting.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer); this.waiting.delete(message.id);
        if (message.error) pending.reject(new Error(message.error)); else pending.resolve(message.result);
      } catch { this.emit('diagnostic', 'Bluetooth helper returned an invalid message.'); }
    });
    child.stderr.on('data', data => this.emit('diagnostic', String(data).slice(0, 1000)));
    const failed = () => {
      if (this.child !== child) return;
      this.child = null;
      for (const entry of this.waiting.values()) { clearTimeout(entry.timer); entry.reject(new Error('Bluetooth helper stopped. Reopen MomoBose and check Bluetooth permissions.')); }
      this.waiting.clear(); this.emit('disconnected');
    };
    child.on('error', failed); child.on('exit', failed);
  }
  async request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    this.start();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('Bluetooth is taking too long. Check permissions and make sure your headphones are on.'));
        // One slow request must not drop the control channel. Restart the helper only
        // when it looks hung: repeated timeouts with no reply, or long total silence.
        this.timeouts++;
        if (this.timeouts >= 3 || Date.now() - this.lastOutput > 60000) this.stop();
      }, method === 'connect' || method === 'reconnectAudio' ? 25000 : 12000);
      this.waiting.set(id, { resolve, reject, timer });
      this.child!.stdin.write(`${JSON.stringify({ id, method, ...params })}\n`, error => {
        if (error) { clearTimeout(timer); this.waiting.delete(id); reject(error); }
      });
    });
  }
  stop() {
    const child = this.child; this.child = null;
    for (const p of this.waiting.values()) { clearTimeout(p.timer); p.reject(new Error('Bluetooth connection closed.')); }
    this.waiting.clear(); child?.kill();
    if (child) this.emit('disconnected');
  }
}
