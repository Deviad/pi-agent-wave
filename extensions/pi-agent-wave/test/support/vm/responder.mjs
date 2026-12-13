// Offline ACP fixture: only the fixed prompt may edit the disposable fixture.
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    let result = {};
    if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] };
    else if (method === 'session/new' || method === 'session/load') {
        result = { models: { currentModelId: 'offline/fixture', availableModels: [{ modelId: 'offline/fixture', name: 'fixture' }] } };
        if (method === 'session/new') result.sessionId = 'offline';
    }
    else if (method === 'session/prompt') {
        if (process.cwd() !== '/workspace' || !params.prompt.some(p => p.text?.trim() === 'edit fixture')) process.exit(1);
        writeFileSync('/workspace/screen.py', 'ACP edit');
        send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture edited' }
        } } });
        result = { stopReason: 'end_turn' };
    }
    send({ id, result });
}
