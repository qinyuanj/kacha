/** 画板包文件夹具：导入界面单测用来验证选中的包文件被原样交给壳端口。 */
export function fakePackFile(): File {
  return new File([], "包.ugcpack", { type: "application/zip" });
}
