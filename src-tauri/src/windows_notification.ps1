$ErrorActionPreference = 'Stop'

$identity = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Software\Classes\AppUserModelId\$appId")
try {
    $identity.SetValue('DisplayName', '灵感harness')
    $identity.SetValue('IconUri', $iconPath)
} finally {
    $identity.Dispose()
}

$activation = ''
$actions = ''
if ($canvasUrl) {
    $handler = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Software\Classes\$protocol")
    try {
        $handler.SetValue('', 'URL:灵感harness 画布')
        $handler.SetValue('URL Protocol', '')
        $command = $handler.CreateSubKey('shell\open\command')
        try {
            $command.SetValue('', ('"{0}" {1} "%1"' -f $exePath, $activationFlag))
        } finally {
            $command.Dispose()
        }
    } finally {
        $handler.Dispose()
    }
    $xmlUrl = [System.Security.SecurityElement]::Escape($canvasUrl)
    $activation = " activationType=`"protocol`" launch=`"$xmlUrl`""
    $actions = @"
  <actions>
    <action content="打开画布" arguments="$xmlUrl" activationType="protocol" />
  </actions>
"@
}

$xmlTitle = [System.Security.SecurityElement]::Escape($title)
$xmlBody = [System.Security.SecurityElement]::Escape($body)
$xmlIcon = [System.Security.SecurityElement]::Escape(([uri]::new($iconPath)).AbsoluteUri)
$toastXml = @"
<toast$activation>
  <visual>
    <binding template="ToastGeneric">
      <image placement="appLogoOverride" src="$xmlIcon" />
      <text>$xmlTitle</text>
      <text hint-maxLines="2">$xmlBody</text>
    </binding>
  </visual>
$actions
</toast>
"@

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
$document = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]::new()
$document.LoadXml($toastXml)
$toast = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]::new($document)
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
$notifier.Show($toast)
