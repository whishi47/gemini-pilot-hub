// SPDX-License-Identifier: AGPL-3.0-only
// 每个路由只解析已知后缀，禁止使用客户端传递的身份字段。
const TOKEN_PATH = /^\/[a-zA-Z0-9_-]{12,180}$/;
const CLIENT_ID = /^[a-z0-9_-]{1,64}$/;
const resourceOwners = new Map();

/** 根据请求路径匹配客户端；重复 ID、保留路径和缺少密钥的配置均不生效。 */
export function resolveClientPolicy(pathname, mode, cfg) {
    const primary = mode === "oauth2" ? "/mcp" : String(cfg.secretPath || "").replace(/\/$/, "");
    // 兼容历史 OAuth 面板地址。
    if (mode === "oauth2" && pathname === "/quota-panel") { pathname = "/mcp/quota"; }
    // 主路径沿用旧配置，允许已有的多层地址挂载工具及额度面板。
    const primaryMatch = primary && (pathname === primary || pathname.startsWith(primary + "/"));
    const route = primaryMatch ? primary : "/" + pathname.slice(1).split("/")[0];
    const suffix = pathname.slice(route.length);
    const rest = suffix.match(/^\/rest\/([a-z][a-z0-9_]{0,80})$/);
    const schema = suffix === "/openapi.json";
    const quota = suffix === "/quota";
    const entries = Object.entries(cfg.clientPaths ?? {});
    let policy;
    // 先锁定实际路由，禁止无效独立路径回落到共享身份。
    if (route !== primary) {
        policy = entries.find(([key]) => key === route)?.[1];
        const valid = TOKEN_PATH.test(route) && CLIENT_ID.test(policy?.clientId ?? "");
        const unique = valid && entries.filter(([, value]) => value?.clientId === policy.clientId).length === 1;
        const token = policy?.bearerToken;
        if (!unique || typeof token !== "string" || token.trim().length < 16) { return null; }
    }
    if (route.length <= 1 || (suffix && !rest && !schema && !quota)) { return null; }
    if (quota && (cfg.quotaPanelEnabled === false || (policy && policy.quotaPanelEnabled !== true))) { return null; }
    const open = cfg.openapiEnabled === true && policy?.openapiEnabled !== false;
    if (!open && (schema || rest)) { return null; }
    return {base: route, policy, schema, quota, tool: rest?.[1]};
}

/** 为共享设备获取互斥使用权，生命周期覆盖实际异步操作，异常时由调用方释放。 */
export function acquireResourceLock(tool, principal) {
    const browser = tool === "browser_cua" || tool === "browser_devtools";
    const desktop = tool.startsWith("desktop_") || tool === "vision_inspect" || tool === "browser_cua";
    const keys = [...browser ? ["browser"] : [], ...desktop ? ["desktop"] : []];
    // 两种资源必须一次取得，避免等待期间出现相互锁定。
    if (keys.some(key => resourceOwners.has(key))) { return null; }
    const owner = {principal};
    for (const key of keys) { resourceOwners.set(key, owner); }
    return () => {
        for (const key of keys) {
            if (resourceOwners.get(key) === owner) { resourceOwners.delete(key); }
        }
    };
}

/** 从当前主体可见工具生成相对地址的 OpenAPI 描述，禁止在规范中包含真实密钥或私有路径。 */
export function buildOpenApiSpec(tools, version, bearerRequired) {
    const paths = {};
    for (const tool of tools) {
        paths["/rest/" + tool.name] = {post: {
            operationId: tool.name, summary: tool.description,
            requestBody: {required: true, content: {"application/json": {schema: tool.inputSchema}}},
            responses: {"200": {description: "MCP result"}, "403": {description:"Forbidden"},
                "423": {description:"Writes paused"}, default: {description:"Tool error"}}
        }};
    }
    return {
        openapi: "3.1.0", info: {title: "Gemini Pilot Hub", version},
        servers: [{url:"."}], paths,
        security: bearerRequired ? [{bearerAuth: []}] : [],
        components: {securitySchemes: {bearerAuth: {type:"http", scheme:"bearer"}}}
    };
}

/** 调用相同 SDK 请求处理器，沿用参数校验、策略、审计与脱敏。 */
export async function handleRestToolCall(server, name, args, signal) {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
        return {status: 400, result: {error:"Expected JSON object"}};
    }
    const result = await server.pilot.call(name, args, signal);
    // 仅接受内部约定的业务状态码，禁止外部工具自定义 HTTP 状态。
    const status = result.structuredContent?.status;
    const errorCode = [403, 404, 409, 423, 429].includes(status) ? status : 400;
    return {status: result.isError ? errorCode : 200, result};
}
