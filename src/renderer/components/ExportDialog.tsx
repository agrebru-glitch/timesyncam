import { useMemo, useState } from 'react';
import { defaultResolution, defaultTimelineRate, needsResolveTimecode, TIMELINE_PRESETS } from '../../core/fcp7.ts';
import { planExport, type TimelineExport } from '../../core/recorderExport.ts';
import { rateValue } from '../../core/timecode.ts';
import { formatClockTime, formatDate, pluralRu } from '../../core/format.ts';
import { frameWarnings, hasMixedFrameRates, moveToEnd, problemClips } from '../../core/exportOptions.ts';
import { useApp } from '../App.tsx';
import { api } from '../api.ts';

const RESOLUTIONS = [
  { w: 1920, h: 1080, label: 'Full HD 1920×1080' },
  { w: 3840, h: 2160, label: '4K UHD 3840×2160' },
  { w: 4096, h: 2160, label: 'DCI 4K 4096×2160' },
  { w: 1080, h: 1920, label: 'Вертикаль 1080×1920' },
];

// fcp7 — XML для Premiere; resolve-xml — тот же XML для DaVinci: звук по камерам парами к видео. Корзины в файле те же,
// но DaVinci 21.2 папок из них не создаёт (проверено импортом через меню, и с XML по образцу PluralEyes тоже).
type Format = 'fcp7' | 'fcpxml' | 'resolve-xml';
const FORMAT_KEY = 'timesyncam.exportFormat';

function savedFormat(): Format {
  try {
    const v = localStorage.getItem(FORMAT_KEY);
    return v === 'fcp7' || v === 'resolve-xml' ? v : 'fcpxml';
  } catch {
    return 'fcpxml';
  }
}

export function ExportDialog() {
  const { state, dispatch, drift } = useApp();
  const sync = drift.sync!;
  const tz = sync.displayTzOffsetMin;

  const defaults = useMemo(() => {
    const folder = state.cameras.flatMap((c) => c.folders)[0] ?? '';
    const folderName = folder.split(/[\\/]/).filter(Boolean).pop() ?? 'Съёмка';
    const rate = defaultTimelineRate(state.cameras);
    const res = defaultResolution(state.cameras);
    return { name: folderName, rate, res };
  }, [state.cameras]);

  const [name, setName] = useState(defaults.name);
  const [rateKey, setRateKey] = useState(`${defaults.rate.num}/${defaults.rate.den}`);
  const [num, den] = rateKey.split('/').map(Number);
  const frameCount = useMemo(() => frameWarnings(sync, state.audio, { num, den }), [sync, state.audio, num, den]);
  const resOptions = RESOLUTIONS.some((r) => r.w === defaults.res.width && r.h === defaults.res.height)
    ? RESOLUTIONS
    : [{ w: defaults.res.width, h: defaults.res.height, label: `${defaults.res.width}×${defaults.res.height}` }, ...RESOLUTIONS];
  const [resKey, setResKey] = useState(`${defaults.res.width}x${defaults.res.height}`);
  const [busy, setBusy] = useState(false);
  const [format, setFormat] = useState<Format>(savedFormat);
  const [mixedMode, setMixedMode] = useState<'resolve' | 'fcp7'>('resolve');
  const hasRecorder = state.cameras.some((c) => c.clips.some((x) => !x.hasVideo && x.audioChannels > 0 && sync.placements.some((p) => p.clipId === x.id)));


  // Опции — выключены при каждом открытии: раскладку программы они не меняют, только то, что уйдёт в монтажку.
  const problems = useMemo(() => problemClips(state.cameras, state.audio), [state.cameras, state.audio]);
  const problemCount = sync.placements.filter((p) => problems.has(p.clipId)).length;
  const cameraHasAudio = state.cameras.some((c) => c.clips.some((x) => x.hasVideo && x.audioChannels > 0 && sync.placements.some((p) => p.clipId === x.id)));
  const [toEnd, setToEnd] = useState(false);
  const [noCamAudio, setNoCamAudio] = useState(false);
  const [multicam, setMulticam] = useState(false);
  const [precise, setPrecise] = useState(false);
  const [progress, setProgress] = useState({ checking: true, percent: 0 });
  const [stopping, setStopping] = useState(false);
  const [failure, setFailure] = useState('');

  const cams = state.cameras.filter((c) => sync.placements.some((p) => p.cameraId === c.id));
  const clipsCount = sync.placements.length;
  const errors = sync.issues.filter((i) => i.severity === 'error').length;

  const layout = useMemo(() => {
    const [w, h] = resKey.split('x').map(Number);
    const opts: TimelineExport['opts'] = {
      name: 'TimesynCam',
      audioOrder: format === 'resolve-xml' ? 'video' : undefined,
      mixedFrameRateFormat: format === 'resolve-xml' ? mixedMode : undefined,
      rate: { num, den },
      width: w,
      height: h,
      cameraAudio: !(noCamAudio && hasRecorder && cameraHasAudio),
      multicam: multicam && format === 'fcpxml',
      materialOrder: state.materialOrder,
      appliedShifts: new Map(Object.entries(state.audio?.rechecks ?? {})
        .filter(([, r]) => r.applied)
        .map(([id, r]) => [id, r.shift] as const)),
    };
    const job = { cameras: drift.cameras, sync: toEnd && problemCount ? moveToEnd(sync, problems) : sync,
      opts, precise: false, fcpxml: format === 'fcpxml' };
    const mixed = format !== 'fcp7' && hasMixedFrameRates(job.cameras, job.sync, opts.rate);
    let chooseMode = false;
    if (mixed && format === 'resolve-xml') {
      const placed = new Set(job.sync.placements.map(p => p.clipId));
      chooseMode = job.cameras.some(cam => cam.clips.some(c => placed.has(c.id) && needsResolveTimecode(c, opts.rate)));
    }
    return { job, plan: planExport(job), mixed, chooseMode };
  }, [drift.cameras, sync, toEnd, problemCount, problems, resKey, num, den, format, mixedMode, noCamAudio,
    hasRecorder, cameraHasAudio, multicam, state.materialOrder, state.audio]);
  const { plan } = layout;
  const unavailable = plan.blocked || (state.tools && (!state.tools.ffmpeg || !state.tools.ffprobe) ? 'Для создания WAV нужен FFmpeg.' : '');
  const useWav = precise && hasRecorder && !unavailable;
  const cameraMs = useWav ? plan.preciseCameraMs : plan.cameraMs;
  const ms = (value: number) => value.toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' мс';
  const save = async () => {
    setBusy(true);
    setProgress({ checking: true, percent: 0 });
    setFailure('');
    const off = api.onExportProgress(setProgress);
    try {
      localStorage.setItem(FORMAT_KEY, format);
    } catch {
      // запоминать выбор необязательно
    }
    try {
      const safe = (name.trim() || 'TimesynCam').replace(/[\\/:*?"<>|]/g, '_');
      const fileName = `${safe}.${format === 'fcpxml' ? 'fcpxml' : 'xml'}`;
      const job = { ...layout.job, precise: useWav, opts: { ...layout.job.opts, name: name.trim() || 'TimesynCam' } };
      const saved = await api.saveExport(fileName, job, drift.active.map(r => r.outPath!));
      if (saved) {
        dispatch({ type: 'export-open', open: false });
        const info = saved.reused ? `. Готовых WAV использовано повторно — ${saved.reused}` : '';
        dispatch({ type: 'toast', text: 'Таймлиния сохранена' + info, revealPath: saved.path });
      }
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    } finally {
      off();
      setStopping(false);
      setBusy(false);
    }
  };

  return (
    <div className="scrim" onMouseDown={(e) => { if (!busy && e.target === e.currentTarget) dispatch({ type: 'export-open', open: false }); }}>
      <div className="dialog export-dialog" role="dialog" aria-label="Экспорт таймлинии">
        <h2>Экспорт таймлинии</h2>
        <p className="lead">
          {pluralRu(cams.length, 'камера', 'камеры', 'камер')}, {pluralRu(clipsCount, 'клип', 'клипа', 'клипов')} ·{' '}
          {formatDate(sync.start, tz)}, {formatClockTime(sync.start, tz, false)}–{formatClockTime(sync.end, tz, false)}
        </p>
        <fieldset disabled={busy}>
        <div className="field">
          <label htmlFor="ex-name">Название</label>
          <input id="ex-name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="ex-rate">Частота таймлинии</label>
          <select id="ex-rate" value={rateKey} onChange={(e) => setRateKey(e.target.value)}>
            {TIMELINE_PRESETS.map((p) => (
              <option key={p.label} value={`${p.rate.num}/${p.rate.den}`}>
                {p.label} кадров/с{p.rate.num === defaults.rate.num && p.rate.den === defaults.rate.den ? ' — как у камер' : ''}
              </option>
            ))}
          </select>
        </div>
        {frameCount > 0 && (
          <div className="hint" role="status">
            {drift.active.length ? 'До коррекции погрешность по звуку была в один кадр или больше.' : 'Погрешность по звуку в один кадр или больше.'} Проверьте {pluralRu(frameCount, 'клип', 'клипа', 'клипов')} по картинке.
          </div>
        )}
        <div className="field">
          <label htmlFor="ex-res">Разрешение</label>
          <select id="ex-res" value={resKey} onChange={(e) => setResKey(e.target.value)}>
            {resOptions.map((r) => <option key={`${r.w}x${r.h}`} value={`${r.w}x${r.h}`}>{r.label}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="ex-format">Для какой монтажки</label>
          <select id="ex-format" value={format} onChange={(e) => setFormat(e.target.value as Format)}>
            <option value="fcpxml">DaVinci Resolve · FCPXML (стерео)</option>
            <option value="resolve-xml">DaVinci Resolve · XML (звук по каналам)</option>
            <option value="fcp7">Premiere Pro — XML (Final Cut Pro 7)</option>
          </select>
        </div>
        {layout.chooseMode && (
          <div className="field">
            <label htmlFor="ex-mixed-mode">Режим в Resolve</label>
            <select id="ex-mixed-mode" value={mixedMode} onChange={(e) => setMixedMode(e.target.value === 'fcp7' ? 'fcp7' : 'resolve')}>
              <option value="resolve">Resolve</option>
              <option value="fcp7">Final Cut Pro 7</option>
            </select>
          </div>
        )}
        {layout.mixed && (
          <div className="note export-fps" role="status">
            <strong>Разные частоты кадров.</strong>{' '}
            {layout.chooseMode && <>Выберите тот же режим, что в настройках проекта Resolve в поле Mixed frame rate format. </>}
            {layout.chooseMode && mixedMode === 'fcp7'
              ? 'В режиме Final Cut Pro 7 звук может расходиться с изображением. Проверьте начало и конец записи.'
              : <>В новом проекте до импорта выберите {layout.chooseMode ? 'режим Resolve' : 'Mixed frame rate format → Resolve'} и создайте пустую таймлинию.</>}
          </div>
        )}
        {!!state.audio?.driftReview?.length && (
          <div className="drift-option">
            {drift.active.length
              ? 'Как в предпросмотре. Исправлено записей — ' + drift.active.length + ' из ' + state.audio.driftReview.length + '. Не перемещайте папку «TimesynCam Drift».'
              : 'Звук рекордеров — из оригиналов, как в предпросмотре.'}
          </div>
        )}
        <div className="export-options">
          {hasRecorder && <div className="export-sound">
            <div className="export-options-title">Звук рекордеров</div>
            <div className="export-check" aria-live="polite">
              {useWav ? 'Звук сохранится без округления до кадра. Паузы останутся на месте.' :
                <>
                  {plan.pairMs >= 0.1 && <div>Из-за округления сдвиг между микрофонами изменится на величину до {ms(plan.pairMs)}.</div>}
                  {plan.gaps > 0 && <details>
                    <summary>Возможны пропуски звука до {ms(plan.gapMs)}. Проверьте {pluralRu(plan.gaps, 'стык', 'стыка', 'стыков')}.</summary>
                    <div className="export-joins">
                      {plan.risks.map((r, i) => <div key={i}>{formatClockTime(r.at, 0)} · {r.name} · {ms(r.ms)}</div>)}
                    </div>
                  </details>}
                  {!plan.extraLanes && !plan.gaps && plan.pairMs < 0.1 && <div>Дополнительных разрывов между записями нет.</div>}
                </>}
              {plan.extraLanes > 0 && <div>{useWav ? `Оба фрагмента сохранятся. Дополнительных дорожек — ${plan.extraLanes}.` :
                'Границы записей перекрываются. При обычном экспорте конец записи может обрезаться.'}</div>}
              {cameraMs >= 0.1 && <div>Сдвиг относительно звука камер до {ms(cameraMs)}.</div>}
            </div>
            <label className={`check${unavailable ? ' disabled' : ''}`}>
              <input type="checkbox" checked={useWav} disabled={!!unavailable} onChange={e => setPrecise(e.target.checked)} />
              <span>Сохранить точный звук в отдельных WAV
                <span className="hint">{unavailable || <>Каждый микрофон отдельно, без округления до кадра.
                  Готовые WAV используем повторно. Новые сохраним с вашего разрешения в подпапках «TimesynCam Audio …» рядом с исходниками.
                  Если запись собрана из нескольких папок, WAV будет рядом с первым фрагментом.
                  Для полного комплекта нужно около {Math.ceil(plan.bytes / 1e6).toLocaleString('ru-RU')} МБ.</>}</span>
              </span>
            </label>
          </div>}
          <div className="export-options-title">Дополнительно <span className="muted">· по умолчанию выключено</span></div>
          {problemCount > 0 && (
            <label className="check">
              <input type="checkbox" checked={toEnd} onChange={(e) => setToEnd(e.target.checked)} />
              <span>
                Ненайденные клипы — в конец таймлинии
                <span className="hint">
                  {pluralRu(problemCount, 'клип', 'клипа', 'клипов')}, чьё место звук не нашёл, встанут после конца съёмки, каждый на своей дорожке.
                  На таймлинии программы они обведены пунктиром.
                </span>
              </span>
            </label>
          )}
          {hasRecorder && cameraHasAudio && (
            <label className="check">
              <input type="checkbox" checked={noCamAudio} onChange={(e) => setNoCamAudio(e.target.checked)} />
              <span>
                Звук камер заменить звуком рекордеров
                <span className="hint">
                  {format === 'fcpxml'
                    ? 'У видео камер на таймлинии будет только картинка, звук — с дорожек рекордеров. Файлы не меняются, звук камеры можно включить в монтажке.'
                    : 'Дорожек звука камер в XML не будет — только звук рекордеров. Файлы не меняются, звук камеры есть в мастер-клипах корзины.'}
                </span>
              </span>
            </label>
          )}
          <label className={`check ${format === 'fcpxml' ? '' : 'disabled'}`}>
            <input type="checkbox" checked={multicam && format === 'fcpxml'} disabled={format !== 'fcpxml'} onChange={(e) => setMulticam(e.target.checked)} />
            <span>
              Мультикам-клип
              <span className="hint">
                {format === 'fcpxml'
                  ? 'Вместо дорожек — один мультикам-клип: каждая камера и рекордер — ракурсом. Картинка — с первой камеры, звук — с первого рекордера. В Resolve ракурсы переключаются в окне Multicam.'
                  : 'Только для DaVinci Resolve (FCPXML). В Premiere мультикам собирается из дорожек: выделите их и выберите «Create Multi-Camera Source Sequence» по тайм-коду.'}
              </span>
            </span>
          </label>
        </div>
        </fieldset>
        <div className="note">
          Оригиналы сохраняются. Каждая камера — на своей дорожке,
          таймлиния начинается с 00:00:00:00 — с первого клипа съёмки ({rateValue({ num, den }).toFixed(3).replace(/\.?0+$/, '')} к/с).
          {errors > 0 && <><br /><b style={{ color: 'var(--danger)' }}>Есть ошибки ({errors}):</b> накладывающиеся клипы уйдут на дополнительную дорожку камеры.</>}
          {format === 'fcpxml'
            ? <><br />{!multicam && hasRecorder && cameraHasAudio && !noCamAudio && <>При импорте Resolve может изменить порядок звуковых дорожек. Сверяйте их по именам клипов. </>}Звук рекордера можно разместить точнее одного кадра.<br />Resolve: File → Import → Timeline.</>
            : format === 'resolve-xml'
              ? <><br />Звук камер — парами к видео: A1 и A2 — левый и правый канал камеры на V1, дальше вверх по видео; рекордеры — ниже всех. Картинка и звук клипа связаны. В XML каждый канал — на своей дорожке: так устроен формат.{hasRecorder && !useWav && <> Начало WAV округляется до кадра.</>}<br />Resolve: File → Import → Timeline.</>
              : <><br />Звук камер — парами к видео: A1 и A2 — левый и правый канал камеры на V1, дальше по видео; рекордеры — ниже всех. В XML каждый канал звука — на своей дорожке: так устроен формат.{hasRecorder && !useWav && <> Начало WAV округляется до кадра.</>}<br />Premiere Pro: File → Import.</>}
        </div>
        {failure && <div role="alert" className="export-error">{failure}</div>}
        <div className="dialog-actions">
          <button className="btn" disabled={stopping} onClick={() => {
            if (!busy) dispatch({ type: 'export-open', open: false });
            else { setStopping(true); api.cancelExport(); }
          }}>{stopping ? 'Останавливаю…' : 'Отмена'}</button>
          <button className="btn primary" disabled={busy} onClick={save}>{busy ? (useWav ? `${progress.checking ? 'Проверяю' : 'Записываю'} WAV · ${progress.percent}%` : 'Сохраняю…') : format === 'fcpxml' ? 'Сохранить FCPXML' : 'Сохранить XML'}</button>
        </div>
      </div>
    </div>
  );
}
