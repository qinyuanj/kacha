// 模型来源垂直切片的唯一公开入口与外部端口接缝：四个职责正交的必选窄端口 + 时钟与脱敏连接日志。
// 这里只声明跨端能力契约，不依赖桌面壳适配器或任何界面模块；密钥明文没有任何读取入口。

export interface ModelSourceCredentialFact {
  readonly configured: boolean;
  /** 不透明修订标识；未配置时为空串。 */
  readonly revision: string;
}

export type ModelSourceCredentialChange =
  | { readonly prefix: string; readonly action: "replace"; readonly key: string }
  | { readonly prefix: string; readonly action: "delete" };

export interface SettingsCommitRequest {
  readonly writeSettings: boolean;
  readonly settingsText: string;
  readonly changes: readonly ModelSourceCredentialChange[];
  /** 提交后需要回报凭据事实的来源前缀集合。 */
  readonly prefixes: readonly string[];
}

export interface SettingsCommitResult {
  readonly settingsWritten: boolean;
  readonly configured: Readonly<Record<string, boolean>>;
  readonly revisions: Readonly<Record<string, string>>;
}

/** 设置与按来源凭据事务端口：只有配置态与不透明修订可读，不提供任何明文密钥读取方法。 */
export interface ModelSourcesVaultPort {
  /** settings.json 原文：缺失返回 null，存在但零字节返回 ""；读取失败必须拒绝而不是伪造空内容。 */
  readSettings(): Promise<string | null>;
  defaultTeamGatewayBaseUrl(): Promise<string>;
  /** 批量查询凭据事实：只有是否已配置与不透明修订标识。 */
  credentialFacts(prefixes: readonly string[]): Promise<Readonly<Record<string, ModelSourceCredentialFact>>>;
  /** 唯一的设置与凭据联合提交入口：可只写设置、只改凭据或二者一起；失败时必须全量回滚。 */
  commit(request: SettingsCommitRequest): Promise<SettingsCommitResult>;
}

export interface ModelSourcesCachePort {
  readModelsCache(): Promise<string | null>;
  writeModelsCache(text: string): Promise<void>;
}

export interface FavoritesSnapshot {
  readonly favorites: readonly string[];
  readonly readFailed: boolean;
}

/** 收藏提交的两种语义必须分开：初读失败恢复时的增量切换合并，以及正常态/写盘失败恢复后的完整列表写回。 */
export type FavoritesChange =
  | { readonly kind: "toggle-merge"; readonly modelIds: readonly string[] }
  | { readonly kind: "write-list"; readonly favorites: readonly string[] };

export type FavoritesCommitResult =
  | { readonly ok: true; readonly favorites: readonly string[] }
  | { readonly ok: false; readonly reason: "read" | "write"; readonly favorites: readonly string[]; readonly message: string };

/** 模型收藏端口：读取带显式初读失败状态，提交区分合并切换与完整列表写回。 */
export interface ModelSourcesFavoritesPort {
  readFavorites(): Promise<FavoritesSnapshot>;
  commitFavorites(change: FavoritesChange): Promise<FavoritesCommitResult>;
}

/**
 * 探测输入的两种形态互斥：
 * - stored-credential 只带来源前缀，由适配器按已提交设置解析同址来源并用本机已存凭据探测；
 * - draft-key 必须同时带草稿地址与非空一次性草稿密钥，密钥只随本次请求存在、绝不落盘。
 * 类型上不存在“用已存凭据探测新地址”的输入形态。
 */
export type DiscoveryProbeInput =
  | { readonly kind: "stored-credential"; readonly prefix: string }
  | { readonly kind: "draft-key"; readonly prefix: string; readonly baseUrl: string; readonly draftApiKey: string };

export type DiscoveryProbeResult =
  | { readonly ok: true; readonly ids: readonly string[]; readonly fetchedAt: string }
  | { readonly ok: false; readonly category: string; readonly statusCode: number | null; readonly message: string };

export interface ModelSourcesDiscoveryPort {
  /** 返回结构化结果，失败消息里的来源地址必须已脱敏。 */
  probeModels(input: DiscoveryProbeInput): Promise<DiscoveryProbeResult>;
}

/** 切片唯一对外聚合端口：四个子端口全部必选，不保留任何历史可选密钥方法。 */
export interface ModelSourcesPort {
  readonly vault: ModelSourcesVaultPort;
  readonly cacheStore: ModelSourcesCachePort;
  readonly favoritesStore: ModelSourcesFavoritesPort;
  readonly discoveryProbe: ModelSourcesDiscoveryPort;
  readonly now: () => Date;
  readonly logConnection: (fields: Record<string, unknown>) => void;
}

export * from "./controller";
