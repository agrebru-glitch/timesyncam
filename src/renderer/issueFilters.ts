import type { Issue, Severity } from '../core/types.ts';
import type { AudioSyncResult } from '../core/audioSync.ts';

// Снимаем предупреждение только для файлов, у которых есть собственное подтверждение.
export function fileTimeIssues(issues: Issue[], audio: AudioSyncResult | null): Issue[] {
  if (!audio || !issues.some(i => i.fileTime)) return issues;
  const confirmed = new Set(audio.cameras
    .filter(c => c.status === 'confirmed' || c.status === 'applied')
    .flatMap(c => c.anchors.filter(a => a.role === 'confirm' && a.accepted).map(a => a.clipId)));
  const alone = new Set(audio.alone);
  return issues.map(i => {
    const ids = i.fileTime?.clipIds;
    if (!ids?.length) return i;
    const missing = ids.filter(id => !confirmed.has(id) || audio.unsure?.[id] || alone.has(id));
    if (missing.length === ids.length) return i;
    const ok = !missing.length;
    const label = `«${i.fileTime!.name}»`;
    return { ...i, severity: ok ? 'info' : 'warning',
      title: ok ? `${label} — положение подтверждено по звуку` : `${label} — проверьте клипы без подтверждения по звуку (${missing.length})`,
      details: `По звуку подтверждено ${ids.length - missing.length} из ${ids.length}. Время начала оценивалось по дате файла. По ней нельзя судить о точности часов устройства.`,
      actions: [{ kind: 'show-clip', clipId: missing[0] ?? ids[0] }] };
  });
}

export interface IssueFilters {
  severity: Severity | 'all' | 'recheck';
  source: string;
  query: string;
}

export const allIssues: IssueFilters = { severity: 'all', source: '', query: '' };

function normalize(text: string) {
  return text.toLowerCase().replaceAll('ё', 'е');
}

// Поиск учитывает клип из действия «Показать», даже если в заголовке только имя камеры.
// Счётчики относятся к найденным замечаниям до отбора по важности.
export function filterIssues(issues: Issue[], filters: IssueFilters, cameras: Map<string, string>, clips: Map<string, string>) {
  const count = { all: 0, error: 0, warning: 0, info: 0, recheck: 0 };
  const query = normalize(filters.query.trim());
  const visible = issues.filter(i => {
    if (filters.source && filters.source !== (i.cameraId ?? 'general')) return false;
    if (query) {
      const fields = [i.title, i.details, i.cameraId ? cameras.get(i.cameraId) : 'Общее',
        clips.get(i.clipId ?? ''), clips.get(i.recheckClipId ?? '')];
      for (const action of i.actions) {
        if (action.kind === 'show-clip') fields.push(clips.get(action.clipId));
        if (action.kind === 'exclude-clips') for (const id of action.clipIds) fields.push(clips.get(id));
      }
      if (!fields.some(text => text && normalize(text).includes(query))) return false;
    }
    count.all++;
    count[i.severity]++;
    if (i.recheckClipId) count.recheck++;
    return filters.severity === 'all' || filters.severity === i.severity ||
      (filters.severity === 'recheck' && !!i.recheckClipId);
  });
  return { visible, count };
}
