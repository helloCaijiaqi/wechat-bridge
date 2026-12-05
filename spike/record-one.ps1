# 手动登记单个媒体资产（HMAC 签名直调 chat_media_record）+ 主动触发解析
param(
  [string]$Id = 'ma_d33b42682dfd',
  [string]$Kind = 'image',
  [string]$FileRef = 'C:\memory-mcp\state\data\media\wx\img\ma_d33b42682dfd.in.jpg'
)
$secret = (Get-Content 'C:\agent-gateway\state\gateway\secrets\91432b913ede4b3e880c77373183fe50.secret' -Raw).Trim()
$bodyObj = @{
  v = 1
  callId = ('call_' + [guid]::NewGuid().ToString('N'))
  adapterId = '91432b913ede4b3e880c77373183fe50'
  tool = 'chat_media_record'
  args = @{
    sessionId = 'wx:svc-3f8d2c35305d67e4e1f494c2001a6877:private:wxid_q2r28tywkc0k22'
    media = @( @{ id = $Id; kind = $Kind; fileRef = $FileRef } )
  }
}
$body = $bodyObj | ConvertTo-Json -Depth 8 -Compress
$ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$nonce = [guid]::NewGuid().ToString('N')
$sha256 = [System.Security.Cryptography.SHA256]::Create()
$shaHex = [BitConverter]::ToString($sha256.ComputeHash([Text.Encoding]::UTF8.GetBytes($body))).Replace('-','').ToLower()
$payload = "$ts`n$nonce`n$shaHex"
$hmacObj = [System.Security.Cryptography.HMACSHA256]::new([Text.Encoding]::UTF8.GetBytes($secret))
$hmac = [BitConverter]::ToString($hmacObj.ComputeHash([Text.Encoding]::UTF8.GetBytes($payload))).Replace('-','').ToLower()
try {
  $r = Invoke-RestMethod -Uri 'http://127.0.0.1:7181/v1/tools/call' -Method Post -Body ([Text.Encoding]::UTF8.GetBytes($body)) -ContentType 'application/json' -Headers @{
    'x-adapter-id' = '91432b913ede4b3e880c77373183fe50'
    'x-timestamp' = "$ts"; 'x-nonce' = $nonce; 'x-signature' = "v1=$hmac"
  } -TimeoutSec 45
  Write-Output ($r | ConvertTo-Json -Compress -Depth 5)
} catch {
  Write-Output "fail: $($_.Exception.Message)"
  if ($_.ErrorDetails.Message) { Write-Output $_.ErrorDetails.Message }
}
