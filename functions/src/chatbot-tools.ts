import type { Tool } from "@anthropic-ai/sdk/resources/messages";
import { getTournamentRankings } from "./handlers/rankings";
import {
  listTournaments, getTournament, listPlayers, listMatches,
  listCourts, listReferees, getSchedule, listTeams,
} from "./handlers/reads";
import {
  addCourt, deleteCourt, updateCourt,
  addReferee, deleteReferee, updateReferee, bulkAssignReferees,
  updatePlayer, addTeam, updateTeam, deleteTeam, resetSchedule,
} from "./handlers/crud";
import { createTournament, updateTournament, updateRules, deleteTournament } from "./handlers/tournaments";
import { addMatch, updateMatch, deleteMatch } from "./handlers/matches";
import { addPlayersBulk, deletePlayer } from "./handlers/players";
import { generateRoundRobin, shiftSchedule, moveMatchesToCourt, generateSchedule } from "./handlers/schedule";
import { explainScheduleTool, pinMatch, recomputeSchedule, setScheduleConfig, swapMatches } from "./handlers/schedule-engine";
import { setupRandomTeamLeague } from "./handlers/setup-random";
import { setupFullTournament } from "./handlers/setup-full";
import { simulateMatches } from "./handlers/simulate";
import { generateFinals } from "./handlers/generate-finals";
import { createTeamLeague } from "./handlers/create-team-league";
import { createIndividualTournament } from "./handlers/create-individual-tournament";
import { runFullSimulation } from "./handlers/run-full-simulation";
import { setTeamRoster, submitLineup } from "./handlers/team-roster";
import {
  decideTie, drawRandomTeams, importGlobalPlayers, listAdvancementConflicts, listAuditLog, moveGroupMemberTool, recordMatchOutcome,
  recordMatchResult, rescheduleMatch, resolveAdvancementConflict, setBracketSlot, setPlayerBirthYear, setSampleNames, setTopSeeds,
} from "./handlers/admin-ops";
import { CONFIRMABLE_TOOLS } from "./chatbot-confirm";
import { DIVISION_REQUIRED_TOOLS, DIVISION_TOOLS } from "./chatbot-divisions";
import { addDivisionTool, listDivisionsTool, removeDivisionTool, setDivisionEntriesTool, updateDivisionTool } from "./handlers/divisions";
import { applyRulebookDraft, interpretRulebookTool } from "./handlers/rulebook";
import { anthropicApiKey, anthropicRulebookClient, rulebookModelsFor } from "./lib/anthropic-client";
import { firebaseRulebookStore } from "./lib/rulebook-store";
import { currentActor } from "./lib/actor";
import { defineStageFlow, drawGroupsTool, generateNextStage, getStageFlow, overrideFlowSlot, setFinalPlace, setStageSeeds } from "./handlers/stage-flow";

// ===== Tool Definitions for Claude =====

export const TOOL_DEFINITIONS: Tool[] = [
  // --- Read ---
  {
    name: "list_tournaments",
    description: "대회 목록 조회. Returns array of tournaments with id, name, date, status, type.",
    input_schema: { type: "object" as const, properties: {}, required: [] },
  },
  {
    name: "get_tournament",
    description: "특정 대회 상세 정보 조회.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string", description: "대회 ID" } },
      required: ["tournamentId"],
    },
  },
  {
    name: "list_players",
    description: "선수 목록 조회. tournamentId가 있으면 해당 대회 선수, 없으면 전역 선수.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string", description: "대회 ID (선택)" } },
      required: [],
    },
  },
  {
    name: "list_matches",
    description: "경기 목록 조회. status로 필터 가능 (pending, in_progress, completed).",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        status: { type: "string", description: "pending | in_progress | completed (선택)" },
      },
      required: ["tournamentId"],
    },
  },
  {
    name: "list_courts",
    description: "경기장(코트) 목록 조회.",
    input_schema: { type: "object" as const, properties: {}, required: [] },
  },
  {
    name: "list_referees",
    description: "심판 목록 조회.",
    input_schema: { type: "object" as const, properties: {}, required: [] },
  },
  {
    name: "get_schedule",
    description: "스케줄 조회.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" } },
      required: ["tournamentId"],
    },
  },
  {
    name: "get_tournament_rankings",
    description: "대회 순위 조회. 완료된 경기 기반으로 1위부터 최하위까지 전체 순위 반환. 1위/우승자/순위/결과/누가 이겼는지 등 모든 순위 관련 질문에 사용. 본선/순위결정전/조별리그 결과 포함.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string", description: "대회 ID" },
        topN: { type: "number", description: "상위 N명만 반환 (기본: 전체)" },
      },
      required: ["tournamentId"],
    },
  },

  // --- Write: Tournament ---
  /* INTERNAL - called by workflow tools
  {
    name: "create_tournament",
    description: "단순 대회 생성 (조편성/대진 없음). 복잡한 대회는 setup_full_tournament 사용. 동일 이름 대회 중복 생성 차단.",
    input_schema: {
      type: "object" as const,
      properties: {
        name: { type: "string", description: "대회 이름" },
        date: { type: "string", description: "YYYY-MM-DD" },
        endDate: { type: "string", description: "YYYY-MM-DD (선택)" },
        type: { type: "string", enum: ["individual", "team", "randomTeamLeague"], description: "대회 유형" },
        formatType: { type: "string", enum: ["round_robin", "single_elimination", "group_knockout", "manual"], description: "대진 방식" },
        winScore: { type: "number", description: "세트 목표 점수 (기본: 개인 11, 단체 31)" },
        setsToWin: { type: "number", description: "이겨야 하는 세트 수 (3세트제=2, 5세트제=3. 기본: 개인 2, 단체 1)" },
      },
      required: ["name", "date", "type"],
    },
  },
  */
  /* INTERNAL - called by workflow tools
  {
    name: "setup_full_tournament",
    description: "대회 생성. type=individual(개인전): players 사용. type=team(팀전/팀 리그전): teams 사용. teams 예시: [{name:'전남', memberNames:['안윤환','이종경','박다슬'], coachName:'고성순'}]. 사용자가 지정한 팀 구성을 그대로 teams에 전달. 코치는 coachName, memberNames에 넣지 않음. 동일 이름 중복 차단.",
    input_schema: {
      type: "object" as const,
      properties: {
        name: { type: "string", description: "대회 이름" },
        date: { type: "string", description: "시작일 YYYY-MM-DD" },
        endDate: { type: "string", description: "종료일 (선택)" },
        type: { type: "string", enum: ["individual", "team"], description: "individual=개인전, team=팀전(팀 리그전 포함). 팀전 시 반드시 teams 파라미터로 팀별 선수 전달." },
        players: { type: "array", items: { type: "object", properties: { name: { type: "string" }, club: { type: "string" }, class: { type: "string" }, gender: { type: "string" } }, required: ["name"] }, description: "개인전 선수 목록" },
        teams: { type: "array", items: { type: "object", properties: { name: { type: "string" }, memberNames: { type: "array", items: { type: "string" } }, coachName: { type: "string" } }, required: ["name"] }, description: "팀전 팀 목록 (팀 이름 + 팀원 + 코치)" },
        groupCount: { type: "number", description: "조 수 (예: 8)" },
        advancePerGroup: { type: "number", description: "조당 본선 진출 수 (예: 2)" },
        seeds: { type: "array", items: { type: "string" }, description: "탑시드 이름 (개인전: 선수명, 팀전: 팀명)" },
        qualifyingWinScore: { type: "number", description: "예선 승리 점수 (개인전 기본 11, 팀전 기본 31)" },
        qualifyingSetsToWin: { type: "number", description: "예선 세트 (3세트=2, 5세트=3, 팀전 기본 1)" },
        finalsFormat: { type: "string", enum: ["single_elimination", "double_elimination"], description: "본선 방식" },
        thirdPlace: { type: "boolean", description: "3/4위 결정전" },
        fifthToEighth: { type: "boolean", description: "5~8위 결정전" },
        classificationGroups: { type: "boolean", description: "하위 순위 결정전" },
      },
      required: ["name", "date", "type", "groupCount"],
    },
  },
  */
  {
    name: "update_tournament",
    description: "대회 정보 수정. 변경할 필드만 전달. 순위 표시 범위(rankingUpTo) 변경, 3/4위/5-8위/하위순위결정전 활성화 변경, 시간 제한(timeLimitMinutes·timeLimitUnit·goldenGoalMode, stageId로 단계별)·IBSA 승인 대회(ibsaSanctioned) 설정 등 가능.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        name: { type: "string" },
        date: { type: "string" },
        status: { type: "string", enum: ["draft", "registration", "in_progress", "paused", "completed"] },
        rankingUpTo: { type: "number", description: "순위 표시 범위 (N위까지만 표시). 예: 8 → 1~8위만" },
        outOfRange: { type: "string", enum: ["unranked", "joint_round", "record"], description: "순위 산출 범위 밖 처리: unranked 순위 없음(도달 라운드 표시) / joint_round 같은 라운드 공동 / record 예선 성적순 (rules.finalRanking.outOfRange)" },
        thirdPlace: { type: "boolean", description: "3/4위 결정전 활성화" },
        fifthToEighth: { type: "boolean", description: "5~8위 결정전 활성화" },
        classificationGroups: { type: "boolean", description: "9위 이하 하위 순위결정전 활성화" },
        timeLimitMinutes: { type: "number", description: "경기 시간 제한(분). 0 = 시간 제한 없음. stageId를 주면 그 스테이지만 (예: 본선만 시간 제한)" },
        timeLimitUnit: { type: "string", enum: ["per_set", "per_match"], description: "시간 제한 단위: per_set(세트마다) / per_match(경기 전체)" },
        goldenGoalMode: { type: "string", enum: ["next_point", "goal_only"], description: "시간 만료 시 동점이면 골든골: next_point(다음 1점, 반칙 포함, IBSA) / goal_only(다음 골만)" },
        ibsaSanctioned: { type: "boolean", description: "IBSA 승인 대회 여부 (승인 대회는 시간 제한 금지 — 관리자 화면 경고)" },
        stageId: { type: "string", description: "시간 제한·단체전 규칙을 적용할 스테이지 ID (없으면 대회 전체)" },
        teamComposition: {
          type: "object",
          description: "단체전 명단·교체 규칙 (바꿀 항목만). 기본 IBSA: 등록 3~6명, 코트 위 혼성, 경기당 교체 1회(기술·의료 사유), 교체 선수가 서브 자리 승계, 빠진 선수 재투입 금지, 교체 선수 없이 부상이면 경기 포기",
          properties: {
            rosterMin: { type: "number" }, rosterMax: { type: "number" },
            delegationMax: { type: "number", description: "선수+관계자 최대 인원 (0 = 제한 없음)" },
            lineupMixedGender: { type: "boolean", description: "코트 위 혼성 의무" },
            composition: { type: "object", properties: { visuallyImpaired: { type: "number" }, sighted: { type: "number" } }, description: "코트 위 정확한 구성 (예: 어울림 {visuallyImpaired:2, sighted:1}). 둘 다 0 = 없음" },
            substitutionsPerMatch: { type: "number" },
            substitutionReasons: { type: "string", enum: ["technical_medical", "any"] },
            substituteKeepsSlot: { type: "boolean" },
            replacedMayReturn: { type: "boolean" },
            noSubstituteInjury: { type: "string", enum: ["retirement", "manual"] },
          },
        },
      },
      required: ["tournamentId"],
    },
  },

  {
    name: "update_rules",
    description: "경기 규칙 바꾸기 (대회 전체 또는 stageId 스테이지). 승점 체계(pointsPreset 또는 standingsPoints), 동률 기준(tiebreakPreset 또는 tiebreakCriteria 순서 자유 + restartForRemaining + unresolved), 경기 포기(기권) 처리(retirementMode), 조 불참 처리(dnpGroupPolicy), 시간 종료 처리(timeExpiryMode, 경기 전체 시간 제한일 때), 경기별 점수 규칙(matchScoring: 결승만 5세트 등). 바꿀 항목만 전달. 프리셋은 시작점이며 연맹 형식이 표준이 아니다.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        stageId: { type: "string", description: "이 스테이지만 (없으면 대회 전체)" },
        pointsPreset: { type: "string", enum: ["win_loss", "three_one_zero", "ec2008", "team_league", "per_set"], description: "승점 프리셋: win_loss 1/0, three_one_zero 3/1/0, ec2008 세트 스코어별 4/3/1/0(2:0 4, 2:1 3, 1:2 1, 0:2 0), team_league 3/2/1/0(3:0·3:1 3, 3:2 2, 2:3 1), per_set 이긴 세트당 1점" },
        standingsPoints: {
          type: "object",
          description: "승점 값 직접 지정 (바꿀 항목만). system: match(승/패) | by_sets(세트 스코어별: win=완승, winDecider=결정 세트 승, lossDecider=결정 세트 패, loss=완패, bySetScore {\"3-1\": 3}로 직접) | per_set(perSet = 이긴 세트당). walkoverWin 부전승, forfeitLoss 부전패(-1 가능), doubleForfeit 쌍방 불참",
          properties: {
            system: { type: "string", enum: ["match", "by_sets", "per_set"] },
            win: { type: "number" }, draw: { type: "number" }, loss: { type: "number" },
            winDecider: { type: "number" }, lossDecider: { type: "number" }, perSet: { type: "number" },
            walkoverWin: { type: "number" }, forfeitLoss: { type: "number" }, doubleForfeit: { type: "number" },
            bySetScore: { type: "object", description: "세트 스코어별 승점 표, 키 \"이긴 세트-진 세트\"" },
          },
        },
        tiebreakPreset: { type: "string", enum: ["ibsa_round_robin", "ibsa_multi_stage", "ec2020", "svd", "bologna", "kbsa", "willcup2021", "leaguecup2020"], description: "실제 대회 규정의 동률 순서 (예: kbsa = 승점 → 세트 득실 → 골 득실 → 승자승)" },
        tiebreakCriteria: {
          type: "array",
          items: { type: "string", enum: ["points", "wins", "win_rate", "head_to_head", "h2h_wins", "h2h_set_difference", "h2h_set_ratio", "h2h_point_difference", "h2h_point_ratio", "set_difference", "point_difference", "points_scored", "points_conceded", "set_ratio", "point_ratio", "age_younger", "age_older", "admin_decision", "lot"] },
          description: "동률 기준 순서 (자유). h2h_* = 동률인 선수끼리의 경기만(승자승·세트·점수). points_scored 다득점, points_conceded 최소 실점, age_younger/age_older 나이(출생 연도는 관리자 화면에서만 비공개로 입력, 나이로 정한 순서는 관리자가 확정), admin_decision 관리자 결정, lot 추첨",
        },
        restartForRemaining: { type: "boolean", description: "3명 이상 동률이 일부만 갈려 남은 사람에게 처음 기준부터 다시 적용(true, IBSA) / 다음 기준부터 계속(false)" },
        unresolved: { type: "string", enum: ["admin_decision", "lot", "playoff"], description: "기준을 다 써도 같을 때" },
        retirementMode: { type: "string", enum: ["keep_played", "keep_sets", "as_walkover", "as_recorded"], description: "부상 기권: keep_played 얻은 점수·세트 유지(IBSA 11:5, 7:11, 0:11) / keep_sets 이긴 세트만 유지(1세트 승 후 기권 → 1:2 패) / as_walkover 점수 취소 / as_recorded 기록 그대로. 실격은 항상 모든 세트 목표 점수:0" },
        dnpGroupPolicy: { type: "string", enum: ["forfeit", "remove"], description: "조 경기 불참(DNP): forfeit 조에 남기고 남은 경기 모두 부전패(IBSA) / remove 조에서 빼고 조 경기 무효" },
        timeExpiryMode: { type: "string", enum: ["match_leader", "finish_set", "completed_sets", "set_then_golden"], description: "경기 전체 시간이 끝났을 때: match_leader 진행 중 세트 앞선 쪽(기본) / finish_set 진행 중 세트는 끝까지, 1:1이면 다음 세트 골든골(서울시장배) / completed_sets 끝난 세트만(2세트 중 만료 → 1세트 승자 1:0) / set_then_golden 앞선 쪽이 세트를 가져가고 1:1이면 골든볼" },
        matchScoring: {
          type: "array",
          description: "이 경기만 다르게: [{target:'final', setsToWin:3}] = 결승만 5세트, third_place = 3/4위전, key:<경기 키> = 흐름 경기(예 key:R2-M1, 그 스테이지 stageId와 함께)",
          items: { type: "object", properties: { target: { type: "string" }, setsToWin: { type: "number" }, winScore: { type: "number" } }, required: ["target"] },
        },
        clearMatchScoring: { type: "array", items: { type: "string" }, description: "지울 경기별 규칙 대상 (예: ['final'])" },
        rules: { type: "object", description: "관리자 '경기 규칙' 편집기의 나머지 모든 항목(부분 규칙 한 겹, 바꿀 값만). 예: {scoring:{individual:{winScore:11,setsToWin:2,minLead:2,servesPerTurn:2}}, schedule:{minRestMinutes:20}, walkover:{byeCountsAsWalkover:true}, roundScoring:{fromRound:4, individual:{setsToWin:3}}}. 규칙 해석기가 받아들이지 않는 값은 오류로 돌려준다. 동률 결정은 decide_tie" },
      },
      required: ["tournamentId"],
    },
  },

  {
    name: "delete_tournament",
    description: "대회+경기+선수+스케줄+팀 전부 삭제. 관리자 PIN 필수(사용자에게 물어볼 것). SHA-256/PBKDF2 검증. 공개 테스트의 테스터는 PIN 없이 자기 대회만 지운다(adminPin은 빈 문자열, 묻지 말 것). 동일 이름 대회 존재 확인.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string", description: "삭제할 대회 ID" },
        adminPin: { type: "string", description: "관리자 PIN (보안 확인용)" },
      },
      required: ["tournamentId", "adminPin"],
    },
  },

  // --- Write: Players ---
  {
    name: "add_players_bulk",
    description: "여러 선수를 한 번에 추가. tournamentId가 있으면 대회 선수로, 없으면 전역 선수로 추가.",
    input_schema: {
      type: "object" as const,
      properties: {
        players: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              club: { type: "string" },
              class: { type: "string", enum: ["", "B1", "B2", "B3"] },
              gender: { type: "string", enum: ["male", "female", ""] },
            },
            required: ["name"],
          },
        },
        tournamentId: { type: "string", description: "대회 ID (선택, 없으면 전역)" },
      },
      required: ["players"],
    },
  },
  {
    name: "delete_player",
    description: "선수 삭제.",
    input_schema: {
      type: "object" as const,
      properties: {
        playerId: { type: "string" },
        tournamentId: { type: "string", description: "대회 ID (선택, 없으면 전역)" },
      },
      required: ["playerId"],
    },
  },

  // --- Write: Matches ---
  {
    name: "add_match",
    description: "경기 1개 추가. 팀전이면 matchType='team' + team1Id/team2Id/team1Name/team2Name 사용.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        matchType: { type: "string", enum: ["individual", "team"], description: "경기 타입 (기본 individual)" },
        player1Id: { type: "string", description: "개인전: 선수1 ID" },
        player2Id: { type: "string", description: "개인전: 선수2 ID" },
        player1Name: { type: "string", description: "개인전: 선수1 이름" },
        player2Name: { type: "string", description: "개인전: 선수2 이름" },
        team1Id: { type: "string", description: "팀전: 팀1 ID" },
        team2Id: { type: "string", description: "팀전: 팀2 ID" },
        team1Name: { type: "string", description: "팀전: 팀1 이름" },
        team2Name: { type: "string", description: "팀전: 팀2 이름" },
        round: { type: "number" },
        groupId: { type: "string" },
        stageId: { type: "string" },
      },
      required: ["tournamentId"],
    },
  },
  {
    name: "update_match",
    description: "경기 정보 수정 (선수 변경, 코트/시간 배정, 상태 변경 등).",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        matchId: { type: "string" },
        player1Id: { type: "string" },
        player2Id: { type: "string" },
        player1Name: { type: "string" },
        player2Name: { type: "string" },
        courtId: { type: "string" },
        courtName: { type: "string" },
        scheduledTime: { type: "string", description: "HH:MM" },
        scheduledDate: { type: "string", description: "YYYY-MM-DD" },
        status: { type: "string", enum: ["pending", "in_progress", "completed"] },
        refereeId: { type: "string" },
        refereeName: { type: "string" },
        assistantRefereeId: { type: "string", description: "부심 ID" },
        assistantRefereeName: { type: "string" },
        round: { type: "number", description: "경기 순서(라운드 번호). 관리자 대진 탭의 위/아래 이동" },
        winnerId: { type: "string", description: "승자 ID. 세트 점수(sets)가 규칙상 다른 승자를 가리키면 거절된다" },
        walkover: { type: "boolean", description: "부전승(불참·기권) 처리. winnerId 필수. 대회 규칙의 부전승 세트(기본 목표 점수:0 × 이겨야 하는 세트 수)와 부전승 표시가 함께 기록된다" },
        walkoverReason: { type: "string", description: "부전승 사유 (예: 불참)" },
      },
      required: ["tournamentId", "matchId"],
    },
  },
  {
    name: "delete_match",
    description: "경기 삭제.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        matchId: { type: "string" },
      },
      required: ["tournamentId", "matchId"],
    },
  },
  {
    name: "generate_round_robin",
    description: "라운드로빈 대진 자동 생성. 개인전: playerIds 사용, 팀전: teamIds 사용. 대회 type을 자동 감지하여 팀전이면 팀 매치(team1Id/team2Id), 개인전이면 개인 매치(player1Id/player2Id) 생성.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        playerIds: { type: "array", items: { type: "string" }, description: "선수 ID 배열 (개인전용, 비어있으면 대회 전체 선수)" },
        teamIds: { type: "array", items: { type: "string" }, description: "팀 ID 배열 (팀전용, 비어있으면 대회 전체 팀)" },
        groupId: { type: "string", description: "조 ID (선택)" },
      },
      required: ["tournamentId"],
    },
  },

  // --- Write: Schedule ---
  {
    name: "generate_schedule",
    description: "일정 자동 배정(관리자 일정 탭 '자동 배정'과 같은 일정 엔진). 날짜×테이블×시간칸에 경기를 놓는다: 같은 테이블 같은 시간 1경기, 같은 사람(여러 부·팀원 포함) 겹침 금지, 휴식은 앞 경기 종료→다음 경기 시작(대회→부→단계 규칙 schedule.minRestMinutes, 기본 30분), 선행 경기 종료+휴식 이후, 원천 단계(예선) 마지막 경기+stageGapMinutes 이후, 점심·하루 마감·테이블 가용 시간 밖 금지, 설정 날짜를 넘기지 않음(못 놓으면 unscheduled에 이유). 칸 길이는 규칙(schedule.matchMinutesIndividual/Team, lateRoundFrom+lateRoundMinutes) → intervalMinutes. 고정(pin_match)·시작한 경기는 옮기지 않음. 날짜·휴식·테이블은 days로 주거나(저장하려면 set_schedule_config) 옛 입력(scheduleDate·startTime·endTime·breakStart/End·nextDayStartTime·dayCount). 결과에 경기마다 배정 이유(scheduleDetail). 기존 자리를 옮기면 미리보기 후 확인.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        days: { type: "array", items: { type: "object", properties: { date: { type: "string" }, start: { type: "string" }, end: { type: "string" }, breaks: { type: "array", items: { type: "object", properties: { start: { type: "string" }, end: { type: "string" }, label: { type: "string" } } } }, courtIds: { type: "array", items: { type: "string" } }, courtWindows: { type: "object", description: "테이블 ID → {start, end} 그 테이블을 쓰는 시간" } } }, description: "경기 날짜 목록 [{date:'YYYY-MM-DD', start:'HH:MM', end:'HH:MM', breaks?, courtIds?(그날 쓰는 테이블), courtWindows?}]. 없으면 저장된 설정 또는 아래 옛 입력" },
        startTime: { type: "string", description: "HH:MM (기본 09:00)" },
        endTime: { type: "string", description: "HH:MM (기본 19:00)" },
        intervalMinutes: { type: "number", description: "기본 칸 길이(분, 규칙에 칸 길이가 없을 때)" },
        teamMinutes: { type: "number", description: "단체전 기본 칸 길이(분)" },
        bufferMinutes: { type: "number", description: "같은 테이블 다음 경기까지 비우는 시간(분)" },
        minRestMinutes: { type: "number", description: "이번 배정에만 쓰는 최소 휴식(분): 앞 경기 종료 → 다음 경기 시작. 지정하지 않으면 대회 규칙(기본 30분, 부·단계별)" },
        scheduleDate: { type: "string", description: "YYYY-MM-DD 시작 날짜" },
        scheduleDates: { type: "array", items: { type: "string" }, description: "경기 날짜 목록 (days 대신)" },
        dayCount: { type: "number", description: "날짜 목록이 없을 때 시작 날짜부터 며칠 (기본: 대회 기간 또는 3일)" },
        nextDayStartTime: { type: "string", description: "다음날 시작 시간 HH:MM (기본 startTime)" },
        breakStart: { type: "string", description: "휴식 시작 HH:MM (예: 12:00 점심)" },
        breakEnd: { type: "string", description: "휴식 종료 HH:MM (예: 13:00)" },
        featuredCourtId: { type: "string", description: "결승을 놓을 테이블 ID" },
        finalsSimultaneous: { type: "boolean", description: "결승과 3·4위전을 같은 시각에" },
        finalsLast: { type: "boolean", description: "결승·3·4위전은 그날 다른 경기 뒤 (기본 true)" },
        stageFilter: { type: "string", description: "stageId 필터 (예선/본선 구분, 선택)" },
        onlyUnassigned: { type: "boolean", description: "미배정 경기만 (기본 false = 고정·시작 안 한 경기 모두 다시)" },
      },
      required: ["tournamentId"],
    },
  },
  {
    name: "swap_matches",
    description: "두 경기의 날짜·시간·테이블을 맞바꾼다(관리자 일정 표 '맞바꾸기'). 같은 사람이 같은 시간 두 경기가 되면 거절, 휴식 부족·선행 경기 미완료·테이블 겹침은 경고 미리보기 후 확인.",
    input_schema: { type: "object" as const, properties: { tournamentId: { type: "string" }, matchId: { type: "string" }, otherMatchId: { type: "string" } }, required: ["tournamentId", "matchId", "otherMatchId"] },
  },
  {
    name: "pin_match",
    description: "경기 일정 고정/해제(관리자 일정 표 '고정'). 고정한 경기는 자동 배정·지연 재조정이 옮기지 않는다. pinned 기본 true.",
    input_schema: { type: "object" as const, properties: { tournamentId: { type: "string" }, matchId: { type: "string" }, matchIds: { type: "array", items: { type: "string" } }, pinned: { type: "boolean" } }, required: ["tournamentId"] },
  },
  {
    name: "recompute_schedule",
    description: "지연 재조정(관리자 일정 탭 '남은 경기 다시 계산'): 심판 시작 기록·끝난 시각으로 테이블별 지연을 계산하고, 시작 안 한·고정 안 한 경기를 원래 순서·테이블을 지키며 지금 이후로 다시 놓는다. 원래 시각보다 앞당기지 않고, 시작한 경기는 절대 옮기지 않는다. 미리보기(바뀌는 경기와 이유) 후 확인. now(YYYY-MM-DD HH:MM)는 기준 시각(기본 지금).",
    input_schema: { type: "object" as const, properties: { tournamentId: { type: "string" }, now: { type: "string" } }, required: ["tournamentId"] },
  },
  {
    name: "explain_schedule",
    description: "일정 설명(읽기): matchId를 주면 그 경기의 자리·칸 길이·휴식, 걸린 문제(겹침·휴식 부족·선행 경기·휴식 시간·테이블 시간), 가장 이른 가능 자리와 그 이유, 예상 지연. 없으면 날짜·문제 목록·테이블별 지금/다음 경기·지연.",
    input_schema: { type: "object" as const, properties: { tournamentId: { type: "string" }, matchId: { type: "string" }, now: { type: "string" } }, required: ["tournamentId"] },
  },
  {
    name: "set_schedule_config",
    description: "일정 설정 저장(관리자 일정 탭 '일정 설정 저장'): days [{date, start, end, breaks?[{start,end,label}], courtIds?, courtWindows?{테이블ID:{start,end}}}], defaultMinutes {individual, team}, bufferMinutes, featuredCourtId, finalsSimultaneous, finalsLast, keepGroupOnCourt, maxDayMinutes(IBSA 660), simultaneous [[경기ID,…]]. 단계·라운드별 칸 길이와 단계 간격은 update_rules의 schedule(matchMinutesIndividual/Team, lateRoundFrom, lateRoundMinutes, stageGapMinutes).",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        days: { type: "array", items: { type: "object" } },
        defaultMinutes: { type: "object", properties: { individual: { type: "number" }, team: { type: "number" } } },
        bufferMinutes: { type: "number" }, featuredCourtId: { type: "string" }, finalsSimultaneous: { type: "boolean" }, finalsLast: { type: "boolean" },
        keepGroupOnCourt: { type: "boolean" }, maxDayMinutes: { type: "number" }, simultaneous: { type: "array", items: { type: "array", items: { type: "string" } } },
      },
      required: ["tournamentId"],
    },
  },
  /* INTERNAL - called by workflow tools
  {
    name: "simulate_matches",
    description: "사용자가 '시뮬레이션/경기 진행/결과'를 요청할 때만 호출. pending 경기를 현실적 점수로 완료. 코인토스→워밍업→서브교대→사이드체인지(팀16점/개인6점)→타임아웃 자동 기록. 팀전: 31점 1세트, 개인전: 대회 설정. 빈 슬롯(선수 미배정) 자동 제외. 완료 후 다음 라운드에 승자 자동 배치.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        stageId: { type: "string", description: "특정 스테이지만 (선택)" },
        groupId: { type: "string", description: "특정 조만 (선택)" },
        winScore: { type: "number", description: "세트당 승리 점수 (미지정 시 대회 설정 사용)" },
        setsToWin: { type: "number", description: "승리 세트 수: 3세트=2, 5세트=3 (미지정 시 대회 설정 사용)" },
      },
      required: ["tournamentId"],
    },
  },
  */
  {
    name: "generate_finals",
    description: "예선 완료 후 호출. 조별 순위(대회 동률 규칙)→진출자(조당 인원 + 명시적 와일드카드)→표준 시드·같은 조 회피→전체 브라켓 + 대회 규칙이 정한 3/4위·5-8위(8강 패자 링크)·하위 순위 결정전. 팀전도 지원. 빈 슬롯은 sourceMatch 링크로 자동 진출.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        advancePerGroup: { type: "number", description: "조당 진출자 수 (기본: 대회 설정값)" },
        includeThirdPlace: { type: "boolean", description: "3/4위 결정전 (기본: 대회 규칙 finalRanking.thirdPlace, 지정 안 하면 3/4위전 있음)" },
        includeFifthToEighth: { type: "boolean", description: "5-8위 결정전 (기본: 대회 규칙 finalRanking.fifthToEighthMatches)" },
        includeClassification: { type: "boolean", description: "하위 순위 결정전 (기본: 대회 규칙 finalRanking.classificationGroups)" },
      },
      required: ["tournamentId"],
    },
  },
  {
    name: "get_stage_flow",
    description: "다단계 대회 흐름 조회: 단계 목록·조·진출 매핑(누가 어디로 가는지), 쉬운 문장 요약, 검증 오류/경고, 단계별 자리 풀이 상태(정해짐/대기/동률 차단), 단계가 정하는 순위 범위와 현재 최종 순위. 흐름을 바꾸거나 다음 단계를 만들기 전에 먼저 호출.",
    input_schema: { type: "object" as const, properties: { tournamentId: { type: "string" } }, required: ["tournamentId"] },
  },
  {
    name: "define_stage_flow",
    description: "대회 단계 흐름 정의(어떤 방식이든 가능, '지원 안 됨' 없음). template 또는 stages 중 하나. template: european(예선 조 → 상위 그룹 1·2위/하위 그룹 3위 이하 → 각 그룹 1·2위 토너먼트 + 나머지 순위 그룹), placementTiers(조 상위 perGroup명 토너먼트 + 같은 순위끼리 순위 그룹), runnerUpPlayoff(조 1위 + playoffRank위 상위 directBest명 직행 + 나머지 결정전), allPlaces(조 상위 perGroup명 모든 순위 결정 토너먼트 + 나머지도 모든 순위 결정), quick(빠른 구성: advancePerGroup, wildcards, mainFormat, mainSeeding, rest, rankingUpTo로 단계·매핑·순위 범위 자동). 템플릿은 시작점이고 stages로 모든 자리를 다시 정할 수 있다. stages: [{id?, name, generator:'round_robin'|'knockout', role?:'main'|'playoff'|'classification', groups?:[{name, entrants:[ref...], legs?(2=같은 상대 두 번), places?:{from,to}(이 조가 정하는 순위)}], slots?:[ref...](토너먼트 1라운드 자리 순서, [0]vs[1] ..., 2의 거듭제곱, 빈 자리 'BYE'=부전승), rounds?(앞 라운드만: 결정전=1), thirdPlace?, places?:{from,to}(다음 단계로 가지 않는 참가자의 최종 순위 범위), placesPolicy?:'record'(기본 고유 순위)|'joint'(공동), placesCriteria?:[기준](경기로 안 갈릴 때 기록 비교), rankPlaces?:[{group?, rank, place}](조 k위 = 최종 p위: 일부 순위는 진출, 나머지는 바로 최종 순위), matchPlaces?:[{matchKey, winner?, loser?}](단판 순위전: R1-M1 승자 17위 패자 18위), legs?, carryOver?:'points'|'matches'(앞 단계 결과 이월: matches = 이미 만난 상대와 다시 경기 안 함), pots?:[{id, name, members:[ref...]}] + 자리 {kind:'draw',pot:'p2'} + draw?:{avoidSameGroup, avoidSameAffiliation, affiliations?, seed?}(조건부 추첨), byeCountsAsWalkover?:boolean(이 단계 BYE를 11:0 부전승으로 기록에 넣기)}]. 예선(조 편성 단계)은 기존 단계 이름/ID로 참조한다. 참조(ref): {kind:'rank',stage:'예선',group:'A조',rank:1} / {kind:'bestOfRank',stage:'예선',rank:3,index:1, groups?, minGroupSize?:4, criteria?:['win_rate','set_difference_per_match','point_difference_per_match'], vsTopN?:2} = 3위 중 1순위(와일드카드) / {kind:'seed',stage:'예선',ranks:[1,2],index:1, tierFirst?:false, extra?:{rank:3,count:2}, criteria?} = 여러 조 진출자를 기록으로 다시 매긴 시드 1번 / {kind:'match',stage:'2위 결정전',matchKey:'R1-M1',outcome:'winner'|'loser'} / {kind:'entrant',participantId} / {kind:'draw',pot} / 'BYE'. 기준 이름: points, wins, win_rate, set_difference, point_difference, set_ratio, point_ratio, points_scored, set_difference_per_match, point_difference_per_match, points_scored_per_match, lot. 검증 오류가 있으면 저장하지 않는다. 경기가 있는 단계는 이름·순위 범위·순위 방식만 바꿀 수 있다(결과 뒤 순위 매핑 수정 → 최종 순위 다시 계산).",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        template: { type: "string", enum: ["european", "placementTiers", "runnerUpPlayoff", "allPlaces", "quick"] },
        perGroup: { type: "number", description: "placementTiers/allPlaces: 조당 토너먼트 진출 인원 (기본 2)" },
        playoffRank: { type: "number", description: "runnerUpPlayoff: 결정전 대상 순위 (기본 2)" },
        directBest: { type: "number", description: "runnerUpPlayoff: 그 순위 중 직행 인원" },
        advancePerGroup: { type: "number", description: "quick: 조 k위까지 본선" },
        wildcards: { type: "object", description: "quick: {rank, count, minGroupSize?, criteria?, vsTopN?} 그 순위 중 성적 상위 count명 추가 진출" },
        mainFormat: { type: "string", enum: ["knockout", "all_places", "league"], description: "quick: 본선 방식 (all_places = 패자도 아래 순위 토너먼트로 모든 순위 결정)" },
        mainSeeding: { type: "string", enum: ["standard", "adjacent", "skip", "fold", "same_rank_pairs", "record_seed"], description: "quick: 본선 1라운드 배치. standard 교차(표준 시드), adjacent A↔B·C↔D, skip A↔C·B↔D, fold 접기(A1-P2), same_rank_pairs 조 1위끼리, record_seed 기록 재순위(1:16, 8:9 …)" },
        thirdPlace: { type: "boolean", description: "quick: 3/4위전 (기본 true)" },
        rest: { type: "array", items: { type: "object", properties: { size: { type: "number" }, format: { type: "string", enum: ["league", "knockout", "all_places", "pairs"] } } }, description: "quick: 본선에 못 간 사람을 조 순위 → 기록순으로 나눈 순위 범위 목록 (size 0 = 남은 전원). 예: [{size:8,format:'league'},{size:8,format:'knockout'}] = 17~24위 리그, 25~32위 토너먼트. 불균등 가능" },
        rankingUpTo: { type: "number", description: "N위까지만 경기로 순위 결정(범위 밖 순위 결정 단계는 만들지 않음). 대회 규칙 finalRanking.rankingUpTo에 저장" },
        outOfRange: { type: "string", enum: ["unranked", "joint_round", "record"], description: "범위 밖 처리 (대회 규칙 finalRanking.outOfRange에 저장)" },
        stages: { type: "array", items: { type: "object" }, description: "단계 목록 (위 설명)" },
      },
      required: ["tournamentId"],
    },
  },
  {
    name: "draw_groups",
    description: "첫 예선 조 편성 추첨(제약 포함, 저장된 seed로 재현). groupCount 또는 groupSizes(조마다 인원), fixed:[{participantId|name, group:'A', position:1}](개최지 A1, 전년도 우승 L1 고정), rankingText(순위표 붙여넣기: 한 줄에 한 명 '1. 홍길동 (서울)') 또는 ranking:[이름/ID](스네이크 시드: 1→A, 2→B …, 마지막 조에서 거꾸로), seedCount(순위표에서 시드로 쓸 인원), avoidSameAffiliation(같은 시·도/국가/클럽은 다른 조, 소속은 선수 club 또는 순위표 괄호), lotSeed. 예선 경기가 이미 있으면 바꾸지 않는다.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        groupCount: { type: "number" },
        groupSizes: { type: "array", items: { type: "number" } },
        fixed: { type: "array", items: { type: "object", properties: { participantId: { type: "string" }, name: { type: "string" }, group: { type: "string" }, position: { type: "number" } } } },
        rankingText: { type: "string" },
        ranking: { type: "array", items: { type: "string" } },
        seedCount: { type: "number" },
        avoidSameAffiliation: { type: "boolean" },
        lotSeed: { type: "string" },
      },
      required: ["tournamentId"],
    },
  },
  {
    name: "set_final_place",
    description: "결과 뒤 관리자 순위 조정(기록이 남고, 다시 계산해도 유지): participantId/participantName을 place위로 옮긴다(그 자리의 사람과 맞바꿈). reset:true면 되돌리기. dnp:true면 불참(최종 순위에서만 빠지고 아래 순위를 당긴다. 남은 경기는 자동으로 부전패 처리되지 않으니 경기마다 기권/불참 부전승으로 따로 기록해야 조·진출이 진행된다), dnp:false면 해제. note에 사유.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, participantId: { type: "string" }, participantName: { type: "string" }, place: { type: "number" }, reset: { type: "boolean" }, dnp: { type: "boolean" }, note: { type: "string" } },
      required: ["tournamentId"],
    },
  },
  {
    name: "set_stage_seeds",
    description: "탑시드 직접 지정. 예선 없는 토너먼트 단계: 시드 선수를 표준 시드 위치(1번 맨 위, 2번 아래쪽 반 ...)에, mode:'custom'이면 slot(1라운드 자리 번호, 1부터)에 그대로 놓고, 나머지는 저장된 추첨 seed로 섞는다(BYE는 상위 시드에게). 조별 리그 단계(groupCount): 시드 1 → 1조, 2 → 2조 ... 조 머리, 나머지 추첨. 같은 lotSeed면 같은 결과.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        stageId: { type: "string", description: "단계 ID 또는 이름" },
        seeds: { type: "array", items: { type: "object", properties: { participantId: { type: "string" }, name: { type: "string" }, seed: { type: "number" }, slot: { type: "number" } } } },
        mode: { type: "string", enum: ["standard", "custom"] },
        groupCount: { type: "number", description: "조별 단계로 조 머리 배정할 때 조 수" },
        lotSeed: { type: "string", description: "추첨 seed (선택, 없으면 대회에 저장된 값 또는 새로 생성해 저장)" },
      },
      required: ["tournamentId", "stageId", "seeds"],
    },
  },
  {
    name: "generate_next_stage",
    description: "다단계 흐름에서 지금 만들 수 있는 다음 단계 경기를 만든다(출처 조/경기가 끝난 목적지 조·토너먼트만, 조 단위 부분 생성). 동률이 진출을 막으면 만들지 않고 상태(blockingTies)를 돌려준다. 같은 조/토너먼트는 한 번만 만든다. stageId로 한 단계만. resetStaleMarkers:true면 생성 표시만 있고 경기가 없는 곳(생성 중 중단·경기를 지움)의 표시를 먼저 지우고 다시 만든다(관리자가 원할 때만).",
    input_schema: { type: "object" as const, properties: { tournamentId: { type: "string" }, stageId: { type: "string" }, resetStaleMarkers: { type: "boolean" } }, required: ["tournamentId"] },
  },
  {
    name: "override_flow_slot",
    description: "흐름 자리 하나를 관리자가 직접 정한 참가자로 바꾼다(다시 계산해도 유지). slotKey(get_stage_flow의 slotKey) 또는 groupId+position(1부터)/토너먼트는 position. participantId/participantName, bye:true(비움), reset:true(규칙 결과로 되돌리기). 이미 경기를 만든 조/토너먼트는 바꾸지 않는다. 같은 단계에 같은 선수가 두 번 들어가면 거절.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" }, stageId: { type: "string" }, slotKey: { type: "string" },
        groupId: { type: "string" }, position: { type: "number" },
        participantId: { type: "string" }, participantName: { type: "string" }, bye: { type: "boolean" }, reset: { type: "boolean" },
      },
      required: ["tournamentId", "stageId"],
    },
  },
  {
    name: "shift_schedule",
    description: "일괄 시간 이동(분, 관리자 일정 탭 '일괄 이동'). 양수=뒤로, 음수=앞으로. date·courtId·afterTime(HH:MM 이후 시작)·matchIds로 좁힌다(예: 2번 테이블 14:00 이후 20분 뒤로). 시작했거나 끝난 경기는 옮기지 않는다. 자정을 넘으면 날짜가 바뀐다. 같은 시간 겹침이 생기면 거절.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        shiftMinutes: { type: "number", description: "이동할 분 (양수=뒤로, 음수=앞으로)" },
        matchIds: { type: "array", items: { type: "string" }, description: "특정 경기만 (비어있으면 전체)" },
        courtId: { type: "string", description: "특정 코트만 (선택)" },
        date: { type: "string", description: "YYYY-MM-DD 그날만 (선택)" },
        afterTime: { type: "string", description: "HH:MM 이후 시작하는 경기만 (선택)" },
      },
      required: ["tournamentId", "shiftMinutes"],
    },
  },
  {
    name: "move_matches_to_court",
    description: "특정 코트의 경기를 다른 코트로 이동.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        fromCourtId: { type: "string" },
        toCourtId: { type: "string" },
        toCourtName: { type: "string" },
      },
      required: ["tournamentId", "fromCourtId", "toCourtId", "toCourtName"],
    },
  },

  // --- Write: Courts & Referees ---
  {
    name: "add_court",
    description: "코트(경기장) 추가. 동일 이름이 이미 있으면 기존 ID 반환.",
    input_schema: {
      type: "object" as const,
      properties: {
        name: { type: "string", description: "코트 이름" },
        location: { type: "string", description: "코트 위치(선택)" },
      },
      required: ["name"],
    },
  },
  {
    name: "add_referee",
    description: "심판 등록. 동일 이름이 이미 있으면 기존 ID 반환. PIN 입력 시 서버에서 PBKDF2 해싱 후 저장 (심판 로그인용).",
    input_schema: {
      type: "object" as const,
      properties: {
        name: { type: "string", description: "심판 이름" },
        role: { type: "string", enum: ["main", "assistant"], description: "main(주심) 또는 assistant(부심), 기본값 main" },
        pin: { type: "string", description: "심판 로그인 PIN(선택). 입력 시 서버에서 해싱하여 저장." },
      },
      required: ["name"],
    },
  },
  {
    name: "delete_referee",
    description: "심판 삭제.",
    input_schema: {
      type: "object" as const,
      properties: { refereeId: { type: "string" } },
      required: ["refereeId"],
    },
  },
  {
    name: "update_referee",
    description: "심판 정보 수정.",
    input_schema: {
      type: "object" as const,
      properties: { refereeId: { type: "string" }, name: { type: "string" }, role: { type: "string", enum: ["main", "assistant"] }, pin: { type: "string", description: "새 로그인 PIN(4자리 이상, 서버에서 해싱)" } },
      required: ["refereeId"],
    },
  },
  {
    name: "delete_court",
    description: "코트 삭제.",
    input_schema: {
      type: "object" as const,
      properties: { courtId: { type: "string" } },
      required: ["courtId"],
    },
  },
  {
    name: "update_court",
    description: "코트 정보 수정.",
    input_schema: {
      type: "object" as const,
      properties: { courtId: { type: "string" }, name: { type: "string" }, location: { type: "string" } },
      required: ["courtId"],
    },
  },
  {
    name: "update_player",
    description: "선수 정보 수정.",
    input_schema: {
      type: "object" as const,
      properties: {
        playerId: { type: "string" }, tournamentId: { type: "string", description: "대회 ID (선택, 없으면 전역)" },
        name: { type: "string" }, club: { type: "string" }, class: { type: "string" }, gender: { type: "string" },
      },
      required: ["playerId"],
    },
  },
  {
    name: "bulk_assign_referees",
    description: "미배정 경기에 등록된 심판을 라운드로빈으로 자동 배정. 이미 심판이 있는 경기는 건너뜀.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" } },
      required: ["tournamentId"],
    },
  },
  {
    name: "reset_schedule",
    description: "대회의 모든 스케줄 초기화 (경기의 시간/코트 배정 제거).",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" } },
      required: ["tournamentId"],
    },
  },
  {
    name: "add_team",
    description: "팀 추가 (팀전 대회용). coachName으로 코치 이름 등록 가능.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        name: { type: "string", description: "팀 이름" },
        memberIds: { type: "array", items: { type: "string" }, description: "팀원 선수 ID 배열" },
        memberNames: { type: "array", items: { type: "string" }, description: "팀원 이름 배열" },
        coachName: { type: "string", description: "코치 이름 (선택)" },
      },
      required: ["tournamentId", "name"],
    },
  },
  {
    name: "update_team",
    description: "팀 정보 수정 (이름, 선수 교체, 코치 변경 등).",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        teamId: { type: "string" },
        name: { type: "string", description: "팀 이름 변경" },
        memberIds: { type: "array", items: { type: "string" }, description: "선수 ID 목록 변경" },
        memberNames: { type: "array", items: { type: "string" }, description: "선수 이름 목록 변경" },
        coachName: { type: "string", description: "코치 이름 변경" },
      },
      required: ["tournamentId", "teamId"],
    },
  },
  {
    name: "delete_team",
    description: "팀 삭제.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, teamId: { type: "string" } },
      required: ["tournamentId", "teamId"],
    },
  },
  {
    name: "set_team_roster",
    description: "팀 명단과 관계자를 한 번에 정한다 (단체전). players: 선수 목록(이름, 성별 male/female, 시각 등급 B1/B2/B3/sighted, 소속 시도). 목록에 없는 선수는 명단에서 빠진다. 이미 대회에 있는 선수(다른 팀·개인 등록)는 playerId 또는 같은 이름으로 찾아 그대로 쓰고, 대회에 없는 이름만 새로 등록한다. 같은 이름의 대회 선수가 여럿이면 저장하지 않고 ambiguous로 후보 ID를 돌려주니 playerId로 다시 요청한다. staff: 관계자(role: coach 코치(여러 명 가능) / guide 가이드·보호자 / manager 매니저). 대회 규칙(등록 인원 3~6명 등)과 다르면 저장한 뒤 ruleIssues로 알려 준다.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        teamId: { type: "string" },
        players: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              playerId: { type: "string", description: "이미 있는 선수 ID (선택)" },
              gender: { type: "string", enum: ["male", "female"] },
              visualClass: { type: "string", enum: ["B1", "B2", "B3", "sighted"], description: "시각 등급. sighted = 비장애(어울림)" },
              affiliation: { type: "string", description: "소속 (시도·학교·클럽)" },
            },
            required: ["name"],
          },
          description: "등록 선수 전체 목록 (순서 유지)",
        },
        staff: {
          type: "array",
          items: { type: "object", properties: { role: { type: "string", enum: ["coach", "guide", "manager"] }, name: { type: "string" } }, required: ["role", "name"] },
          description: "관계자 전체 목록",
        },
      },
      required: ["tournamentId", "teamId"],
    },
  },
  {
    name: "submit_lineup",
    description: "단체전 경기 전 출전 명단(라인업)을 낸다. order = 코트에 설 선수(서브 순서, 1번 = 첫 서버), substitutes = 교체 선수, captain = 주장 (이름 또는 선수 ID). 대회 규칙(코트 위 인원, 혼성 출전, 시각장애/비장애 구성)에 맞지 않으면 저장하지 않고 issues로 알려 준다. 명단은 동전 던지기 전까지 비공개(관리자·심판만)이며 공개 뒤에는 바꿀 수 없다. 상대 팀 명단은 알려 주지 않는다.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        matchId: { type: "string" },
        side: { type: "string", enum: ["team1", "team2"], description: "경기의 팀1/팀2. teamId로 대신할 수 있다" },
        teamId: { type: "string" },
        order: { type: "array", items: { type: "string" }, description: "코트 위 선수 (서브 순서)" },
        substitutes: { type: "array", items: { type: "string" } },
        captain: { type: "string" },
        clear: { type: "boolean", description: "true면 제출한 명단을 지운다(공개 전만, order 불필요)" },
      },
      required: ["tournamentId", "matchId"],
    },
  },
  {
    name: "list_teams",
    description: "팀 목록 조회.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" } },
      required: ["tournamentId"],
    },
  },
  // ===== 워크플로우 도구 (원스톱) =====
  {
    name: "create_team_league",
    description: "팀전/팀 리그전 원스톱 생성. 대회 생성→코트→심판→스케줄→심판배정 한번에 처리. 지원 기능: 조별리그+본선 토너먼트, 풀리그, 와일드카드 진출(wildcardCount), 탑시드(seeds), 점심시간(breakStart/breakEnd), 3/4위전·5~8위전·하위순위결정전(classificationGroups: 9-16위,17-24위 등 자동 다중티어), 라운드별 세트오버라이드, 대회그룹(groupId). 모든 세부 설정이 파라미터로 가능하므로 수동 구성 불필요.",
    input_schema: {
      type: "object" as const,
      properties: {
        name: { type: "string", description: "대회 이름" },
        date: { type: "string", description: "시작일 YYYY-MM-DD" },
        endDate: { type: "string", description: "종료일 YYYY-MM-DD (선택)" },
        groupId: { type: "string", description: "대회 그룹 ID. 같은 대회 안에서 남자부/여자부 등 카테고리를 묶을 때 사용. 같은 groupId를 가진 대회끼리 그룹으로 표시됨." },
        groupName: { type: "string", description: "대회 그룹 이름 (예: '2026 전국체전'). groupId 사용 시 필수." },
        scheduleDates: { type: "array", items: { type: "string" }, description: "경기 진행 날짜 목록 (여러 주에 걸쳐 진행 시). 예: ['2026-04-05','2026-04-12','2026-04-19']" },
        teams: { type: "array", items: { type: "object", properties: { name: { type: "string" }, memberNames: { type: "array", items: { type: "string" } }, coachName: { type: "string" }, players: { type: "array", items: { type: "object", properties: { name: { type: "string" }, gender: { type: "string", enum: ["male", "female"] }, visualClass: { type: "string", enum: ["B1", "B2", "B3", "sighted"] }, affiliation: { type: "string" } }, required: ["name"] }, description: "선수 정보(성별·시각 등급·소속)가 있으면 memberNames 대신 사용" }, staff: { type: "array", items: { type: "object", properties: { role: { type: "string", enum: ["coach", "guide", "manager"] }, name: { type: "string" } }, required: ["role", "name"] }, description: "관계자 (코치 여러 명, 가이드·보호자, 매니저)" } }, required: ["name"] }, description: "팀 목록. 사용자가 지정한 대로 전달. 예: [{name:'전남', memberNames:['안윤환','이종경'], coachName:'고성순'}] 또는 선수 정보가 있으면 [{name:'전남', players:[{name:'안윤환', gender:'male', visualClass:'B1', affiliation:'전남'}], staff:[{role:'coach', name:'고성순'}]}]" },
        randomTeam: { type: "boolean", description: "랜덤 팀 구성 (true면 randomTeamLeague 타입으로 생성)" },
        groupCount: { type: "number", description: "조 수 (기본 2)" },
        advancePerGroup: { type: "number", description: "조당 본선 진출 수 (기본 2)" },
        wildcardCount: { type: "number", description: "와일드카드 수. 전체 조에서 성적 우수 차순위 N명 추가 진출 (예: 8조×2명+와일드카드1=17명 중 16강)" },
        format: { type: "string", enum: ["full_league", "group_knockout"], description: "대회 방식. 풀리그=full_league, 조별리그+결승=group_knockout (기본 group_knockout)" },
        courts: { type: "array", items: { type: "string" }, description: "경기장 이름 목록 (예: ['레벨업실','심쿵실'])" },
        referees: { type: "array", items: { type: "string" }, description: "심판 이름 목록 (예: ['이선영','임옥화'])" },
        startTime: { type: "string", description: "시작 시간 (기본 09:00)" },
        endTime: { type: "string", description: "종료 시간 (기본 18:00)" },
        nextDayStartTime: { type: "string", description: "다음날 시작 시간 (선택)" },
        matchDurationMinutes: { type: "number", description: "경기 시간 분 (기본 60)" },
        teamRestMinutes: { type: "number", description: "팀 최소 휴식 분: 앞 경기 종료 → 다음 경기 시작, 팀원 전원 적용 (기본: 대회 규칙 30분). 대회 규칙에 저장된다" },
        breakStart: { type: "string", description: "휴식(점심) 시작 시간 HH:MM (예: 12:00)" },
        breakEnd: { type: "string", description: "휴식(점심) 종료 시간 HH:MM (예: 13:00)" },
        // 팀 세부 설정
        teamSize: { type: "number", description: "팀원 수 (기본 3)" },
        maxReserves: { type: "number", description: "후보선수 수 (기본 1)" },
        genderRatio: { type: "object", properties: { male: { type: "number" }, female: { type: "number" } }, description: "성비 설정 (예: {male:2, female:1})" },
        rotationEnabled: { type: "boolean", description: "로테이션 사용 여부 (기본 false)" },
        rotationInterval: { type: "number", description: "로테이션 간격 (기본 6)" },
        // 본선 설정
        finalsFormat: { type: "string", enum: ["single_elimination", "double_elimination", "round_robin"], description: "본선 방식 (기본 single_elimination)" },
        finalsStartRound: { type: "number", description: "본선 시작 라운드 (4/8/16/32, 기본=진출자 수)" },
        avoidSameGroup: { type: "boolean", description: "같은 조 회피 (기본 true)" },
        bracketArrangement: { type: "string", enum: ["cross_group", "sequential", "custom"], description: "대진 배정 방식 (기본 cross_group)" },
        // 순위 결정전
        thirdPlace: { type: "boolean", description: "3/4위 결정전 (기본 true)" },
        fifthToEighth: { type: "boolean", description: "5~8위 결정전. 사용자가 요청한 경우에만 true (기본 false)" },
        fifthToEighthFormat: { type: "string", enum: ["simple", "full", "round_robin"], description: "5~8위 결정전 방식 (기본 simple)" },
        classificationGroups: { type: "boolean", description: "하위 순위 결정전 (기본 false)" },
        classificationGroupSize: { type: "number", description: "하위 순위 그룹 크기 (기본 4)" },
        rankingUpTo: { type: "number", description: "순위 결정전 범위. N위까지만 순위 산출 (예: 6이면 6위까지만). 0이면 제한 없음." },
        // 득점 설정
        qualifyingWinScore: { type: "number", description: "세트 목표 점수 (기본 31)" },
        setsToWin: { type: "number", description: "이겨야 하는 세트 수 (기본 1 = 단판, 3세트제=2)" },
        finalsSetsToWin: { type: "number", description: "본선 세트 수 (예선과 다를 경우)" },
        servesPerTurn: { type: "number", description: "한 번에 넣는 서브 수 (기본 3. 예: 21점 2서브 대회면 2)" },
        sideChangeAt: { type: "number", description: "결정 세트 사이드 체인지 점수 (기본: 목표 점수의 절반 올림, 31→16, 21→11)" },
        playersOnCourt: { type: "number", description: "코트 위 선수 수 (기본 teamSize 또는 3)" },
        // 시간 제한·골든골 (M0f)
        timeLimitMinutes: { type: "number", description: "경기 시간 제한(분). 요강에 시간 제한이 있을 때만 (예: 세트당 30분 → 30 + timeLimitUnit per_set). 시계는 워밍업·사이드 체인지·타임아웃 동안 멈춘다. IBSA 승인 대회는 시간 제한 금지" },
        finalsTimeLimitMinutes: { type: "number", description: "본선 시간 제한(분). 예선과 다를 때만 (0 = 본선은 시간 제한 없음)" },
        timeLimitUnit: { type: "string", enum: ["per_set", "per_match"], description: "시간 제한 단위: per_set(세트마다) / per_match(경기 전체, 기본)" },
        goldenGoalMode: { type: "string", enum: ["next_point", "goal_only"], description: "시간 만료 시 동점이면 골든골: next_point(다음 1점, 반칙 포함 — IBSA 기본) / goal_only(다음 골만 인정)" },
        ibsaSanctioned: { type: "boolean", description: "IBSA 승인 대회 (시간 제한을 쓰면 관리자 화면에서 경고)" },
        seeds: { type: "array", items: { type: "string" }, description: "탑시드 팀명 목록" },
        tiebreakerRules: { type: "array", items: { type: "string", enum: ["points", "wins", "win_rate", "head_to_head", "h2h_wins", "h2h_set_difference", "h2h_set_ratio", "h2h_point_difference", "h2h_point_ratio", "set_difference", "point_difference", "points_for", "points_scored", "points_conceded", "set_ratio", "point_ratio", "age_younger", "age_older", "admin_decision", "lot"] }, description: "동률 기준 순서 (자유, 승자승을 맨 뒤에 둘 수도 있다). h2h_* = 동률 선수끼리의 경기만. 사용자가 정한 경우에만 전달. 승점(points)은 항상 첫 기준(승점 없이 시작하려면 만든 뒤 update_rules). 지정하지 않으면 대회 규칙 기본값: 승점 → 상대 전적 → 세트 득실 → 점수 득실 → 득점, 그래도 같으면 관리자 결정" },
      },
      required: ["name", "date", "teams"],
    },
  },
  {
    name: "create_individual_tournament",
    description: "개인전 원스톱 생성. 대회 생성→코트→심판→스케줄→심판배정 한번에 처리. 지원 기능: 조별리그+본선 토너먼트(group_knockout), 풀리그(full_league), 와일드카드 진출(wildcardCount: 조 3위 중 상위 N명 추가진출), 탑시드 분산배치(seeds), 점심시간(breakStart/breakEnd), 3/4위전(thirdPlace)·5~8위전(fifthToEighth)·하위순위결정전(classificationGroups: 9-16위,17-24위,25-32위 등 자동 다중티어 생성), 라운드별 세트오버라이드(roundOverrideFromRound), 순위범위제한(rankingUpTo), 대회그룹(groupId). 모든 세부 설정이 파라미터로 가능하므로 수동 구성 불필요.",
    input_schema: {
      type: "object" as const,
      properties: {
        name: { type: "string", description: "대회 이름" },
        date: { type: "string", description: "시작일 YYYY-MM-DD" },
        endDate: { type: "string", description: "종료일 (선택)" },
        scheduleDates: { type: "array", items: { type: "string" }, description: "경기 진행 날짜 목록 YYYY-MM-DD (여러 주에 걸쳐 진행 시). 예: ['2026-04-05','2026-04-12']. 미지정 시 date부터 연속 날짜" },
        players: { type: "array", items: { type: "object", properties: { name: { type: "string" }, gender: { type: "string" }, club: { type: "string" }, class: { type: "string" } }, required: ["name"] }, description: "선수 목록" },
        format: { type: "string", enum: ["full_league", "group_knockout"], description: "대회 방식. 풀리그(전원 라운드로빈)=full_league, 조별리그+토너먼트=group_knockout (기본 group_knockout)" },
        groupCount: { type: "number", description: "조 수. 풀리그(full_league)면 무시됨. 조별리그 기본 4" },
        advancePerGroup: { type: "number", description: "조당 본선 진출 수 (기본 2)" },
        wildcardCount: { type: "number", description: "와일드카드 수. 전체 조에서 성적 우수 차순위 N명 추가 진출 (예: 8조×2명+와일드카드1=17명)" },
        courts: { type: "array", items: { type: "string" }, description: "경기장 이름 목록" },
        referees: { type: "array", items: { type: "string" }, description: "심판 이름 목록" },
        startTime: { type: "string", description: "시작 시간 (기본 09:00)" },
        endTime: { type: "string", description: "종료 시간 (기본 18:00)" },
        nextDayStartTime: { type: "string", description: "다음날 시작 시간 (선택)" },
        matchDurationMinutes: { type: "number", description: "경기 시간 분 (기본 30)" },
        playerRestMinutes: { type: "number", description: "선수 최소 휴식 분: 앞 경기 종료 → 다음 경기 시작 (기본: 대회 규칙 30분). 대회 규칙에 저장된다" },
        breakStart: { type: "string", description: "휴식(점심) 시작 시간 HH:MM (예: 12:00)" },
        breakEnd: { type: "string", description: "휴식(점심) 종료 시간 HH:MM (예: 13:00)" },
        // 득점 설정
        setsToWin: { type: "number", description: "예선 세트 수 (3세트=2, 5세트=3, 기본 2)" },
        winScore: { type: "number", description: "세트 목표 점수 (기본 11)" },
        servesPerTurn: { type: "number", description: "한 번에 넣는 서브 수 (기본 2)" },
        sideChangeAt: { type: "number", description: "결정 세트 사이드 체인지 점수 (기본: 목표 점수의 절반 올림, 11→6)" },
        // 시간 제한·골든골 (M0f)
        timeLimitMinutes: { type: "number", description: "경기 시간 제한(분). 요강에 시간 제한이 있을 때만 (예: 세트당 30분 → 30 + timeLimitUnit per_set). 시계는 워밍업·사이드 체인지·타임아웃 동안 멈춘다. IBSA 승인 대회는 시간 제한 금지" },
        finalsTimeLimitMinutes: { type: "number", description: "본선 시간 제한(분). 예선과 다를 때만 (0 = 본선은 시간 제한 없음)" },
        timeLimitUnit: { type: "string", enum: ["per_set", "per_match"], description: "시간 제한 단위: per_set(세트마다) / per_match(경기 전체, 기본)" },
        goldenGoalMode: { type: "string", enum: ["next_point", "goal_only"], description: "시간 만료 시 동점이면 골든골: next_point(다음 1점, 반칙 포함 — IBSA 기본) / goal_only(다음 골만 인정)" },
        ibsaSanctioned: { type: "boolean", description: "IBSA 승인 대회 (시간 제한을 쓰면 관리자 화면에서 경고)" },
        // 본선 설정
        finalsFormat: { type: "string", enum: ["single_elimination", "double_elimination", "round_robin"], description: "본선 방식 (기본 single_elimination)" },
        finalsStartRound: { type: "number", description: "본선 시작 라운드 (4/8/16/32)" },
        finalsSetsToWin: { type: "number", description: "본선 세트 수 (예선과 다를 경우)" },
        avoidSameGroup: { type: "boolean", description: "같은 조 회피 (기본 true)" },
        bracketArrangement: { type: "string", enum: ["cross_group", "sequential", "custom"], description: "대진 배정 방식 (기본 cross_group)" },
        // 순위 결정전
        thirdPlace: { type: "boolean", description: "3/4위 결정전 (기본 true)" },
        fifthToEighth: { type: "boolean", description: "5~8위 결정전. 사용자가 요청한 경우에만 true (기본 false)" },
        fifthToEighthFormat: { type: "string", enum: ["simple", "full", "round_robin"], description: "5~8위 결정전 방식 (기본 simple)" },
        classificationGroups: { type: "boolean", description: "하위 순위 결정전 (기본 false)" },
        classificationGroupSize: { type: "number", description: "하위 순위 그룹 크기 (기본 4)" },
        rankingUpTo: { type: "number", description: "순위 결정전 범위. N위까지만 순위 산출 (예: 6이면 6위까지만). 0이면 제한 없음." },
        rankingSetsToWin: { type: "number", description: "순위 결정전 세트 수 (3세트=2, 5세트=3). 미지정 시 예선과 동일" },
        rankingWinScore: { type: "number", description: "순위 결정전 승리 점수. 미지정 시 예선과 동일" },
        seeds: { type: "array", items: { type: "string" }, description: "탑시드 선수명 목록" },
        tiebreakerRules: { type: "array", items: { type: "string", enum: ["points", "wins", "win_rate", "head_to_head", "h2h_wins", "h2h_set_difference", "h2h_set_ratio", "h2h_point_difference", "h2h_point_ratio", "set_difference", "point_difference", "points_for", "points_scored", "points_conceded", "set_ratio", "point_ratio", "age_younger", "age_older", "admin_decision", "lot"] }, description: "동률 기준 순서 (자유, 승자승을 맨 뒤에 둘 수도 있다). h2h_* = 동률 선수끼리의 경기만. 사용자가 정한 경우에만 전달. 승점(points)은 항상 첫 기준(승점 없이 시작하려면 만든 뒤 update_rules). 지정하지 않으면 대회 규칙 기본값: 승점 → 상대 전적 → 세트 득실 → 점수 득실 → 득점, 그래도 같으면 관리자 결정" },
        // 라운드별 세트 오버라이드
        roundOverrideFromRound: { type: "number", description: "세트 수 변경 시작 라운드 (4강=4, 결승=2)" },
        roundOverrideSetsToWin: { type: "number", description: "변경될 세트 수 (5세트=3)" },
      },
      required: ["name", "date", "players"],
    },
  },
  {
    name: "run_full_simulation",
    description: "전체 시뮬레이션 (완전 자동). tournamentId만 전달하면 예선→본선→대회 규칙이 정한 순위결정전(3/4위전, 5~8위 결정전, 예선 탈락자 순위 결정전 리그)까지 생성+시뮬레이션+최종 순위 계산. 규칙에 없는 순위결정전은 만들지 않는다. 결과에 최종 순위, 본선 결과, 조별 순위 포함.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string", description: "대회 ID" },
      },
      required: ["tournamentId"],
    },
  },

  // ===== 관리자 화면 동등성 (M0i) =====
  {
    name: "record_match_result",
    description: "아무 경기의 결과 입력 또는 정정(관리자 '점수 수정'과 같다). sets = 세트별 점수 전체 [{player1Score, player2Score}] (player1 = 경기의 첫째 선수/팀). 승자는 그 경기의 유효 규칙(라운드·단계·결승만 5세트 등)으로 서버가 판정한다. reason 필수. 결과가 바뀌면 다음 경기 진출은 서버가 다시 계산하고, 이미 시작한 다음 경기는 진출 충돌로 기록된다. 항상 미리보기·확인을 거친다.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" }, matchId: { type: "string" },
        sets: { type: "array", items: { type: "object", properties: { player1Score: { type: "number" }, player2Score: { type: "number" }, decidedWinner: { type: "number", enum: [1, 2], description: "골든골 세트 승자(점수와 다를 때만)" } }, required: ["player1Score", "player2Score"] } },
        reason: { type: "string", description: "입력·정정 사유 (기록에 남는다)" },
      },
      required: ["tournamentId", "matchId", "sets", "reason"],
    },
  },
  {
    name: "record_match_outcome",
    description: "부전승·기권·실격·쌍방 불참 기록(관리자 부전승 창과 같다). kind: forfeit 부전승(규칙의 부전승 점수) / retired 경기 포기(대회 기권 처리 규칙대로) / disqualified 실격(모든 세트 목표 점수:0) / double_forfeit 쌍방 불참(승자 없음). winnerId 또는 winnerName(쌍방 불참은 없음), reason 필수. 항상 미리보기·확인을 거친다.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" }, matchId: { type: "string" },
        kind: { type: "string", enum: ["forfeit", "retired", "disqualified", "double_forfeit"] },
        winnerId: { type: "string" }, winnerName: { type: "string" }, reason: { type: "string" },
      },
      required: ["tournamentId", "matchId", "kind", "reason"],
    },
  },
  {
    name: "list_advancement_conflicts",
    description: "진출 충돌 목록: 결과가 바뀌었지만 다음 경기가 이미 시작했거나 관리자가 직접 바꿔 자동으로 고치지 않은 자리(지금 값과 와야 할 사람).",
    input_schema: { type: "object" as const, properties: { tournamentId: { type: "string" } }, required: ["tournamentId"] },
  },
  {
    name: "resolve_advancement_conflict",
    description: "진출 충돌 하나 처리: action apply = 와야 할 사람으로 바꾸기(다음 경기가 대기 중일 때만, 확인 필요) / keep = 지금 값 유지(기록만 지움). downstreamMatchId·side는 list_advancement_conflicts 결과.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, downstreamMatchId: { type: "string" }, side: { type: "number", enum: [1, 2] }, action: { type: "string", enum: ["apply", "keep"] } },
      required: ["tournamentId", "downstreamMatchId", "side", "action"],
    },
  },
  {
    name: "decide_tie",
    description: "동률 규칙으로 풀리지 않은 동률의 순서를 관리자가 정한다(관리자 동률 패널과 같다). scope·ids는 get_stage_flow의 blockingTies 또는 generate_finals의 ties 그대로. order = 정한 순서(ID 또는 이름, ids 전원 한 번씩). clear:true면 결정을 지운다. 확인 필요.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, scope: { type: "string" }, ids: { type: "array", items: { type: "string" } }, order: { type: "array", items: { type: "string" } }, note: { type: "string" }, clear: { type: "boolean" } },
      required: ["tournamentId", "scope", "ids"],
    },
  },
  {
    name: "set_bracket_slot",
    description: "기존(흐름 아닌) 본선 대진의 자리 하나를 바꾼다(관리자 본선 배치와 같다). slot player1/player2, participantId 또는 participantName, clear:true = 빈 자리. 팀전은 팀 정보도 함께, BYE 경기에 넣으면 바로 부전승 완료. 흐름 대회의 자리는 override_flow_slot.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, matchId: { type: "string" }, slot: { type: "string", enum: ["player1", "player2"] }, participantId: { type: "string" }, participantName: { type: "string" }, clear: { type: "boolean" } },
      required: ["tournamentId", "matchId", "slot"],
    },
  },
  {
    name: "move_group_member",
    description: "기존 예선 조 편성에서 참가자 한 명을 다른 조로 옮긴다(조에 없으면 넣는다, 관리자 조 편집과 같다). toGroupId 또는 toGroupName. 이미 만든 조 경기는 바뀌지 않는다.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, participantId: { type: "string" }, participantName: { type: "string" }, toGroupId: { type: "string" }, toGroupName: { type: "string" } },
      required: ["tournamentId"],
    },
  },
  {
    name: "reschedule_match",
    description: "경기 하나의 날짜·시간·코트를 바꾼다(관리자 일정 수동 편집과 같다, 일정표도 함께). 주지 않은 값은 그대로, 빈 문자열이면 지운다. 같은 선수가 같은 시각에 다른 경기가 있으면 거절. 휴식 부족(대회 규칙 최소 휴식)·코트 겹침·이미 시작한 경기면 경고 미리보기 후 확인을 받아 옮긴다. matchDurationMinutes(기본 30)로 경기 시간.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, matchId: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD" }, time: { type: "string", description: "HH:MM" }, courtId: { type: "string" }, courtName: { type: "string" }, matchDurationMinutes: { type: "number" } },
      required: ["tournamentId", "matchId"],
    },
  },
  {
    name: "set_top_seeds",
    description: "탑시드 지정(관리자 선수 탭 탑시드와 같다, 조 편성·본선 시드에 쓰인다). seeds 순서 = 시드 번호 [{participantId 또는 name, position?}]. clear:true면 모두 지움. 흐름 단계의 시드는 set_stage_seeds.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, seeds: { type: "array", items: { type: "object", properties: { participantId: { type: "string" }, name: { type: "string" }, position: { type: "number" } } } }, clear: { type: "boolean" } },
      required: ["tournamentId"],
    },
  },
  {
    name: "set_player_birth_year",
    description: "선수 출생 연도(나이 동률 기준용, 관리자만 볼 수 있는 비공개 정보). birthYear 0이면 지움. 결과에 연도를 다시 말하지 않는다.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, playerId: { type: "string" }, playerName: { type: "string" }, birthYear: { type: "number", description: "출생 연도 (0 = 지움)" } },
      required: ["tournamentId", "birthYear"],
    },
  },
  {
    name: "import_global_players",
    description: "전체 선수 명단에서 대회 선수로 불러온다(관리자 '전체 선수에서 가져오기'). playerIds 또는 names.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, playerIds: { type: "array", items: { type: "string" } }, names: { type: "array", items: { type: "string" } } },
      required: ["tournamentId"],
    },
  },
  {
    name: "draw_random_teams",
    description: "대회 선수로 랜덤 팀을 추첨한다(관리자 '랜덤 팀 생성', 성별 비율 규칙 반영, seed로 재현). 기존 팀은 바뀐다(있으면 확인 필요). teamSize 기본 = 대회 팀 규칙.",
    input_schema: {
      type: "object" as const,
      properties: { tournamentId: { type: "string" }, teamSize: { type: "number" }, seed: { type: "string" }, playerIds: { type: "array", items: { type: "string" }, description: "이 선수들로만 추첨 (선택, 없으면 대회 선수 전원)" } },
      required: ["tournamentId"],
    },
  },
  {
    name: "set_sample_names",
    description: "시뮬레이션용 예시 이름 목록 저장(관리자 설정). players·referees 이름 배열, 주지 않은 목록은 그대로.",
    input_schema: {
      type: "object" as const,
      properties: { players: { type: "array", items: { type: "string" } }, referees: { type: "array", items: { type: "string" } } },
    },
  },
  // --- 부(division, M1d) ---
  {
    name: "list_divisions",
    description: "대회의 부(남자부·여자부·혼성 단체 등) 목록: ID, 이름, 개인/단체, 참가 자격, 참가자 수, 단계. 부가 없으면 빈 목록(기본 부 하나).",
    input_schema: { type: "object" as const, properties: { tournamentId: { type: "string" } }, required: ["tournamentId"] },
  },
  {
    name: "add_division",
    description: "대회에 부를 추가한다(관리자 '부 관리'). 부마다 참가자·형식(단계 흐름)·규칙·순위가 따로이고 코트·심판·일정은 함께 쓴다. 부가 없는 기존 대회에 처음 추가하면 지금 설정·참가자는 '기본 부'(defaultDivisionName)로 옮겨진다. 추가 뒤 set_division_entries로 참가자, define_stage_flow(divisionId)로 형식, update_rules(divisionId)로 부 규칙을 정한다.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        name: { type: "string", description: "부 이름 (예: 여자부, 시니어부, 혼성 단체)" },
        kind: { type: "string", enum: ["individual", "team"], description: "개인전/단체전 (기본: 대회 종류)" },
        eligibility: {
          type: "object",
          description: "참가 자격. gender: any(성별 제한 없음, 혼성 부 기본)|male|female, classes: 허용 등급(B1·B2·B3 등, 비우면 제한 없음), minAge/maxAge(0 = 제한 없음), note: 설명",
          properties: { gender: { type: "string", enum: ["any", "male", "female"] }, classes: { type: "array", items: { type: "string" } }, minAge: { type: "number" }, maxAge: { type: "number" }, note: { type: "string" } },
        },
        genderSubRanking: { type: "boolean", description: "혼성 부 안 성별 보조 순위(여자 최고 순위 등) 표시" },
        rules: { type: "object", description: "부 규칙 한 겹 (update_rules의 rules와 같은 모양). 대회 규칙 위에 덮인다." },
        defaultDivisionName: { type: "string", description: "처음 부를 나눌 때 기존 설정이 옮겨질 부 이름 (기본 '기본 부')" },
      },
      required: ["tournamentId", "name"],
    },
  },
  {
    name: "update_division",
    description: "부 이름·종류·참가 자격·성별 보조 순위를 바꾸거나 순서를 위/아래로 옮긴다(move: up|down). 경기가 있는 부는 개인/단체를 바꿀 수 없다.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        divisionId: { type: "string", description: "부 ID 또는 이름" },
        name: { type: "string" },
        kind: { type: "string", enum: ["individual", "team"] },
        eligibility: { type: "object", properties: { gender: { type: "string", enum: ["any", "male", "female"] }, classes: { type: "array", items: { type: "string" } }, minAge: { type: "number" }, maxAge: { type: "number" }, note: { type: "string" } } },
        genderSubRanking: { type: "boolean" },
        move: { type: "string", enum: ["up", "down"] },
      },
      required: ["tournamentId", "divisionId"],
    },
  },
  {
    name: "remove_division",
    description: "부를 지운다. 경기가 있는 부와 마지막 부는 지울 수 없다(경기를 먼저 지운다). 선수 명부는 남는다. 확인 필요.",
    input_schema: { type: "object" as const, properties: { tournamentId: { type: "string" }, divisionId: { type: "string", description: "부 ID 또는 이름" } }, required: ["tournamentId", "divisionId"] },
  },
  {
    name: "set_division_entries",
    description: "부 참가자 넣기·빼기 (개인 부는 대회 선수, 단체 부는 팀; ID 또는 이름). 한 선수가 여러 부에 나갈 수 있다(일정은 부를 넘어 휴식·겹침을 본다). 부 자격(성별·등급·나이)에 맞지 않으면 넣지 않고 경고(needsDecision)를 돌려준다: 사용자가 확인하면 allowIneligible:true로 다시 부른다.",
    input_schema: {
      type: "object" as const,
      properties: {
        tournamentId: { type: "string" },
        divisionId: { type: "string", description: "부 ID 또는 이름" },
        add: { type: "array", items: { type: "string" } },
        remove: { type: "array", items: { type: "string" } },
        allowIneligible: { type: "boolean" },
      },
      required: ["tournamentId", "divisionId"],
    },
  },
  {
    name: "list_audit_log",
    description: "최근 변경 기록(챗봇으로 바꾼 것: 언제, 어떤 도구, 무엇을, 결과). tournamentId 없으면 대회 밖(코트·심판 등) 기록. limit 기본 20.",
    input_schema: { type: "object" as const, properties: { tournamentId: { type: "string" }, limit: { type: "number" } } },
  },
  // ===== 요강 해석기 (M-AI1) =====
  {
    name: "interpret_rulebook",
    description: "대회 요강(참가요강·대회규정) 글자를 해석해 대회 설정 초안(부·단계 흐름·경기 규칙·팀 구성·일정)을 만든다. 쉬운 말 요약, 모호점(기본 선택), 앱으로 자동 처리하지 못하는 조건(원문), 모의 실행 결과를 돌려준다. 쓰지 않는다. 파일(HWP·PDF 등)은 관리자 화면 '요강으로 대회 만들기'에서 올리고, 거기서 만든 interpretationId로 요약을 볼 수 있다. 결과의 모호점과 자동 처리하지 못하는 조건은 빠짐없이 사용자에게 알려라.",
    input_schema: {
      type: "object" as const,
      properties: {
        text: { type: "string", description: "요강 글자 (사용자가 붙여 넣은 그대로)" },
        interpretationId: { type: "string", description: "화면에서 이미 해석한 초안 ID (요약만)" },
      },
    },
  },
  {
    name: "apply_rulebook_draft",
    description: "interpret_rulebook으로 만든 초안을 적용한다: tournamentId가 없으면 새 대회를 만들고, 있으면 초안 상태·경기 없는 그 대회의 구조를 바꾼다. 항상 미리보기·확인을 거친다. choices는 모호점 id → 고른 선택지 id (없으면 기본 선택).",
    input_schema: {
      type: "object" as const,
      properties: {
        interpretationId: { type: "string" },
        choices: { type: "object", description: "{모호점 id: 선택지 id}" },
        tournamentId: { type: "string", description: "기존 초안 대회에 적용할 때만" },
      },
      required: ["interpretationId"],
    },
  },
];

// 미리보기·확인을 거칠 수 있는 도구에 confirmToken 인자를 붙인다 (chatbot-dispatch.ts가 검사한다)
for (const t of TOOL_DEFINITIONS) {
  if (!CONFIRMABLE_TOOLS.includes(t.name)) continue;
  const schema = t.input_schema as { properties?: Record<string, unknown> };
  schema.properties = {
    ...(schema.properties ?? {}),
    confirmToken: { type: "string", description: "미리보기(needsConfirmation) 뒤 사용자가 적용하라고 했을 때만: 받은 토큰과 같은 인자로 다시 호출" },
  };
}

// 부(division)가 있는 대회에서 부마다 따로인 도구에 divisionId 인자를 붙인다 (chatbot-divisions.ts가 정한다)
for (const t of TOOL_DEFINITIONS) {
  if (!DIVISION_TOOLS.includes(t.name)) continue;
  const schema = t.input_schema as { properties?: Record<string, unknown> };
  if (schema.properties?.divisionId) continue;
  schema.properties = {
    ...(schema.properties ?? {}),
    divisionId: {
      type: "string",
      description: DIVISION_REQUIRED_TOOLS.includes(t.name)
        ? "부 ID 또는 이름 (부가 여러 개인 대회에서 필요. 모르면 list_divisions)"
        : "부 ID 또는 이름 (선택: 부가 여러 개인 대회에서 그 부만. 없으면 대회 전체)",
    },
  };
}

// ===== Tool Executor =====

export async function executeTool(
  name: string,
  input: Record<string, unknown>,
): Promise<string> {
  // 도구 이름 검증: TOOL_DEFINITIONS에 없고 내부 도구도 아닌 호출 차단
  const validNames = new Set(TOOL_DEFINITIONS.map(t => t.name));
  const internalTools = new Set([
    "create_tournament", "setup_full_tournament", "generate_round_robin",
    "generate_schedule", "simulate_matches", "generate_finals",
    "add_court", "add_referee", "bulk_assign_referees",
  ]);
  if (!validNames.has(name) && !internalTools.has(name)) {
    return JSON.stringify({ error: `"${name}" 도구는 존재하지 않습니다. 사용 가능한 도구: ${[...validNames].join(", ")}` });
  }
  try {
    switch (name) {
      // --- Read ---
      case "list_tournaments": {
        return await listTournaments();
      }

      case "get_tournament":
        return await getTournament(input.tournamentId as string);

      case "list_players":
        return await listPlayers(input.tournamentId as string | undefined, input.divisionId as string | undefined);

      case "list_matches":
        return await listMatches(input.tournamentId as string, input.status as string | undefined, input.divisionId as string | undefined);

      case "list_courts":
        return await listCourts();

      case "list_referees":
        return await listReferees();

      case "get_schedule": {
        return await getSchedule(input.tournamentId as string);
      }

      case "get_tournament_rankings": {
        const result = await getTournamentRankings(
          input.tournamentId as string,
          input.topN as number | undefined,
          input.divisionId as string | undefined,
        );
        return JSON.stringify(result);
      }

      // --- Write: Tournament ---
      case "create_tournament":
        return await createTournament(input);

      case "setup_random_team_league":
        return await setupRandomTeamLeague(input);

      case "setup_full_tournament":
        return await setupFullTournament(input);

      case "update_tournament":
        return await updateTournament(input);

      case "update_rules":
        return await updateRules(input);

      case "delete_tournament":
        return await deleteTournament(input.tournamentId as string, input.adminPin as string);

      // --- Write: Players ---
      case "add_players_bulk":
        return await addPlayersBulk(
          input.players as Array<{ name: string; club?: string; class?: string; gender?: string }>,
          input.tournamentId as string | undefined,
          input.divisionId as string | undefined,
        );

      case "delete_player":
        return await deletePlayer(input.playerId as string, input.tournamentId as string | undefined);

      // --- Write: Matches ---
      case "add_match":
        return await addMatch(input);

      case "update_match":
        return await updateMatch(input);

      case "delete_match":
        return await deleteMatch(input.tournamentId as string, input.matchId as string);

      case "generate_round_robin":
        return await generateRoundRobin(input);

      // --- Write: Schedule (고급) ---
      case "simulate_matches":
        return await simulateMatches(input, executeTool);

      case "generate_finals":
        return await generateFinals(input);

      case "generate_schedule":
        return await generateSchedule(input);


      // --- 다단계 흐름 (M1a) ---
      case "get_stage_flow":
        return await getStageFlow(input);

      case "define_stage_flow":
        return await defineStageFlow(input);

      case "set_stage_seeds":
        return await setStageSeeds(input);

      case "generate_next_stage":
        return await generateNextStage(input);

      case "override_flow_slot":
        return await overrideFlowSlot(input);

      case "draw_groups":
        return await drawGroupsTool(input);

      case "set_final_place":
        return await setFinalPlace(input);

      case "shift_schedule":
        return await shiftSchedule(input);

      case "move_matches_to_court":
        return await moveMatchesToCourt(input);

      // --- Write: Courts & Referees ---
      case "add_court":
        return await addCourt(input.name as string, input.location as string | undefined);

      case "add_referee":
        return await addReferee(input.name as string, input.role as string | undefined, input.pin as string | undefined);

      case "delete_referee":
        return await deleteReferee(input.refereeId as string);

      case "update_referee": {
        const { refereeId: rid, ...rFields } = input;
        return await updateReferee(rid as string, rFields);
      }

      case "delete_court":
        return await deleteCourt(input.courtId as string);

      case "update_court": {
        const { courtId: cid, ...cFields } = input;
        return await updateCourt(cid as string, cFields);
      }

      case "update_player": {
        const { playerId: pid, tournamentId: ptid, ...pFields } = input;
        return await updatePlayer(pid as string, ptid as string | undefined, pFields);
      }

      case "bulk_assign_referees":
        return await bulkAssignReferees(input.tournamentId as string);

      case "reset_schedule":
        return await resetSchedule(input.tournamentId as string);

      case "add_team":
        return await addTeam(
          input.tournamentId as string,
          input.name as string,
          (input.memberIds as string[]) || [],
          (input.memberNames as string[]) || [],
          input.coachName as string | undefined,
          input.divisionId as string | undefined,
        );

      case "update_team": {
        const { tournamentId: uttid, teamId: utid, ...teamFields } = input;
        return await updateTeam(uttid as string, utid as string, teamFields);
      }

      case "delete_team":
        return await deleteTeam(input.tournamentId as string, input.teamId as string);

      case "list_teams":
        return await listTeams(input.tournamentId as string);

      case "set_team_roster":
        return await setTeamRoster(input);

      case "submit_lineup":
        return await submitLineup(input);

      // ===== 관리자 화면 동등성 (M0i) =====
      case "record_match_result": return await recordMatchResult(input);
      case "record_match_outcome": return await recordMatchOutcome(input);
      case "list_advancement_conflicts": return await listAdvancementConflicts(input);
      case "resolve_advancement_conflict": return await resolveAdvancementConflict(input);
      case "decide_tie": return await decideTie(input);
      case "set_bracket_slot": return await setBracketSlot(input);
      case "move_group_member": return await moveGroupMemberTool(input);
      case "reschedule_match": return await rescheduleMatch(input);
      // ===== 일정 엔진 (M1e) =====
      case "swap_matches": return await swapMatches(input);
      case "pin_match": return await pinMatch(input);
      case "recompute_schedule": return await recomputeSchedule(input);
      case "explain_schedule": return await explainScheduleTool(input);
      case "set_schedule_config": return await setScheduleConfig(input);
      case "set_top_seeds": return await setTopSeeds(input);
      case "set_player_birth_year": return await setPlayerBirthYear(input);
      case "import_global_players": return await importGlobalPlayers(input);
      case "draw_random_teams": return await drawRandomTeams(input);
      case "set_sample_names": return await setSampleNames(input);
      case "list_audit_log": return await listAuditLog(input);

      // ===== 요강 해석기 (M-AI1) =====
      case "interpret_rulebook": {
        const actor = currentActor();
        const { models, effort } = rulebookModelsFor(actor?.tester === true);
        return await interpretRulebookTool(input, {
          client: anthropicRulebookClient(anthropicApiKey.value()), models, effort, store: firebaseRulebookStore(), now: () => Date.now(), uid: actor?.uid ?? null,
        });
      }
      case "apply_rulebook_draft":
        return JSON.stringify(await applyRulebookDraft(input, { uid: currentActor()?.uid ?? null }));

      // ===== 부 (M1d) =====
      case "list_divisions": return await listDivisionsTool(input);
      case "add_division": return await addDivisionTool(input);
      case "update_division": return await updateDivisionTool(input);
      case "remove_division": return await removeDivisionTool(input);
      case "set_division_entries": return await setDivisionEntriesTool(input);

      // ===== 워크플로우 핸들러 =====

      case "create_team_league":
        return await createTeamLeague(input, executeTool);

      case "create_individual_tournament":
        return await createIndividualTournament(input, executeTool);

      case "run_full_simulation":
        return await runFullSimulation(input, executeTool);

      default:
        return JSON.stringify({ error: `알 수 없는 도구: ${name}` });
    }
  } catch (err: unknown) {
    const e = err as { message?: string };
    return JSON.stringify({ error: e.message || "도구 실행 실패" });
  }
}

// addDays는 db-helpers.ts로 이동됨
