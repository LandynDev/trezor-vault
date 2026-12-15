import { bnToU8a, compactFromU8a, compactToU8a, u8aConcat, u8aToBn } from '@polkadot/util';
import { decodeAddress, encodeAddress, sortAddresses } from '@polkadot/util-crypto';

// The node tells a tool how to read a call, so a lying node could show a theft as a small transfer.
// This file reads the raw bytes itself. Names and layouts come from the subtensor source (checked on spec 424
// and 494), never from the node. The node's own description only serves to detect a runtime upgrade.
const SS58 = 42;
const PROXY_TYPES = ['Any', 'Owner', 'NonCritical', 'NonTransfer', 'Senate', 'NonFungible', 'Triumvirate', 'Governance', 'Staking', 'Registration', 'Transfer', 'SmallTransfer',
  'RootWeights', 'ChildKeys', 'SudoUncheckedSetCode', 'SwapHotkey', 'SubnetLeaseBeneficiary', 'RootClaim', 'BasketTrading', 'Validate', 'Weights', 'Lock', 'GammaSpend'];

const limit = { limitPrice: 'u64', allowPartial: 'bool' };
const delegate = { delegate: 'address', proxyType: 'proxyType', delay: 'u32' };
const between = { originNetuid: 'u16', destinationNetuid: 'u16', alphaAmount: 'u64' };
const LAYOUTS = {
  '5,0': ['balances.transferAllowDeath', { dest: 'address', value: 'compact' }],
  '5,3': ['balances.transferKeepAlive', { dest: 'address', value: 'compact' }],
  '5,4': ['balances.transferAll', { dest: 'address', keepAlive: 'bool' }],
  '7,2': ['subtensorModule.addStake', { hotkey: 'account', netuid: 'u16', amountStaked: 'u64' }],
  '7,3': ['subtensorModule.removeStake', { hotkey: 'account', netuid: 'u16', amountUnstaked: 'u64' }],
  '7,83': ['subtensorModule.unstakeAll', { hotkey: 'account' }],
  '7,84': ['subtensorModule.unstakeAllAlpha', { hotkey: 'account' }],
  '7,85': ['subtensorModule.moveStake', { originHotkey: 'account', destinationHotkey: 'account', ...between }],
  '7,86': ['subtensorModule.transferStake', { destinationColdkey: 'account', hotkey: 'account', ...between }],
  '7,87': ['subtensorModule.swapStake', { hotkey: 'account', ...between }],
  '7,88': ['subtensorModule.addStakeLimit', { hotkey: 'account', netuid: 'u16', amountStaked: 'u64', ...limit }],
  '7,89': ['subtensorModule.removeStakeLimit', { hotkey: 'account', netuid: 'u16', amountUnstaked: 'u64', ...limit }],
  '7,90': ['subtensorModule.swapStakeLimit', { hotkey: 'account', ...between, ...limit }],
  '7,149': ['subtensorModule.moveStakeLimit', { originHotkey: 'account', destinationHotkey: 'account', ...between, ...limit }],
  '11,0': ['utility.batch', { calls: 'calls' }],
  '11,2': ['utility.batchAll', { calls: 'calls' }],
  '11,4': ['utility.forceBatch', { calls: 'calls' }],
  '16,0': ['proxy.proxy', { real: 'address', forceProxyType: 'maybeProxyType', call: 'call' }],
  '16,1': ['proxy.addProxy', delegate],
  '16,2': ['proxy.removeProxy', delegate],
  '16,3': ['proxy.removeProxies', {}],
  '16,4': ['proxy.createPure', { proxyType: 'proxyType', delay: 'u32', index: 'u16' }],
  '16,5': ['proxy.killPure', { spawner: 'address', proxyType: 'proxyType', index: 'u16', height: 'compact', extIndex: 'compact' }],
};
const PINNED_NAMES = Object.values(LAYOUTS).map(([name]) => name);

// Per kind: how the node must describe it, and how to read it as [length, value].
const uint = (size) => ({ type: new RegExp(`^u${size * 8}$`), read: (bytes) => [size, u8aToBn(bytes.subarray(0, size), { isLe: true }).toString()] });
export const proxyTypeOf = (byte) => PROXY_TYPES[byte] ?? `type ${byte}`;
// The chain refuses any other byte here.
const oneOf = (byte, count) => {
  if (!(byte < count)) throw new Error('refusing: the call has an invalid byte');
  return byte;
};
const KINDS = {
  u16: uint(2),
  u32: uint(4),
  u64: uint(8),
  bool: { type: /^bool$/, read: ([byte]) => [1, oneOf(byte, 2) === 1] },
  compact: { type: /^Compact<u(32|64)>$/, read: (bytes) => {
    const [length, value] = compactFromU8a(bytes);
    return [length, value.toString()];
  } },
  account: { type: /^AccountId32$/, read: (bytes) => [32, encodeAddress(bytes.subarray(0, 32), SS58)] },
  // MultiAddress with tag 0: a plain account id.
  address: { type: /^MultiAddress$/, read: (bytes) => {
    if (bytes[0] !== 0) throw new Error('refusing: the call names an account in a form other than a plain account id');
    return [33, encodeAddress(bytes.subarray(1, 33), SS58)];
  } },
  proxyType: { type: /^\w*ProxyType$/, read: ([byte]) => [1, PROXY_TYPES[oneOf(byte, PROXY_TYPES.length)]] },
  maybeProxyType: { type: /^Option<\w*ProxyType>$/, read: ([some, byte]) => (oneOf(some, 2) ? [2, PROXY_TYPES[oneOf(byte, PROXY_TYPES.length)]] : [1, 'none']) },
  call: { type: /^Call$/ },
  calls: { type: /^Vec<Call>$/ },
};

const upgraded = (name) =>
  new Error(`refusing: the node describes ${name} differently from this tool. Do not sign. Either the node lies, or a runtime upgrade changed this call and trezor-vault needs an update.`);

const assertSameAsNode = (api, index, name, layout) => {
  let call;
  try {
    call = api.registry.findMetaCall(index);
  } catch {
    throw upgraded(name);
  }
  const { section, method, meta } = call;
  const expected = Object.entries(layout);
  const same = `${section}.${method}` === name && meta.args.length === expected.length &&
    meta.args.every((arg, i) => arg.name.toString() === expected[i][0] && KINDS[expected[i][1]].type.test(arg.type.toString()));
  if (!same) throw upgraded(name);
};

// Reads a whole call into a flat list, outer call first: { name, args, kinds, depth, origin, known }.
// origin: the account the call runs as. known false: this tool has no layout, only `node` (the node's reading) says what it does.
export const decodeCall = (api, bytes, controller) => {
  const calls = [];
  const read = (start, origin, depth, inBatch) => {
    const index = bytes.subarray(start, start + 2);
    const [name, layout] = LAYOUTS[index.join()] ?? [];
    if (!name) {
      // Where an unknown call ends is the node's word, so the items after it would be too.
      if (inBatch) throw new Error('refusing: a batch holds a call that this tool does not know. Open that call alone, not in a batch');
      const node = api.createType('Call', bytes.subarray(start));
      const nodeName = `${node.section}.${node.method}`;
      // The node chooses this text: it must not look like a message of this tool.
      if (!/^\w{1,64}\.\w{1,64}$/.test(nodeName)) throw new Error('refusing: the node gives a call an invalid name');
      if (PINNED_NAMES.includes(nodeName)) throw upgraded(nodeName);
      calls.push({ name: nodeName, args: {}, kinds: {}, depth, origin, known: false, node });
      return bytes.length;
    }
    assertSameAsNode(api, index, name, layout);
    const call = { name, args: {}, kinds: layout, depth, origin, known: true };
    calls.push(call);
    let at = start + 2;
    for (const [arg, kind] of Object.entries(layout)) {
      if (kind === 'call') at = read(at, call.args.real, depth + 1, inBatch);
      else if (kind === 'calls') {
        const [length, count] = compactFromU8a(bytes.subarray(at));
        at += length;
        for (let i = 0; i < count.toNumber(); i++) at = read(at, origin, depth + 1, true);
      } else {
        const [length, value] = KINDS[kind].read(bytes.subarray(at));
        at += length;
        call.args[arg] = value;
      }
      if (at > bytes.length) throw new Error(`refusing: ${name} is cut short`);
    }
    return at;
  };
  if (read(0, controller, 0, false) !== bytes.length) throw new Error('refusing: the call has extra bytes at its end');
  return calls;
};

// proxy.proxy with no forced proxy type, built without the node.
export const encodeProxy = (real, bytes) => u8aConcat([16, 0, 0], decodeAddress(real), [0], bytes);

// multisig.as_multi, built without the node. `node` is the node's own encoding: a difference means an upgrade or a lie.
export const encodeAsMulti = ({ threshold, others, when, bytes, weight, node }) => {
  const little = (n, bitLength) => bnToU8a(n, { bitLength, isLe: true });
  const encoded = u8aConcat(
    [13, 1], little(threshold, 16),
    compactToU8a(others.length), ...sortAddresses(others, SS58).map((a) => decodeAddress(a)),
    when ? u8aConcat([1], little(when.height, 32), little(when.index, 32)) : [0],
    bytes, compactToU8a(weight.refTime), compactToU8a(weight.proofSize),
  );
  if (Buffer.compare(encoded, node)) throw upgraded('multisig.asMulti');
  return encoded;
};
