!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\folven-canvas" "" "URL:Folven Canvas Protocol"
  WriteRegStr HKCU "Software\Classes\folven-canvas" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\folven-canvas\DefaultIcon" "" "$INSTDIR\${MAINBINARYNAME}.exe,0"
  WriteRegStr HKCU "Software\Classes\folven-canvas\shell\open\command" "" '$"$INSTDIR\${MAINBINARYNAME}.exe$" $"%1$"'
  WriteRegStr HKCU "Software\Classes\inkos" "" "URL:Folven Canvas Legacy Protocol"
  WriteRegStr HKCU "Software\Classes\inkos" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\inkos\DefaultIcon" "" "$INSTDIR\${MAINBINARYNAME}.exe,0"
  WriteRegStr HKCU "Software\Classes\inkos\shell\open\command" "" '$"$INSTDIR\${MAINBINARYNAME}.exe$" $"%1$"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\folven-canvas"
  DeleteRegKey HKCU "Software\Classes\inkos"
!macroend
