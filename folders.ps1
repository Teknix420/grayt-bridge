# Manage the folders the agent may work in. Run it yourself in PowerShell; every change asks you to type yes.
#   .\folders.ps1 list
#   .\folders.ps1 add "F:\Projects\MyGame" [--network] [--full-access]
#   .\folders.ps1 remove "F:\Projects\MyGame"
#   .\folders.ps1 network "F:\Projects\MyGame" on|off
#   .\folders.ps1 full-access "F:\Projects\MyGame" on|off
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
node (Join-Path $root "scripts\folders.js") @args
