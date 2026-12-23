$ErrorActionPreference = 'Stop'
$since = Get-Date
$names = '^(node|cmd|conhost|powershell|pwsh|esbuild)\.exe$'
$starts = @{}
$failed = @{}
$parents = @{}
Register-CimIndicationEvent -ClassName Win32_ProcessStartTrace -SourceIdentifier StartProcessCount
Register-CimIndicationEvent -ClassName Win32_ProcessStopTrace -SourceIdentifier StopProcessCount

function Measure-Processes {
    $all = @(Get-CimInstance Win32_Process -Property Name,ProcessId,ParentProcessId,HandleCount,PrivatePageCount)
    $tracked = @($all | Where-Object Name -Match $names)
    $mem = Get-CimInstance Win32_PerfRawData_PerfOS_Memory -Property CommittedBytes,CommitLimit,AvailableMBytes
    foreach ($event in @(Get-Event)) {
        $item = $event.SourceEventArgs.NewEvent
        $name = $item.ProcessName
        if ($name -match $names) {
            if ($event.SourceIdentifier -eq 'StartProcessCount') {
                $starts[$name]++
                $parents["$name/$($item.ParentProcessID)"]++
            } elseif ($item.ExitStatus -eq 3221225794) {
                $failed[$name]++
                if ($failed[$name] -eq 1) {
                    Write-Host "FirstDLLFailure $name pid=$($item.ProcessID) parent=$($item.ParentProcessID) observedStarts=$($starts[$name])"
                }
            }
        }
        Remove-Event -EventIdentifier $event.EventIdentifier -ErrorAction SilentlyContinue
    }
    $summary = [ordered]@{
        seconds = [int]((Get-Date) - $since).TotalSeconds
        total = $all.Count
        handles = ($all | Measure-Object HandleCount -Sum).Sum
        tracked = $tracked.Count
        trackedHandles = ($tracked | Measure-Object HandleCount -Sum).Sum
        privateMB = [int](($tracked | Measure-Object PrivatePageCount -Sum).Sum / 1MB)
        availableMB = $mem.AvailableMBytes
        commitMB = [int]($mem.CommittedBytes / 1MB)
        limitMB = [int]($mem.CommitLimit / 1MB)
        live = @($tracked | Group-Object Name,ParentProcessId | ForEach-Object { "$($_.Name) x$($_.Count)" })
        nodes = @($tracked | Where-Object Name -EQ 'node.exe' | ForEach-Object { "$($_.ProcessId)/$($_.ParentProcessId)" })
        starts = $starts
        dllFailures = $failed
    }
    Write-Host "ProcessSample $($summary | ConvertTo-Json -Compress)"
}

Measure-Processes
pnpm build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$tests = Start-Process -FilePath node -ArgumentList 'scripts/test-runner.js','--maxWorkers=1' -NoNewWindow -PassThru
while (!$tests.WaitForExit(5000)) { Measure-Processes }
Start-Sleep -Seconds 2
Measure-Processes
$parents.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 15 | Format-Table
Get-WinEvent -FilterHashtable @{LogName='System'; StartTime=$since; Id=243,244,2004} -ErrorAction SilentlyContinue |
    Select-Object TimeCreated, ProviderName, Id | Format-Table
exit $tests.ExitCode
