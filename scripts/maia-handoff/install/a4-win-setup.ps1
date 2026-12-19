# MAIA-A4 Windows 배치 관리자 스크립트 [MAIA-A4-WIN-SETUP-1] — 설계 v0.3 §2·§3.2·§5-10
#   docs/multiagent/reports/2026-12-19-maia-a4-windows-delegation-design.md
# 대표님이 "관리자 PowerShell" 에서 실행한다. 명령:
#   setup   : C:\ProgramData\maia 트리를 새로 만들고 소유자·권한을 표(§3.2)대로 건다. 이미 있으면 거부(기존 폴더는 믿지 않는다).
#   grant   : 위임 작업 폴더·위임 세션 대화 기록 폴더에 maia-issuer 읽기 권한을 더한다(그 폴더가 생긴 뒤).
#   config  : 관리기 설정 파일(app\config.json)과 루트 지문 파일을 쓴다.
#   deploy  : 대표님이 GitHub 에 push 한 커밋(-Commit 40자)에서 배포 목록과 관리기 코드를 직접 받아 해시를 대조한 뒤 app\ 로 교체한다.
#             AI 계정이 고칠 수 있는 로컬 클론은 원천으로 쓰지 않는다(코드 L2 r1 Codex BLOCKER). 받는 곳 = raw.githubusercontent.com 의 그 커밋.
#             이전 판은 app.old-<시각> 으로 남긴다(지우지 않음).
#   verify  : 각 폴더의 소유자·권한을 표와 대조해 어긋남을 출력한다(쓰기 시도 실측은 M1 에서 별도).
# 되돌리기: 예약 작업 해제 후 C:\ProgramData\maia 폴더를 대표님이 탐색기에서 지운다(이 스크립트는 아무것도 지우지 않는다). 위임 폴더 읽기 권한은 icacls <폴더> /remove maia-issuer.
param(
  [Parameter(Mandatory = $true, Position = 0)][ValidateSet('setup', 'grant', 'config', 'deploy', 'verify')][string]$Cmd,
  [string]$AiUser = $env:USERNAME,
  [string]$WorkRepo = 'D:\Projects\Ai-Insight\mission-control-maia',
  [string]$TxDir = '',
  [string]$Commit = '',
  [string]$Repo = 'kjan00-ai/mission-control',
  [string]$RootFpr = '',
  [string]$UpstreamUrl = 'https://github.com/kjan00-ai/mission-control'
)
$ErrorActionPreference = 'Stop'
$Root = 'C:\ProgramData\maia'
$Issuer = "$env:COMPUTERNAME\maia-issuer"
$Ai = "$env:COMPUTERNAME\$AiUser"
$SYS = '*S-1-5-18'; $ADM = '*S-1-5-32-544'

# exit 는 대표님 PowerShell 창 자체를 닫는다(M1 실측 2026-12-20) → 예외로 멈추고 창은 남긴다
function Fail($m) { Write-Host "중단: $m" -ForegroundColor Red; throw "MAIA 설치 중단: $m" }
function Need-Admin {
  $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Fail '관리자 PowerShell 에서 실행하세요.' }
  if ($AiUser -eq 'maia-issuer') { Fail 'AiUser 가 maia-issuer 이면 안 됩니다.' }
  try { Get-LocalUser -Name 'maia-issuer' | Out-Null } catch { Fail 'maia-issuer 계정이 없습니다(U7).' }
  try { Get-LocalUser -Name $AiUser | Out-Null } catch { Fail "AI 계정 $AiUser 이 없습니다." }
}
function Ic([string]$path, [string[]]$a) { & icacls.exe $path @a | Out-Null; if ($LASTEXITCODE -ne 0) { Fail "icacls 실패: $path $($a -join ' ')" } }
# 폴더 하나: 소유자 → 명시 권한 → 상속 끊기. 순서가 중요하다 — 상속을 먼저 끊으면 DACL 이 비어
# 다음 단계(소유자 변경)가 거부된다(M1 실측 2026-12-20). 새로 만든 폴더만 받는다(기존 명시 ACE 없음, 남는 계정은 verify 가 잡는다).
function Set-Dir([string]$path, [string]$owner, [string[]]$grants) {
  if (Test-Path -LiteralPath $path) { Fail "이미 있는 폴더입니다(새로 만든 폴더만 받음): $path" }
  New-Item -ItemType Directory -Path $path | Out-Null
  $it = Get-Item -LiteralPath $path -Force
  if ($it.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail "재분석 지점(링크)입니다: $path" }
  Ic $path @('/setowner', $owner)
  Ic $path (@('/grant:r') + $grants)
  Ic $path @('/inheritance:r')
}
$FullBoth = @("${SYS}:(OI)(CI)F", "${ADM}:(OI)(CI)F")

# 표 §3.2 (경로, 소유자, 권한)
function Layout {
  $I = "$Root\issuer"; $X = "$Root\maia-a4-exchange"
  @(
    @{ p = $Root; o = $ADM; g = $FullBoth + @("${Issuer}:(RX)", "${Ai}:(RX)") },
    @{ p = $I; o = $ADM; g = $FullBoth + @("${Issuer}:(OI)(CI)RX") },
    @{ p = "$I\app"; o = $ADM; g = $FullBoth + @("${Issuer}:(OI)(CI)RX") },
    @{ p = "$I\ledger"; o = $Issuer; g = $FullBoth + @("${Issuer}:(OI)(CI)M") },
    @{ p = "$I\approvals"; o = $Issuer; g = $FullBoth + @("${Issuer}:(OI)(CI)M", "${Ai}:(OI)(CI)RX") },
    @{ p = "$I\state"; o = $Issuer; g = $FullBoth + @("${Issuer}:(OI)(CI)M") },
    @{ p = "$I\cand"; o = $Issuer; g = $FullBoth + @("${Issuer}:(OI)(CI)M") },
    @{ p = "$I\post"; o = $Issuer; g = $FullBoth + @("${Issuer}:(OI)(CI)M") },
    @{ p = "$I\mirror.git"; o = $Issuer; g = $FullBoth + @("${Issuer}:(OI)(CI)M") },
    @{ p = $X; o = $ADM; g = $FullBoth + @("${Issuer}:(RX)", "${Ai}:(RX)") },
    @{ p = "$X\permits"; o = $Issuer; g = $FullBoth + @("${Issuer}:(OI)(CI)M", "${Ai}:(OI)(CI)RX") },
    @{ p = "$X\state"; o = $Issuer; g = $FullBoth + @("${Issuer}:(OI)(CI)M", "${Ai}:(OI)(CI)RX") },
    @{ p = "$X\receipts"; o = $Issuer; g = $FullBoth + @("${Issuer}:(OI)(CI)M", "${Ai}:(OI)(CI)RX") },
    @{ p = "$X\claims-ack"; o = $Issuer; g = $FullBoth + @("${Issuer}:(OI)(CI)M", "${Ai}:(OI)(CI)RX") },
    # AI 쓰기 폴더: 폴더 자체는 관리자 소유·AI 는 파일 만들기(WD)만, 파일에는 상속 전용 Modify. 폴더 삭제·권한 변경 불가.
    @{ p = "$X\requests"; o = $ADM; g = $FullBoth + @("${Issuer}:(OI)(CI)RX", "${Ai}:(RX,WD)", "${Ai}:(OI)(IO)M") },
    @{ p = "$X\reports"; o = $ADM; g = $FullBoth + @("${Issuer}:(OI)(CI)RX", "${Ai}:(RX,WD)", "${Ai}:(OI)(IO)M") },
    @{ p = "$X\claims"; o = $ADM; g = $FullBoth + @("${Issuer}:(OI)(CI)RX", "${Ai}:(RX,WD)", "${Ai}:(OI)(IO)M") },
    # 송신(커밋기)이 접수된 청구를 옮기는 하위 폴더: AI 가 하위 폴더를 만들 수 없으므로 미리 만든다(코드 L2 r2)
    @{ p = "$X\claims\done"; o = $ADM; g = $FullBoth + @("${Issuer}:(OI)(CI)RX", "${Ai}:(RX,WD)", "${Ai}:(OI)(IO)M") },
    @{ p = "$X\claims\stale"; o = $ADM; g = $FullBoth + @("${Issuer}:(OI)(CI)RX", "${Ai}:(RX,WD)", "${Ai}:(OI)(IO)M") }
  )
}

function Do-Setup {
  if (Test-Path -LiteralPath $Root) { Fail "$Root 가 이미 있습니다. 기존 폴더는 믿지 않습니다 — 확인 후 지우고 다시 실행하세요." }
  $pd = Get-Item -LiteralPath 'C:\ProgramData' -Force
  if ($pd.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail 'C:\ProgramData 가 재분석 지점입니다.' }
  foreach ($d in Layout) { Set-Dir $d.p $d.o $d.g; Write-Host "  만듦: $($d.p)" }
  $rec = [ordered]@{}; foreach ($d in Layout) { $rec[$d.p] = Sddl $d.p }
  [IO.File]::WriteAllText($Baseline, ($rec | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
  Write-Host '완료. 이어서 verify 를 실행하세요.' -ForegroundColor Green
}

function Do-Grant {
  foreach ($p in @($WorkRepo, $TxDir)) {
    if (-not $p) { continue }
    if (-not (Test-Path -LiteralPath $p)) { Write-Host "  아직 없음(생긴 뒤 다시 grant): $p" -ForegroundColor Yellow; continue }
    $it = Get-Item -LiteralPath $p -Force
    if ($it.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail "재분석 지점(링크)입니다: $p" }
    Ic $p @('/grant', "${Issuer}:(OI)(CI)RX"); Write-Host "  읽기 권한 더함: $p"
  }
}

function Do-Config {
  if (-not ($RootFpr -match '^[0-9a-f]{64}$')) { Fail '-RootFpr 에 루트 지문 64자(소문자 16진)를 주세요.' }
  if (-not $TxDir) { Fail '-TxDir 에 위임 세션 대화 기록 폴더를 주세요.' }
  $I = "$Root\issuer"; $X = "$Root\maia-a4-exchange"
  $cfg = [ordered]@{
    project = 'MC'; route = 'MC_WIN'; repo = $WorkRepo; branch = 'maia/doc-one'; txDir = $TxDir
    ledgerDir = "$I\ledger"; approvalDir = "$I\approvals"; stateDir = "$I\state"; candDir = "$I\cand"; postDir = "$I\post"; mirror = "$I\mirror.git"
    handoffRoot = "$I\state\handoff"; area = 'maia-a4'; exDir = $X; inbox = "$X\claims"; claimsAck = "$X\claims-ack"
    sendApprovalFile = "$I\approvals\send-approval.json"; author = 'maia-issuer'; subKeyFile = "$I\state\subkey.dpapi"; alertCfg = "$I\state\maia-alert.json"
    rootFprFile = "$I\app\root.fpr"; upstreamUrl = $UpstreamUrl; upstreamRef = 'main'
  }
  $enc = New-Object Text.UTF8Encoding($false)
  [IO.File]::WriteAllText("$I\app\config.json", ($cfg | ConvertTo-Json), $enc)
  [IO.File]::WriteAllText("$I\app\root.fpr", "$RootFpr`n", $enc)
  Write-Host "  썼음: $I\app\config.json, $I\app\root.fpr"
}

function Do-Deploy {
  if ($Commit -notmatch '^[0-9a-f]{40}$') { Fail '-Commit 에 GitHub 에 push 한 커밋 40자를 주세요.' }
  if ($Repo -notmatch '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$') { Fail '-Repo 형식 오류' }
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $base = "https://raw.githubusercontent.com/$Repo/$Commit"
  $stamp = (Get-Date).ToString('yyyyMMddHHmmss')
  $app = "$Root\issuer\app"; $stage = "$Root\issuer\app.new-$stamp"
  if (Test-Path -LiteralPath $stage) { Fail "준비 폴더가 이미 있습니다: $stage" }
  # 준비 폴더(관리자 소유, AI 쓰기 불가)를 먼저 만들고 배포 목록도 그 안에 받는다 — kjan0 가 쓸 수 있는 TEMP 를 쓰지 않는다(코드 L2 r3)
  Set-Dir $stage $ADM ($FullBoth + @("${Issuer}:(OI)(CI)RX"))
  $mfFile = Join-Path $stage 'app-manifest.json'
  Invoke-WebRequest -UseBasicParsing -Uri "$base/scripts/maia-handoff/install/app-manifest.json" -OutFile $mfFile
  $mf = Get-Content -LiteralPath $mfFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($mf.schema -ne 'maia.a4-app-manifest.v1') { Fail '배포 목록 형식이 아닙니다.' }
  $paths = @($mf.files | ForEach-Object { $_.path })
  foreach ($need in @('scripts/maia-handoff/manager-main.cjs', 'scripts/maia-handoff/manager.cjs', 'scripts/maia-handoff/gitguard.cjs', 'scripts/maia-handoff/mirror.cjs')) { if ($paths -notcontains $need) { Fail "배포 목록에 필수 파일이 없습니다: $need" } }
  if ($mf.entry -ne 'scripts/maia-handoff/manager-main.cjs') { Fail '배포 목록의 진입점이 다릅니다.' }
  if (($paths | Select-Object -Unique).Count -ne $paths.Count) { Fail '배포 목록에 같은 경로가 두 번 있습니다.' }
  Write-Host "원천: $base (파일 $($mf.files.Count)개)"
  foreach ($f in $mf.files) {
    if ($f.path -notmatch '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$' -or $f.path -match '(^|/)\.\.?(/|$)') { Fail "경로 형식 오류: $($f.path)" }
    if ($f.sha256 -notmatch '^[0-9a-f]{64}$') { Fail "해시 형식 오류: $($f.path)" }
    $dst = Join-Path $stage ($f.path -replace '/', '\')
    New-Item -ItemType Directory -Force -Path (Split-Path $dst) | Out-Null
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$($f.path)" -OutFile $dst
    $h = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash.ToLower()
    if ($h -ne $f.sha256) { Fail "해시 불일치(배포 중단, 기존 app 그대로, 준비 폴더 $stage 는 확인 후 지우세요): $($f.path)" }
  }
  foreach ($keep in @('config.json', 'root.fpr')) { if (Test-Path -LiteralPath "$app\$keep") { Copy-Item -LiteralPath "$app\$keep" -Destination "$stage\$keep" } }
  Set-Content -LiteralPath "$stage\DEPLOYED_COMMIT" -Value $Commit -Encoding ASCII
  if (Test-Path -LiteralPath $app) { Rename-Item -LiteralPath $app -NewName "app.old-$stamp" }
  Rename-Item -LiteralPath $stage -NewName 'app'
  Write-Host "배포 완료: 커밋 $Commit, 파일 $($mf.files.Count)개 해시 모두 일치. 이전 판 = app.old-$stamp. 관리기가 돌고 있었다면 예약 작업을 다시 시작하세요." -ForegroundColor Green
}

$Baseline = "$Root\acl-baseline.json"
function Sddl([string]$p) { (Get-Acl -LiteralPath $p).GetSecurityDescriptorSddlForm('Owner,Access') }

function Do-Verify {
  $bad = 0
  $sidOf = @{}
  foreach ($n in @($Issuer, $Ai)) { $sidOf[$n] = (New-Object Security.Principal.NTAccount($n)).Translate([Security.Principal.SecurityIdentifier]).Value }
  $allowed = @('S-1-5-18', 'S-1-5-32-544', $sidOf[$Issuer], $sidOf[$Ai])
  $R = [Security.AccessControl.FileSystemRights]
  $danger = [int]$R::Write -bor [int]$R::Delete -bor [int]$R::DeleteSubdirectoriesAndFiles -bor [int]$R::ChangePermissions -bor [int]$R::TakeOwnership
  $base = $null; if (Test-Path -LiteralPath $Baseline) { $base = Get-Content -LiteralPath $Baseline -Raw | ConvertFrom-Json }
  foreach ($d in Layout) {
    if (-not (Test-Path -LiteralPath $d.p)) { Write-Host "  없음: $($d.p)" -ForegroundColor Red; $bad++; continue }
    $it = Get-Item -LiteralPath $d.p -Force
    if ($it.Attributes -band [IO.FileAttributes]::ReparsePoint) { Write-Host "  재분석 지점: $($d.p)" -ForegroundColor Red; $bad++ }
    $acl = Get-Acl -LiteralPath $d.p
    $ownSid = (New-Object Security.Principal.NTAccount($acl.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value
    $wantOwn = if ($d.o -eq $ADM) { 'S-1-5-32-544' } else { $sidOf[$Issuer] }
    if ($ownSid -ne $wantOwn) { Write-Host "  소유자 어긋남: $($d.p) = $($acl.Owner)" -ForegroundColor Red; $bad++ }
    if (-not $acl.AreAccessRulesProtected) { Write-Host "  상속이 끊기지 않음: $($d.p)" -ForegroundColor Red; $bad++ }
    $aiWrite = $d.p -match '\\(requests|reports|claims)(\\done|\\stale)?$'
    foreach ($r in $acl.Access) {
      $sid = $r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
      if ($allowed -notcontains $sid) { Write-Host "  예상 밖 권한: $($d.p) — $($r.IdentityReference) $($r.FileSystemRights)" -ForegroundColor Red; $bad++ }
      if ($r.AccessControlType -ne 'Allow') { continue }
      if ($sid -ne $sidOf[$Ai]) { continue }
      $rights = [int]$r.FileSystemRights
      $inheritOnly = ($r.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0
      if (-not $aiWrite) { if (($rights -band $danger) -ne 0) { Write-Host "  AI 계정 쓰기·삭제 권한: $($d.p) ($($r.FileSystemRights))" -ForegroundColor Red; $bad++ } }
      elseif (-not $inheritOnly) {
        # 폴더 자체: 파일 만들기(WriteData)·읽기만. 삭제·하위 삭제·권한·소유권·하위 폴더 만들기 불가
        $forbid = [int]$R::Delete -bor [int]$R::DeleteSubdirectoriesAndFiles -bor [int]$R::ChangePermissions -bor [int]$R::TakeOwnership -bor [int]$R::AppendData
        if (($rights -band $forbid) -ne 0) { Write-Host "  AI 계정이 폴더 자체를 바꿀 수 있음: $($d.p) ($($r.FileSystemRights))" -ForegroundColor Red; $bad++ }
      } elseif (($rights -band ([int]$R::ChangePermissions -bor [int]$R::TakeOwnership)) -ne 0) { Write-Host "  AI 계정 파일 권한 변경 가능: $($d.p)" -ForegroundColor Red; $bad++ }
    }
    if ($base) { $want = $base.($d.p); if ($want -and $want -ne (Sddl $d.p)) { Write-Host "  설치 직후와 권한이 다름: $($d.p)" -ForegroundColor Red; $bad++ } }
    # 관리기 소유 폴더 안 모든 항목(app 의 코드 포함): 재분석 지점·AI 소유·AI 쓰기 권한·예상 밖 계정이면 어긋남(코드 L2 r2). 읽기 실패도 어긋남으로 센다.
    if (-not $aiWrite -and $d.p -ne $Root -and $d.p -notmatch 'maia-a4-exchange$') {
      $errs = @()
      $items = @(Get-ChildItem -LiteralPath $d.p -Recurse -Force -ErrorAction SilentlyContinue -ErrorVariable +errs)
      if ($errs.Count -gt 0) { Write-Host "  하위 항목을 다 읽지 못함($($errs.Count)건): $($d.p)" -ForegroundColor Red; $bad++ }
      foreach ($c in $items) {
        if ($c.Attributes -band [IO.FileAttributes]::ReparsePoint) { Write-Host "  하위 재분석 지점: $($c.FullName)" -ForegroundColor Red; $bad++ }
        try {
          $ca = Get-Acl -LiteralPath $c.FullName
          if ((New-Object Security.Principal.NTAccount($ca.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value -eq $sidOf[$Ai]) { Write-Host "  AI 소유 항목: $($c.FullName)" -ForegroundColor Red; $bad++ }
          foreach ($r in $ca.Access) {
            $sid = $r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
            if ($allowed -notcontains $sid) { Write-Host "  하위 예상 밖 권한: $($c.FullName) — $($r.IdentityReference)" -ForegroundColor Red; $bad++ }
            elseif ($sid -eq $sidOf[$Ai] -and $r.AccessControlType -eq 'Allow' -and (([int]$r.FileSystemRights -band $danger) -ne 0)) { Write-Host "  하위 AI 쓰기·삭제 권한: $($c.FullName) ($($r.FileSystemRights))" -ForegroundColor Red; $bad++ }
          }
        } catch { Write-Host "  권한을 읽지 못함: $($c.FullName)" -ForegroundColor Red; $bad++ }
      }
    }
  }
  if (-not $base) { Write-Host '  (설치 직후 권한 기록이 없어 그 대조는 건너뜀)' -ForegroundColor Yellow }
  if ($bad -eq 0) { Write-Host '검증 통과: 소유자·상속·권한이 표와 맞습니다.' -ForegroundColor Green } else { Write-Host "어긋남 $bad 건" -ForegroundColor Red; throw "MAIA 검증 어긋남 $bad 건" }
}

Need-Admin
switch ($Cmd) { 'setup' { Do-Setup } 'grant' { Do-Grant } 'config' { Do-Config } 'deploy' { Do-Deploy } 'verify' { Do-Verify } }
