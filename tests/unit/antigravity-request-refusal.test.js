import { expect, it } from 'vitest';
import { isAntigravityRequestRefusal } from '../../open-sse/shared/antigravityRequestRefusal.js';
import { AntigravityExecutor } from '../../open-sse/executors/antigravity.js';

const error = {code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted (e.g. check quota).'};
const sent = {request:{systemInstruction:{parts:[{text:'Built on Anthropic’s Claude Agent SDK'.replace('’', "'")}]}}};
const response = (extra={}, headers={}) => Response.json({error:{...error,...extra}}, {status:429,headers});
it('skips the executor retry only for a matching final system instruction and bare refusal', async () => {
  const ag = new AntigravityExecutor();
  expect(await ag.computeRetryDelay(response(), 1, 0, sent)).toBe(false);
  expect(await ag.computeRetryDelay(response(), 1, 0, {request:{contents:[sent.request.systemInstruction]}})).toBeGreaterThan(0);
  expect(await ag.computeRetryDelay(response({}, {'Retry-After':'2'}), 1, 0, sent)).toBe(2000);
});
it('does not classify structured quota evidence, non-Google errors or unrelated 429s', () => {
  for (const extra of [{details:[{'@type':'type.googleapis.com/google.rpc.QuotaFailure'}]}, {message:'Daily quota exhausted'}, {status:'UNAVAILABLE'}]) {
    expect(isAntigravityRequestRefusal(response(extra), {error:{...error,...extra}}, sent)).toBe(false);
  }
  expect(isAntigravityRequestRefusal(response(), 'not json', sent)).toBe(false);
  expect(isAntigravityRequestRefusal(response(), {error}, {request:{systemInstruction:{parts:[{text:'Reply briefly.'}]}}})).toBe(false);
});
