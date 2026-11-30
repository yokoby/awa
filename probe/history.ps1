# throwaway probe helper: list the text entries in windows clipboard history (win+v)
# run: powershell -NoProfile -STA -File probe/history.ps1
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.ApplicationModel.DataTransfer.Clipboard, Windows.ApplicationModel.DataTransfer, ContentType = WindowsRuntime]

$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1

function Await($op, [Type]$type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait() | Out-Null
  $task.Result
}

$result = Await ([Windows.ApplicationModel.DataTransfer.Clipboard]::GetHistoryItemsAsync()) ([Windows.ApplicationModel.DataTransfer.ClipboardHistoryItemsResult])
"status: $($result.Status)"
foreach ($item in $result.Items) {
  if ($item.Content.Contains('Text')) {
    $text = Await ($item.Content.GetTextAsync()) ([string])
    "$($item.Timestamp.ToString('HH:mm:ss')) $text"
  }
}
