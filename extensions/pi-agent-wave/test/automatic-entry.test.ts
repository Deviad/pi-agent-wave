import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from 'typebox/value';
import { GraphParams, parseDelegateArgs } from '../index.ts';

const auto = {version:2,mode:'auto'};
test('direct and interactive requests can opt out; preview cannot approve or change authority', () => {
	for (const mode of ['off','required','auto']) {
		assert.equal(Value.Check(GraphParams, {op:'preview',adaptiveBuild:{version:2,mode}}),true);
		assert.deepEqual(parseDelegateArgs(`--adaptive ${mode} abc`),{policy:null,task:'abc',adaptiveBuild:{version:2,mode}});
	}
	assert.throws(() => parseDelegateArgs('--adaptive off --adaptive required abc'),/duplicate/);
	assert.throws(() => parseDelegateArgs('--adaptive yes abc'),/adaptive/);
	assert.equal(Value.Check(GraphParams,{op:'init',adaptiveBuild:{...auto,approve:true}}),false);
	assert.equal(Value.Check(GraphParams,{op:'init',adaptiveBuild:{version:1,enabled:true}}),true);
});

test('resubmitting the same /delegate build after approval preserves its story binding',async () => {
	const {delegateStory} = await import('../index.ts');
	const request = {graph:'build' as const,task:'Implement contract.md'};
	assert.equal(delegateStory(request, 11), delegateStory(request, 12));
	assert.notEqual(delegateStory(request, 11),delegateStory({...request,task:request.task + ' US-002'},11));
});

test('automatic thinker submits proof IDs, never a v1 slice or a manifest',async () => {
	const {toolsFor,normalize} = await import('../scripts/vm-tools.mjs');
	const tools = toolsFor({node:'thinker_plan',readOnly:true,adaptive:{version:2}});
	const args = {sourceDigest:'f'.repeat(64),units:[{id:'one',goal:'Set locale',after:[],paths:['settings.json'],checks:['locale']}]};
	const submit = (value:unknown) => normalize(tools,{name:'submit_plan',arguments:value});
	assert.deepEqual(submit(args),{answer:JSON.stringify(args),program:''});
	assert.throws(() => submit({...args,checks:{}}));
	assert.throws(() => submit({slices:[]}));
	assert.throws(() => submit({...args,units:[{...args.units[0],program:'pass'}]}));
});
