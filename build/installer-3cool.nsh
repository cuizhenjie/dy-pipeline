; 3COOL 渠道安装器：由 electron-builder 原生 Nsis7z 直接解压，不做目录暂存与回滚。
!macro customInit
  nsExec::Exec 'taskkill /IM "${APP_EXECUTABLE_FILENAME}" /F /T'
  Pop $0
!macroend

!ifndef BUILD_UNINSTALLER
  !ifndef ONE_CLICK
    !include "LogicLib.nsh"

    !macro customInstall
      ; Ensure Chromium AppContainer sandbox (GPU and Renderer processes) can read installed
      ; files even when the installer was executed with elevated Administrator permissions.
      nsExec::Exec 'icacls "$INSTDIR" /grant "*S-1-15-2-1:(OI)(CI)(RX)" /grant "*S-1-15-2-2:(OI)(CI)(RX)" /T /C /Q'
      ; CHECK_APP_RUNNING force-kills the previous process, so will-quit never
      ; clears the session marker. Same-version overwrite would otherwise look
      ; like an unclean-exit. Delete is a no-op when the file is absent.
      Delete "$APPDATA\3cool-desktop\desktop-service\session.json"
    !macroend
  !endif
!endif
