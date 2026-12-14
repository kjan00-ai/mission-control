# MC-CHANNELS-0418 — MC 개발 채널 실증 절차

대표님 승인 범위: MC 에서만, 고정 읽기 전용 합성 작업 MC-CHANNEL-PROOF-1/2 두 건. 글로벌 설정·repo `.mcp.json`·`~/.claude.json` 변경 없음(`--mcp-config` 로 그 세션에만 붙임).

## 준비물 (이 worktree: `/home/bestconsulting/mc-channels-proof-20261215`, 브랜치 `proof/mc-channels-20261215`, 기준 66df55e)
- `scripts/mc-channel-proof/adapter.cjs` — stdio 채널 서버 `mc-proof`(capability `claude/channel` 만, 권한 중계·답장 도구 없음)
- `scripts/mc-channel-proof/arm.cjs` — 1회 장전(run/ 0700, TOKEN 고정 파일 2개, ARM 0600). 이미 쓴 run/ 이면 거부
- `scripts/mc-channel-proof/status.cjs` — 읽기 전용 상태 보기
- `mcp-proof.json` — 세션 전용 MCP 설정(절대경로 node + adapter)

## 1. 가시 세션 재시작 (VS Code, WSL 창의 통합 터미널)
1. 현재 MC_DESKTOP 세션을 대표님이 직접 종료합니다(`/exit`).
2. 같은 터미널에서:
   ```bash
   cd /home/bestconsulting/mission-control
   claude --resume f838a308-836d-4cb6-97eb-7b9018fb27d2 -n MC_DESKTOP \
     --mcp-config /home/bestconsulting/mc-channels-proof-20261215/mcp-proof.json \
     --add-dir /home/bestconsulting/mc-channels-proof-20261215 \
     --dangerously-load-development-channels server:mc-proof
   ```
   - 새 세션으로 하려면 `--resume …` 를 빼고 `-n MC_DESKTOP` 는 유지(어댑터는 이름 MC_DESKTOP + 작업 폴더 mission-control 인 세션만 증거로 인정).
3. 개발 채널 경고에서 "I am using this for local development" 선택(MCP 서버 사용 확인이 뜨면 승인).
4. 시작 안내 `Channels (experimental) messages from server:mc-proof …` 확인, `/mcp` 에서 mc-proof connected 확인.

## 2. 장전 (다른 터미널, 재시작 후 30분 안에)
```bash
node /home/bestconsulting/mc-channels-proof-20261215/scripts/mc-channel-proof/arm.cjs
```
→ 2초 안에 MC_DESKTOP 에 `← mc-proof: MC-CHANNEL-PROOF-1 …` 가 들어옵니다. 세션이 고정 파일을 읽고 `MC-CHANNEL-PROOF-1 DONE <TOKEN>` 한 줄을 출력하면,
어댑터가 트랜스크립트에서 증거를 확인하고(같은 세션·정확한 TOKEN·Read/Grep/Glob 만 사용·중간 대표님 입력 없음) 세션이 10초 조용할 때 2번을 1회 보냅니다.

## 3. 확인
```bash
node /home/bestconsulting/mc-channels-proof-20261215/scripts/mc-channel-proof/status.cjs
```
`result.json` verdict: PASS(1·2 모두 같은 세션에서 완료) / FAIL(틀린 TOKEN·읽기 전용 위반) / HELD(시간 초과·대표님 입력으로 중단·세션 불일치 등). 어떤 경우에도 재발송 없음.

## 중지·되돌림
- 즉시 중지: `touch /home/bestconsulting/mc-channels-proof-20261215/run/STOP`
- 원상태: 세션 종료 후 플래그 없이 `claude --resume f838a308-836d-4cb6-97eb-7b9018fb27d2`. 다시 실증하려면 대표님이 `run/` 을 다른 이름으로 옮긴 뒤 장전.
