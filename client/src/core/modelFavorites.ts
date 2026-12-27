// 模型收藏是本机用户偏好：只保存完整来源模型标识，不写入画板、画板包或任何来源密钥状态。
// 暂时不可用的来源模型仍保留原标识，由选择器按当前 availableSourceModels 隐藏。
import { canonicalSourceModel } from "./modelSources";

/** 读取/写回前的容错规范化：非数组回退空收藏，逐项丢弃无法解析的标识并去重。 */
export function normalizeFavoriteModels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = item.trim();
    if (!text) continue;
    let id: string;
    try {
      id = canonicalSourceModel(text);
    } catch {
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 切换一个来源模型的收藏状态；不修改入参，新增项排在末尾。 */
export function toggleFavoriteModel(favorites: readonly string[], modelId: string): string[] {
  const current = normalizeFavoriteModels(favorites);
  const id = canonicalSourceModel(modelId);
  return current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
}
