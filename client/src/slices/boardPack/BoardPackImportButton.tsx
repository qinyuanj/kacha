// 空工作区的画板包导入入口：直接读取切片。
import { useBoardPack } from "./context";

export function BoardPackImportButton() {
  const pack = useBoardPack();
  return <button onClick={() => void pack.importPack()} disabled={!pack.userRoot}>导入画板包…</button>;
}
