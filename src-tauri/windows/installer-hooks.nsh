Var ExistingInstallBeforeCopy

Var HarnessInstallCompleted
Var HarnessRetiredNode
Var HarnessMainPath
Var HarnessInstallLock
Var HarnessUpdateWindow

Caption "灵感harness"

; Tauri parses /P and /UPDATE immediately before invoking the language
; selector in .onInit. Do not show a selector on a restart, even on machines
; that have never saved an installer language. Older clients pass /S /R;
; run the same passive page for them so they also have a real progress bar.
!ifmacrodef MUI_LANGDLL_DISPLAY
  !system 'node "${__FILEDIR__}\build-update-progress.mjs" "${NSISDIR}"' = 0
  !addplugindir ".\harness-plugins"
  !macroundef MUI_LANGDLL_DISPLAY
  !macro MUI_LANGDLL_DISPLAY
    ${If} $UpdateMode = 1
      ${GetOptions} $CMDLINE "/R" $R0
      ${IfNot} ${Errors}
        ${If} ${Silent}
        ${OrIf} $PassiveMode = 1
          StrCpy $HarnessUpdateWindow 1
          StrCpy $PassiveMode 1
          SetSilent normal
        ${EndIf}
      ${EndIf}
    ${EndIf}
    !insertmacro MUI_LANGDLL_VARIABLES
    !ifdef MUI_LANGDLL_REGISTRY_VARIABLES
      ReadRegStr $R0 "${MUI_LANGDLL_REGISTRY_ROOT}" "${MUI_LANGDLL_REGISTRY_KEY}" "${MUI_LANGDLL_REGISTRY_VALUENAME}"
    !else
      StrCpy $R0 ""
    !endif
    ${If} $R0 != ""
      StrCpy $LANGUAGE $R0
    ${ElseIf} $HarnessUpdateWindow != 1
    ${AndIfNot} ${Silent}
      LangDLL::LangDialog "Installer Language" "Please select a language." AC ${MUI_LANGDLL_LANGUAGES_CP} ""
      Pop $LANGUAGE
      ${If} $LANGUAGE == "cancel"
        Abort
      ${EndIf}
    ${EndIf}
    ClearErrors
  !macroend

  !define MUI_CUSTOMFUNCTION_GUIINIT HarnessUpdateGuiInit
  Function HarnessUpdateGuiInit
    ${If} $HarnessUpdateWindow = 1
      HarnessProgress::Show /NOUNLOAD
    ${EndIf}
  FunctionEnd

  ; GUIInit runs before Tauri's welcome, maintenance and directory pages.
  ; Confirm the popup on the GUI thread when the real progress bar exists.
  ; This must not depend on a language prompt or a flag set by a previous page.
  ; Tauri declares PassiveMode and UpdateMode AFTER including these hooks.
  !macroundef MUI_PAGE_INSTFILES
  !macro MUI_PAGE_INSTFILES
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW HarnessInstallFilesShown
    !insertmacro MUI_PAGE_INIT
    !insertmacro MUI_PAGEDECLARATION_INSTFILES
    Function HarnessInstallFilesShown
      ${If} $HarnessUpdateWindow != 1
      ${AndIf} $PassiveMode = 1
      ${AndIf} $UpdateMode = 1
        Push $R0
        ${GetParameters} $R0
        ${GetOptions} $R0 "/R" $R0
        ${IfNot} ${Errors}
          StrCpy $HarnessUpdateWindow 1
        ${EndIf}
        Pop $R0
        ClearErrors
      ${EndIf}
      ${If} $HarnessUpdateWindow = 1
        HarnessProgress::PageReady /NOUNLOAD
      ${EndIf}
    FunctionEnd
  !macroend
!endif

!define HARNESS_LINK_NAME "灵感harness"
!define HARNESS_LINK_TARGET "$INSTDIR\inspiration-drawer.exe"

!macro SetHarnessShortcutIcon shortcut
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
  ${If} $0 P<> 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
    ${If} $1 P<> 0
      ${IPersistFile::Load} $1 '("${shortcut}", ${STGM_READWRITE}) i.r2'
      ${If} $2 >= 0
        ${IShellLink::SetIconLocation} $0 '("$INSTDIR\harness-app.ico",0)'
        ${IPersistFile::Save} $1 '("${shortcut}",1)'
      ${EndIf}
      ${IUnknown::Release} $1 ""
    ${EndIf}
    ${IUnknown::Release} $0 ""
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x0005, w "${shortcut}", p 0)'
!macroend

!macro RebrandHarnessShortcut old new
  !insertmacro IsShortcutTarget "${old}" "${HARNESS_LINK_TARGET}"
  Pop $0
  ${If} $0 = 1
    ${IfNot} ${FileExists} "${new}"
      Rename "${old}" "${new}"
    ${Else}
      !insertmacro IsShortcutTarget "${new}" "${HARNESS_LINK_TARGET}"
      Pop $0
      ${If} $0 = 1
        Delete "${old}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  !insertmacro IsShortcutTarget "${new}" "${HARNESS_LINK_TARGET}"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetHarnessShortcutIcon "${new}"
  ${EndIf}
!macroend

!macro DeleteHarnessShortcut shortcut
  !insertmacro IsShortcutTarget "${shortcut}" "${HARNESS_LINK_TARGET}"
  Pop $0
  ${If} $0 = 1
    !insertmacro UnpinShortcut "${shortcut}"
    Delete "${shortcut}"
  ${EndIf}
!macroend

; Interactive installers create the optional desktop shortcut on the Finish page.
Function .onGUIEnd
  ${If} $HarnessInstallCompleted = 1
    !insertmacro RebrandHarnessShortcut "$DESKTOP\Inspiration Drawer.lnk" "$DESKTOP\${HARNESS_LINK_NAME}.lnk"
  ${EndIf}
FunctionEnd

; Tauri loads utils.nsh before this file. Its default check kills processes by
; executable name during /P and /S upgrades, including other installations.
; Use the destination path for both of Tauri's install and uninstall checks.
!ifmacrodef CheckIfAppIsRunning
  !macroundef CheckIfAppIsRunning
!endif
!macro CheckIfAppIsRunning executableName productName
  StrCpy $6 24
  ${Do}
    ; OPEN_EXISTING + GENERIC_WRITE probes a mapped executable without
    ; changing its contents. A new installation has no executable to wait for.
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\${executableName}", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p.r7 ?e'
    Pop $8
    ${If} $7 P<> -1
      System::Call 'kernel32::CloseHandle(p r7)'
      ${ExitDo}
    ${EndIf}
    ${If} $8 = 2
    ${OrIf} $8 = 3
      ${ExitDo}
    ${EndIf}
    IntOp $6 $6 - 1
    ${If} $6 = 0
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "请保存工作并退出此目录的灵感harness，再重试。$\r$\n$INSTDIR\${executableName}" /SD IDCANCEL IDRETRY +2
      Abort "目标程序仍在运行或没有写入权限。"
      StrCpy $6 24
    ${EndIf}
    Sleep 250
  ${Loop}
  ClearErrors
!macroend

; The main EXE is extracted before the tools. A shortcut click during this
; interval must not start a worker or clean up the installer's temp files.
; Only the exclusive handle matters, never the presence of the lock file.
Function BeginHarnessInstall
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
  IntOp $0 $0 & 0x400
  IntCmp $0 0 +2
  Abort "安装目录不可用。"
  ; OPEN_ALWAYS, FILE_FLAG_OPEN_REPARSE_POINT | FILE_ATTRIBUTE_HIDDEN.
  System::Call 'kernel32::CreateFileW(w "$INSTDIR\.inspiration-drawer-install.lock", i 0x80000000, i 0, p 0, i 4, i 0x00200002, p 0) p.r0'
  ${If} $0 P= -1
    Abort "无法锁定安装目录，请等待其他更新结束后重试。"
  ${EndIf}
  StrCpy $HarnessInstallLock $0
  ClearErrors
FunctionEnd

Function EndHarnessInstall
  ${If} $HarnessInstallLock != ""
    System::Call 'kernel32::CloseHandle(p $HarnessInstallLock)'
    StrCpy $HarnessInstallLock ""
  ${EndIf}
FunctionEnd

; Recheck the installed executable while waiting on the worker, in case the
; application restarts during the update.
Function PrepareHarnessRuntime
  StrCpy $HarnessRetiredNode ""
  check_path:
    ; Even a new installation must not write through an empty junction.
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
    IntOp $0 $0 & 0x400
    IntCmp $0 0 +2
    Goto blocked
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\h") i.r0 ?e'
    Pop $1
    ${If} $0 = -1
    ${AndIf} $1 = 2
      Goto ready
    ${EndIf}
    IntOp $0 $0 & 0x400
    IntCmp $0 0 +2
    Goto blocked
    IfFileExists "$INSTDIR\h\node.exe" 0 ready
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\h\node.exe") i.r0'
    IntOp $0 $0 & 0x411
    IntCmp $0 0 +2
    Goto blocked

    ; An older uninstaller can leave just the locked executable behind. In
    ; that case require the registered installation directory as evidence.
    IfFileExists "$HarnessMainPath" 0 registered
    IfFileExists "$INSTDIR\h\worker.mjs" claimed
  registered:
    StrCmp $4 "" unrecognized
    GetFullPathName $4 "$4"
    StrCmp $4 "$INSTDIR" claimed
  unrecognized:
    MessageBox MB_OK|MB_ICONEXCLAMATION "无法确认该目录中的 h\node.exe 属于灵感harness。请检查安装位置或选择空目录。" /SD IDOK
    Abort "无法确认旧运行组件的归属。"
  claimed:
    StrCpy $2 24
  wait_for_exit:
    IfFileExists "$HarnessMainPath" 0 check_node
    System::Call 'kernel32::CreateFileW(w "$HarnessMainPath", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p.r0'
    ${If} $0 P= -1
      Goto wait
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r0)'
  check_node:
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\h\node.exe", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p.r0 ?e'
    Pop $1
    ${If} $0 P<> -1
      System::Call 'kernel32::CloseHandle(p r0)'
      ; A writable file can still be started again during the long media
      ; extraction. Retire it now, with the same rollback as a mapped Node.
      Goto retire
    ${EndIf}
    ; Wait briefly for a normal worker shutdown. On a persistent sharing
    ; violation, move ONLY this installation's executable on the same volume.
    ; Windows keeps the old process mapped to the original file.
    IntCmp $1 32 +2
    Goto wait
    IntCmp $2 20 retire retire wait
  retire:
    ClearErrors
    GetTempFileName $3 "$INSTDIR\h"
    IfErrors blocked
    Delete "$3"
    IfErrors blocked
    ClearErrors
    Rename "$INSTDIR\h\node.exe" "$3"
    IfErrors wait
    StrCpy $HarnessRetiredNode "$3"
    Goto ready
  wait:
    IntOp $2 $2 - 1
    IntCmp $2 0 blocked blocked
    Sleep 250
    Goto wait_for_exit
  blocked:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "请完全退出灵感harness，并检查安装目录的写入权限后重试。$\r$\n$INSTDIR\h\node.exe" /SD IDCANCEL IDRETRY check_path
    Abort "无法更新灵感harness运行组件。"
  ready:
    ClearErrors
FunctionEnd

Function RestoreHarnessRuntime
  ; Restore the original if extraction never reached Node or only created
  ; an empty file. Do not overwrite a nonempty replacement.
  StrCmp $HarnessRetiredNode "" done
  IfFileExists "$INSTDIR\h\node.exe" 0 missing
  ClearErrors
  FileOpen $0 "$INSTDIR\h\node.exe" r
  IfErrors done
  FileSeek $0 0 END $1
  FileClose $0
  IfErrors done
  StrCmp $1 "0" 0 done
  System::Call 'kernel32::MoveFileExW(w "$HarnessRetiredNode", w "$INSTDIR\h\node.exe", i 1) i.r0'
  StrCmp $0 0 done restored
  missing:
    ClearErrors
    Rename "$HarnessRetiredNode" "$INSTDIR\h\node.exe"
    IfErrors done
  restored:
    StrCpy $HarnessRetiredNode ""
  done:
FunctionEnd

Function .onInstFailed
  Call RestoreHarnessRuntime
  Call EndHarnessInstall
FunctionEnd

!macro RequireHarnessFile name
  ClearErrors
  FileOpen $0 "$INSTDIR\h\${name}" r
  IfErrors incomplete
  FileSeek $0 0 END $1
  FileClose $0
  IfErrors incomplete
  IntCmp $1 0 incomplete incomplete
!macroend

Function FinishHarnessRuntime
  !insertmacro RequireHarnessFile "node.exe"
  !insertmacro RequireHarnessFile "worker.mjs"
  !insertmacro RequireHarnessFile "turn-worker.mjs"
  StrCmp $HarnessRetiredNode "" done
  ; The worker can still have its executable mapped briefly while exiting.
  ; Give Windows time to release it before deferring deletion until reboot.
  StrCpy $2 10
  retry_delete:
    ClearErrors
    Delete "$HarnessRetiredNode"
    IfErrors 0 retired
    Sleep 100
    IntOp $2 $2 - 1
    IntCmp $2 0 defer_delete defer_delete retry_delete
  defer_delete:
  Delete /REBOOTOK "$HarnessRetiredNode"
  retired:
  StrCpy $HarnessRetiredNode ""
  ClearErrors
  Goto done
  incomplete:
    Call RestoreHarnessRuntime
    MessageBox MB_OK|MB_ICONEXCLAMATION "灵感harness运行组件未完整安装，请退出程序后重新安装。" /SD IDOK
    Abort "运行组件缺失或为空。"
  done:
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  ; The Tauri template extracts the bundled files directly between the two
  ; hooks. Never offer Ignore for a failed extraction of a required component.
  AllowSkipFiles off
  ; The template's own check is after PREINSTALL. Wait before touching Node.
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Call BeginHarnessInstall
  ; Tauri includes this file before defining MAINBINARYNAME and MANUPRODUCTKEY.
  ; Resolve them at macro expansion time, not in the helper declarations.
  StrCpy $HarnessMainPath "$INSTDIR\${MAINBINARYNAME}.exe"
  ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
  StrCpy $ExistingInstallBeforeCopy 0
  IfFileExists "$HarnessMainPath" 0 +2
    StrCpy $ExistingInstallBeforeCopy 1
  Call PrepareHarnessRuntime
!macroend

Function CompleteHarnessInstall
  ${If} $ExistingInstallBeforeCopy = 1
    ${If} ${FileExists} "$INSTDIR\cloudflared.exe"
      Delete /REBOOTOK "$INSTDIR\cloudflared.exe"
    ${EndIf}
    FileOpen $0 "$INSTDIR\.inspiration-drawer-post-install" w
    FileWrite $0 "1"
    FileClose $0
  ${EndIf}
  ; Release before Tauri's .onInstSuccess handles /R.
  Call EndHarnessInstall
  !ifdef MUI_CUSTOMFUNCTION_GUIINIT
    ${If} $HarnessUpdateWindow = 1
      HarnessProgress::Complete /NOUNLOAD
    ${EndIf}
  !endif
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  AllowSkipFiles on
  Call FinishHarnessRuntime
  ; The stable uninstall key also identifies the existing installation on updates.
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "灵感harness"
  StrCpy $HarnessInstallCompleted 1
  !insertmacro RebrandHarnessShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$DESKTOP\${HARNESS_LINK_NAME}.lnk"
  !insertmacro RebrandHarnessShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$SMPROGRAMS\$AppStartMenuFolder\${HARNESS_LINK_NAME}.lnk"
  !insertmacro RebrandHarnessShortcut "$SMPROGRAMS\Inspiration Drawer\${PRODUCTNAME}.lnk" "$SMPROGRAMS\Inspiration Drawer\${HARNESS_LINK_NAME}.lnk"
  Call CompleteHarnessInstall
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  ${If} $UpdateMode <> 1
    Delete "$INSTDIR\.inspiration-drawer-install.lock"
    !insertmacro MUI_STARTMENU_GETFOLDER Application $AppStartMenuFolder
    !insertmacro DeleteHarnessShortcut "$DESKTOP\${HARNESS_LINK_NAME}.lnk"
    !insertmacro DeleteHarnessShortcut "$SMPROGRAMS\$AppStartMenuFolder\${HARNESS_LINK_NAME}.lnk"
    !insertmacro DeleteHarnessShortcut "$SMPROGRAMS\Inspiration Drawer\${HARNESS_LINK_NAME}.lnk"
  ${EndIf}
  Delete "$APPDATA\com.inspirationdrawer.app\browser-extension.json"
  RMDir /r "$APPDATA\com.inspirationdrawer.app\browser-extension"
!macroend
