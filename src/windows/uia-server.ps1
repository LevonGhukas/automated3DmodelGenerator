# uia-server.ps1: reads and drives desktop apps on Windows through UI Automation
# (Windows' built-in accessibility API), plus keyboard, mouse and clipboard.
#
# Started once by src/windows/windows.js and kept running. Protocol: one JSON
# request per line on stdin, one JSON answer per line on stdout:
#   in:  {"id": 1, "cmd": "state", "app": {"processName": "ChatGPT", "windowTitle": ""}, "args": []}
#   out: {"id": 1, "ok": true, "result": "..."}   or   {"id": 1, "ok": false, "error": "..."}
#
# Commands (the same as the Mac helper src/mac/axhelper.swift):
#   state | pos <label> | press <label> | click <label> [right] | clickat <x> <y> [right] | hover <x> <y>
#   menuitem <title> | menu <menu> <item> | activate | key <name> [ctrl] | screenshot <png>
#   windows (list top-level windows, for `npm run inspect`)
#   setclipboardimage <png> | setclipboardtext <text> | clearclipboard | saveclipboardimage <png>
#
# Roles are reported with the Mac names (AXButton, AXTextArea, AXStaticText, ...)
# so the app workers can use the same checks on both systems.

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Native {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
'@

# Work in physical pixels, so the positions UI Automation reports are the same
# ones the mouse uses (otherwise display scaling, e.g. 150%, shifts every click).
try { [void][Native]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { [void][Native]::SetProcessDPIAware() }

$UIA = [System.Windows.Automation.AutomationElement]
$TrueCondition = [System.Windows.Automation.Condition]::TrueCondition
$ValueProperty = [System.Windows.Automation.ValuePattern]::ValueProperty
$ToggleProperty = [System.Windows.Automation.TogglePattern]::ToggleStateProperty
$NotSupported = [System.Windows.Automation.AutomationElement]::NotSupported

# Process name per process id (looked up once).
$processNames = @{}
function Get-ProcessName([int]$processId) {
    if (-not $processNames.ContainsKey($processId)) {
        $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
        $processNames[$processId] = if ($process) { $process.ProcessName } else { '' }
    }
    return $processNames[$processId]
}

function Test-AppProcess([int]$processId, $app) {
    return (-not $app.processName) -or ((Get-ProcessName $processId) -ieq $app.processName)
}

# The app's main top-level window, found by process name and/or a title pattern.
function Get-AppWindow($app) {
    $windows = $UIA::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $TrueCondition)
    foreach ($window in $windows) {
        $current = $window.Current
        if (-not (Test-AppProcess $current.ProcessId $app)) { continue }
        if ($app.windowTitle -and ($current.Name -notmatch $app.windowTitle)) { continue }
        if ($current.IsOffscreen -and -not [Native]::IsIconic([IntPtr]$current.NativeWindowHandle)) { continue }
        return $window
    }
    throw "window not found (processName '$($app.processName)', windowTitle '$($app.windowTitle)'); is the app open? Run: npm run inspect"
}

function Get-Role($controlType, [string]$localizedType) {
    switch ($controlType.ProgrammaticName) {
        'ControlType.Button'      { return 'AXButton' }
        'ControlType.Edit'        { return 'AXTextArea' }
        'ControlType.CheckBox'    { return 'AXCheckBox' }
        'ControlType.Image'       { return 'AXImage' }
        'ControlType.MenuItem'    { return 'AXMenuItem' }
        'ControlType.Hyperlink'   { return 'AXLink' }
        'ControlType.Group'       { return 'AXGroup' }
        'ControlType.Document'    { return 'AXWebArea' }
        'ControlType.ComboBox'    { return 'AXPopUpButton' }
        'ControlType.SplitButton' { return 'AXPopUpButton' }
        'ControlType.Text'        { if ($localizedType -eq 'heading') { return 'AXHeading' } else { return 'AXStaticText' } }
        default                   { return 'UIA' + $controlType.ProgrammaticName.Substring(12) }
    }
}

# All elements of the window in document order, with the properties we need
# fetched in ONE cross-process call (a cache request) instead of one call each.
function Get-Elements($window) {
    $cache = New-Object System.Windows.Automation.CacheRequest
    foreach ($property in @($UIA::NameProperty, $UIA::ControlTypeProperty, $UIA::HelpTextProperty,
                            $UIA::LocalizedControlTypeProperty, $ValueProperty, $ToggleProperty)) {
        $cache.Add($property)
    }
    $activation = $cache.Activate()
    try { $found = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $TrueCondition) }
    finally { $activation.Dispose() }

    $result = New-Object System.Collections.Generic.List[object]
    foreach ($element in $found) {
        $name = [string]$element.Cached.Name
        $help = [string]$element.Cached.HelpText
        $result.Add([pscustomobject]@{
            Element = $element
            Role    = Get-Role $element.Cached.ControlType ([string]$element.Cached.LocalizedControlType)
            Label   = if ($name.Trim()) { $name.Trim() } else { $help.Trim() }
        })
    }
    return $result
}

function Find-Element($app, [string]$label) {
    foreach ($item in (Get-Elements (Get-AppWindow $app))) {
        if ($item.Label -eq $label -and $item.Role -ne 'AXStaticText') { return $item.Element }
    }
    throw "control not found: $label"
}

function Get-TextValue($element) {
    $value = $element.GetCachedPropertyValue($ValueProperty)
    if ($value -ne $NotSupported -and $null -ne $value) { return [string]$value }
    $pattern = $null
    if ($element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
        return $pattern.DocumentRange.GetText(20000)
    }
    return $null
}

function Get-State($app) {
    $items = New-Object System.Collections.Generic.List[object]
    foreach ($item in (Get-Elements (Get-AppWindow $app))) {
        if ($item.Role -eq 'AXStaticText') {
            if ($item.Label) { $items.Add([ordered]@{ role = 'AXStaticText'; text = $item.Label }) }
            continue
        }
        if (-not $item.Label -and $item.Role -ne 'AXImage') { continue }
        $entry = [ordered]@{ role = $item.Role; label = $item.Label }
        if ($item.Role -eq 'AXTextArea') {
            $text = Get-TextValue $item.Element
            if ($null -ne $text) { $entry.value = $text }
        } elseif ($item.Role -eq 'AXCheckBox' -or $item.Role -eq 'AXButton') {
            $toggle = $item.Element.GetCachedPropertyValue($ToggleProperty)
            if ($toggle -ne $NotSupported -and $null -ne $toggle) {
                $entry.value = if ($toggle -eq [System.Windows.Automation.ToggleState]::On) { 1 } else { 0 }
            }
        }
        $items.Add($entry)
    }
    if ($items.Count -eq 0) { return '[]' }
    return (ConvertTo-Json -InputObject $items.ToArray() -Compress -Depth 3)
}

function Show-InView($element) {
    $pattern = $null
    if ($element.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$pattern)) {
        try { $pattern.ScrollIntoView(); Start-Sleep -Milliseconds 300 } catch { }
    }
}

function Get-Rect($element) {
    $rect = $element.Current.BoundingRectangle
    if ($rect.IsEmpty) { throw 'the control has no position on screen' }
    return $rect
}

# The control's position once it stops moving (the page may still be laying
# itself out right after an answer arrives).
function Get-StableRect($element) {
    $previous = Get-Rect $element
    for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Milliseconds 150
        $current = Get-Rect $element
        if ($current -eq $previous) { return $current }
        $previous = $current
    }
    return $previous
}

function Invoke-Press($element) {
    $pattern = $null
    if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke(); return }
    if ($element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { $pattern.Toggle(); return }
    if ($element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select(); return }
    if ($element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { $pattern.Expand(); return }
    throw 'this control cannot be pressed'
}

function Invoke-MouseClick([double]$x, [double]$y, [bool]$right) {
    [void][Native]::SetCursorPos([int][Math]::Round($x), [int][Math]::Round($y))
    Start-Sleep -Milliseconds 40
    if ($right) { $down = 0x0008; $up = 0x0010 } else { $down = 0x0002; $up = 0x0004 }
    [Native]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 30
    [Native]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
}

function Test-Front($app) {
    $foreground = [Native]::GetForegroundWindow()
    if ($foreground -eq [IntPtr]::Zero) { return $false }
    [uint32]$processId = 0
    [void][Native]::GetWindowThreadProcessId($foreground, [ref]$processId)
    return (Test-AppProcess ([int]$processId) $app)
}

function Invoke-Activate($app) {
    $window = Get-AppWindow $app
    $handle = [IntPtr]$window.Current.NativeWindowHandle
    if ([Native]::IsIconic($handle)) { [void][Native]::ShowWindow($handle, 9) } # 9 = restore
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        try { $window.SetFocus() } catch { }
        if (-not (Test-Front $app)) {
            # Windows only lets the foreground app hand over the foreground. Joining
            # its input thread for a moment makes our request count as its own.
            [uint32]$ignored = 0
            $foregroundThread = [Native]::GetWindowThreadProcessId([Native]::GetForegroundWindow(), [ref]$ignored)
            $ownThread = [Native]::GetCurrentThreadId()
            [void][Native]::AttachThreadInput($ownThread, $foregroundThread, $true)
            [void][Native]::BringWindowToTop($handle)
            [void][Native]::SetForegroundWindow($handle)
            [void][Native]::AttachThreadInput($ownThread, $foregroundThread, $false)
        }
        for ($wait = 0; $wait -lt 10; $wait++) {
            if (Test-Front $app) { return 'ok' }
            Start-Sleep -Milliseconds 50
        }
    }
    throw "$($app.processName) did not come to the front"
}

$KeyCodes = @{ 'a' = 0x41; 'v' = 0x56; 'return' = 0x0D; 'backspace' = 0x08; 'escape' = 0x1B }

function Invoke-Key($app, [string]$name, [bool]$ctrl) {
    if (-not $KeyCodes.ContainsKey($name)) { throw "unknown key: $name" }
    # Checked right before the key, so keystrokes never go to another app.
    if (-not (Test-Front $app)) { throw "$($app.processName) is not in front; not typing" }
    $code = [byte]$KeyCodes[$name]
    if ($ctrl) { [Native]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero) }
    [Native]::keybd_event($code, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 20
    [Native]::keybd_event($code, 0, 2, [UIntPtr]::Zero)
    if ($ctrl) { [Native]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero) }
}

# An open right-click menu is its own top-level window of the app's process.
function Invoke-MenuItem($app, [string]$title) {
    $condition = New-Object System.Windows.Automation.AndCondition(
        (New-Object System.Windows.Automation.PropertyCondition($UIA::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)),
        (New-Object System.Windows.Automation.PropertyCondition($UIA::NameProperty, $title)))
    $windows = $UIA::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $TrueCondition)
    foreach ($window in $windows) {
        if (-not (Test-AppProcess $window.Current.ProcessId $app)) { continue }
        $item = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
        if ($item) { Invoke-Press $item; return 'ok' }
    }
    throw "menu item not found: $title"
}

function Invoke-Menu($app, [string]$menuName, [string]$itemName) {
    Invoke-Press (Find-Element $app $menuName)
    Start-Sleep -Milliseconds 300
    return (Invoke-MenuItem $app $itemName)
}

function Save-Screenshot($app, [string]$path) {
    $rect = Get-Rect (Get-AppWindow $app)
    $bitmap = New-Object System.Drawing.Bitmap ([int]$rect.Width), ([int]$rect.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen([int]$rect.X, [int]$rect.Y, 0, 0, $bitmap.Size)
        $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally { $graphics.Dispose(); $bitmap.Dispose() }
    return 'ok'
}

function Get-WindowList {
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($window in $UIA::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $TrueCondition)) {
        $current = $window.Current
        $lines.Add("process '$(Get-ProcessName $current.ProcessId)'  title '$($current.Name)'")
    }
    return ($lines -join "`n")
}

# The clipboard is busy now and then (another app reading it): retry a few times.
function Invoke-WithClipboard([scriptblock]$action) {
    for ($attempt = 1; ; $attempt++) {
        try { return (& $action) }
        catch [System.Runtime.InteropServices.ExternalException] {
            if ($attempt -ge 10) { throw }
            Start-Sleep -Milliseconds 100
        }
    }
}

function Invoke-Clipboard([string]$command, $arguments) {
    $clipboard = [System.Windows.Forms.Clipboard]
    switch ($command) {
        'setclipboardimage' {
            $bytes = [System.IO.File]::ReadAllBytes($arguments[0])
            $image = [System.Drawing.Image]::FromStream((New-Object System.IO.MemoryStream (, $bytes)))
            $data = New-Object System.Windows.Forms.DataObject
            $data.SetImage($image)                                             # bitmap, for most apps
            $data.SetData('PNG', (New-Object System.IO.MemoryStream (, $bytes))) # PNG, for browsers/Electron
            Invoke-WithClipboard { $clipboard::SetDataObject($data, $true) }
        }
        'setclipboardtext' { Invoke-WithClipboard { $clipboard::SetText([string]$arguments[0]) } }
        'clearclipboard'   { Invoke-WithClipboard { $clipboard::Clear() } }
        'saveclipboardimage' {
            return (Invoke-WithClipboard {
                $data = $clipboard::GetDataObject()
                if ($data -and $data.GetDataPresent('PNG')) {
                    $stream = $data.GetData('PNG')
                    $file = [System.IO.File]::Create($arguments[0])
                    try { $stream.Position = 0; $stream.CopyTo($file) } finally { $file.Dispose() }
                    return 'saved'
                }
                if ($clipboard::ContainsImage()) {
                    $clipboard::GetImage().Save($arguments[0], [System.Drawing.Imaging.ImageFormat]::Png)
                    return 'saved'
                }
                return 'none'
            })
        }
        default { throw "unknown command: $command" }
    }
    return 'ok'
}

function Invoke-Request($request) {
    $app = $request.app
    $arguments = @($request.args)
    switch ($request.cmd) {
        'state'    { return (Get-State $app) }
        'pos'      {
            $element = Find-Element $app $arguments[0]; Show-InView $element; $rect = Get-StableRect $element
            return (ConvertTo-Json -Compress -InputObject ([ordered]@{ x = $rect.X; y = $rect.Y; w = $rect.Width; h = $rect.Height }))
        }
        'press'    { Invoke-Press (Find-Element $app $arguments[0]); return 'ok' }
        'click'    {
            $element = Find-Element $app $arguments[0]; Show-InView $element; $rect = Get-StableRect $element
            Invoke-MouseClick ($rect.X + $rect.Width / 2) ($rect.Y + $rect.Height / 2) ($arguments[1] -eq 'right'); return 'ok'
        }
        'clickat'  { Invoke-MouseClick ([double]$arguments[0]) ([double]$arguments[1]) ($arguments[2] -eq 'right'); return 'ok' }
        'hover'    { [void][Native]::SetCursorPos([int][Math]::Round([double]$arguments[0]), [int][Math]::Round([double]$arguments[1])); return 'ok' }
        'menuitem' { return (Invoke-MenuItem $app $arguments[0]) }
        'menu'     { return (Invoke-Menu $app $arguments[0] $arguments[1]) }
        'activate' { return (Invoke-Activate $app) }
        'key'      { Invoke-Key $app $arguments[0] ($arguments[1] -eq 'ctrl'); return 'ok' }
        'screenshot' { return (Save-Screenshot $app $arguments[0]) }
        'windows'  { return (Get-WindowList) }
        default    { return (Invoke-Clipboard $request.cmd $arguments) }
    }
}

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break } # Node closed the pipe: exit
    if (-not $line.Trim()) { continue }
    $id = $null
    try {
        $request = ConvertFrom-Json $line
        $id = $request.id
        $result = Invoke-Request $request
        $answer = [ordered]@{ id = $id; ok = $true; result = [string]$result }
    } catch {
        $answer = [ordered]@{ id = $id; ok = $false; error = $_.Exception.Message }
    }
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $answer))
    [Console]::Out.Flush()
}
