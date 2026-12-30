import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { allIssues, filterIssues, type IssueFilters } from '../issueFilters.ts';
import { canExport, isScanning } from '../state.ts';
import type { IssueAction } from '../../core/types.ts';
import { formatShift } from '../../core/format.ts';
import { useApp } from '../App.tsx';
import { api } from '../api.ts';
import { playNotifySound } from '../notifySound.ts';
import { buildReport } from '../report.ts';
import { IconAlert, IconCheck, IconError, IconInfo, IconSync } from '../icons.tsx';

export interface IssueView {
  version: number;
  filters: IssueFilters;
  scroll: number;
}

export function ErrorsPage({ saved }: { saved: RefObject<IssueView | null> }) {
  const { state, dispatch, issues, synced, placements, fps } = useApp();

  const page = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<IssueView>(() => saved.current?.version === state.version
    ? saved.current : { version: state.version, filters: allIssues, scroll: 0 });
  const filters = view.version === state.version ? view.filters : allIssues;
  const change = (patch: Partial<IssueFilters>) => {
    setView({ version: state.version, filters: { ...filters, ...patch }, scroll: 0 });
  };
  useLayoutEffect(() => {
    const el = page.current!;
    el.scrollTop = view.scroll;
    return () => { saved.current = { ...view, scroll: el.scrollTop }; };
  }, [saved, view]);

  const run = (a: IssueAction) => {
    if (a.kind === 'open-faq') dispatch({ type: 'tab', tab: 'faq', faqAnchor: a.anchor });
    if (a.kind === 'shift-camera') {
      dispatch({ type: 'shift-camera', cameraId: a.cameraId, deltaSec: a.seconds });
      dispatch({ type: 'toast', text: `Камера сдвинута на ${formatShift(a.seconds, fps)}` });
    }
    if (a.kind === 'exclude-clips') {
      dispatch({ type: 'exclude-clips', cameraId: a.cameraId, clipIds: a.clipIds });
      dispatch({ type: 'toast', text: `Убрано с таймлинии: ${a.clipIds.length}. Файлы на диске не тронуты — вернуть можно в карточке камеры.` });
    }
    if (a.kind === 'show-clip') {
      const p = placements.find((x) => x.clipId === a.clipId);
      dispatch({ type: 'tab', tab: 'sync' });
      dispatch({ type: 'select-clip', clipId: a.clipId });
      if (p) {
        dispatch({ type: 'playhead', at: p.start });
        if (state.viewport) {
          const span = Math.max(60, (p.end - p.start) * 6);
          dispatch({ type: 'viewport', viewport: { start: p.start - span / 3, secPerPx: span / 1100 } });
        }
      }
    }
  };

  const label = (a: IssueAction) => {
    if (a.kind === 'open-faq') return 'Как исправить';
    if (a.kind === 'show-clip') return 'Показать на таймлинии';
    if (a.kind === 'exclude-clips') return 'Убрать с таймлинии';
    return `Сдвинуть на ${formatShift(a.seconds, fps).replace(/:00$/, '')}`;
  };

  const cameraNames = useMemo(() => new Map(state.cameras.map(c => [c.id, c.name])), [state.cameras]);
  const clipNames = useMemo(() => new Map(state.cameras.flatMap(c => c.clips.map(k => [k.id, k.name] as const))), [state.cameras]);
  const camName = (id: string | null) => cameraNames.get(id ?? '') ?? 'Общее';
  const hasClips = state.cameras.some((c) => c.clips.length > 0);

  // Имя с датой и временем, чтобы несколько отчётов не путались.
  const stamp = () => {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  };
  // Расширенный отчёт: один архив со всем, что нужно разобрать съёмку, — звук без видео, сведения, решения.
  // Ход сбора — в общем состоянии: ушли на другую вкладку и вернулись — индикатор на месте.
  const collecting = state.reportRun;
  const setCollecting = (run: { done: number; total: number } | null) => dispatch({ type: 'report-run', run });
  const saveReport = async () => {
    if (state.reportRun) return;
    const clips = state.cameras.flatMap((c) => c.clips.map((k) => ({ camera: c.name, path: k.path, audioChannels: k.audioChannels })));
    setCollecting({ done: 0, total: clips.length + 1 });
    const off = api.onReportProgress((p) => setCollecting(p));
    try {
      const path = await api.saveExtendedReport(`TimesynCam-расширенный-отчёт-${stamp()}.zip`, clips, buildReport(state, issues));
      if (path) {
        playNotifySound('report');
        dispatch({ type: 'toast', text: 'Расширенный отчёт сохранён — отправьте этот архив разработчику', revealPath: path });
      }
    } catch {
      dispatch({ type: 'toast', text: 'Не получилось собрать отчёт — проверьте, что на диске хватает места' });
    } finally {
      off();
      setCollecting(null);
    }
  };

  const busy = isScanning(state) || !!state.audioRun || !!state.qrRun;
  const { visible, count } = filterIssues(issues, filters, cameraNames, clipNames);
  const filtered = !!(filters.query || filters.source || filters.severity !== 'all');
  const order = new Map(state.cameras.map((c, i) => [c.id, i]));
  const groups = [
    { key: 'error', title: 'Исправить до экспорта' },
    { key: 'warning', title: 'Стоит проверить' },
    { key: 'info', title: 'Для сведения' },
  ] as const;
  const sources = new Set(issues.map(i => i.cameraId ?? 'general'));
  const kinds: { key: IssueFilters['severity']; title: string }[] = [
    { key: 'all', title: 'Все замечания' }, ...groups,
    ...((issues.some(i => i.recheckClipId) || filters.severity === 'recheck')
      ? [{ key: 'recheck' as const, title: 'Предложенные сдвиги' }] : []),
  ];
  const syncTab = () => dispatch({ type: 'tab', tab: 'sync' });
  const help = (faqAnchor: string) => dispatch({ type: 'tab', tab: 'faq', faqAnchor });
  const empty = !hasClips && !issues.length;
  const status = busy ? 'Идёт проверка' : empty ? 'Перед съёмкой' : !hasClips ? 'Проверьте исходники' :
    !synced ? 'До синхронизации' : 'После синхронизации';
  const emptyTitle = filtered && issues.length ? 'Ничего не найдено' :
    busy ? 'Проверяем записи' : empty ? 'Добавьте записи с камер и рекордеров' :
    synced ? 'Замечаний нет' : 'Можно запускать синхронизацию';

  const issueRow = (i: (typeof issues)[number]) => {
    const id = i.recheckClipId;
    const review = id ? state.audio?.rechecks?.[id] : undefined;
    const reviewedName = id && clipNames.get(id);
    return (
    <div className="issue" key={i.id}>
      {i.severity === 'error' ? <IconError className="sev error" /> : i.severity === 'warning' ? <IconAlert className="sev warning" /> : <IconInfo className="sev info" />}
      <span className="cam">{camName(i.cameraId)}</span>
      <div>
        <div className="title">{review?.applied ? `Сдвиг применён — ${reviewedName ?? 'проверьте стык'}` : i.title}</div>
        {review && !review.applied && <div className="details">Перед сдвигом проверьте этот клип по звуку и картинке.</div>}
        {review?.applied ? <div className="details">Клип сдвинут на {Math.round(Math.abs(review.shift) * 1000)} мс {review.shift > 0 ? 'позже' : 'раньше'}. Отмена доступна до следующей синхронизации.</div>
          : i.details && <div className="details">{i.details}</div>}
      </div>
      <div className="acts">
        {id && review && <button className="btn small" disabled={!canExport(state)} onClick={() => dispatch({
          type: 'recheck', clipId: id, apply: !review.applied, at: new Date().toISOString(),
        })}>{review.applied ? 'Вернуть обратно' : 'Применить сдвиг'}</button>}
        {i.actions.map((a, k) => (
          <button key={k} className="btn small" onClick={() => run(a)}>{label(a)}</button>
        ))}
      </div>
    </div>
    );
  };

  return (
    <div className="page issues-page" ref={page}>
      <div className="issues-layout">
        <main className="issues-main">
          <div className="issues-title">
            <h1>Замечания</h1>
            {filtered && !!issues.length && <span role="status">Показано {visible.length} из {issues.length}</span>}
          </div>
          <p className="lead">{busy ? 'Список обновится после проверки.' :
            !hasClips ? 'Здесь появятся подсказки по съёмке и синхронизации.' :
            !synced ? 'После синхронизации появятся результаты сверки.' :
            'Проверьте спорные места на таймлинии перед экспортом.'}</p>
          {!visible.length ? (
            <div className="empty-state">
              {synced && !issues.length && !busy ? <IconCheck className="empty-check" /> : <IconSync className={busy ? 'spin' : ''} />}
              <h2>{emptyTitle}</h2>
              {issues.length ? <button className="btn" onClick={() => change(allIssues)}>Сбросить фильтры</button> : <>
                <p>{busy ? 'Можно вернуться на таймлинию и следить за ходом работы.' :
                  empty ? 'На вкладке «Синхронизация» перетащите каждую папку на отдельную дорожку.' :
                  synced ? 'Для контроля послушайте начало и конец длинных записей.' :
                  'Нажмите «Синхронизировать» в верхней панели и выберите способ сверки.'}</p>
                <button className="btn primary" onClick={syncTab}>{empty ? 'Перейти к синхронизации' : 'К таймлинии'}</button>
              </>}
            </div>
          ) : groups.map(g => {
            const rows = visible.filter(i => i.severity === g.key)
              .sort((a, b) => (order.get(a.cameraId ?? '') ?? -1) - (order.get(b.cameraId ?? '') ?? -1));
            if (!rows.length) return null;
            return (
              <details className={`issue-group ${g.key}`} key={g.key} open={g.key !== 'info' || filtered || rows.length === visible.length}>
                <summary>
                  <span className="group-title">{g.title}</span>
                  <span className="group-count">{rows.length}</span>
                </summary>
                <div className="issue-list">{rows.map(issueRow)}</div>
              </details>
            );
          })}
        </main>
        <aside className="issues-side" aria-label="Работа с замечаниями">
          {!!issues.length ? <section>
            <div className="issue-filter-heading">
              <h2>Показать</h2>
              {filtered && <button className="link" onClick={() => change(allIssues)}>Сбросить</button>}
            </div>
            <input type="search" className="select" aria-label="Поиск по замечаниям" placeholder="Клип, камера или текст" value={filters.query}
              onChange={e => change({ query: e.target.value })} />
            <select className="select" aria-label="Источник записи" value={filters.source} onChange={e => change({ source: e.target.value })}>
              <option value="">Все источники</option>
              {state.cameras.filter(c => sources.has(c.id)).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              {sources.has('general') && <option value="general">Общее</option>}
            </select>
            {kinds.map(({ key, title }) => (
              <button key={key} className={`issue-filter ${key}`} aria-pressed={filters.severity === key}
                onClick={() => change({ severity: key })}>
                {title}<span>{count[key]}</span>
              </button>
            ))}
          </section> : <section>
            <h2>{status}</h2>
            <p>{empty ? 'До съёмки проверьте часы и звук. Если камеры стоят далеко друг от друга, снимите экран синхронизации.' :
              'Проверьте хлопок или движение губ на нескольких камерах. На длинной записи сравните начало и конец.'}</p>
            <button className="link" onClick={() => help(empty ? 'basics' : 'timeline')}>
              {empty ? 'Как настроить камеры' : 'Как проверить стыки'}
            </button>
          </section>}
          {(hasClips || collecting) && <section>
            <h2>Расширенный отчёт</h2>
            <p>Архив содержит звук без видео и сведения обо всём проекте. Фильтры на отчёт не влияют. Понадобится около 20 МБ на час записи.</p>
            <button className="btn" onClick={() => void saveReport()} disabled={!hasClips || !!collecting}>
              {collecting ? `Собираю отчёт ${collecting.done} из ${collecting.total}…` : 'Сохранить расширенный отчёт'}
            </button>
          </section>}
        </aside>
      </div>
    </div>
  );
}
