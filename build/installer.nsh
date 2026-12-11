!include "nsDialogs.nsh"

# Page callbacks are compiled only when this macro is inserted.
# The uninstaller and portable builds include this file but never insert the
# macro; defining the functions unconditionally makes makensis warn 6010,
# and electron-builder treats warnings as errors (-WX).

!macro customPageAfterChangeDir
  Page custom MOptPageCreate MOptPageLeave

  Var MOptDesktop
  Var MOptAutostart
  Var MOptSilent
  Var MOptDesktopCtl
  Var MOptAutostartCtl
  Var MOptSilentCtl

  Function MOptPageCreate
    StrCpy $MOptDesktop "1"
    StrCpy $MOptAutostart "1"
    StrCpy $MOptSilent "1"

    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}

    ${NSD_CreateLabel} 0 0 100% 20u "安装选项"
    Pop $0

    ${NSD_CreateCheckbox} 0 24u 100% 12u "创建桌面快捷方式"
    Pop $MOptDesktopCtl
    ${NSD_Check} $MOptDesktopCtl

    ${NSD_CreateCheckbox} 0 42u 100% 12u "开机时自动启动 M"
    Pop $MOptAutostartCtl
    ${NSD_Check} $MOptAutostartCtl

    ${NSD_CreateCheckbox} 0 60u 100% 24u "静默启动（默认只驻留托盘，不弹出主窗口）"
    Pop $MOptSilentCtl
    ${NSD_Check} $MOptSilentCtl

    nsDialogs::Show
  FunctionEnd

  Function MOptPageLeave
    ${NSD_GetState} $MOptDesktopCtl $MOptDesktop
    ${NSD_GetState} $MOptAutostartCtl $MOptAutostart
    ${NSD_GetState} $MOptSilentCtl $MOptSilent
    ${If} $MOptAutostart == 0
      StrCpy $MOptSilent "0"
    ${EndIf}
  FunctionEnd
!macroend

!macro customInstall
  ${If} $MOptDesktop == 1
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
  ${EndIf}

  ReadEnvStr $0 "APPDATA"
  CreateDirectory "$0\m"
  FileOpen $9 "$0\m\install-bootstrap.ini" w
  ${If} $MOptAutostart == 1
    FileWrite $9 "launchAtLogin=1$\r$\n"
  ${Else}
    FileWrite $9 "launchAtLogin=0$\r$\n"
  ${EndIf}
  ${If} $MOptSilent == 1
    FileWrite $9 "silentStart=1$\r$\n"
  ${Else}
    FileWrite $9 "silentStart=0$\r$\n"
  ${EndIf}
  FileClose $9
!macroend

!macro customUnInstall
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "M"
!macroend
