import { useEffect, useRef, useState } from 'react';
import type { SyncPhase } from '../../core/audioSync.ts';
import { api } from '../api.ts';
import { IconCheck, IconPause, IconPlay, IconSync, IconX } from '../icons.tsx';
import type { State, SyncMode } from '../state.ts';

type Run = NonNullable<State['audioRun']>;
const steps = ['Подготовка файлов', 'Анализ звука', 'Поиск совпадений', 'Проверка сдвигов'];
const phases: Record<SyncPhase, [number, string, string]> = {
  disks: [0, 'Проверка дисков', ''],
  reading: [1, 'Чтение', 'Файлы'],
  pairs: [2, 'Сравнение', 'Пары'],
  wave: [3, 'Звуковые волны', 'Связи'],
  layout: [3, 'Расстановка клипов', ''],
  baseline: [3, 'Исходные позиции', 'Точки'],
  refine: [3, 'Уточнение', 'Точки'],
  spectral: [3, 'Сверка частот', 'Клипы'],
  long: [3, 'Длинные записи', 'Записи'],
  drift: [3, 'Проверка дрейфа', 'Записи'],
  finish: [3, 'Подготовка результата', ''],
};

function clock(seconds: number) {
  const t = Math.max(0, Math.floor(seconds));
  const pad = (n: number) => String(n).padStart(2, '0');
  return (t >= 3600 ? Math.floor(t / 3600) + ':' : '') + pad(Math.floor(t / 60) % 60) + ':' + pad(t % 60);
}

export function SyncDetails({ run, mode }: { run: Run; mode: SyncMode }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const paused = run.activity?.pause === 'paused';
  const percent = Math.round(run.frac * 100);
  return (
    <div className="sd-trigger" onMouseEnter={() => setOpen(true)}
      onMouseLeave={e => { if (!e.currentTarget.querySelector(':focus-visible')) setOpen(false); }}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
      onKeyDown={e => {
        if (e.key === 'Escape') {
          trigger.current?.focus();
          setOpen(false);
          e.stopPropagation();
        }
      }}>
      <button ref={trigger} className={'btn busy' + (paused ? ' paused' : '')}
        style={{ '--progress': percent + '%' } as React.CSSProperties}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? 'sync-details' : undefined}
        onFocus={() => setOpen(true)} onClick={() => setOpen(true)}>
        {paused ? <IconPause /> : <IconSync className="icon spin" />}
        <span>{paused ? 'На паузе' : 'Сверяю звук'}{run.total ? ' ' + percent + ' %' : '…'}</span>
      </button>
      {open && <Panel run={run} mode={mode} percent={percent} />}
    </div>
  );
}

function Panel({ run, mode, percent }: { run: Run; mode: SyncMode; percent: number }) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(performance.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const a = run.activity;
  const [current, action, unit] = phases[a?.phase ?? 'disks'];
  const paused = a?.pause === 'paused';
  const pending = a?.pause === 'pausing';
  const stale = !paused && now - run.updated > 8000;
  const elapsed = ((paused ? run.updated : Math.max(now, run.updated)) - run.started - run.pausedMs) / 1000;
  const stageSeconds = (run.updated - run.phaseStarted) / 1000;
  // Файлы, сравнения и точные измерения стоят по-разному. Скорость
  // одного шага нельзя переносить на оставшуюся часть всей синхронизации.
  const remaining = a && !a.pause && !stale && stageSeconds >= 6 && a.completed >= 4 &&
    a.completed < a.count && a.completed >= .05 * a.count
    ? Math.ceil(stageSeconds / a.completed * (a.count - a.completed)) : null;
  const detail = a && a.count > 0 ? unit + ' · ' + Math.min(a.count, Math.floor(a.completed) + (a.phase === 'drift' ? 1 : 0)) + ' из ' + a.count : '';
  const speed = !a || !(a.fast + a.cautious) ? 'Проверка дисков' :
    a.fast && a.cautious ? 'Смешанное чтение' : a.fast ? 'Быстрое чтение' : 'Щадящее чтение';
  return (
    <div id="sync-details" role="dialog" aria-label="Ход синхронизации">
      <div className="sd-panel">
        <div className="sd-row">
          <span className="sd-heading">Синхронизация</span>
          <span className={'sd-status' + (a?.pause ? ' waiting' : '')}>
            {paused ? 'На паузе' : pending ? 'Завершаю чтение' : 'В работе'}
          </span>
        </div>
        <strong className="sd-mode">{mode === 'control' ? 'Контрольный кадр + тайм-код + звук' : 'Тайм-код + звук'}</strong>
        <div className="sd-row sd-progress">
          <strong>{percent}%</strong>
          <span>{remaining ? 'До конца этапа ≈ ' + clock(remaining) : 'Прошло ' + clock(elapsed)}</span>
        </div>
        <div className="sd-bar" role="progressbar" aria-label="Общий прогресс" aria-valuenow={percent}>
          <span style={{ width: percent + '%' }} />
        </div>
        <div className="sd-row sd-action">
          <span>{detail || (paused ? 'На паузе' : 'Синхронизация')}</span>
          <span className="sd-phase">{action}</span>
        </div>
        <div className="sd-row sd-file">
          <span dir="auto">{a?.file || (paused ? 'Чтение приостановлено' : steps[current])}</span>
          {a?.fileSeconds !== undefined && !!a.duration &&
            <span>{clock(Math.min(a.duration, a.fileSeconds))} / {clock(a.duration)}</span>}
        </div>
        <ol className="sd-steps">
          {steps.map((step, i) => <li key={step} className={i < current ? 'complete' : i === current ? 'current' : ''}
            aria-label={i < current ? step + ', завершено' : undefined} aria-current={i === current ? 'step' : undefined}>
            <span className="sd-marker" aria-hidden="true">{i < current ? <IconCheck /> : i === current ? (paused ? <IconPause /> : <i className="spin" />) : i + 1}</span>
            {step}
            {i === current && current < 3 && a && a.count > 0 && <span className="sd-count">
              {Math.floor(100 * a.completed / a.count)}%
            </span>}
          </li>)}
        </ol>
        <div className="sd-row sd-stats">
          <span>Читается · {a?.active ?? 0}</span><span>В очереди · {a?.waiting ?? 0}</span><span title={a ? 'Быстрое чтение · ' + a.fast + '     Щадящее · ' + a.cautious : undefined}>{speed}</span>
        </div>
        {stale && <div className="sd-stale">Последнее обновление {clock((now - run.updated) / 1000)} назад</div>}
        <div className="sd-actions">
          <button className={'btn' + (paused ? ' primary' : '')} onClick={() => void api.pauseSync(!paused)} disabled={pending}>
            {paused ? <IconPlay /> : <IconPause />}{paused ? 'Продолжить' : pending ? 'Приостанавливаю…' : 'Пауза'}
          </button>
          <button className="btn" onClick={() => void api.cancelSync()}><IconX />Остановить</button>
        </div>
      </div>
    </div>
  );
}
