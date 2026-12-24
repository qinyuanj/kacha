; Kacha 的安装器钩子：mygo.config.ts 的 windows.installerInclude 指向本文件。
;
; MyGo 生成的安装器只在最后一页给出「运行 Kacha」勾选框（MUI_FINISHPAGE_RUN），
; 而 /S 静默安装不显示任何页面，所以自动更新这样装完，应用不会自己起来。
; 这里补这一步：装完之后由安装器自己启动 $INSTDIR\Kacha.exe。
; 安装器此时已经写完文件，不用另起一个等安装器退出的进程去抢 exe。
;
; 只有命令行带 --relaunch 时才在静默安装后启动：应用内自动更新已迁到 MyGo 原生
; mygo.Updater + mygo.App.Relaunch()（#316），本参数保留给显式要求拉起的静默安装脚本，
; 普通 /S 静默安装（装机脚本、批量部署）不会突然弹出应用。packaging/tests 有测试锁住。

!include "FileFunc.nsh"

Var KachaRelaunch

; 记下命令行里有没有 --relaunch，下面的安装段读它。
!macro customInit
  StrCpy $KachaRelaunch "0"
  ${GetParameters} $R0
  ${GetOptions} $R0 "--relaunch" $R1
  IfErrors kachaNoRelaunch 0
    StrCpy $KachaRelaunch "1"
  kachaNoRelaunch:
!macroend

!macro customInstall
; Exec 是发射后不管：nsExec::Exec 会等应用退出，常驻的 GUI 会让安装器一直不结束。
; 交互安装由完成页的勾选框启动，这里只在静默安装里补上，避免同时开两个实例。
  StrCmp $KachaRelaunch "1" 0 kachaRelaunchDone
  IfSilent 0 kachaRelaunchDone
  Exec '"$INSTDIR\Kacha.exe"'
  kachaRelaunchDone:
!macroend
