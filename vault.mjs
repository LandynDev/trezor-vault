#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { hexToU8a } from '@polkadot/util';
import { encodeAddress } from '@polkadot/util-crypto';
import {
  PROXY_PRECOMPILE, PROXY_TYPE_ANY, SS58, buildAsMulti, callName, callParts, callTree, connect, createPureProxyData,
  findOpenedCall, findPureCreated, hashOf, mirrorOf, multisigAddress, pendingCalls, proxiesOf, proxyCallData,
  raoToTao, ss58Of, taoToRao,
} from './chain.mjs';
import { importVault, loadVault, vaultFlags } from './config.mjs';
import { decodeCall, encodeProxy } from './pinned.mjs';
import { send } from './send.mjs';
import { muteLibraries, oneLine, print } from './terminal.mjs';

const USAGE = `usage: vault <command> [--net main|test] (default main)

Daily use, N = vault name in ~/.trezor-vault/vaults.json:
  approve N [--hash <0x…>] [--call <0xhex>]             approve the open call of vault N; shows it in plain words first
            [--allow-unknown]                           also a call that this tool cannot read itself (see the cheat sheet)
  info N                                                vault N balance, delegates, stake and open calls
  check N                                               check the vault N config against the chain
  import N <file.env>                                   add vault N to the config from an env file (H, T, R, B, V, M)
  guide                                                 open the cheat sheet (handbook.html) in the browser
  help, --help, -h                                      show this list

Setup and low-level:
  mirror <h160>                                         ss58 mirror of an EVM address
  address --signers a,b,c [--threshold 2]               multisig address
  create-signer --from <h160> [--index 0]               spawn the Trezor's pure proxy (trezor-signer)
  pending --signers a,b,c [--threshold 2]               list open multisig calls
  delegates <ss58>                                      proxies and free balance of an account
  sign --from <h160> --signer <trezor-signer> --signers a,b,c [--threshold 2] [--proxy-for <ss58>]
       (--transfer-to <ss58> --amount <tao> | --create-vault [--index 0] |
        --add-delegate <ss58> | --remove-delegate <ss58> | --call <0xhex>)
                                                        open/approve a vault call through the Trezor
  --vault N                                             fill --net --from --signer --signers --threshold --proxy-for from the config`;

const { positionals, values: opt } = parseArgs({
  allowPositionals: true,
  options: {
    net: { type: 'string' }, from: { type: 'string' }, vault: { type: 'string' }, hash: { type: 'string' },
    index: { type: 'string' }, signers: { type: 'string' }, threshold: { type: 'string' },
    signer: { type: 'string' }, 'transfer-to': { type: 'string' }, amount: { type: 'string' }, call: { type: 'string' },
    'proxy-for': { type: 'string' }, 'create-vault': { type: 'boolean' },
    'add-delegate': { type: 'string' }, 'remove-delegate': { type: 'string' }, help: { type: 'boolean', short: 'h' },
    'allow-unknown': { type: 'boolean' },
  },
});

// Only the usage text may have more than one line: an error can hold text from the node.
process.on('uncaughtException', ({ message }) => {
  const usage = message.endsWith(`\n\n${USAGE}`) ? `\n\n${USAGE}` : '';
  print(`Error: ${oneLine(message.slice(0, message.length - usage.length))}${usage}`);
  process.exit(1);
});

const need = (name) => {
  if (!opt[name]) throw new Error(`--${name} is required\n\n${USAGE}`);
  return opt[name];
};
const signersOpt = () => need('signers').split(',').map((s) => ss58Of(s.trim()));
const thresholdOpt = () => Number(opt.threshold);

// The bytes of the inner call. --call is used exactly as typed.
const innerCalls = {
  'transfer-to': (api) => api.tx.balances.transferKeepAlive(ss58Of(opt['transfer-to']), taoToRao(need('amount'))).method.toU8a(),
  'create-vault': (api) => api.tx.proxy.createPure('Any', 0, Number(opt.index)).method.toU8a(),
  'add-delegate': (api) => api.tx.proxy.addProxy(ss58Of(opt['add-delegate']), 'Any', 0).method.toU8a(),
  'remove-delegate': (api) => api.tx.proxy.removeProxy(ss58Of(opt['remove-delegate']), 'Any', 0).method.toU8a(),
  call: () => hexToU8a(opt.call),
};

const delegateLine = (p) => `${p.delegate} (${p.type}, delay ${p.delay})`;

const assertAnyDelegate = async (api, real, delegate) => {
  const proxies = await proxiesOf(api, real);
  // Exactly one delegate: any extra delegate could act in its place.
  const ok = proxies.length === 1 && proxies[0].delegate === delegate && proxies[0].isAny;
  if (!ok) throw new Error(`${real} must have exactly one proxy: ${delegate} (Any, delay 0). Found: ${proxies.map(delegateLine).join(', ') || 'none'}`);
};

// Calls that destroy a pure proxy, whose funds are then lost forever.
const DESTROYS = /^proxy\.kill/i;

// Checks every account the call depends on, at every depth. Returns each proxied account with its delegates.
const checkAccounts = async (api, { from, signer, controller, calls }) => {
  await assertAnyDelegate(api, signer, mirrorOf(from));
  const holdsAny = (delegates, who) => delegates.some((p) => p.isAny && p.delegate === who);
  const reals = new Map();
  const leaving = new Map();
  for (const { name, args, origin, known, node } of calls) {
    const inside = known ? [name] : [...callTree(node)].map(({ call }) => callName(call));
    const destroys = inside.find((n) => DESTROYS.test(n));
    if (destroys) throw new Error(`refusing: ${oneLine(destroys)} destroys the account that runs it`);
    if (!known && !opt['allow-unknown']) throw new Error(`refusing: this tool does not know the call ${name}. Only the node says what it does, and it CAN MOVE FUNDS. Do not sign it, unless you opened it yourself and you trust the btcli computer and the node: then run again with --allow-unknown`);
    if (inside.slice(1).some((n) => n.startsWith('proxy.'))) throw new Error(`refusing: ${oneLine(name)} hides a proxy call`);
    if (name === 'proxy.proxy') {
      const { real } = args;
      if (!reals.has(real)) reals.set(real, await proxiesOf(api, real));
      if (!holdsAny(reals.get(real), origin)) throw new Error(`${origin} is not an Any, delay 0 delegate of ${real}`);
    }
    if (origin === controller) continue;
    if (name === 'proxy.removeProxies') throw new Error(`refusing: proxy.removeProxies removes every delegate of ${origin}`);
    // The new delegate must do this: that proves it works before the old one is gone.
    if (name === 'proxy.removeProxy' && args.delegate === controller) throw new Error(`refusing: the multisig that signs cannot remove itself from ${origin}. Remove it with the new delegate (see "Replace a vault delegate" in the cheat sheet)`);
    if (name === 'proxy.removeProxy' && args.proxyType === 'Any' && args.delay === '0') leaving.set(origin, [...(leaving.get(origin) ?? []), args.delegate]);
  }
  for (const [real, gone] of leaving)
    for (const who of gone) {
      if (!holdsAny(reals.get(real), who)) throw new Error(`${who} is not an Any, delay 0 delegate of ${real}`);
      // A pure proxy has no key: with no Any delegate left, its funds are lost forever.
      if (!reals.get(real).some((p) => p.isAny && !gone.includes(p.delegate))) throw new Error(`refusing: ${who} is the last Any, delay 0 delegate of ${real}`);
    }
  return [...reals].map(([real, delegates]) => ({ real, delegates }));
};

// Address names from the config. The vault's own accounts keep their labels.
let savedNames = {};

const labelsOf = ({ vault, controller, signers, signer }) =>
  new Map([
    ...Object.entries(savedNames).map(([name, address]) => [address, name]),
    ...signers.map((s, i) => [s, s === signer ? 'your Trezor signer' : `signer ${i + 1}`]),
    [controller, 'multisig'],
    ...(vault ? [[vault, 'vault']] : []),
  ]);

const labelled = (address, labels) => (labels.has(address) ? `${address} (${labels.get(address)})` : address);

const tao = (rao) => `${raoToTao(rao)} TAO`;
// Root (netuid 0) stake is TAO. The largest u64 means the whole position.
const stake = (rao, netuid) => `${BigInt(rao) === 2n ** 64n - 1n ? 'ALL' : raoToTao(rao)} ${netuid === '0' ? 'TAO' : 'alpha'}`;
const limitPrice = (a) => (a.originNetuid ? `${raoToTao(a.limitPrice)} (ratio of the 2 alpha prices)` : `${tao(a.limitPrice)} per alpha`);

const argText = (name, { args, kinds }, labels) => {
  const value = args[name];
  if (['account', 'address'].includes(kinds[name])) return labelled(value, labels);
  if (['value', 'amountStaked'].includes(name)) return `${tao(value)} (${value} rao)`;
  if (['amountUnstaked', 'alphaAmount'].includes(name)) return `${stake(value, args.netuid ?? args.originNetuid)} (${value} rao)`;
  return name === 'limitPrice' ? `${limitPrice(args)} (${value} rao)` : String(value);
};

// One line per call level: pallet.method(arg=value, …). The node's own reading only for a call this tool does not know.
const callLines = (calls, labels) =>
  calls.flatMap((c) => (c.known
    ? [{ depth: c.depth, name: c.name, args: Object.keys(c.args).map((name) => `${name}=${argText(name, c, labels)}`) }]
    : [...callTree(c.node)].map(({ call, depth }) => ({ depth: c.depth + depth, name: callName(call), args: callParts(call, (address) => labelled(address, labels)).args.map((a) => `${a.name}=${a.text}`) }))))
    .map(({ depth, name, args }) => oneLine(`${'  '.repeat(depth)}${name}(${args.join(', ')})`));

// Plain words for every call in pinned.mjs that acts.
const PLAIN_WORDS = {
  'balances.transferKeepAlive': (a, who) => `Transfer ${tao(a.value)} to ${who(a.dest)}`,
  'balances.transferAllowDeath': (a, who) => `Transfer ${tao(a.value)} to ${who(a.dest)}`,
  'balances.transferAll': (a, who) => `Transfer the WHOLE free balance to ${who(a.dest)}`,
  'subtensorModule.addStake': (a, who) => `Stake ${tao(a.amountStaked)} on subnet ${a.netuid}, hotkey ${who(a.hotkey)}`,
  'subtensorModule.removeStake': (a, who) => `Unstake ${stake(a.amountUnstaked, a.netuid)} from subnet ${a.netuid}, hotkey ${who(a.hotkey)}`,
  'subtensorModule.unstakeAll': (a, who) => `Unstake ALL from hotkey ${who(a.hotkey)}, on at most 16 subnets per call`,
  'subtensorModule.unstakeAllAlpha': (a, who) => `Unstake ALL alpha from hotkey ${who(a.hotkey)}, on at most 16 subnets per call, and stake it on root (subnet 0)`,
  'subtensorModule.moveStake': (a, who) => `Move ${stake(a.alphaAmount, a.originNetuid)} from hotkey ${who(a.originHotkey)} on subnet ${a.originNetuid} to hotkey ${who(a.destinationHotkey)} on subnet ${a.destinationNetuid}`,
  'subtensorModule.transferStake': (a, who) => `Give ${stake(a.alphaAmount, a.originNetuid)} of stake (hotkey ${who(a.hotkey)}, subnet ${a.originNetuid}) to coldkey ${who(a.destinationColdkey)} on subnet ${a.destinationNetuid}`,
  'subtensorModule.swapStake': (a, who) => `Swap ${stake(a.alphaAmount, a.originNetuid)} of hotkey ${who(a.hotkey)} from subnet ${a.originNetuid} to subnet ${a.destinationNetuid}`,
  'proxy.addProxy': (a, who) => `Add delegate ${who(a.delegate)} (${a.proxyType}, delay ${a.delay}) to the account`,
  'proxy.removeProxy': (a, who) => `Remove delegate ${who(a.delegate)} (${a.proxyType}, delay ${a.delay}) from the account`,
  'proxy.removeProxies': () => 'Remove EVERY delegate from the account',
  'proxy.createPure': (a) => `Create a pure proxy (${a.proxyType}, delay ${a.delay}, index ${a.index})`,
};
for (const name of ['addStake', 'removeStake', 'moveStake', 'swapStake']) PLAIN_WORDS[`subtensorModule.${name}Limit`] = PLAIN_WORDS[`subtensorModule.${name}`];

// These only run the calls inside them.
const WRAPPERS = ['proxy.proxy', 'utility.batch', 'utility.batchAll', 'utility.forceBatch'];
const actingCalls = (calls) => calls.filter(({ name }) => !WRAPPERS.includes(name));

// A stake call that trades TAO against alpha. Root (netuid 0) and moves inside one subnet do not trade.
const trades = ({ name, known, args }) =>
  known && name.startsWith('subtensorModule.') && args.netuid !== '0' && !(args.originNetuid && args.originNetuid === args.destinationNetuid);

// One sentence per call that acts, with the account it runs as.
const plainLines = (calls, labels) =>
  actingCalls(calls).map((c) => {
    const sentence = PLAIN_WORDS[c.name] && c.known
      ? PLAIN_WORDS[c.name](c.args, (address) => labelled(address, labels))
      : `${c.name} (NOT a call this tool knows: only the node says what it does)`;
    const price = !trades(c) ? '' : c.args.limitPrice ? ` (price limit ${limitPrice(c.args)}, partial fill ${c.args.allowPartial ? 'allowed' : 'NOT allowed'})` : ', at ANY price';
    return oneLine(`As ${labels.get(c.origin) ?? c.origin}: ${sentence}${price}`);
  });

const CHANGES_CONTROL = ['proxy.addProxy', 'proxy.removeProxy', 'proxy.removeProxies', 'balances.transferAll', 'balances.transferAllowDeath'];
const SIGNER_LABEL = /^(signer \d+|your Trezor signer)$/;

const WORSE = 1.1;

// Warns when a price limit protects nothing: it is more than 10% worse than the price now, or than the recent average.
// The average matters because a large trade just before yours can move the price now. Both prices are the node's word.
const limitWarnings = async (api, calls) => {
  const { subnetFastMovingPrice: fast, subnetMovingPrice: slow } = api.query.subtensorModule;
  const sources = {
    'the price now': async (netuid) => Number(await api.call.swapRuntimeApi.currentAlphaPrice(netuid)),
    'the recent average price': async (netuid) => {
      const recent = await fast?.(netuid);
      // Fixed point numbers: 64 and 32 fraction bits.
      return 1e9 * (recent?.isSome ? Number(recent.unwrap().bits) / 2 ** 64 : Number((await slow(netuid)).bits) / 2 ** 32);
    },
  };
  const warnings = [];
  for (const { name, args } of calls.filter(trades)) {
    if (!args.limitPrice) {
      warnings.push(`${name} has no price limit: it trades at ANY price`);
      continue;
    }
    for (const [source, read] of Object.entries(sources)) {
      const priceOf = async (netuid) => (netuid === '0' ? 1e9 : read(netuid));
      try {
        const price = args.originNetuid ? ((await priceOf(args.originNetuid)) / (await priceOf(args.destinationNetuid))) * 1e9 : await priceOf(args.netuid);
        if (!(price > 0 && price < Infinity)) throw new Error('no price');
        const worse = name.endsWith('addStakeLimit') ? Number(args.limitPrice) / price : price / Number(args.limitPrice);
        if (!(worse <= WORSE)) warnings.push(`${name}: the price limit ${limitPrice(args)} is more than 10% worse than ${source} (${raoToTao(Math.round(price))}): compare the price with a second source`);
      } catch {
        warnings.push(`${name}: ${source} is not available: check the price limit ${limitPrice(args)} yourself`);
      }
    }
  }
  return warnings;
};

const callWarnings = async (api, calls, { controller, vault, labels }) => {
  const acting = actingCalls(calls);
  const addresses = (c) => (c.known
    ? Object.keys(c.args).filter((name) => ['account', 'address'].includes(c.kinds[name])).map((name) => [c.args[name], `${c.name} ${name}`])
    : [...callTree(c.node)].flatMap(({ call }) => callParts(call).args.flatMap((a) => a.addresses.map((address) => [address, `${callName(call)} ${a.name}`]))));
  const toOneKey = acting.map((c) => [c.name, c.args.dest ?? c.args.destinationColdkey ?? (c.name === 'proxy.addProxy' ? c.args.delegate : undefined)]).filter(([, to]) => SIGNER_LABEL.test(labels.get(to)));
  return [...new Set([
    ...calls.filter((c) => !c.known).map((c) => `UNKNOWN CALL: only the node says what it does, and it CAN MOVE FUNDS. Do not sign unless you trust both the btcli computer and the node (${c.name})`),
    ...toOneKey.map(([name, to]) => `${name} gives funds or control to ${to} (${labels.get(to)}): ONE key controls that account, not the 2-of-3 multisig`),
    ...await limitWarnings(api, calls),
    ...calls.filter(({ name, args }) => name === 'proxy.proxy' && args.real !== vault).map(({ args }) => `the call runs as ${args.real}, which is NOT the configured vault ${vault ?? '(none given)'}`),
    ...acting.filter(({ origin }) => origin === controller).map(({ name }) => `${name} is NOT wrapped in proxy.proxy: it runs as the multisig itself, not as the vault`),
    ...calls.filter(({ name }) => CHANGES_CONTROL.includes(name)).map(({ name }) => `${name} changes who controls the account or moves its whole balance`),
    ...calls.flatMap(addresses).filter(([address]) => !labels.has(address)).map(([address, where]) => `unknown address ${address} (${where}): check every character`),
  ])];
};

// The lines to check before signing: what the call does, every argument, and the warnings.
const describe = async (api, calls, { controller, vault, labels }) => {
  const under = (head, lines) => lines.map((line, i) => `${i ? ' '.repeat(10) : head.padEnd(10)} ${line}`);
  return [
    ...under('does', plainLines(calls, labels)),
    ...under('call', callLines(calls, labels)),
    ...(await callWarnings(api, calls, { controller, vault, labels })).map((warning) => `WARNING    ${warning}`),
  ];
};

const pendingLine = async (api, { callHash, op }, { controller, labels }) => {
  const bytes = await findOpenedCall(api, op.when, callHash);
  const head = `- hash ${callHash} opened at ${op.when.height}-${op.when.index} by ${labelled(encodeAddress(op.depositor, SS58), labels)}, ${op.approvals.length} approvals`;
  if (!bytes) return `${head}\n  call data not found on chain`;
  try {
    const calls = decodeCall(api, bytes, controller);
    return [head, ...plainLines(calls, labels), callLines(calls, labels).map((line) => line.trim()).join(' > ')].join('\n  ');
  } catch (e) {
    return `${head}\n  ${oneLine(e.message)}`;
  }
};

// Names a module error (pallet.Error) when the runtime knows it.
const errorText = (api, error) => {
  if (!error.isModule) return oneLine(error.toString());
  const { section, name, docs } = api.registry.findMetaError(error.asModule);
  return oneLine(`${section}.${name} (${docs.join(' ').trim()})`);
};

const UTILITY_FAILURES = ['BatchInterrupted', 'ItemFailed', 'BatchCompletedWithErrors'];

const isDispatchError = (field) => typeof field.isModule === 'boolean';

const failureText = (api, { section, method, data }) =>
  `${section}.${method} ${data.map((field) => (field.isErr ? errorText(api, field.asErr) : isDispatchError(field) ? errorText(api, field) : field.toString())).join(' ')}`.trim();

// Returns true when this signature executed the call.
const reportMultisig = async (api, blockNumber, { controller, signer, callHash }) => {
  const events = await (await api.at(await api.rpc.chain.getBlockHash(blockNumber))).query.system.events();
  const mine = events.filter(({ event }) =>
    event.section === 'multisig' && event.data.multisig && encodeAddress(event.data.multisig, SS58) === controller &&
    event.data.approving?.eq(signer) && event.data.callHash.toHex() === callHash);
  if (!mine.length) throw new Error(`no multisig event for ${controller} by ${signer} in block ${blockNumber}`);
  for (const { event } of mine) print(`${event.method} ${JSON.stringify(event.data.toHuman())}`);
  const failed = mine.find(({ event }) => api.events.multisig.MultisigExecuted.is(event) && event.data.result.isErr);
  if (failed) throw new Error(`vault call executed but FAILED: ${errorText(api, failed.event.data.result.asErr)}`);
  // A failed inner call still yields MultisigExecuted Ok; an Err result or a utility failure event carries the error.
  const failures = events.filter(({ phase, event }) =>
    phase.eq(mine[0].phase) && (event.data.some((field) => field.isErr === true) || (event.section === 'utility' && UTILITY_FAILURES.includes(event.method))));
  if (failures.length) throw new Error(`inner call FAILED: ${failures.map(({ event }) => failureText(api, event)).join('; ')}`);
  return mine.some(({ event }) => api.events.multisig.MultisigExecuted.is(event));
};

// Shows the summary and waits for the Trezor. The node is disconnected first, so it cannot change the screen while you read.
// Returns the receipt and a new connection.
const showAndSend = async (api, { from, data, summary }) => {
  muteLibraries(true);
  await api.disconnect();
  print(summary);
  const receipt = await send({ net: opt.net, from, to: PROXY_PRECOMPILE, data, summary });
  muteLibraries(false);
  return { receipt, after: await connect(opt.net) };
};

// Shows the summary, sends as_multi through the Trezor, then checks the result.
const signAsMulti = async (api, { from, signer, signers, threshold, reals, bytes, callSummary, mayOpen }) => {
  const controller = multisigAddress(signers, threshold);
  const { callHash, pending, asMulti } = await buildAsMulti(api, { signers, threshold, signer, bytes });
  if (!pending && !mayOpen) throw new Error(`call ${callHash} is no longer pending`);
  const approvals = pending ? pending.approvals.length : 0;
  const action = approvals + 1 >= threshold ? 'EXECUTE' : pending ? 'APPROVE' : 'OPEN';
  if (!pending) print('warning: no open call found; the Trezor signer will open it and pay the deposit');
  const summary = [
    `controller ${controller} (${threshold}-of-${signers.length} multisig)`,
    ...reals.flatMap(({ real, delegates }) => [
      `real       ${real} (the call runs as this account)`,
      `delegates  ${delegates.map(delegateLine).join(', ')}`,
      delegates.length > 1 && `WARNING    ${real} has ${delegates.length} delegates; EACH ONE can move its funds`,
    ]),
    `signers    ${signers.join(', ')}`,
    `signing as ${signer} (trezor-signer)`,
    `action     ${action} (${approvals}/${threshold} approvals before this)`,
    `timepoint  ${pending ? `${pending.when.height}-${pending.when.index}` : 'none (opens new call)'}`,
    `call hash  ${callHash}   <- must match the other signer`,
    ...callSummary,
  ].filter(Boolean).map(oneLine).join('\n');
  const { receipt, after } = await showAndSend(api, { from, data: proxyCallData(signer, asMulti), summary });
  const executed = await reportMultisig(after, receipt.blockNumber, { controller, signer, callHash });
  return { executed, receipt, after, approvals: approvals + 1 };
};

const commands = {
  mirror: async ([h160]) => print(mirrorOf(h160)),

  address: async () => print(multisigAddress(signersOpt(), thresholdOpt())),

  'create-signer': async () => {
    const from = need('from');
    const spawner = mirrorOf(from);
    const api = await connect(opt.net);
    try {
      const summary = `create trezor-signer (pure proxy, type Any, delay 0, index ${opt.index})\nspawner mirror ${spawner}`;
      const { receipt, after } = await showAndSend(api, { from, data: createPureProxyData(Number(opt.index)), summary });
      const pure = await findPureCreated(after, receipt.blockNumber, spawner, Number(opt.index));
      await assertAnyDelegate(after, pure.pure, spawner);
      print('\nRECORD THIS (needed to kill it later):');
      print(JSON.stringify({ trezorSigner: pure.pure, spawner, h160: from, ...pure }, null, 2));
    } finally {
      await api.disconnect();
    }
  },

  pending: async () => {
    const api = await connect(opt.net);
    try {
      const multisig = multisigAddress(signersOpt(), thresholdOpt());
      const open = await pendingCalls(api, multisig);
      print(`multisig ${multisig}: ${open.length} pending`);
      for (const { callHash, op } of open)
        print(`- hash ${callHash} opened at ${op.when.height}-${op.when.index} by ${encodeAddress(op.depositor, SS58)}, ${op.approvals.length} approvals`);
    } finally {
      await api.disconnect();
    }
  },

  delegates: async ([account]) => {
    if (!account) throw new Error(`<ss58> is required\n\n${USAGE}`);
    const real = ss58Of(account);
    const api = await connect(opt.net);
    try {
      const proxies = await proxiesOf(api, real);
      const { data } = await api.query.system.account(real);
      print(`${real}: ${raoToTao(data.free)} TAO free, ${proxies.length} delegates`);
      for (const p of proxies) print(`- ${delegateLine(p)}`);
    } finally {
      await api.disconnect();
    }
  },

  sign: async () => {
    const from = need('from');
    const signer = ss58Of(need('signer'));
    const signers = signersOpt();
    const threshold = thresholdOpt();
    if (!signers.includes(signer)) throw new Error(`--signer ${signer} is not in --signers`);
    const kinds = Object.keys(innerCalls).filter((k) => opt[k]);
    if (kinds.length !== 1) throw new Error(`give exactly one of ${Object.keys(innerCalls).map((k) => `--${k}`).join(', ')}\n\n${USAGE}`);
    const [kind] = kinds;
    const real = opt['proxy-for'] && ss58Of(opt['proxy-for']);
    if (kind === 'create-vault' && real) throw new Error('--create-vault is not allowed with --proxy-for');
    if (kind.endsWith('-delegate') && !real) throw new Error(`--${kind} requires --proxy-for`);
    const controller = multisigAddress(signers, threshold);
    const api = await connect(opt.net);
    try {
      const inner = innerCalls[kind](api);
      const bytes = real ? encodeProxy(real, inner) : inner;
      const calls = decodeCall(api, bytes, controller);
      const reals = await checkAccounts(api, { from, signer, controller, calls });
      const callSummary = await describe(api, calls, { controller, vault: real, labels: labelsOf({ vault: real, controller, signers, signer }) });
      const { executed, receipt, after } = await signAsMulti(api, { from, signer, signers, threshold, reals, bytes, callSummary, mayOpen: true });
      if (kind !== 'create-vault') return;
      if (!executed) return print('\nvault not created yet: RECORD THIS prints for the executing signer');
      const { pure: vault, ...created } = await findPureCreated(after, receipt.blockNumber, controller, Number(opt.index));
      await assertAnyDelegate(after, vault, controller);
      print('\nRECORD THIS (needed to kill it later):');
      print(JSON.stringify({ vault, controller, ...created }, null, 2));
    } finally {
      await api.disconnect();
    }
  },

  approve: async () => {
    const from = need('from');
    const signer = ss58Of(need('signer'));
    const signers = signersOpt();
    const threshold = thresholdOpt();
    if (!signers.includes(signer)) throw new Error(`--signer ${signer} is not in --signers`);
    const vault = opt['proxy-for'] && ss58Of(opt['proxy-for']);
    const controller = multisigAddress(signers, threshold);
    const labels = labelsOf({ vault, controller, signers, signer });
    const api = await connect(opt.net);
    try {
      const open = await pendingCalls(api, controller);
      if (!open.length) return print(`multisig ${controller}: no pending calls`);
      const wanted = opt.hash ? open.filter((p) => p.callHash === opt.hash.toLowerCase()) : open;
      if (wanted.length !== 1) {
        print(`multisig ${controller}: ${open.length} pending`);
        for (const p of open) print(await pendingLine(api, p, { controller, labels }));
        throw new Error(wanted.length ? 'more than one pending call: run again with --hash <0x…>' : `no pending call with hash ${opt.hash}`);
      }
      const [{ callHash, op }] = wanted;
      const bytes = opt.call ? hexToU8a(opt.call) : await findOpenedCall(api, op.when, callHash);
      if (!bytes) throw new Error(`the call data of ${callHash} was not found on chain (block ${op.when.height}, extrinsic ${op.when.index}). Possible causes: the call is older than this node keeps (about 10 hours on mainnet), the opener used the MEV shield, used approve_as_multi (hash only), or is a Trezor signer (the call is inside an EVM transaction). Pass --call <0xhex>, or cancel the call and open it again with btcli and --no-mev-shield.`);
      if (hashOf(bytes) !== callHash) throw new Error(`--call has hash ${hashOf(bytes)}; the pending call is ${callHash}`);
      const calls = decodeCall(api, bytes, controller);
      const reals = await checkAccounts(api, { from, signer, controller, calls });
      const opener = `${labelled(encodeAddress(op.depositor, SS58), labels)} at ${op.when.height}-${op.when.index}`;
      const callSummary = [
        `source     ${opt.call ? '--call' : 'read from the chain'}: its hash equals the pending call hash (opened by ${opener})`,
        ...await describe(api, calls, { controller, vault, labels }),
      ];
      const { executed, approvals } = await signAsMulti(api, { from, signer, signers, threshold, reals, bytes, callSummary });
      if (!executed) print(`\napproved, NOT executed: ${approvals}/${threshold} approvals. Another signer must approve.`);
    } finally {
      await api.disconnect();
    }
  },

  info: async () => {
    const vault = ss58Of(need('proxy-for'));
    const signers = signersOpt();
    const controller = multisigAddress(signers, thresholdOpt());
    const labels = labelsOf({ vault, controller, signers, signer: opt.signer });
    const api = await connect(opt.net);
    try {
      const proxies = await proxiesOf(api, vault);
      const { data } = await api.query.system.account(vault);
      print(`vault ${vault}: ${raoToTao(data.free)} TAO free, ${raoToTao(data.reserved)} TAO reserved, ${proxies.length} delegates`);
      for (const p of proxies) print(`- ${labelled(p.delegate, labels)} (${p.type}, delay ${p.delay})`);
      const stakes = await api.call.stakeInfoRuntimeApi?.getStakeInfoForColdkey?.(vault);
      if (!stakes) print('stake: not available on this chain');
      else {
        const held = stakes.filter((s) => s.stake.toString() !== '0');
        print(`stake: ${held.length} positions`);
        for (const s of held) print(`- netuid ${s.netuid} hotkey ${labelled(encodeAddress(s.hotkey, SS58), labels)}: ${raoToTao(s.stake.toString())} ${Number(s.netuid) === 0 ? 'TAO' : 'alpha'}`);
      }
      const open = await pendingCalls(api, controller);
      print(`multisig ${controller}: ${open.length} pending`);
      for (const p of open) print(await pendingLine(api, p, { controller, labels }));
    } finally {
      await api.disconnect();
    }
  },

  guide: async () => {
    const page = fileURLToPath(new URL('./handbook.html', import.meta.url));
    print(`cheat sheet: ${page}`);
    const opener = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [page], { stdio: 'ignore', detached: true });
    await new Promise((done) => opener.once('spawn', () => done(opener.unref())).once('error', () => done(print('no browser opener found: open that file by hand'))));
  },

  check: async () => {
    const from = need('from');
    const signer = ss58Of(need('signer'));
    const signers = signersOpt();
    const threshold = thresholdOpt();
    const vault = ss58Of(need('proxy-for'));
    const mirror = mirrorOf(from);
    const controller = multisigAddress(signers, threshold);
    print([
      `net        ${opt.net}`,
      `trezor     ${from} (EVM address of the Trezor)`,
      `mirror     ${mirror} (ss58 mirror of trezor; pays the fees)`,
      `signer     ${signer} (pure proxy the Trezor controls)`,
      `signers    ${signers.join(', ')}`,
      `threshold  ${threshold} of ${signers.length}`,
      `multisig   ${controller} (from signers and threshold)`,
      `vault      ${vault} (pure proxy that holds the funds)`,
    ].join('\n'));
    const api = await connect(opt.net);
    try {
      const [ofSigner, ofVault, ofMultisig, ofMirror] = await Promise.all([signer, vault, controller, mirror].map((a) => proxiesOf(api, a)));
      const others = signers.filter((s) => s !== signer);
      const ofOthers = await Promise.all(others.map((s) => proxiesOf(api, s)));
      const found = (proxies) => `found: ${proxies.map(delegateLine).join(', ') || 'none'}`;
      const checks = [
        [signers.includes(signer), 'signer is one of signers', ''],
        [ofSigner.length === 1 && ofSigner[0].isAny && ofSigner[0].delegate === mirror, 'the only delegate of signer is the mirror (Any, delay 0)', found(ofSigner)],
        [ofVault.length === 1 && ofVault[0].isAny && ofVault[0].delegate === controller, 'the only delegate of vault is the multisig (Any, delay 0)', found(ofVault)],
        // A delegate here could act alone in place of the multisig or the Trezor.
        [!ofMultisig.length, 'multisig has no delegate', found(ofMultisig)],
        [!ofMirror.length, 'mirror has no delegate', found(ofMirror)],
        ...others.map((s, i) => [!ofOthers[i].length, `signer ${signers.indexOf(s) + 1} (${s}) has no delegate`, found(ofOthers[i])]),
      ];
      for (const [ok, what, detail] of checks) print(ok ? `OK    ${what}` : `FAIL  ${what} ${detail}`);
      for (const [label, account] of [['vault', vault], ['mirror', mirror], ['multisig', controller]]) {
        const { data } = await api.query.system.account(account);
        print(`${label.padEnd(10)} ${raoToTao(data.free)} TAO free, ${raoToTao(data.reserved)} TAO reserved`);
      }
      if (checks.some(([ok]) => !ok)) throw new Error('check FAILED');
    } finally {
      await api.disconnect();
    }
  },
};

commands.import = ([name, envPath, ...extra]) => {
  if (extra.length) throw new Error(`unexpected argument ${extra[0]}\n\n${USAGE}`);
  const { path, multisig, checkedM } = importVault(name, envPath, opt.net);
  print(`vault ${name} added to ${path}`);
  print(`multisig   ${multisig} (${checkedM ? 'equals M' : 'no M in the file: compare it yourself'})`);
  print(`next       vault check ${name}`);
};
commands['config-check'] = commands.check;
const VAULT_COMMANDS = ['approve', 'info', 'check', 'config-check'];

const [cmd, ...rest] = positionals;
const wantsHelp = opt.help || cmd === 'help' || !cmd;
if (wantsHelp || !commands[cmd]) {
  print(USAGE);
  process.exit(wantsHelp ? 0 : 1);
}
if (VAULT_COMMANDS.includes(cmd) && rest.length) {
  const name = rest.shift();
  if (opt.vault !== undefined && opt.vault !== name) throw new Error(`vault ${name} conflicts with --vault ${opt.vault}`);
  opt.vault = name;
}
if (rest.length && VAULT_COMMANDS.includes(cmd)) throw new Error(`unexpected argument ${rest[0]}\n\n${USAGE}`);
if (opt.vault) {
  const saved = loadVault(opt.vault);
  savedNames = saved.names;
  for (const [flag, value] of Object.entries(vaultFlags(saved))) {
    if (opt[flag] !== undefined && opt[flag] !== value) throw new Error(`--${flag} ${opt[flag]} conflicts with vault "${opt.vault}" (${flag} ${value})`);
    opt[flag] = value;
  }
}
opt.net ??= 'main';
opt.threshold ??= '2';
opt.index ??= '0';
if (opt.net !== 'test' && opt.net !== 'main') throw new Error('--net must be test or main');
await commands[cmd](rest);
process.exit(0);
