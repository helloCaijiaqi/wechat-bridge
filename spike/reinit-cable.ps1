$log = 'C:\wechat-bridge\spike\reinit-result.txt'
try {
  $out = Disable-PnpDevice -InstanceId 'ROOT\MEDIA\0000' -Confirm:$false -ErrorAction Stop 2>&1
  Add-Content -Path $log -Value "disable ok: $out"
  Start-Sleep 3
  $out2 = Enable-PnpDevice -InstanceId 'ROOT\MEDIA\0000' -Confirm:$false -ErrorAction Stop 2>&1
  Add-Content -Path $log -Value "enable ok: $out2"
  Start-Sleep 5
  $st = (Get-PnpDevice -InstanceId 'ROOT\MEDIA\0000').Status
  Add-Content -Path $log -Value "status: $st"
} catch {
  Add-Content -Path $log -Value "ERROR: $($_.Exception.Message)"
}
