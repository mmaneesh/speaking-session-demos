// The two MCP servers the harness talks to, each started by the harness and given only its own keys from .env:
//   Jira          the community server mcp-atlassian, read-only
//   BrowserStack  BrowserStack's official server
import 'dotenv/config';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { ROOT } from './pw.js';

const env = process.env;
const SERVERS = {
  jira: () => ({
    command: 'uvx', args: ['mcp-atlassian==0.23.1'],
    env: { JIRA_URL: env.JIRA_BASE_URL!, JIRA_USERNAME: env.JIRA_EMAIL!, JIRA_API_TOKEN: env.JIRA_API_TOKEN!, READ_ONLY_MODE: 'true' },
  }),
  browserstack: () => ({
    command: path.join(ROOT, 'node_modules/.bin/browserstack-mcp-server'), args: [],
    env: { BROWSERSTACK_USERNAME: env.BROWSERSTACK_USERNAME!, BROWSERSTACK_ACCESS_KEY: env.BROWSERSTACK_ACCESS_KEY! },
  }),
};
type Server = keyof typeof SERVERS;

const started = new Map<Server, { client: Promise<Client>; transport: StdioClientTransport }>();

/** A connected MCP client for one server, started on first use. */
export function mcp(server: Server) {
  if (!started.has(server)) {
    const { command, args, env: serverEnv } = SERVERS[server]();
    const client = new Client({ name: 'fix-it-or-flag-it', version: '1.0.0' });
    const transport = new StdioClientTransport({ command, args, env: { ...serverEnv, PATH: env.PATH!, HOME: env.HOME! }, stderr: 'ignore' });
    started.set(server, { client: client.connect(transport).then(() => client), transport });
  }
  return started.get(server)!.client;
}

/** Calls one tool and returns its text. Throws if the server reports an error, or after timeoutMs (starting the
 *  server included), so a missing network can't freeze a run. */
export async function call(server: Server, tool: string, args: Record<string, unknown>, timeoutMs = 60_000) {
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(`${server}.${tool}: no answer in ${timeoutMs / 1000} s`)), timeoutMs); });
  const answer = mcp(server).then((client) => client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs }));
  const result = await Promise.race([answer, tooLate]).finally(() => clearTimeout(timer));
  const text = (result.content as { type: string; text?: string }[]).map((part) => part.text ?? '').join('\n');
  if (result.isError) throw new Error(`${server}.${tool} failed: ${text.slice(0, 300)}`);
  return text;
}

/** The named tools a server offers, in the shape Claude's tool use expects. */
export async function toolsFor(server: Server, names: string[]) {
  const { tools } = await (await mcp(server)).listTools();
  return names.map((name) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`${server} has no tool ${name}`);
    return { name: tool.name, description: tool.description ?? '', input_schema: tool.inputSchema };
  });
}

/** Stops every server, including one that never finished starting. */
export async function closeAll() {
  for (const { transport } of started.values()) await transport.close().catch(() => {});
  started.clear();
}
