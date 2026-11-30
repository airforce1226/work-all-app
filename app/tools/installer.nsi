; work-all installer (NSIS 3, built on Linux by tools/build-win.sh with makensis).
; Per-user install without admin rights: %LOCALAPPDATA%\Programs\work-all, Start menu and desktop
; shortcuts, an entry in Settings > Apps. Settings, notes and auto-updated builds live elsewhere
; (%APPDATA%\work-all-app, %LOCALAPPDATA%\work-all-app) and survive an uninstall unless the user asks.
; Defines from the build: SRC (staged package folder), OUT (setup file), BUILD (build number), PUBLISHER
; (optional, from WA_PUBLISHER; shown in Settings > Apps and the installer's footer, default work-all).
Unicode true
SetCompressor /SOLID lzma
RequestExecutionLevel user
ManifestDPIAware true

!define NAME "work-all"
!ifndef PUBLISHER
  !define PUBLISHER "work-all"
!endif
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\work-all"

Name "${NAME}"
Caption "${NAME} 설치 (build ${BUILD})"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\work-all"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
Icon "${SRC}/resources/app/assets/work-all.ico"
UninstallIcon "${SRC}/resources/app/assets/work-all.ico"
!if "${PUBLISHER}" == "work-all"
  BrandingText "work-all"
!else
  BrandingText "work-all · ${PUBLISHER}"
!endif
ShowInstDetails show

!include "MUI2.nsh"
!define MUI_ICON "${SRC}/resources/app/assets/work-all.ico"
!define MUI_UNICON "${SRC}/resources/app/assets/work-all.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\work-all.exe"
!define MUI_FINISHPAGE_RUN_TEXT "work-all 실행"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Korean"

Section "work-all"
  SetShellVarContext current
  ; A running work-all keeps its files open (and may be watching a deployment): never kill it, ask.
  IfFileExists "$INSTDIR\work-all.exe" 0 copy
  retry:
    ClearErrors
    Rename "$INSTDIR\work-all.exe" "$INSTDIR\work-all.exe.wa-old"
    IfErrors 0 moved
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "work-all이 실행 중입니다. 프로그램을 닫은 뒤 다시 시도를 누르세요." IDRETRY retry
    Abort "work-all이 실행 중이라 설치를 멈췄습니다."
  moved:
    Delete "$INSTDIR\work-all.exe.wa-old"
    ; The previous package (old Electron files, the bundled app) is replaced as a whole.
    RMDir /r "$INSTDIR\resources"
    RMDir /r "$INSTDIR\locales"
  copy:
  SetOutPath "$INSTDIR"
  File /r "${SRC}/*.*"
  File "/oname=work-all.ico" "${SRC}/resources/app/assets/work-all.ico"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  CreateShortcut "$SMPROGRAMS\work-all.lnk" "$INSTDIR\work-all.exe" "" "$INSTDIR\work-all.ico" 0
  CreateShortcut "$DESKTOP\work-all.lnk" "$INSTDIR\work-all.exe" "" "$INSTDIR\work-all.ico" 0

  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "work-all"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${BUILD}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\work-all.ico"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ClearErrors
  Rename "$INSTDIR\work-all.exe" "$INSTDIR\work-all.exe.wa-old"
  IfErrors 0 +3
    MessageBox MB_ICONEXCLAMATION "work-all이 실행 중입니다. 프로그램을 닫은 뒤 다시 제거하세요."
    Abort
  Delete "$SMPROGRAMS\work-all.lnk"
  Delete "$DESKTOP\work-all.lnk"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINST_KEY}"
  MessageBox MB_YESNO|MB_ICONQUESTION "설정, 메모, 할 일, 배포 이력과 자동 업데이트로 받은 버전도 지울까요?$\r$\n(아니요를 누르면 다시 설치했을 때 그대로 이어서 씁니다)" IDNO done
    RMDir /r "$APPDATA\work-all-app"
    RMDir /r "$LOCALAPPDATA\work-all-app"
  done:
SectionEnd
