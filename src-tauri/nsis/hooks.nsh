!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\inkos" "" "URL:InkOS Protocol"
  WriteRegStr HKCU "Software\Classes\inkos" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\inkos\DefaultIcon" "" "$INSTDIR\InkOS.exe,0"
  WriteRegStr HKCU "Software\Classes\inkos\shell\open\command" "" '$"$INSTDIR\InkOS.exe$" $"%1$"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\inkos"
!macroend
