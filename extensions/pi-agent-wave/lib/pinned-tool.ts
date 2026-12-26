import { isDeepStrictEqual } from 'node:util';
import { ActionCoordinator } from './action-coordinator.ts';
import { PublicGateway } from './public-gateway.ts';

type ToolPin = {
	server: string;
	version: string;
	tool: string;
	method: 'tools/call';
	schemaDigest: string;
	destination: string;
	isolated: boolean;
} & ({ effect: 'read' } | { effect: 'write'; formVersion: string; origin: string; route: string });

type ActionBinding = { destination: string; coordinator: ActionCoordinator };

function deny(): never {
	throw new Error('tool_denied');
}

const identifier = /^[a-z][a-z0-9_-]{0,63}$/;

// Host only: the pin comes from operator policy, current from the trusted installation
// inventory (never tool descriptions). Destination names a gateway profile or a
// dedicated host coordinator. Only the returned function accepts caller data.
export function pinnedTool(registration: ToolPin, current: () => unknown, binding: PublicGateway | ActionBinding) {
	const pin = Object.freeze({ ...registration });
	if (pin.isolated !== true || pin.method !== 'tools/call' ||
		![pin.server, pin.tool, pin.destination].every(key => typeof key === 'string' && identifier.test(key)) ||
		typeof pin.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(pin.version) ||
		typeof pin.schemaDigest !== 'string' || !/^[a-f0-9]{64}$/.test(pin.schemaDigest)) deny();

	if (binding instanceof PublicGateway) {
		if (pin.effect !== 'read') deny();
		return async (request: unknown) => {
			if (!request || typeof request !== 'object' || !('page' in request)) deny();
			const page = request.page;
			if (!Number.isSafeInteger(page) || !isDeepStrictEqual(request, { tool: pin.tool, page }) ||
				!isDeepStrictEqual(current(), pin)) deny();
			return binding.read({ source: pin.destination, page });
		};
	}
	const { destination, coordinator } = binding;
	if (pin.effect !== 'write' || destination !== pin.destination || !(coordinator instanceof ActionCoordinator)) deny();
	return async (request: unknown) => {
		if (!isDeepStrictEqual(request, { tool: pin.tool }) || !isDeepStrictEqual(current(), pin)) deny();
		return coordinator.prepare({ adapter: pin.destination, version: pin.formVersion, origin: pin.origin, route: pin.route });
	};
}
