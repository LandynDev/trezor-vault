import { compactFromU8a, compactToU8a, u8aConcat, u8aToBn, u8aToHex, bnToU8a } from '@polkadot/util';
import { blake2AsHex, decodeAddress, encodeAddress, sortAddresses } from '@polkadot/util-crypto';
import { callTree } from './chain.mjs';

// The node tells the tool how to read a call, so a lying node could show a harmful call as a harmless one.
// These byte layouts come from the subtensor source (checked on spec 424 and 494), never from the node.
const SS58 = 42;
const stake = { hotkey: 'account', netuid: 'u16', amount: 'u64' };
const limit = { limitPrice: 'u64', allowPartial: 'bool' };
const delegate = { delegate: 'address', proxyType: 'proxyType', delay: 'u32' };
const move = { originNetuid: 'u16', destinationNetuid: 'u16', amount: 'u64' };
const LAYOUTS = {
  '5,0': ['balances.transferAllowDeath', { dest: 'address', value: 'compact' }],
  '5,3': ['balances.transferKeepAlive', { dest: 'address', value: 'compact' }],
  '5,4': ['balances.transferAll', { dest: 'address', keepAlive: 'bool' }],
  '7,2': ['subtensorModule.addStake', stake],
  '7,3': ['subtensorModule.removeStake', stake],
  '7,83': ['subtensorModule.unstakeAll', { hotkey: 'account' }],
  '7,84': ['subtensorModule.unstakeAllAlpha', { hotkey: 'account' }],
  '7,85': ['subtensorModule.moveStake', { originHotkey: 'account', destinationHotkey: 'account', ...move }],
  '7,86': ['subtensorModule.transferStake', { destinationColdkey: 'account', hotkey: 'account', ...move }],
  '7,87': ['subtensorModule.swapStake', { hotkey: 'account', ...move }],
  '7,88': ['subtensorModule.addStakeLimit', { ...stake, ...limit }],
  '7,89': ['subtensorModule.removeStakeLimit', { ...stake, ...limit }],
  '7,90': ['subtensorModule.swapStakeLimit', { hotkey: 'account', ...move, ...limit }],
  '11,0': ['utility.batch', { calls: 'calls' }],
  '11,2': ['utility.batchAll', { calls: 'calls' }],
  '11,4': ['utility.forceBatch', { calls: 'calls' }],
  '13,1': ['multisig.asMulti', null],
  '16,0': ['proxy.proxy', { real: 'address', forceProxyType: 'noProxyType', call: 'call' }],
  '16,1': ['proxy.addProxy', delegate],
  '16,2': ['proxy.removeProxy', delegate],
  '16,3': ['proxy.removeProxies', {}],
  '16,4': ['proxy.createPure', { proxyType: 'proxyType', delay: 'u32', index: 'u16' }],
  '16,5': ['proxy.killPure', null],
};
const PINNED_NAMES = new Set(Object.values(LAYOUTS).map(([name]) => name));

const uint = (size) => [(bytes) => [size, u8aToBn(bytes.subarray(0, size), { isLe: true }).toString()], (arg) => arg.toString()];
const account = [(bytes) => [32, encodeAddress(bytes.subarray(0, 32), SS58)], (arg) => encodeAddress(arg, SS58)];

// Per kind: read the raw bytes as [length, value], and the value that the node's description gives.
const KINDS = {
  u16: uint(2),
  u32: uint(4),
  u64: uint(8),
  bool: [([byte]) => [1, byte === 1], (arg) => arg.isTrue],
  compact: [(bytes) => {
    const [length, value] = compactFromU8a(bytes);
    return [length, value.toString()];
  }, (arg) => arg.toString()],
  account,
  // MultiAddress: only the plain account id form (tag 0).
  address: [(bytes) => (bytes[0] === 0 ? [33, account[0](bytes.subarray(1))[1]] : [0, 'not a plain account id']), (arg) => (arg.type === 'Id' ? account[1](arg.value) : 'other')],
  proxyType: [([byte]) => [1, byte === 0 ? 'Any' : `#${byte}`], (arg) => (arg.type === 'Any' ? 'Any' : `#${arg.index}`)],
  noProxyType: [([byte]) => [1, byte === 0 ? 'none' : 'forced'], (arg) => (arg.isNone ? 'none' : 'forced')],
};

const differs = (name) =>
  new Error(`refusing: the node describes ${name.replace(/[^\w.]/g, '?')} differently from this tool. Do not sign. Either the node lies, or a runtime upgrade changed this call and trezor-vault needs an update.`);

// Reads the raw bytes with the fixed layouts and compares each value with the node's description of the call.
// Throws when they differ. Returns the calls that this tool has no layout for: only the node says what those do.
export const unpinnedCalls = (call) => {
  const unknown = new Set();
  const distrust = (node) => {
    for (const { call: inner } of callTree(node)) unknown.add(inner);
    return null;
  };
  // Returns the number of bytes that the call uses, or null when a call without a layout hides where it ends.
  const read = (bytes, node) => {
    const name = `${node.section}.${node.method}`;
    const [pinnedName, layout] = LAYOUTS[`${bytes[0]},${bytes[1]}`] ?? [];
    if (pinnedName ? pinnedName !== name : PINNED_NAMES.has(name)) throw differs(name);
    if (!layout) return distrust(node);
    const kinds = Object.values(layout);
    if (kinds.length !== node.args.length) throw differs(name);
    let at = 2;
    for (const [i, kind] of kinds.entries()) {
      const rest = bytes.subarray(at);
      const arg = node.args[i];
      if (kind === 'call') {
        const used = read(rest, arg);
        if (used === null) return null;
        at += used;
      } else if (kind === 'calls') {
        const [length, count] = compactFromU8a(rest);
        if (!Array.isArray(arg) || count.toNumber() !== arg.length) throw differs(name);
        at += length;
        for (const [n, item] of arg.entries()) {
          const used = read(bytes.subarray(at), item);
          if (used === null) {
            // The next items start where the node says, so nothing after this one is sure.
            for (const later of arg.slice(n + 1)) distrust(later);
            return null;
          }
          at += used;
        }
      } else {
        const [parse, described] = KINDS[kind];
        const [length, value] = parse(rest);
        if (!length || length > rest.length || described(arg) !== value) throw differs(name);
        at += length;
      }
    }
    return at;
  };
  const bytes = call.toU8a();
  const used = read(bytes, call);
  if (used !== null && used !== bytes.length) throw differs(`${call.section}.${call.method}`);
  return unknown;
};

// The exact bytes the Trezor signer must run, built without the node. Throws when `asMulti` is anything else.
export const assertAsMulti = (asMulti, { threshold, others, when, call, callHash, weight }) => {
  const u32 = (n) => bnToU8a(n, { bitLength: 32, isLe: true });
  const expected = u8aToHex(u8aConcat(
    [13, 1], bnToU8a(threshold, { bitLength: 16, isLe: true }),
    compactToU8a(others.length), ...sortAddresses(others, SS58).map((a) => decodeAddress(a)),
    when ? u8aConcat([1], u32(when.height.toNumber()), u32(when.index.toNumber())) : [0],
    call.toU8a(), compactToU8a(weight.refTime.toBn()), compactToU8a(weight.proofSize.toBn()),
  ));
  if (u8aToHex(asMulti.toU8a()) !== expected || blake2AsHex(call.toU8a(), 256) !== callHash) throw differs('multisig.asMulti');
};
