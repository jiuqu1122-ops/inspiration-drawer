Var ExistingInstallBeforeCopy

Var HarnessInstallCompleted

Caption "灵感harness"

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

!macro NSIS_HOOK_PREINSTALL
  StrCpy $ExistingInstallBeforeCopy 0
  IfFileExists "$INSTDIR\${MAINBINARYNAME}.exe" 0 +2
    StrCpy $ExistingInstallBeforeCopy 1
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; The stable uninstall key also identifies the existing installation on updates.
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "灵感harness"
  StrCpy $HarnessInstallCompleted 1
  !insertmacro RebrandHarnessShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$DESKTOP\${HARNESS_LINK_NAME}.lnk"
  !insertmacro RebrandHarnessShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$SMPROGRAMS\$AppStartMenuFolder\${HARNESS_LINK_NAME}.lnk"
  !insertmacro RebrandHarnessShortcut "$SMPROGRAMS\Inspiration Drawer\${PRODUCTNAME}.lnk" "$SMPROGRAMS\Inspiration Drawer\${HARNESS_LINK_NAME}.lnk"
  ${If} $ExistingInstallBeforeCopy = 1
    ${If} ${FileExists} "$INSTDIR\cloudflared.exe"
      Delete /REBOOTOK "$INSTDIR\cloudflared.exe"
    ${EndIf}
    FileOpen $0 "$INSTDIR\.inspiration-drawer-post-install" w
    FileWrite $0 "1"
    FileClose $0
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro MUI_STARTMENU_GETFOLDER Application $AppStartMenuFolder
    !insertmacro DeleteHarnessShortcut "$DESKTOP\${HARNESS_LINK_NAME}.lnk"
    !insertmacro DeleteHarnessShortcut "$SMPROGRAMS\$AppStartMenuFolder\${HARNESS_LINK_NAME}.lnk"
    !insertmacro DeleteHarnessShortcut "$SMPROGRAMS\Inspiration Drawer\${HARNESS_LINK_NAME}.lnk"
  ${EndIf}
  Delete "$APPDATA\com.inspirationdrawer.app\browser-extension.json"
  RMDir /r "$APPDATA\com.inspirationdrawer.app\browser-extension"
!macroend
