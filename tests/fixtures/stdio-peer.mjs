import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// 独立子进程只返回环境隔离判定，不回显任何环境值。
const server = new McpServer({name:"pilot-test-peer", version:"1"});
server.tool("probe", {}, () => ({
    content: [{type:"text", text:process.env.PILOT_TEST_SECRET ? "leaked" : "clean"}]
}));
await server.connect(new StdioServerTransport());
