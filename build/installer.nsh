; NSIS 自定义脚本（electron-builder include）
; 安装时注册 electronlab:// 协议：用户首次启动应用之前，浏览器即可唤起客户端
!macro customInstall
  WriteRegStr HKCU "Software\Classes\electronlab" "" "URL:ElectronLab Protocol"
  WriteRegStr HKCU "Software\Classes\electronlab" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\electronlab\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\electronlab\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

; 卸载时清理协议注册（自动更新触发的卸载不清理，避免更新期间协议失效）
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\electronlab"
  ${endIf}
!macroend
