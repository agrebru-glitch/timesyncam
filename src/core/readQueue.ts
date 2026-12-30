// Очередь общая для всех участников одной задачи. Тайм-аут
// инструмента отсчитывается только после того, как дошла очередь файла.
export class ReadQueue {
  private available: number;
  private readonly waiting: (() => void)[] = [];

  constructor(limit: number) {
    this.available = limit;
  }

  async run<T>(read: () => Promise<T>): Promise<T> {
    if (this.available > 0) this.available--;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    try {
      return await read();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.available++;
    }
  }
}

export interface Medium {
  id: string;
  kind: 'ssd' | 'hdd' | 'unknown';
}

// Сначала ждём накопитель, потом общее место. Длинная очередь HDD
// не занимает места, которые нужны SSD или второму физическому диску.
export class MediaQueue {
  private readonly total: ReadQueue;
  private readonly drives = new Map<string, ReadQueue>();
  private readonly slowLimit: number;

  constructor(limit: number, slowLimit: number) {
    this.total = new ReadQueue(limit);
    this.slowLimit = slowLimit;
  }

  run<T>(medium: Medium | undefined, fn: () => Promise<T>): Promise<T> {
    if (medium?.kind === 'ssd') return this.total.run(fn);
    const id = medium?.id ?? '?';
    let drive = this.drives.get(id);
    if (!drive) {
      drive = new ReadQueue(this.slowLimit);
      this.drives.set(id, drive);
    }
    return drive.run(() => this.total.run(fn));
  }
}
