import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { closeSync, fsyncSync, lstatSync, realpathSync, statSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export const CLAUDE_CODE_VERSION = '2.1.268';
const runFile = promisify(execFile);
const versionPattern = /^\d+\.\d+\.\d+$/;

export function claudeAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
}

export function claudeHeadersPath(agentDir = claudeAgentDir()): string {
  return join(agentDir, 'claude-code-headers.json');
}

export function readClaudeHeaders(agentDir = claudeAgentDir()) {
  const path = claudeHeadersPath(agentDir);
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { schemaVersion: 1, claudeCodeVersion: CLAUDE_CODE_VERSION };
    }
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error(`Invalid Claude header configuration: ${path}`); }
  if (!value || typeof value !== 'object' || !('schemaVersion' in value) || value.schemaVersion !== 1
    || !('claudeCodeVersion' in value) || typeof value.claudeCodeVersion !== 'string'
    || !versionPattern.test(value.claudeCodeVersion)) {
    throw new Error(`Invalid Claude header configuration: ${path}`);
  }
  return { schemaVersion: 1, claudeCodeVersion: value.claudeCodeVersion };
}

async function installedClaudeVersion(): Promise<string> {
  const result = await runFile('claude', ['--version'], { timeout: 10_000, maxBuffer: 4096 });
  return result.stdout;
}

function parseVersion(output: string) {
  return /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/.exec(output.trim())?.[1];
}

async function detectTrustedVersion() {
  const home = homedir();
  const prefixes = ['/usr/local', join('/opt', 'homebrew')];
  const trusted = new Set([join(home, '.local/bin'), join(home, '.brew/bin'), join(home, 'bin'),
    ...prefixes.map(prefix => join(prefix, 'bin')), '/usr/bin']);
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(dir => trusted.has(dir));
  const canonicalHome = realpathSync(home);
  const roots = [join(canonicalHome, '.local'), join(canonicalHome, '.brew'), join(canonicalHome, 'bin'), ...prefixes, '/usr/bin'];
  for (const dir of dirs) {
    const executable = join(dir, 'claude');
    const file = statSync(executable, { throwIfNoEntry: false });
    if (!file) continue;
    const target = realpathSync(executable);
    if (!roots.some(root => target.startsWith(`${root}/`)) || !file.isFile() || (file.mode & 0o022)
        || (file.uid !== 0 && file.uid !== process.getuid?.())) {
      throw new Error('Unsafe Claude executable');
    }
    const result = await runFile(target, ['--version'], {
      timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 4096, cwd: home, env: { HOME: home, PATH: dirs.join(delimiter) },
    });
    return result.stdout;
  }
  return undefined;
}

type SyncResult = 'missing' | 'unavailable' | 'unchanged' | 'updated';
const pending = new Map<string, Promise<SyncResult>>();

export function syncClaudeHeaders(agentDir = claudeAgentDir(), detect = detectTrustedVersion): Promise<SyncResult> {
  const active = pending.get(agentDir);
  if (active) return active;
  const check = synchronize(agentDir, detect).finally(() => pending.delete(agentDir));
  pending.set(agentDir, check);
  return check;
}

async function synchronize(agentDir: string, detect: typeof detectTrustedVersion): Promise<SyncResult> {
  const file = lstatSync(claudeHeadersPath(agentDir), { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.size > 4096 || (file.mode & 0o022) || file.uid !== process.getuid?.())) {
    throw new Error('Invalid Claude header configuration; run /claude-headers update');
  }
  const current = file && readClaudeHeaders(agentDir);
  try {
    const output = await detect();
    if (output === undefined) return 'missing';
    const version = parseVersion(output);
    if (!version) return 'unavailable';
    const latest = lstatSync(claudeHeadersPath(agentDir), { throwIfNoEntry: false });
    if (latest?.ino !== file?.ino || latest?.ctimeMs !== file?.ctimeMs) return 'unavailable';
    if (version === current?.claudeCodeVersion) return 'unchanged';
    saveClaudeHeaders(agentDir, version);
    return 'updated';
  } catch { return 'unavailable'; }
}

export async function updateClaudeHeaders(agentDir = claudeAgentDir(), detect = installedClaudeVersion) {
  const version = parseVersion(await detect());
  if (!version) throw new Error('Could not parse the installed Claude Code version; header configuration was not changed');
  return saveClaudeHeaders(agentDir, version);
}

function saveClaudeHeaders(agentDir: string, version: string) {
  const config = { schemaVersion: 1, claudeCodeVersion: version };
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const path = claudeHeadersPath(agentDir);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(config, null, 2) + '\n'); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
  }
  return config;
}

export function registerClaudeHeadersCommand(pi: Pick<ExtensionAPI, 'registerCommand'>) {
  pi.registerCommand('claude-headers', {
    description: 'Show Claude request version metadata, or update it from the installed Claude Code CLI',
    handler: async (args, ctx) => {
      try {
        const action = args.trim() || 'status';
        if (action !== 'status' && action !== 'update') throw new Error('Usage: /claude-headers [status|update]');
        const config = action === 'update' ? await updateClaudeHeaders() : readClaudeHeaders();
        const effective = process.env.ANTHROPIC_CLI_VERSION ?? config.claudeCodeVersion;
        ctx.ui.notify(`Claude headers: ${effective}; saved version: ${config.claudeCodeVersion}\n${claudeHeadersPath()}${process.env.ANTHROPIC_USER_AGENT ? '\nANTHROPIC_USER_AGENT overrides User-Agent.' : ''}`, 'info');
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
      }
    },
  });
}
