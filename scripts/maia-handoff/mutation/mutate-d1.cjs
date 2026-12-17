'use strict'
// 결정 D1 대상 공급원(subjects.cjs)·원장 subjectRows·주기 대상 kind-active 표적 변이. 실행: node scripts/maia-handoff/mutation/mutate-d1.cjs scripts/maia-handoff
// 방식: 사본 → 한 곳 치환 → subjects.test·nextcycle.test → 실패면 검출. 대조군(무변이 사본) 통과 확인 후 실행.
// 기대값(2026-12-17): 검출 14/14.
const fs=require('fs'),path=require('path'),{spawnSync}=require('child_process')
const src=process.argv[2], sib=path.join(src,'..','..','..','..','mc-channel-proof')
const M=[
 ['subjects.cjs','if (o.rows.some((r) => r.active)) return','if (false) return','진행중 검사 제거'],
 ['subjects.cjs','ms + 9 * 3600e3','ms','KST 오프셋 제거'],
 ['subjects.cjs','for (let n = 1; n <= per; n++)','for (let n = 1; n < per; n++)','상한 off-by-one'],
 ['subjects.cjs','Math.min(Math.max(o.perDay, 1), MAX_PER_DAY)','o.perDay','상한 자르기 제거'],
 ['subjects.cjs',": 1\n",": 5\n",'미지정 기본 5'],
 ['subjects.cjs',"filter((r) => r.occupies)","filter((r) => true)",'점유 해제 무시'],
 ['subjects.cjs',"return { ok: false, reason: 'ledger-error' }","return { ok: true, subjects: [] }",'조회 예외 삼킴'],
 ['subjects.cjs',"if (!r || !r.ok) return","if (!r) return",'조회 실패 무시'],
 ['subjects.cjs',"typeof r.occupies !== 'boolean' || ","",'행 형식 완화'],
 ['ledger.cjs',"occupies: occupies(t)","occupies: t.state === 'done'",'점유 판정 단순화'],
 ['ledger.cjs',"active: !TERMINAL.includes(t.state)","active: false",'진행중 상수'],
['ledger.cjs',"if (PERIODIC_RE.test(q.subject_id)) for","if (false) for",'예약 종류 배타 제거'],
 ['ledger.cjs',"&& !TERMINAL.includes(t.state)) return no('kind-active')","&& t.state === 'issued') return no('kind-active')",'배타 판정 축소'],
 ['ledger.cjs',"/^\\d{8}-[1-9]$/ // D1","/^\\d{8}-[1-9]x$/ // D1",'주기 형식 불일치'],
]
let killed=0
for(const [f,a,b,name] of M){
 const d=fs.mkdtempSync(path.join(require('os').tmpdir(),'mutd1-'));const w=path.join(d,'h');fs.cpSync(src,w,{recursive:true});if(fs.existsSync(sib))fs.cpSync(sib,path.join(d,'mc-channel-proof'),{recursive:true})
 const p=path.join(w,f);const s=fs.readFileSync(p,'utf8');if(s.split(a).length!==2){console.log('NOAPPLY',name);continue}
 fs.writeFileSync(p,s.replace(a,b))
 const r=spawnSync(process.execPath,['--test','subjects.test.cjs','nextcycle.test.cjs'],{cwd:w,timeout:240000})
 const k=r.status!==0&&!r.error;killed+=k;console.log(k?'KILLED':'SURVIVED',name)
}
console.log(`${killed}/${M.length}`)
