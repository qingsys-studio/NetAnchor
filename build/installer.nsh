; Upgrade deletes $INSTDIR after moving it aside. That takes runtime\db, backups and logs with it.
; Close the app first, copy those three directories to %TEMP%, then copy them back once the new files are in place.
;
; Defining customCheckAppRunning makes allowOnlyOneInstallerInstance.nsh skip its own
; getProcessInfo include and "Var pid". Those are required by _CHECK_APP_RUNNING.

!ifndef BUILD_UNINSTALLER

!include "getProcessInfo.nsh"
Var pid

!macro StashRuntimeDir NAME
  IfFileExists "$INSTDIR\runtime\${NAME}\*.*" 0 stash_skip_${NAME}
    CreateDirectory "$TEMP\NetAnchor-runtime-keep\${NAME}"
    CopyFiles /SILENT "$INSTDIR\runtime\${NAME}\*.*" "$TEMP\NetAnchor-runtime-keep\${NAME}"
  stash_skip_${NAME}:
!macroend

!macro RestoreRuntimeDir NAME
  IfFileExists "$TEMP\NetAnchor-runtime-keep\${NAME}\*.*" 0 restore_skip_${NAME}
    CreateDirectory "$INSTDIR\runtime\${NAME}"
    CopyFiles /SILENT "$TEMP\NetAnchor-runtime-keep\${NAME}\*.*" "$INSTDIR\runtime\${NAME}"
  restore_skip_${NAME}:
!macroend

!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  RMDir /r "$TEMP\NetAnchor-runtime-keep"
  CreateDirectory "$TEMP\NetAnchor-runtime-keep"
  !insertmacro StashRuntimeDir "db"
  !insertmacro StashRuntimeDir "backups"
  !insertmacro StashRuntimeDir "logs"
  ClearErrors
  FileOpen $0 "$TEMP\NetAnchor-runtime-keep\instdir.txt" w
  IfErrors stash_marker_done
  FileWrite $0 "$INSTDIR"
  FileClose $0
  stash_marker_done:
!macroend

!macro customInstall
  IfFileExists "$TEMP\NetAnchor-runtime-keep\instdir.txt" 0 cleanup_kept_runtime
    ClearErrors
    FileOpen $0 "$TEMP\NetAnchor-runtime-keep\instdir.txt" r
    IfErrors cleanup_kept_runtime
    FileRead $0 $1
    FileClose $0
    StrCmp $1 "$INSTDIR" 0 cleanup_kept_runtime
    !insertmacro RestoreRuntimeDir "db"
    !insertmacro RestoreRuntimeDir "backups"
    !insertmacro RestoreRuntimeDir "logs"
  cleanup_kept_runtime:
    RMDir /r "$TEMP\NetAnchor-runtime-keep"
!macroend

!endif
