"""安装器钩子：NSIS 静默安装只有在显式传入 --relaunch 时才自动拉起 Kacha。

应用内自动更新已迁到 MyGo 原生 mygo.Updater + mygo.App.Relaunch()（#316），
但 NSIS 安装器仍保留 --relaunch 钩子供批量部署/静默安装按需启动应用；
这里锁住三件事：配置链上了钩子、钩子启动的是安装目录里的应用本体、
静默拉起受 --relaunch 与 IfSilent 守卫保护（普通 /S 静默安装不会意外弹出应用）。
"""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

CONFIG = ROOT / "mygo.config.ts"
HOOK = ROOT / "installer" / "installer.nsh"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


class InstallerIncludeTest(unittest.TestCase):
    def test_config_points_at_the_hook(self) -> None:
        match = re.search(r'installerInclude:\s*"([^"]+)"', read(CONFIG))
        self.assertIsNotNone(match, "mygo.config.ts 没有配置 windows.installerInclude")
        path = ROOT / match.group(1)
        self.assertTrue(path.is_file(), f"{path} 不存在，mygo build 会因此失败")

    def test_hook_relaunches_the_installed_app(self) -> None:
        hook = read(HOOK)
        for macro in ("customInit", "customInstall"):
            self.assertIn(f"!macro {macro}", hook, f"钩子没有定义 {macro}")
        name = re.search(r'name:\s*"([^"]+)"', read(CONFIG)).group(1)
        self.assertIn(
            f'Exec \'"$INSTDIR\\{name}.exe"\'',
            hook,
            "装完要启动安装目录里的应用本体",
        )

    def test_hook_guards_silent_relaunch_behind_explicit_flag(self) -> None:
        hook = read(HOOK)
        self.assertIn('"--relaunch"', hook, "安装器钩子必须读取 --relaunch 参数")
        self.assertIn("IfSilent", hook, "安装器钩子必须仅在静默安装时执行自动拉起")


if __name__ == "__main__":
    unittest.main()
