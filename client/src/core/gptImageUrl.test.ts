import { describe, expect, it } from "vitest";
import { BUILTIN_TABLE, findModel } from "./capabilities";
import { generate, GatewayError, type FetchLike, type GenerationInput } from "./gateway";

const SUNBURST = "gpt-image-2.6-sunburst";
const MOSS = "moss-image-base-1.0";

function gptInput(): GenerationInput {
  return { model: findModel(BUILTIN_TABLE, SUNBURST)!, text: "猫", nativeNegativePrompt: null, size: { width: 1024, height: 1024 }, references: [] };
}

function mossInput(): GenerationInput {
  return { model: findModel(BUILTIN_TABLE, MOSS)!, text: "猫", nativeNegativePrompt: null, size: { width: 1024, height: 1024 }, references: [] };
}

function urlFetch(url: unknown): FetchLike {
  return async () => ({
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify({ data: [{ url }] }),
    arrayBuffer: async () => new ArrayBuffer(0),
  });
}

async function gptUrl(value: unknown) {
  const config = { baseUrl: "https://api.example.test", apiKey: "k", fetch: urlFetch(value) };
  return generate(config, gptInput());
}

describe("GPT Image 2.6 响应 URL 安全归一", () => {
  it.each([
    ["规范地址逐字保留", "https://cdn.example.test/a/b.png?sig=AbC%2Fdef&Expires=123", "https://cdn.example.test/a/b.png?sig=AbC%2Fdef&Expires=123"],
    ["主机大小写归一", "https://CDN.EXAMPLE.TEST/a.png?sig=X", "https://cdn.example.test/a.png?sig=X"],
    ["显式 HTTPS 默认端口归一并保留签名编码原样", "https://cdn.example.test:443/a/b.png?sig=AbC%2f&Expires=123", "https://cdn.example.test/a/b.png?sig=AbC%2f&Expires=123"],
    ["主机大小写 + 显式默认端口", "https://CDN.Example.TEST:443/a.png?sig=X", "https://cdn.example.test/a.png?sig=X"],
    ["HTTP 显式默认端口", "http://CDN.EXAMPLE.TEST:80/a.png?q=a+b", "http://cdn.example.test/a.png?q=a+b"],
    ["协议大小写与主机/默认端口同时归一", "HTTPS://CDN.Example.TEST:443/a%20b.png?X-Sig=AbC%2f&Expires=123", "https://cdn.example.test/a%20b.png?X-Sig=AbC%2f&Expires=123"],
    ["非默认端口保留", "https://cdn.example.test:8443/a.png?sig=AbC", "https://cdn.example.test:8443/a.png?sig=AbC"],
    ["空路径安全补成 /", "https://EXAMPLE.test", "https://example.test/"],
    ["带查询但空路径安全补成 /", "https://EXAMPLE.test?x=1&sig=AbC", "https://example.test/?x=1&sig=AbC"],
  ])("%s", async (_name, url, expected) => {
    const result = await gptUrl(url);
    expect(result.images).toEqual([{ kind: "url", url: expected }]);
  });

  it.each([
    ["非 http(s) 协议", "ftp://cdn.example.test/a.png"],
    ["data 地址", "data:image/png;base64,AAAA"],
    ["javascript 地址", "javascript:alert(1)"],
    ["缺 // 的 authority", "https:example.test/a.png"],
    ["单斜杠", "https:/example.test/a.png"],
    ["空 authority", "https:///example.test/a.png"],
    ["空字符串", ""],
    ["非字符串", 123],
    ["用户名密码", "https://user:pass@example.test/a.png"],
    ["仅用户名", "https://user@example.test/a.png"],
    ["空用户信息", "https://@example.test/a.png"],
    ["路径反斜杠", "https://example.test\\a.png"],
    ["中间反斜杠", "https://example.test/a\\b.png"],
    ["查询反斜杠", "https://example.test/a.png?x=\\evil"],
    ["首位空白", " https://example.test/a.png"],
    ["末位空白", "https://example.test/a.png "],
    ["路径内空格", "https://example.test/a b.png"],
    ["查询内空白", "https://example.test/a.png?sig=a b"],
    ["制表符", "https://example.test/a\tb.png"],
    ["换行", "https://example.test/a\nb.png"],
    ["回车", "https://example.test/a\rb.png"],
    ["不间断空格", "https://example.test/a\u00a0b.png"],
    ["非法 % 转义 zz", "https://example.test/%zz.png"],
    ["截断 % 转义", "https://example.test/%2.png"],
    ["裸 %", "https://example.test/%"],
    ["查询非法 % 转义", "https://example.test/a.png?sig=%zz"],
    ["点段 ../", "https://example.test/a/../b.png"],
    ["点段 ./", "https://example.test/./a.png"],
    ["编码点段 %2e%2e", "https://example.test/a/%2e%2e/b.png"],
    ["末尾点段", "https://example.test/a/."],
    ["非 ASCII 路径被 WHATWG 重编码", "https://example.test/é.png"],
    ["非 ASCII 查询被 WHATWG 重编码", "https://example.test/a.png?sig=é"],
    ["查询中的撇号被 WHATWG 重编码", "https://example.test/a.png?q='"],
    ["查询中的双引号被 WHATWG 重编码", "https://example.test/a.png?q=\""],
    ["空查询被 WHATWG 丢弃", "https://example.test/a.png?"],
    ["空片段被 WHATWG 丢弃", "https://example.test/a.png#"],
    ["端口前导零被 WHATWG 改写", "https://example.test:0443/a.png"],
    ["空端口被 WHATWG 丢弃", "https://example.test:/a.png"],
    ["端口越界", "https://example.test:99999/a.png"],
    ["数字 IPv4 被 WHATWG 改写", "https://127.1/a.png"],
    ["主机百分号编码被 WHATWG 解码", "https://ex%61mple.test/a.png"],
  ])("拒绝%s", async (_name, url) => {
    await expect(gptUrl(url)).rejects.toMatchObject({ name: "GatewayError", category: "invalid_response" });
  });

  it("MOSS 仍保持 href===value 的严格逐字校验，不接受主机大小写 / 显式默认端口 / 大写协议等价", async () => {
    const config = (url: unknown) => ({ baseUrl: "https://gw.test", apiKey: "k", fetch: urlFetch(url) });
    const canonical = "https://cdn.example.test/a.png";
    expect((await generate(config(canonical), mossInput())).images).toEqual([{ kind: "url", url: canonical }]);
    for (const equivalent of ["https://CDN.example.test/a.png", "https://cdn.example.test:443/a.png", "HTTPS://cdn.example.test/a.png"]) {
      const error = await generate(config(equivalent), mossInput()).catch((e) => e);
      expect(error, equivalent).toBeInstanceOf(GatewayError);
      expect(error).toMatchObject({ category: "invalid_response" });
    }
  });
});
