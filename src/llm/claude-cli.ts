import { spawn } from 'node:child_process';
import os from 'node:os';
import { toJsonSchema, type LLM } from './index.ts';

/** Calls the locally installed Claude Code in headless mode, with no tools and a custom
 *  system prompt, so each call is small. Uses the logged-in plan's limits.
 *  Personal use only: a subscription may not power a service for other people. */
export function claudeCli(model: string): LLM {
  return {
    name: `claude-cli:${model}`,
    async json({ system, prompt, schema }) {
      const args = [
        '-p',
        '--model', model,
        '--output-format', 'json',
        '--system-prompt', system,
        '--tools', '',
        '--strict-mcp-config',
        '--no-session-persistence',
        '--json-schema', JSON.stringify(toJsonSchema(schema)),
      ];
      const stdout = await run('claude', args, prompt, 300_000);
      const res = JSON.parse(stdout);
      if (res.is_error) throw new Error(`claude: ${res.result ?? 'error'}`);
      return schema.parse(res.structured_output ?? JSON.parse(res.result));
    },
  };
}

function run(cmd: string, args: string[], stdin: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: os.tmpdir(), windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${cmd} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} exited ${code}: ${(err || out).slice(0, 500)}`));
    });
    child.stdin.end(stdin);
  });
}
