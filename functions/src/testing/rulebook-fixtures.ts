/**
 * 요강 해석기(M-AI1) 테스트 픽스처: 실제 KBSA 요강을 사람이 읽고 만든 "모델 출력" 모양의 초안.
 * 실제 요강 파일은 저장소에 넣지 않는다(문장 몇 개만 출처 인용으로 쓴다). docs/05 부록 8 픽스처와 같은 대회.
 */

const KBSA_TIEBREAK = { criteria: ["points", "set_difference", "point_difference", "h2h_wins"], headToHeadMode: "single_pass" };

/** 제45회 전국장애인체육대회 쇼다운 (동호인부): 남자 개인 26명, 여자 개인 23명(와일드카드), 혼성 단체 13팀 */
export const NATIONAL_45TH_DRAFT = {
  tournament: { name: "제45회 전국장애인체육대회 쇼다운", date: "2025-10-31", endDate: "2025-11-02", venue: "부산" },
  rules: {
    scoring: { individual: { winScore: 11, setsToWin: 2, maxSets: 3 }, team: { winScore: 31, setsToWin: 1, maxSets: 1 } },
    roundScoring: { fromRound: 4, individual: { setsToWin: 3, maxSets: 5 } },
    standingsPoints: { system: "match", win: 1, loss: 0 },
    tiebreak: KBSA_TIEBREAK,
    finalRanking: { thirdPlace: "match", outOfRange: "unranked" },
  },
  divisions: [
    {
      key: "men", name: "남자 개인전", kind: "individual", eligibility: { gender: "male", classes: ["B1", "B2", "B3"] }, expectedEntrants: 26,
      format: {
        kind: "quick", groupCount: 7, groupSizes: [4, 4, 3, 4, 4, 3, 4], advancePerGroup: 2,
        wildcards: { rank: 3, count: 2, minGroupSize: 4, criteria: ["win_rate", "set_difference_per_match", "point_difference_per_match"] },
        mainFormat: "knockout", thirdPlace: true, fifthToEighth: "mini_ko",
      },
      rules: { finalRanking: { rankingUpTo: 8 } },
    },
    {
      key: "women", name: "여자 개인전", kind: "individual", eligibility: { gender: "female", classes: ["B1", "B2", "B3"] }, expectedEntrants: 23,
      format: {
        kind: "quick", groupCount: 6, groupSizes: [3, 4, 4, 4, 4, 4], advancePerGroup: 2,
        wildcards: { rank: 3, count: 4, minGroupSize: 4, criteria: ["win_rate", "set_difference_per_match", "point_difference_per_match"] },
        mainFormat: "knockout", thirdPlace: true, fifthToEighth: "mini_ko",
      },
      rules: { finalRanking: { rankingUpTo: 8 } },
    },
    {
      key: "team", name: "혼성 단체전", kind: "team", eligibility: { gender: "any", classes: ["B1", "B2", "B3"] }, expectedEntrants: 13,
      format: { kind: "knockout", thirdPlace: true },
      rules: {
        finalRanking: { rankingUpTo: 4 },
        teamComposition: { rosterMin: 3, rosterMax: 6, lineupMixedGender: true },
      },
    },
  ],
  schedule: {
    days: [
      { date: "2025-10-31", start: "09:00", end: "18:00", breaks: [{ start: "12:00", end: "13:00", label: "점심" }] },
      { date: "2025-11-01", start: "09:00", end: "18:00", breaks: [{ start: "12:00", end: "13:00", label: "점심" }] },
      { date: "2025-11-02", start: "09:00", end: "15:00", breaks: [] },
    ],
    tables: 4, defaultMinutes: { individual: 30, team: 40 }, bufferMinutes: 0,
  },
  citations: [
    { path: "tournament.name", quote: "2025년 제45회 전국장애인체육대회 참 가 요 강", location: "표지", confidence: 0.95 },
    { path: "tournament.date", quote: "2025-10-31~11-02, 부산", location: "대회 개요", confidence: 0.8 },
    { path: "rules.scoring", quote: "모든 경기는 11점제, 3전 2선승제로 진행한다.", location: "쇼다운 경기방법 개인전", confidence: 0.95 },
    { path: "rules.roundScoring", quote: "단, 4강전-결승전은 5세트로 진행한다.", location: "세부경기일정 공통", confidence: 0.8 },
    { path: "rules.standingsPoints", quote: "경기결과: 승(1점), 패(0점)", location: "쇼다운 경기방법 개인전", confidence: 0.95 },
    { path: "rules.tiebreak", quote: "승점 동점일 경우 세트 득실차, 골 득실차, 동점 선수간 승자승 순으로 순위를 결정한다", location: "세부경기일정", confidence: 0.9 },
    { path: "rules.finalRanking", quote: "3·4위전은 반드시 실시", location: "일반사항", confidence: 0.9 },
    { path: "divisions.0", quote: "남 개인전", location: "종별 및 세부종목 표", confidence: 0.95 },
    { path: "divisions.0.format", quote: "각 조 1, 2위(총 14명)와 4명 5개조 3위 중 상위 2명이 16강 토너먼트에 진출한다.", location: "남자 개인전 대진 추첨 결과", confidence: 0.9 },
    { path: "divisions.0.expectedEntrants", quote: "4명 5개조, 3명 2개조", location: "남자 개인전 대진 추첨 결과", confidence: 0.9 },
    { path: "divisions.0.rules", quote: "모든 경기는 순위전을 실시한다.(1위~8위)", location: "일반사항", confidence: 0.85 },
    { path: "divisions.1", quote: "여 개인전", location: "종별 및 세부종목 표", confidence: 0.95 },
    { path: "divisions.1.format", quote: "각 조 1, 2위(총 12명)와 4명 5개조 3위 중 상위 4명이 16강 토너먼트에 진출", location: "여자 개인전 대진 추첨 결과", confidence: 0.9 },
    { path: "divisions.1.expectedEntrants", quote: "4명 5개조, 3명 1개조", location: "여자 개인전 대진 추첨 결과", confidence: 0.9 },
    { path: "divisions.1.rules", quote: "모든 경기는 순위전을 실시한다.(1위~8위)", location: "일반사항", confidence: 0.85 },
    { path: "divisions.2", quote: "혼성 단체전 개인전 중복 참여 가능", location: "종별 및 세부종목 표", confidence: 0.95 },
    { path: "divisions.2.format", quote: "모든 경기는 31점제, 1세트(단세트) 토너먼트 방식으로 진행한다.", location: "쇼다운 경기방법 단체전", confidence: 0.95 },
    { path: "divisions.2.expectedEntrants", quote: "혼성 단체전 13팀", location: "단체전 대진표", confidence: 0.7 },
    { path: "divisions.2.rules", quote: "팀은 3명 ~ 6명으로 구성할 수 있으며 경기는 3명의 선수로 진행된다. 출전선수(3명)는 반드시 혼성으로 구성해야 한다.", location: "쇼다운 경기방법 단체전", confidence: 0.95 },
    { path: "schedule", quote: "2025-10-31~11-02", location: "세부경기일정", confidence: 0.6 },
  ],
  ambiguities: [
    {
      id: "thirdfive", question: "3·4위전도 5세트로 하나요? (요강: '4강전-결승전은 5세트')",
      options: [
        { id: "no", label: "3·4위전은 3세트", set: [{ path: "rules.matchScoring", value: { third_place: { individual: { setsToWin: 2, maxSets: 3 } } } }] },
        { id: "yes", label: "3·4위전도 5세트", set: [{ path: "rules.matchScoring", value: { third_place: { individual: { setsToWin: 3, maxSets: 5 } } } }] },
      ],
      defaultOptionId: "yes", quote: "단, 4강전-결승전은 5세트로 진행한다.", location: "세부경기일정 공통",
    },
  ],
  unsupported: [
    {
      quote: "동일 시․도에 2인 이상이 입선할 때에는 상위자만 채점", location: "채점내규",
      why: "시·도 종합 채점(대회 전체 점수 합산)은 대진·순위 엔진 밖입니다.", workaround: "최종 순위를 내보내 채점표에서 따로 계산합니다.",
    },
  ],
};

/** 2023 전국 어울림 쇼다운대회: 단체 12팀, 3팀 4개조 → 조 1·2위 8강 토너먼트, 1~4위, 어울림 구성(시각장애 2 + 비장애 1) */
export const EOULLIM_2023_DRAFT = {
  tournament: { name: "2023년 전국 어울림 쇼다운대회", date: "2023-11-11", endDate: "", venue: "" },
  rules: {
    scoring: { team: { winScore: 31, setsToWin: 1, maxSets: 1 } },
    finalRanking: { rankingUpTo: 4 },
  },
  divisions: [
    {
      key: "eoullim", name: "어울림부", kind: "team", eligibility: { gender: "any" }, expectedEntrants: 12,
      format: { kind: "quick", groupCount: 4, advancePerGroup: 2, mainFormat: "knockout", thirdPlace: true },
      rules: { teamComposition: { composition: { visuallyImpaired: 2, sighted: 1 } } },
    },
  ],
  schedule: null,
  citations: [
    { path: "tournament.name", quote: "『2023년 전국 어울림 쇼다운대회』", location: "제목", confidence: 0.95 },
    { path: "tournament.date", quote: "2023. 11. 11.(토)", location: "대회 개요", confidence: 0.7 },
    { path: "rules.scoring", quote: "31점 1세트", location: "경기방식", confidence: 0.9 },
    { path: "rules.finalRanking", quote: "1~4위 시상", location: "시상", confidence: 0.7 },
    { path: "divisions.0", quote: "조 추첨(12팀)", location: "조 추첨 결과", confidence: 0.9 },
    { path: "divisions.0.format", quote: "각 조 1, 2위가 8강 토너먼트에 진출", location: "경기방식", confidence: 0.85 },
    { path: "divisions.0.expectedEntrants", quote: "조 추첨(12팀)", location: "조 추첨 결과", confidence: 0.9 },
    { path: "divisions.0.rules", quote: "시각장애인 2명과 비장애인 1명으로 구성", location: "참가자격", confidence: 0.85 },
  ],
  ambiguities: [],
  unsupported: [],
};

/** 2022 WILL-CUP 남자: 28명 4명 6조 + 5명 1조, 1·2위 + 3위 상위 2명을 기록으로 1~16 재순위, 1~4위 */
export const WILLCUP_2022_DRAFT = {
  tournament: { name: "2022 WILL-CUP 쇼다운", date: "2022-09-17", endDate: "", venue: "" },
  rules: {
    tiebreak: { criteria: ["win_rate", "set_difference", "point_difference", "points_scored"], headToHeadMode: "single_pass" },
    finalRanking: { rankingUpTo: 4 },
  },
  divisions: [
    {
      key: "men", name: "남자부", kind: "individual", eligibility: { gender: "male" }, expectedEntrants: 29,
      format: {
        kind: "quick", groupCount: 7, groupSizes: [4, 4, 4, 4, 4, 4, 5], advancePerGroup: 2,
        wildcards: { rank: 3, count: 2, criteria: ["win_rate", "set_difference_per_match", "point_difference_per_match"] },
        mainFormat: "knockout", mainSeeding: "record_seed", thirdPlace: true,
      },
      rules: {},
    },
  ],
  schedule: { days: [{ date: "2022-09-17", start: "09:00", end: "19:00", breaks: [] }], tables: 6, defaultMinutes: { individual: 25 } },
  citations: [
    { path: "tournament.name", quote: "2022 WILL-CUP", location: "제목", confidence: 0.9 },
    { path: "divisions.0.format", quote: "각 조 1·2위와 3위 중 상위 2명, 기록 순으로 16강 대진 (1:16, 8:9 …)", location: "경기방식", confidence: 0.85 },
    { path: "divisions.0.expectedEntrants", quote: "4명 6개조, 5명 1개조", location: "조 편성", confidence: 0.85 },
    { path: "rules.tiebreak", quote: "승률 → 세트 득실 → 골 득실 → 다득점", location: "순위 결정", confidence: 0.9 },
    { path: "rules.finalRanking", quote: "1~4위 시상", location: "시상", confidence: 0.7 },
  ],
  ambiguities: [],
  unsupported: [
    { quote: "참가비는 1인 2만원", location: "참가 신청", why: "대회 운영 정보이며 경기 설정이 아닙니다.", workaround: "공지에 적습니다." },
  ],
};
