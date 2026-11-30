// 공개 테스트(T1) 정리 스크립트: 테스터가 만든 대회(isTest)와 그 하위 노드, 테스터 코트·심판, 챗봇 사용량 기록을 지운다.
// 실제(테스트 아닌) 데이터는 지우지 않는다. 지울 목록은 functions의 planTestDataCleanup(src/shared/rules/testMode.ts, 테스트됨)으로 만든다.
//
// 기본은 "무엇을 지울지"만 출력한다(dry run). 실제로 지우려면 --confirm이 꼭 있어야 한다.
//
// 준비:
//   1) 먼저 테스트 모드를 끈다:  firebase database:set /config/testMode/enabled --data false --project <프로젝트>   (확인 질문에 y)
//   2) npm --prefix functions run build            (functions/lib에 정리 계획 함수가 생긴다)
//   3) 서비스 계정 키: GOOGLE_APPLICATION_CREDENTIALS=<키 파일 경로>
// 사용:
//   node scripts/cleanup-test-data.mjs --database-url https://<프로젝트>-default-rtdb.firebaseio.com            (목록만)
//   node scripts/cleanup-test-data.mjs --database-url ... --confirm                                         (지움)
//   node scripts/cleanup-test-data.mjs --database-url ... --confirm --revoke-claims                         (+ 테스터 claim 제거)
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'functions', 'package.json'));

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

const databaseURL = opt('--database-url') || process.env.FIREBASE_DATABASE_URL;
const confirm = flag('--confirm');
const revokeClaims = flag('--revoke-claims');

if (!databaseURL) {
  console.error('--database-url <RTDB URL> 또는 FIREBASE_DATABASE_URL이 필요합니다.');
  process.exit(1);
}
const planPath = join(root, 'functions', 'lib', 'shared', 'rules', 'testMode.js');
if (!existsSync(planPath)) {
  console.error('functions/lib가 없습니다. 먼저 npm --prefix functions run build 를 실행하세요.');
  process.exit(1);
}

const admin = require('firebase-admin');
const { planTestDataCleanup, parseTestMode } = require(planPath);

admin.initializeApp({ credential: admin.credential.applicationDefault(), databaseURL });
const db = admin.database();

const val = async (p) => (await db.ref(p).once('value')).val();
const [testMode, tournaments, courts, referees] = await Promise.all([val('config/testMode'), val('tournaments'), val('courts'), val('referees')]);
const plan = planTestDataCleanup({ tournaments, courts, referees });

console.log(`DB: ${databaseURL}`);
console.log(`테스트 모드: ${parseTestMode(testMode).enabled ? '켜짐 (먼저 끄는 것을 권장)' : '꺼짐'}`);
console.log(`테스트 대회 ${plan.tournaments.length}개:`);
for (const t of plan.tournaments) console.log(`  - ${t.id}  "${t.name}"  (주인 ${t.ownerUid})`);
console.log(`테스터 코트 ${plan.courts.length}개, 테스터 심판 ${plan.referees.length}개`);
console.log(`지울 경로 ${plan.paths.length}개:`);
for (const p of plan.paths) console.log(`  ${p}`);
if (revokeClaims) console.log('그리고 role=tester claim을 가진 모든 사용자에서 claim을 지웁니다.');

if (!confirm) {
  console.log('\n(dry run) 아무것도 지우지 않았습니다. 지우려면 --confirm 을 붙여 다시 실행하세요.');
  process.exit(0);
}
if (parseTestMode(testMode).enabled) {
  console.error('\n테스트 모드가 켜져 있어 멈춥니다. 먼저 끄세요(테스터가 정리 중에 새 대회를 만들 수 있습니다).');
  process.exit(1);
}

const updates = Object.fromEntries(plan.paths.map((p) => [p, null]));
await db.ref().update(updates);
console.log(`\n${plan.paths.length}개 경로를 지웠습니다.`);

if (revokeClaims) {
  let revoked = 0;
  let pageToken;
  do {
    const page = await admin.auth().listUsers(1000, pageToken);
    for (const u of page.users) {
      if (u.customClaims?.role === 'tester') {
        const { role: _role, ...rest } = u.customClaims;
        await admin.auth().setCustomUserClaims(u.uid, Object.keys(rest).length ? rest : null);
        revoked++;
      }
    }
    pageToken = page.pageToken;
  } while (pageToken);
  console.log(`테스터 claim ${revoked}개를 지웠습니다.`);
}
process.exit(0);
