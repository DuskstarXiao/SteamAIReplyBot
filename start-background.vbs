' Steam Community Reply Assistant - Background Silent Launcher
' Starts SteamAIReplyBot completely silently in the background without CMD window
' Automatically falls back to the signed bin\node.exe runtime if SteamAIReplyBot.exe is absent or removed by AV
Option Explicit
Dim fso, wshShell, procEnv, currentDir, exePath, dataDir, tempDir

Set fso = CreateObject("Scripting.FileSystemObject")
Set wshShell = CreateObject("WScript.Shell")

currentDir = fso.GetParentFolderName(WScript.ScriptFullName)
wshShell.CurrentDirectory = currentDir

exePath = currentDir & "\SteamAIReplyBot.exe"
If Not fso.FileExists(exePath) Then
    exePath = currentDir & "\release\SteamAIReplyBot.exe"
End If

If fso.FileExists(exePath) Then
    wshShell.Run """" & exePath & """ --background --headless", 0, False
Else
    Dim nodeExe, bootstrapJs, runtimeDir
    nodeExe = currentDir & "\bin\node.exe"
    runtimeDir = currentDir
    If Not fso.FileExists(nodeExe) Then
        nodeExe = currentDir & "\release\bin\node.exe"
        If fso.FileExists(nodeExe) Then runtimeDir = currentDir & "\release"
    End If

    bootstrapJs = runtimeDir & "\bootstrap.js"
    If Not fso.FileExists(bootstrapJs) Then
        bootstrapJs = runtimeDir & "\dist\index.js"
    End If

    If fso.FileExists(nodeExe) And fso.FileExists(bootstrapJs) Then
        dataDir = runtimeDir & "\data"
        tempDir = dataDir & "\playwright-temp"
        If Not fso.FolderExists(dataDir) Then fso.CreateFolder(dataDir)
        If Not fso.FolderExists(tempDir) Then fso.CreateFolder(tempDir)

        Set procEnv = wshShell.Environment("PROCESS")
        procEnv("NODE_PATH") = runtimeDir & "\node_modules"
        procEnv("STEAM_BOT_APP_ROOT") = runtimeDir
        procEnv("STEAM_AI_REPLYBOT_DATA_DIR") = dataDir
        procEnv("STEAM_BOT_DATA_DIR") = dataDir
        procEnv("TEMP") = tempDir
        procEnv("TMP") = tempDir
        procEnv("TMPDIR") = tempDir
        procEnv("PLAYWRIGHT_ARTIFACTS_PATH") = tempDir

        wshShell.CurrentDirectory = runtimeDir
        wshShell.Run """" & nodeExe & """ --preserve-symlinks --preserve-symlinks-main """ & bootstrapJs & """ --background --headless", 0, False
    Else
        MsgBox "Cannot find SteamAIReplyBot.exe or node runtime in " & currentDir, 16, "SteamAIReplyBot Launch Error"
    End If
End If
