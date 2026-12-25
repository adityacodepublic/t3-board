Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
supervisorPath = fso.BuildPath(scriptDir, "supervisor.mjs")
sh.Run "node.exe """ & supervisorPath & """", 0, False
