import type { KnipConfig } from "knip";

// 死代码检查（npm run lint:dead = knip && knip --production；verify.py 会跑）。
// production 模式只从生产入口出发，不计测试文件里的引用：只被测试调用的导出会被报告。
// src/mygo.ts 是构建期生成产物（gitignore），由 mygo-runtime 动态调用，排除出项目图以避免本地与干净 CI 分叉。
const config: KnipConfig = {
  // src/core/testing/**、src/shell/testing/** 与模型来源切片的 testing/** 是测试夹具与替身，只被 *.test.ts 引用：不属于生产项目文件。
  project: ["src/**/*.{ts,tsx}!", "!src/mygo.ts!", "!src/core/testing/**!", "!src/shell/testing/**!", "!src/slices/modelSources/testing/**!", "*.config.ts"],
  // 模型来源切片与桌面适配器本票先落地独立端口接缝，后续工单接入工作台；先把它们登记为公共入口，避免生产死代码检查把尚未接入的切片当成死文件。
  entry: ["src/slices/modelSources/index.ts", "src/shell/desktopModelSources.ts"],
  // 本文件内仍有生产调用的导出不算死代码（只是同时作为单测接缝导出）；
  // 真正要抓的是「整个生产图里都没有调用方」的符号。
  ignoreExportsUsedInFile: true,
};

export default config;
