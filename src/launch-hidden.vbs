Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
daemonPath = fso.BuildPath(scriptDir, "bridge-daemon.mjs")
sh.Run "node.exe """ & daemonPath & """", 0, False
