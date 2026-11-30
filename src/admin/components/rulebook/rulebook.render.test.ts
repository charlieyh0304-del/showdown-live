/**
 * 요강 해석 검토 화면 (M-AI1): 쉬운 말 요약·출처·확인이 필요한 점·자동으로 하지 못하는 조건·모의 실행 문장(ko/en, 빠진 키 없음),
 * 접근성 마크업(제목, 라디오 묶음 legend, 오류 요약 role=alert, 확인 칸 label), 관리자 수정·선택 반영.
 */
import { describe, it, expect, vi } from 'vitest';

// CI에는 Firebase 환경변수가 없다 (검토 화면은 Firebase를 쓰지 않지만 공용 모듈이 불러올 수 있다)
vi.mock('../../../shared/config/firebase', () => ({ database: {}, auth: { currentUser: null }, authReady: Promise.resolve(), default: {} }));

import { createElement as h, createRef } from 'react';
import { renderToString } from 'react-dom/server';
import { tFor, RAW_KEY } from '@shared/i18n/testing';
import { parseDraft } from '@shared/rules/rulebookDraft';
import RulebookReview from './RulebookReview';
import { apiErrorText, buildReview, citationText, currentDraft, editedDraft, issueLabel, nextStepTexts } from './rulebookReviewModel';

const raw = {
  tournament: { name: '제45회 체전 쇼다운', date: '2025-10-31', endDate: '2025-11-02', venue: '부산' },
  rules: { scoring: { individual: { winScore: 11, setsToWin: 2, maxSets: 3 } }, tiebreak: { criteria: ['points', 'set_difference', 'point_difference', 'h2h_wins'] } },
  divisions: [
    { key: 'men', name: '남자 개인전', kind: 'individual', eligibility: { gender: 'male', classes: ['B1', 'B2', 'B3'] }, expectedEntrants: 26,
      format: { kind: 'quick', groupCount: 7, groupSizes: [4, 4, 3, 4, 4, 3, 4], advancePerGroup: 2, wildcards: { rank: 3, count: 2, minGroupSize: 4 }, mainFormat: 'knockout', thirdPlace: true, fifthToEighth: 'mini_ko' },
      rules: { finalRanking: { rankingUpTo: 8 } } },
    { key: 'team', name: '혼성 단체전', kind: 'team', eligibility: { gender: 'any' }, expectedEntrants: 13, format: { kind: 'knockout', thirdPlace: true },
      rules: { finalRanking: { rankingUpTo: 4 }, teamComposition: { rosterMin: 3, rosterMax: 6, lineupMixedGender: true } } },
  ],
  schedule: { days: [{ date: '2025-10-31', start: '09:00', end: '18:00', breaks: [{ start: '12:00', end: '13:00', label: '점심' }] }, { date: '2025-11-01', start: '09:00', end: '18:00' }], tables: 4, defaultMinutes: { individual: 30, team: 40 } },
  citations: [
    { path: 'tournament.name', quote: '제45회 전국장애인체육대회', location: '표지', confidence: 0.95 },
    { path: 'divisions.0.format', quote: '4명 5개조 3위 중 상위 2명', location: '추첨 결과', confidence: 0.4 },
  ],
  ambiguities: [{ id: 'adv', question: '본선 진출은 조 몇 위까지인가요?', quote: '각 조 1, 2위', location: '경기방법', defaultOptionId: 'two', options: [
    { id: 'two', label: '조 2위까지', set: [{ path: 'divisions.0.format.advancePerGroup', value: 2 }] },
    { id: 'one', label: '조 1위만', set: [{ path: 'divisions.0.format.advancePerGroup', value: 1 }, { path: 'divisions.0.format.wildcards', value: null }] },
  ] }],
  unsupported: [{ quote: '동일 시·도 2인 이상 입선 시 상위자만 채점', location: '채점내규', why: '종합 채점은 대진 밖', workaround: '최종 순위를 내보내 따로 계산' }],
};

const original = parseDraft(raw).draft;

describe('review model', () => {
  it.each(['ko', 'en'] as const)('%s: every summary, citation, issue and dry-run text is translated', lng => {
    const t = tFor(lng);
    const r = buildReview(original, {}, {}, t, 'seed');
    expect(r.errors).toEqual([]);
    expect(r.canApply).toBe(true);
    const texts = [
      ...r.divisions.flatMap(d => [d.meta, d.groups, ...d.flow, d.match, d.standings, d.ranking, d.team, citationText(d.citation, t), citationText(d.formatCitation, t)]),
      ...r.warnings.map(i => issueLabel(i, r.draft, t)),
      ...nextStepTexts(r.draft, t),
      apiErrorText({ code: 'file_encrypted' }, t), apiErrorText({ code: 'tester_daily_limit', limit: 30 }, t), apiErrorText({ error: 'x', code: 'zzz' }, t),
    ].filter(Boolean);
    for (const s of texts) expect(s, s).not.toMatch(RAW_KEY);
    expect(r.divisions[0].groups).toMatch(/7/);
    expect(r.divisions[1].team).toMatch(/3/);
    expect(r.warnings.some(i => i.code === 'low_confidence')).toBe(true);
    expect(r.dryRun?.divisions.map(d => d.placed)).toEqual([8, 4]);
  });

  it('admin edits and ambiguity choices are applied to the original draft (edits sent as the draft, choices separately)', () => {
    const t = tFor('ko');
    const edits = { name: '  새 이름 ', divisionNames: { 1: '단체전' } };
    expect(editedDraft(original, edits).tournament.name).toBe('새 이름');
    expect(editedDraft(original, edits).divisions[0].format).toMatchObject({ advancePerGroup: 2 });
    const cur = currentDraft(original, edits, { adv: 'one' }).draft;
    expect(cur.divisions[0].format).toMatchObject({ advancePerGroup: 1 });
    expect(cur.divisions[1].name).toBe('단체전');
    const r = buildReview(original, edits, { adv: 'one' }, t);
    expect(r.dryRun?.divisions[0].stages.find(s => s.id === 'men_main')?.matches).toBeLessThan(16);
  });

  it('errors block applying and are listed in plain language', () => {
    const t = tFor('ko');
    const r = buildReview(original, { divisionNames: { 1: '남자 개인전' } }, {}, t);
    expect(r.canApply).toBe(false);
    expect(r.dryRun).toBeNull();
    expect(r.errors.map(i => issueLabel(i, r.draft, t)).join(' ')).toContain("부 이름 '남자 개인전'");
  });
});

describe('review screen markup', () => {
  const render = (over: Record<string, unknown> = {}) => {
    const t = tFor('ko');
    const review = buildReview(original, {}, {}, t);
    return renderToString(h(RulebookReview, {
      review, original, edits: {}, choices: {}, meta: { model: 'claude-opus-5-5', repaired: true, examplesUsed: 1, extraction: { kind: 'hwp', chars: 1200, warnings: [] } },
      confirmed: false, applying: false, applyError: '', summaryRef: createRef<HTMLDivElement>(), headingRef: createRef<HTMLHeadingElement>(),
      onEdit: () => undefined, onChoice: () => undefined, onConfirmed: () => undefined, onApply: () => undefined, ...over,
    }));
  };

  it('headings, radio group with legend and preselected default, unsupported list, dry run, confirm checkbox label', () => {
    const html = render();
    expect(html).toContain('id="rulebook-review-title"');
    expect(html).toMatch(/<fieldset[^>]*aria-describedby="rulebook-amb-adv-quote"/);
    expect(html).toContain('<legend');
    expect(html).toContain('본선 진출은 조 몇 위까지인가요?');
    const radios = html.match(/<input type="radio"[^>]*>/g) ?? [];
    expect(radios).toHaveLength(2);
    expect(radios.find(x => x.includes('value="two"'))).toContain('checked');
    expect(radios.find(x => x.includes('value="one"'))).not.toContain('checked');
    // 렌더 테스트에는 문구 파일이 없어 키가 그대로 나온다: 지원하지 않는 조건 항목이 그려지는지만 본다
    expect(html).toContain('admin.rulebook.unsupported.workaround');
    expect(html).toContain('id="rulebook-dryrun"');
    expect(html).toMatch(/<label[^>]*>\s*<input type="checkbox"/);
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('draggable');
  });

  it('apply error shows an alert summary that can take focus', () => {
    const html = render({ applyError: '확인 칸을 먼저 체크하세요.' });
    expect(html).toMatch(/tabindex="-1" role="alert"/);
    expect(html).toContain('확인 칸을 먼저 체크하세요.');
  });

  it('applying a blocked draft is announced (button disabled state exposed with aria-disabled)', () => {
    const html = render({ review: buildReview(original, { divisionNames: { 1: '남자 개인전' } }, {}, tFor('ko')) });
    expect(html).toMatch(/aria-disabled="true"/);
    expect(html).toMatch(/role="alert"/);
  });
});
