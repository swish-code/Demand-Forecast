<#
    redeploy-sso.ps1 - Demand Forecast (hub code DEMAND), SWiSH World v9.30 single sign-on.

    Normally run by DEPLOY-ALL.bat in the DEPLOY-PACKAGE folder (package mode: the release files listed in the
    manifest are checked, backed up, copied, and put back on a failure). Double-clicking redeploy-sso.bat in
    A:\Demand\webapp runs it on its own (standalone mode: the files were copied by hand, so a roll-back covers the
    web client build and the service, not the source files - the library says so on screen).
    All deploy logic is in swish-deploy-lib.ps1 (same folder). This file holds no secret: the library takes
    SSO_SECRET_DEMAND from SWiSH World's settings.
    The app facts in the comments come from the boot-proof facts file of DEMAND (2026-12-05); "proved" = tested
    with the real app on a copy of its folder.
#>
param(
    [ValidateSet('Deploy', 'Probe', 'Describe')][string]$Mode = 'Deploy',
    [string]$Package = '', [string]$Manifest = '', [string]$ResultFile = '', [switch]$Force,
    # Overrides - the defaults are the production values. Tests and unusual servers pass others.
    [string]$Root = 'A:\Demand\webapp', [string]$Service = 'Demand', [int]$Port = 7005,
    [string]$HubDir = 'A:\central-task-hub', [string]$BackupRoot = ''
)
# The library lies next to this file. If it is missing or cannot be loaded, nothing has run yet: exit code 3
# (NOT_DEPLOYED) - never 0, which would read as "OK" without a result file.
$SwishRecipeLibrary = Join-Path $PSScriptRoot 'swish-deploy-lib.ps1'
if (-not (Test-Path -LiteralPath $SwishRecipeLibrary -PathType Leaf)) { [Console]::Out.WriteLine('   FAIL - ' + $SwishRecipeLibrary + ' is missing (it belongs next to this script): copy the whole folder again. Nothing was changed.'); exit 3 }
try { . $SwishRecipeLibrary } catch { [Console]::Out.WriteLine('   FAIL - ' + $SwishRecipeLibrary + ' could not be loaded (' + ([string]$_.Exception.Message).Replace("`r", ' ').Replace("`n", ' ') + '): copy the whole folder again. Nothing was changed.'); exit 3 }
if ($null -eq (Get-Command -Name 'Invoke-SwishDeploy' -CommandType Function -ErrorAction SilentlyContinue)) { [Console]::Out.WriteLine('   FAIL - ' + $SwishRecipeLibrary + ' is not the SWiSH World deploy library (it has no Invoke-SwishDeploy): copy the whole folder again. Nothing was changed.'); exit 3 }

# The folder above Root (A:\Demand) is the IIS site folder; it holds a second .env. [System.IO.Path] is used
# instead of Join-Path, which fails when drive A: does not exist (Describe mode on another computer).
$demandSiteDir = ''
try { $demandSiteDir = [System.IO.Path]::GetDirectoryName($Root.Trim().Trim([char]34).TrimEnd('\')) } catch { $demandSiteDir = '' }

$app = @{
    Code          = 'DEMAND'              # the token audience (server\auth\hubHandoff.js DEFAULT_SOURCE_CODE)
    Name          = 'Demand Forecast'
    Root          = $Root                 # the folder with package.json, server\ and client\
    # NSSM service 'Demand' running "node server/index.js" - its name and working folder were NEVER checked on the
    # server (only source: the app's database notes). When no service of that name exists, the library looks for
    # the service whose working folder is one of ServiceDirs; none found -> NOT_DEPLOYED, nothing changed
    # (README-SSO.txt tells the owner what to send). No second name is guessed.
    Service       = $Service
    ServiceDirs   = @($Root, $demandSiteDir)
    # server\config.js: PORT, default 7005. PORT is in both .env files, and A:\Demand\web.config sends every request
    # to http://127.0.0.1:7005, so the site only works when the app listens there.
    Port          = $Port
    Handoff       = '/api/sso/handoff'
    PublicUrl     = 'https://demand.swishhh.net'
    # '/' = the web client page: a static file, no sign-in, no database work (200 text/html on both builds, proved).
    HealthPath    = '/'
    # Boot: 1-3 s on the copy (almost empty database). Nothing answers before the app has opened its database and
    # fetched missing plan figures from Power BI, one brand and plan year after the other (each request up to 60 s,
    # up to 150 s when throttled; failures are swallowed, so a slow Power BI delays the start but never stops it).
    # The server's boot time is unknown, hence 10 minutes each: a success returns at the first answer, while a
    # limit that is too short rolls back a healthy start or reports a slowly starting old version as DOWN.
    HealthSeconds = 600
    ProbeSeconds  = 600
    HubDir        = $HubDir
    BackupRoot    = $BackupRoot
    Git           = $null                 # not a git checkout: no deploy script, no .git in the owner's copy
    # The PREVIOUS build answers the handoff address with 401 application/json {"error":"Not signed in"} from its
    # general API guard (it has no /api/sso mount). The status does not tell old from new; the content type does.
    OldBuildHint  = 'A JSON 401 on this address comes from the previous build of Demand Forecast (its general API guard): the new server files (server\index.js, server\routes\sso.js) are not in the folder the service runs from, or the service did not restart.'
    # Look-only checks before anything is changed (after the server-file check, before the backup and the copy).
    # Each stops the deploy (NOT_DEPLOYED) only for a state in which sign-on or the app itself would FAIL.
    PreCheck      = {
        $dmRoot = [string]$S.Root
        $dmStandalone = ([string]$S['Manifest'] -eq '')
        $dmSend = 'send DEPLOY-ALL-RESULT.txt and DEPLOY-ALL-LOG.txt to Claude'
        if ($dmStandalone) { $dmSend = 'send the text of this window to Claude' }

        # 1. The app reads its settings once, at start, from <working folder>\.env only (dotenv), and its working
        #    folder is expected to be Root. Without that file there is no safe place for the two sign-on lines.
        $dmEnv = [System.IO.Path]::Combine($dmRoot, '.env')
        if (-not [System.IO.File]::Exists($dmEnv)) {
            Stop-SwishDeploy ($dmEnv + ' does not exist, so it is not clear which settings file Demand Forecast reads (' + $dmSend + ')')
        }

        # 2. The packages the server loads at start. This deploy does not install them: the release changes no
        #    package, an app that runs today has them, and an npm install here while the app runs would replace
        #    files of the running process (native files of oracledb) and could move other packages to newer
        #    versions (the owner's copy has no lock file). Missing -> the app would not start after the restart.
        $dmMissing = @()
        foreach ($dmName in @('express', 'dotenv', 'snowflake-sdk', '@electric-sql/pglite')) {
            if (-not [System.IO.File]::Exists([System.IO.Path]::Combine($dmRoot, 'node_modules', $dmName.Replace('/', '\'), 'package.json'))) { $dmMissing += $dmName }
        }
        if ($dmMissing.Count -gt 0) {
            Stop-SwishDeploy ('packages Demand Forecast needs to start are missing in ' + [System.IO.Path]::Combine($dmRoot, 'node_modules') + ' (' + ($dmMissing -join ', ') + '), so it would not start again after the restart (' + $dmSend + ')')
        }

        # 3. Standalone only (no manifest to check the files against): the new server files must be in Root before
        #    the service restarts. With old files the restart gains nothing, and server\routes\sso.js imports the new
        #    export "record" of server\routes\auth.js (with the old auth.js the app would not start at all).
        if ($dmStandalone) {
            $dmGaps = @()
            foreach ($dmRel in @('server\routes\sso.js', 'server\auth\hubHandoff.js')) {
                if (-not [System.IO.File]::Exists([System.IO.Path]::Combine($dmRoot, $dmRel))) { $dmGaps += $dmRel }
            }
            $dmIndex = [System.IO.Path]::Combine($dmRoot, 'server\index.js')
            if (-not ([System.IO.File]::Exists($dmIndex) -and ([System.IO.File]::ReadAllText($dmIndex) -match 'app\.use\(\s*[''"]/api/sso[''"]'))) { $dmGaps += 'server\index.js' }
            $dmAuth = [System.IO.Path]::Combine($dmRoot, 'server\routes\auth.js')
            if (-not ([System.IO.File]::Exists($dmAuth) -and ([System.IO.File]::ReadAllText($dmAuth) -match 'export\s+function\s+record\s*\('))) { $dmGaps += 'server\routes\auth.js' }
            if ($dmGaps.Count -gt 0) {
                Stop-SwishDeploy ('the new server files of this release are not in ' + $dmRoot + ' (missing or old: ' + ($dmGaps -join ', ') + '): copy the release files over that folder first (DEPLOY-ALL.bat does that by itself), or ' + $dmSend)
            }
        }
    }
}

# Why this order: steps 1-3 run while the previous version keeps serving users (the settings file is read only at
# start, and the build was proved to work next to the running app). The only downtime is step 4 to step 5.
exit (Invoke-SwishDeploy -App $app -Mode $Mode -Package $Package -Manifest $Manifest -ResultFile $ResultFile `
                         -Force:$Force -Steps {
    # The two lines go into webapp\.env (read when the service runs in A:\Demand\webapp, as expected) and into
    # A:\Demand\.env when it exists (read only if the service's working folder is A:\Demand). Proved with the real
    # app: lines in the file it reads -> 401 text/plain (READY); lines only in the other file -> 500 (NO_SECRET).
    # webapp\.env has a UTF-8 BOM, CRLF and no line ending after its last (quoted) line; the library adds the
    # missing line ending first. Inert until the restart; the old build ignores both keys (proved).
    Step 'Sign-on settings' {
        $dmRoot = [string]$S.Root
        $dmSite = [System.IO.Path]::GetDirectoryName($dmRoot.TrimEnd('\'))
        $dmOptional = @()
        if (-not [string]::IsNullOrEmpty($dmSite)) { $dmOptional = @([System.IO.Path]::Combine($dmSite, '.env')) }
        Set-SwishSsoSettings -Files ([System.IO.Path]::Combine($dmRoot, '.env')) -IfExists $dmOptional | Out-Null
    }
    # Only the web client is built (React + Vite in client\); its build tools are dev packages. Nothing is
    # downloaded when they are present (this release adds no package). An install here touches only client\,
    # which the running server does not load.
    Step 'Packages of the web client' {
        Install-SwishPackages -Dir 'client' -Needs 'vite', '@vitejs/plugin-react', 'react', 'react-dom', 'recharts' -IncludeDev
    }
    # A re-run of a release that is already deployed and answering ends here: no build, no stop, no start.
    Skip-SwishIfCurrent
    # Needed because client\src\pages\Login.jsx changed (the notices for /login?sso=...). Proved: the build works
    # while the app runs from the same folder (about 5 s; while vite rewrites client\dist - well under a second - a
    # page or script request can get a 404); a FAILED build leaves client\dist untouched; index.html is rewritten by
    # every build, so it proves the new build (the hashed bundle names change with package versions). "run build"
    # in client\ - not the app's own root build script, which first runs an npm install (registry access when there
    # is no lock file).
    Step 'Build the web client' {
        Save-SwishBuild -Paths 'client\dist'
        Invoke-SwishNpm -Dir 'client' -Arguments 'run build'
        Assert-SwishBuilt -Paths 'client\dist\index.html'
    }
    # The server runs its sources (node server/index.js): the new route goes live with the restart. The stop must
    # be complete before the start - the embedded database allows ONE process at a time (a second one waits 15 s
    # and exits). Stopping takes about 1 s (the app writes a last backup for at most 4 s).
    Step 'Stop the service' { Stop-SwishService }
    # Then the engine waits for the handoff address: 401 text/plain = the new route (READY).
    Step 'Start the service' { Start-SwishService }
})
