import { useTranslation } from 'react-i18next';
import { knockoutMatchKeys, type FlowStage, type SourceRef, type SourceRefKind } from '@shared/rules/progression';
import { defaultRef } from './flowEditorModel';

/**
 * 자리 하나의 출처 참조 편집 (M1a). 끌어다 놓기 없이 선택 상자만 쓴다.
 * 종류(조 순위 / 순위별 조 간 비교 / 경기 승자·패자 / 참가자 직접 / 부전승)를 고르면 필요한 칸만 나온다.
 * 모든 칸에 "{자리} {항목}" 라벨이 붙는다.
 */
export interface RefEditorProps {
  /** 앞 단계 목록 (참조할 수 있는 단계) */
  earlier: FlowStage[];
  value: SourceRef;
  onChange: (ref: SourceRef) => void;
  idBase: string;
  /** 자리 이름 (예: "1조 2번 자리") */
  label: string;
  participants: Array<{ id: string; name: string }>;
  allowBye: boolean;
  disabled?: boolean;
}

const KINDS: SourceRefKind[] = ['rank', 'bestOfRank', 'match', 'entrant', 'bye'];

export default function RefEditor({ earlier, value, onChange, idBase, label, participants, allowBye, disabled }: RefEditorProps) {
  const { t } = useTranslation();
  const k = 'admin.stageFlow.ref';
  const groupStages = earlier.filter(s => s.groups.length > 0);
  const koStages = earlier.filter(s => s.flow?.generator === 'knockout');
  const kinds = KINDS.filter(kind => (kind === 'bye' ? allowBye : kind === 'match' ? koStages.length > 0 : kind === 'rank' || kind === 'bestOfRank' ? groupStages.length > 0 : participants.length > 0));
  const field = (name: string) => `${idBase}-${name}`;
  const sel = 'input w-full';

  return (
    <div className="flex flex-wrap gap-2 items-end" role="group" aria-label={label}>
      <div className="min-w-40">
        <label htmlFor={field('kind')} className="block text-sm font-semibold">{t(`${k}.kindLabel`, { slot: label })}</label>
        <select id={field('kind')} className={sel} value={value.kind} disabled={disabled}
          onChange={e => onChange(defaultRef(e.target.value as SourceRefKind, earlier, participants))}>
          {!kinds.includes(value.kind) && <option value={value.kind}>{t(`${k}.kinds.${value.kind}`)}</option>}
          {kinds.map(kind => <option key={kind} value={kind}>{t(`${k}.kinds.${kind}`)}</option>)}
        </select>
      </div>

      {(value.kind === 'rank' || value.kind === 'bestOfRank') && (
        <div className="min-w-36">
          <label htmlFor={field('stage')} className="block text-sm font-semibold">{t(`${k}.stage`, { slot: label })}</label>
          <select id={field('stage')} className={sel} value={value.stageId} disabled={disabled}
            onChange={e => {
              const s = groupStages.find(x => x.id === e.target.value);
              if (!s) return;
              onChange(value.kind === 'rank' ? { ...value, stageId: s.id, groupId: s.groups[0]?.id ?? '' } : { ...value, stageId: s.id });
            }}>
            {!groupStages.some(s => s.id === value.stageId) && <option value={value.stageId}>{value.stageId}</option>}
            {groupStages.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
      )}

      {value.kind === 'rank' && (
        <div className="min-w-28">
          <label htmlFor={field('group')} className="block text-sm font-semibold">{t(`${k}.group`, { slot: label })}</label>
          <select id={field('group')} className={sel} value={value.groupId} disabled={disabled}
            onChange={e => onChange({ ...value, groupId: e.target.value })}>
            {(() => {
              const groups = groupStages.find(s => s.id === value.stageId)?.groups ?? [];
              return [
                ...(!groups.some(g => g.id === value.groupId) ? [<option key="cur" value={value.groupId}>{value.groupId || t(`${k}.none`)}</option>] : []),
                ...groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>),
              ];
            })()}
          </select>
        </div>
      )}

      {(value.kind === 'rank' || value.kind === 'bestOfRank') && (
        <div className="w-24">
          <label htmlFor={field('rank')} className="block text-sm font-semibold">{t(`${k}.rank`, { slot: label })}</label>
          <input id={field('rank')} type="number" min={1} className={sel} value={value.rank} disabled={disabled}
            onChange={e => { const n = Math.max(1, Math.floor(Number(e.target.value) || 1)); onChange({ ...value, rank: n }); }} />
        </div>
      )}

      {value.kind === 'bestOfRank' && (
        <div className="w-24">
          <label htmlFor={field('index')} className="block text-sm font-semibold">{t(`${k}.index`, { slot: label })}</label>
          <input id={field('index')} type="number" min={1} className={sel} value={value.index} disabled={disabled}
            onChange={e => { const n = Math.max(1, Math.floor(Number(e.target.value) || 1)); onChange({ ...value, index: n }); }} />
        </div>
      )}

      {value.kind === 'match' && (
        <>
          <div className="min-w-36">
            <label htmlFor={field('stage')} className="block text-sm font-semibold">{t(`${k}.stage`, { slot: label })}</label>
            <select id={field('stage')} className={sel} value={value.stageId} disabled={disabled}
              onChange={e => {
                const s = koStages.find(x => x.id === e.target.value);
                if (!s) return;
                const key = knockoutMatchKeys((s.flow?.slots ?? []).length, s.flow?.rounds, s.flow?.thirdPlace)[0]?.key ?? 'R1-M1';
                onChange({ ...value, stageId: s.id, matchKey: key });
              }}>
              {!koStages.some(s => s.id === value.stageId) && <option value={value.stageId}>{value.stageId}</option>}
              {koStages.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          <div className="min-w-32">
            <label htmlFor={field('match')} className="block text-sm font-semibold">{t(`${k}.match`, { slot: label })}</label>
            <select id={field('match')} className={sel} value={value.matchKey} disabled={disabled}
              onChange={e => onChange({ ...value, matchKey: e.target.value })}>
              {(() => {
                const s = koStages.find(x => x.id === value.stageId);
                const keys = s ? knockoutMatchKeys((s.flow?.slots ?? []).length, s.flow?.rounds, s.flow?.thirdPlace) : [];
                return [
                  ...(!keys.some(x => x.key === value.matchKey) ? [<option key="cur" value={value.matchKey}>{value.matchKey}</option>] : []),
                  ...keys.map(x => <option key={x.key} value={x.key}>{x.thirdPlace ? t(`${k}.thirdPlaceMatch`) : t(`${k}.matchOption`, { round: x.participants === 2 ? t(`${k}.final`) : t(`${k}.roundOf`, { n: x.participants }), n: x.index + 1, key: x.key })}</option>),
                ];
              })()}
            </select>
          </div>
          <div className="min-w-24">
            <label htmlFor={field('outcome')} className="block text-sm font-semibold">{t(`${k}.outcome`, { slot: label })}</label>
            <select id={field('outcome')} className={sel} value={value.outcome} disabled={disabled}
              onChange={e => onChange({ ...value, outcome: e.target.value === 'loser' ? 'loser' : 'winner' })}>
              <option value="winner">{t(`${k}.winner`)}</option>
              <option value="loser">{t(`${k}.loser`)}</option>
            </select>
          </div>
        </>
      )}

      {value.kind === 'entrant' && (
        <div className="min-w-44">
          <label htmlFor={field('entrant')} className="block text-sm font-semibold">{t(`${k}.entrant`, { slot: label })}</label>
          <select id={field('entrant')} className={sel} value={value.id} disabled={disabled}
            onChange={e => { const p = participants.find(x => x.id === e.target.value); if (p) onChange({ kind: 'entrant', id: p.id, name: p.name }); }}>
            {!participants.some(p => p.id === value.id) && <option value={value.id}>{value.name || value.id}</option>}
            {participants.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}
