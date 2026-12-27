import { ProcessTerminal, Text, TuiMainScreen } from '@earendil-works/pi-tui';
import { renderAgentList } from '../../agent-list.ts';
import { viewerPlan } from '../../lib/worker-view.ts';
import { automaticView, type AutomaticFacts } from '../../lib/adaptive/automatic-view.ts';
import type { VmProgress } from '../../lib/vm-progress.ts';

const terminal = new ProcessTerminal();
const screen = new TuiMainScreen(terminal);
const facts: AutomaticFacts = { mode: 'auto', reason: 'compatible', storyId: 'us-013', steps: ['red', 'green'], pending: 2, recovery: 'reverify' };
const progress: VmProgress = {
	sequence: 1, at: 1, calls: 1, phase: 'provider', snapshot: 'inline', reads: 0, repeats: 0, correction: false, reason: null,
	adaptive: { step: 'green', event: 'step_started', verified: 1, verifiedAt: 1, queued: null, callsLeft: 1, timeLeft: 1 },
};
const lines = renderAgentList([{
	number: 1, agentName: 'demo', node: 'implement', state: 'Running', model: 'offline', activity: 'sample',
	running: true, visible: true, refresh: true, automatic: automaticView(facts, progress),
}], '', null, false, null, false, terminal.columns);
const plan = viewerPlan(facts, progress, terminal.columns);
screen.addChild(new Text([`Pi ${terminal.columns} columns`, ...lines, 'Worker tab', ...plan ?? [], 'End sample'].join('\n'), 0, 0));
screen.start();
setTimeout(() => screen.stop(), 150);
