// Короткие звуковые сигналы об окончании долгих операций (синхронизация, сбор отчёта).
// Используют Web Audio API без внешних файлов; в среде без звука (тесты, headless) безопасно молчат.

export type NotifyKind = 'sync' | 'report';

let sharedCtx: AudioContext | null = null;

function getContext(): AudioContext | null {
  if (typeof AudioContext === 'undefined') return null;
  try {
    if (!sharedCtx) sharedCtx = new AudioContext();
    return sharedCtx;
  } catch {
    return null;
  }
}

export function playNotifySound(kind: NotifyKind): void {
  const ctx = getContext();
  if (!ctx) return;
  try {
    const start = () => {
      const now = ctx.currentTime + 0.01;
      // Мягкий двухтоновый сигнал: для синхронизации — восходящая квинта, для отчёта — спокойный двойной тон.
      const notes = kind === 'sync' ? [523.25, 659.25, 783.99] : [587.33, 783.99];
      notes.forEach((freq, i) => {
        const t = now + i * 0.095;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, t);
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(0.11, t + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.25);
      });
    };
    if (ctx.state === 'running') start();
    else void ctx.resume().then(start).catch(() => undefined);
  } catch {
    // звук уведомления необязателен
  }
}
