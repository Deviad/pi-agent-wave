import { createHash } from 'node:crypto';

export function mixedProposal(key: string) {
	return {
		version: 1, binding: createHash('sha256').update(key).digest('hex'), calls: 4, validatedReplies: 4, rejectedReplies: 2,
		events: [3, 4].map(call => ({ call, reason: 'blocks', kinds: ['text', 'toolCall'], count: 2 })),
		correction: { afterCall: 3, hint: 'blocks', nextCall: 4, result: 'rejected' },
	};
}
