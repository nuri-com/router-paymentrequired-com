import test from 'node:test';
import assert from 'node:assert/strict';
import { UptoEvmScheme } from '@x402/evm/upto/client';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { createCircleSigner, BASE_USDC, SELLER, DEXTER_FACILITATOR } from './circle-signer.mjs';
const address = '0x6f3aeb141dada22a3f84263fe66b60c019355be2';
const requirement = { scheme:'upto',network:'eip155:8453',asset:BASE_USDC,amount:'10000',payTo:SELLER,maxTimeoutSeconds:600,extra:{facilitatorAddress:DEXTER_FACILITATOR} };
test('Circle exact signer signs only the actual invoice with the USDC domain', async () => {
  let calls=0;
  const signer=createCircleSigner({address,maxAtomic:'2600',scheme:'exact',signCommand:async args=>{
    calls++;const data=JSON.parse(args[3]);
    assert.equal(data.primaryType,'TransferWithAuthorization');
    assert.equal(data.message.value,'2580');
    assert.equal(data.domain.name,'USD Coin');assert.equal(data.domain.version,'2');
    assert.equal(data.types.EIP712Domain.some(t=>t.name==='version'),true);
    return `0x${'11'.repeat(65)}`;
  }});
  await new ExactEvmScheme(signer).createPaymentPayload(2,{...requirement,scheme:'exact',amount:'2580',extra:{name:'USD Coin',version:'2',assetTransferMethod:'eip3009'}});
  assert.equal(calls,1);
});

test('Circle marshaling preserves nested Permit2 structs and signs only once', async () => {
  let calls = 0;
  const signer = createCircleSigner({ address, maxAtomic:'10000', signCommand:async args => {
    calls++;
    const data = JSON.parse(args[3]);
    assert.equal(data.message.permitted.amount,'10000');
    assert.equal(typeof data.message.permitted,'object');
    assert.equal(typeof data.message.witness,'object');
    assert.equal(typeof data.message.deadline,'string');
    assert.equal(data.types.EIP712Domain.some(t=>t.name==='version'),false);
    return `0x${'11'.repeat(65)}`;
  } });
  const scheme = new UptoEvmScheme(signer);
  await scheme.createPaymentPayload(2,requirement);
  await assert.rejects(scheme.createPaymentPayload(2,requirement),/One payment signature/);
  assert.equal(calls,1);
});
test('over-budget or wrong-recipient payload cannot invoke Circle', async () => {
  for (const req of [{...requirement,amount:'10001'},{...requirement,payTo:address}]) {
    let calls=0;
    const signer=createCircleSigner({address,maxAtomic:'10000',signCommand:async()=>{calls++;return '0x11';}});
    await assert.rejects(new UptoEvmScheme(signer).createPaymentPayload(2,req));
    assert.equal(calls,0);
  }
});
test('simultaneous signatures cannot bypass the one-authorization guard', async () => {
  let calls=0;
  const signer=createCircleSigner({address,maxAtomic:'10000',onBeforeSign:()=>new Promise(r=>setTimeout(r,10)),signCommand:async()=>{calls++;return `0x${'11'.repeat(65)}`;}});
  const scheme=new UptoEvmScheme(signer);
  const results=await Promise.allSettled([scheme.createPaymentPayload(2,requirement),scheme.createPaymentPayload(2,requirement)]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(calls,1);
});
