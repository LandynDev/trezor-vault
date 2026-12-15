#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { encodeAddress } from '@polkadot/util-crypto';
import {
  PROXY_PRECOMPILE, PROXY_TYPE_ANY, SS58, buildAsMulti, callName, callParts, callTree, connect, createPureProxyData, describeCall,
  findOpenedCall, findPureCreated, mirrorOf, multisigAddress, oneLine, pendingCalls, proxiesOf, proxyCallData,
  raoToTao, ss58Of, taoToRao,
} from './chain.mjs';
import { importVault, loadVault, vaultFlags } from './config.mjs';
import { unpinnedCalls } from './pinned.mjs';
import { send } from './send.mjs';

const USAGE = `usage: vault <command> [--net main|test] (default main)

Daily use, N = vault name in ~/.trezor-vault/vaults.json:
  approve N [--hash <0x…>] [--call <0xhex>]             approve the open call of vault N; shows it in plain words first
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
  },
});

const need = (name) => {
  if (!opt[name]) throw new Error(`--${name} is required\n\n${USAGE}`);
  return opt[name];
};
const signersOpt = () => need('signers').split(',').map((s) => ss58Of(s.trim()));
const thresholdOpt = () => Number(opt.threshold);

const innerCalls = {
  'transfer-to': (api) => api.tx.balances.transferKeepAlive(ss58Of(opt['transfer-to']), taoToRao(need('amount'))),
  'create-vault': (api) => api.tx.proxy.createPure('Any', 0, Number(opt.index)),
  'add-delegate': (api) => api.tx.proxy.addProxy(ss58Of(opt['add-delegate']), 'Any', 0),
  'remove-delegate': (api) => api.tx.proxy.removeProxy(ss58Of(opt['remove-delegate']), 'Any', 0),
  call: (api) => api.tx(api.createType('Call', opt.call)),
};

const delegateLine = (p) => `${p.delegate} (${p.type}, delay ${p.delay})`;

const assertAnyDelegate = async (api, real, delegate) => {
  const proxies = await proxiesOf(api, real);
  // Exactly one delegate: any extra delegate could act in its place.
  const ok = proxies.length === 1 && proxies[0].delegate === delegate && proxies[0].isAny;
  if (!ok) throw new Error(`${real} must have exactly one proxy: ${delegate} (Any, delay 0). Found: ${proxies.map(delegateLine).join(', ') || 'none'}`);
};

// Checks every account the call depends on, at every depth. Returns each proxied account with its delegates.
const checkAccounts = async (api, { from, signer, controller, call }) => {
  await assertAnyDelegate(api, signer, mirrorOf(from));
  const holdsAny = (delegates, who) => delegates.some((p) => p.isAny && p.delegate === who);
  const reals = new Map();
  const leaving = new Map();
  for (const { call: c, origin, real } of callTree(call, controller)) {
    // A pure proxy has no key: killing it loses its funds forever.
    if (['proxy.killPure', 'proxy.killSafePure'].includes(callName(c))) throw new Error(`refusing: ${callName(c)} destroys the account that runs it`);
    const removesAll = api.tx.proxy.removeProxies.is(c);
    const removesAny = api.tx.proxy.removeProxy.is(c) && c.args[1].index === PROXY_TYPE_ANY && c.args[2].isZero();
    const changesReal = real !== undefined || ((removesAll || removesAny) && origin !== controller);
    if (changesReal && !origin) throw new Error(`refusing: cannot tell which account runs ${callName(c)}`);
    if (real === null) throw new Error('proxy.proxy real must be a plain account id');
    if (real) {
      if (!reals.has(real)) reals.set(real, await proxiesOf(api, real));
      if (!holdsAny(reals.get(real), origin)) throw new Error(`${origin} is not an Any, delay 0 delegate of ${real}`);
    }
    if (!changesReal || real) continue;
    if (removesAll) throw new Error(`refusing: proxy.removeProxies removes every delegate of ${origin}`);
    leaving.set(origin, [...(leaving.get(origin) ?? []), callParts(c).args[0].addresses[0]]);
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
// One line per call level: pallet.method(arg=value, …).
const callLines = (call, labels) =>
  [...callTree(call)].map(({ call: c, depth }) =>
    oneLine(`${'  '.repeat(depth)}${callName(c)}(${callParts(c, (address) => labelled(address, labels)).args.map((a) => `${a.name}=${a.text}`).join(', ')})`));

const argsOf = (call) => Object.fromEntries(call.meta.args.map(({ name }, i) => [name.toString(), call.args[i]]));

// Plain words for the common calls, from the same decoded arguments as the call lines.
const PLAIN_WORDS = {
  'balances.transferKeepAlive': (a, w) => `Transfer ${w.tao(a.value)} to ${w.who(a.dest)}`,
  'balances.transferAllowDeath': (a, w) => `Transfer ${w.tao(a.value)} to ${w.who(a.dest)}`,
  'balances.transferAll': (a, w) => `Transfer the WHOLE free balance to ${w.who(a.dest)}`,
  'subtensorModule.addStake': (a, w) => `Stake ${w.tao(a.amountStaked)} on subnet ${a.netuid}, hotkey ${w.who(a.hotkey)}${w.noLimit(a)}`,
  'subtensorModule.addStakeLimit': (a, w) => `Stake ${w.tao(a.amountStaked)} on subnet ${a.netuid}, hotkey ${w.who(a.hotkey)} ${w.limit(a)}`,
  'subtensorModule.removeStake': (a, w) => `Unstake ${w.stake(a.amountUnstaked, a.netuid)} from subnet ${a.netuid}, hotkey ${w.who(a.hotkey)}${w.noLimit(a)}`,
  'subtensorModule.removeStakeLimit': (a, w) => `Unstake ${w.stake(a.amountUnstaked, a.netuid)} from subnet ${a.netuid}, hotkey ${w.who(a.hotkey)} ${w.limit(a)}`,
  'subtensorModule.unstakeAll': (a, w) => `Unstake EVERYTHING from hotkey ${w.who(a.hotkey)}, on every subnet${w.noLimit(a)}`,
  'subtensorModule.unstakeAllAlpha': (a, w) => `Unstake ALL alpha from hotkey ${w.who(a.hotkey)}, on every subnet, and stake it on root (subnet 0)${w.noLimit(a)}`,
  'subtensorModule.moveStake': (a, w) => `Move ${w.stake(a.alphaAmount, a.originNetuid)} from hotkey ${w.who(a.originHotkey)} on subnet ${a.originNetuid} to hotkey ${w.who(a.destinationHotkey)} on subnet ${a.destinationNetuid}${w.noLimit(a)}`,
  'subtensorModule.transferStake': (a, w) => `Give ${w.stake(a.alphaAmount, a.originNetuid)} of stake (hotkey ${w.who(a.hotkey)}, subnet ${a.originNetuid}) to coldkey ${w.who(a.destinationColdkey)} on subnet ${a.destinationNetuid}${w.noLimit(a)}`,
  'subtensorModule.swapStake': (a, w) => `Swap ${w.stake(a.alphaAmount, a.originNetuid)} of hotkey ${w.who(a.hotkey)} from subnet ${a.originNetuid} to subnet ${a.destinationNetuid}${w.noLimit(a)}`,
  'subtensorModule.swapStakeLimit': (a, w) => `Swap ${w.stake(a.alphaAmount, a.originNetuid)} of hotkey ${w.who(a.hotkey)} from subnet ${a.originNetuid} to subnet ${a.destinationNetuid} ${w.limit(a)}`,
  'proxy.addProxy': (a, w) => `Add delegate ${w.who(a.delegate)} (${a.proxyType.type}, delay ${a.delay}) to the account`,
  'proxy.removeProxy': (a, w) => `Remove delegate ${w.who(a.delegate)} (${a.proxyType.type}, delay ${a.delay}) from the account`,
};

// Only these run the calls inside them and do nothing else.
const WRAPPERS = ['proxy.proxy', 'utility.batch', 'utility.batchAll', 'utility.forceBatch'];
const actingCalls = (nodes) => nodes.filter(({ call: c }) => !WRAPPERS.includes(callName(c)));

// True when a stake call trades TAO or alpha at any price. Root (netuid 0) and moves inside one subnet do not trade.
const hasNoPriceLimit = (call) => {
  if (!/^subtensorModule\.(addStake|removeStake|unstakeAll|unstakeAllAlpha|moveStake|transferStake|swapStake)(Limit)?$/.test(callName(call))) return false;
  const { netuid, originNetuid, destinationNetuid, limitPrice } = argsOf(call);
  if (netuid?.toString() === '0' || (originNetuid && originNetuid.eq(destinationNetuid))) return false;
  // A limit of 0 (sell, swap) or the maximum (buy) stops nothing.
  return !limitPrice || limitPrice.isZero() || /^1844674407370955\d{4}$/.test(limitPrice.toString());
};

// One sentence per call that acts, with the account it runs as. A call with no sentence shows its name.
const plainLines = (call, { controller, labels }) => {
  const unpinned = unpinnedCalls(call);
  const wordsFor = (c) => ({
    tao: (rao) => `${raoToTao(rao.toString())} TAO`,
    stake: (rao, netuid) => `${raoToTao(rao.toString())} ${Number(netuid) === 0 ? 'TAO' : 'alpha'}`,
    limit: (a) => `(price limit ${a.originNetuid ? `${raoToTao(a.limitPrice.toString())} as a ratio` : `${raoToTao(a.limitPrice.toString())} TAO per alpha`}, partial fill ${a.allowPartial.isTrue ? 'allowed' : 'NOT allowed'})`,
    noLimit: () => (hasNoPriceLimit(c) ? ', at ANY price' : ''),
    who: (account) => labelled(encodeAddress(account.type === 'Id' ? account.value : account, SS58), labels),
  });
  const runsAs = (origin) => (origin ? `As ${labels.get(origin) ?? origin}` : 'As an UNKNOWN account');
  return actingCalls([...callTree(call, controller)]).map(({ call: c, origin }) => {
    const sentence = unpinned.has(c) ? null : PLAIN_WORDS[callName(c)]?.(argsOf(c), wordsFor(c));
    return oneLine(`${runsAs(origin)}: ${sentence ?? `${callName(c)} (NOT a call this tool knows: read the WARNING and the call lines)`}`);
  });
};

const CONTROL_CALLS = ['proxy.addProxy', 'proxy.removeProxy', 'proxy.removeProxies', 'proxy.killPure', 'proxy.killSafePure', 'multisig.cancelAsMulti', 'balances.transferAll', 'balances.transferAllowDeath'];
// Every coldkey swap call: announce, swap, schedule, dispute, reset, clear.
const changesControl = (call) => CONTROL_CALLS.includes(callName(call)) || /^subtensorModule\.\w*(swapColdkey|coldkeySwap)/i.test(callName(call));

const callWarnings = (call, { controller, vault, labels }) => {
  const nodes = [...callTree(call, controller)];
  const acting = actingCalls(nodes);
  const signerLabels = /^(signer \d+|your Trezor signer)$/;
  const receiver = (c) => (/^balances\.transfer|^subtensorModule\.transferStake$/.test(callName(c)) ? callParts(c).args[0].addresses[0] : undefined);
  return [...new Set([
    ...[...unpinnedCalls(call)].map((c) => `${callName(c)} is not a call this tool knows. Only the node says what it does, and it CAN MOVE FUNDS. Sign only if you opened exactly this call`),
    ...acting.filter(({ call: c }) => signerLabels.test(labels.get(receiver(c)))).map(({ call: c }) => `${callName(c)} sends to ${receiver(c)} (${labels.get(receiver(c))}): ONE key controls that account, not the 2-of-3 multisig`),
    ...acting.filter(({ call: c }) => hasNoPriceLimit(c)).map(({ call: c }) => `${callName(c)} has no price limit: it trades at ANY price`),
    ...nodes.filter(({ real }) => real !== undefined && real !== vault).map(({ real }) => `the call runs as ${real}, which is NOT the configured vault ${vault ?? '(none given)'}`),
    ...acting.filter(({ origin }) => origin === controller).map(({ call: c }) => `${callName(c)} is NOT wrapped in proxy.proxy: it runs as the multisig itself, not as the vault`),
    ...acting.filter(({ origin }) => !origin).map(({ call: c }) => `${callName(c)} runs as an account that this tool cannot name`),
    ...nodes.filter(({ call: c }) => changesControl(c)).map(({ call: c }) => `${callName(c)} changes who controls the account or moves its whole balance`),
    ...nodes.flatMap(({ call: c }) => callParts(c).args.flatMap((a) => a.addresses.filter((address) => !labels.has(address))
      .map((address) => `unknown address ${address} (${callName(c)} ${a.name}): check every character`))),
  ])].map(oneLine);
};

const pendingLine = async (api, { callHash, op }, { controller, labels }) => {
  const call = await findOpenedCall(api, op.when, callHash);
  const head = `- hash ${callHash} opened at ${op.when.height}-${op.when.index} by ${labelled(encodeAddress(op.depositor, SS58), labels)}, ${op.approvals.length} approvals`;
  if (!call) return `${head}\n  call data not found on chain`;
  let words;
  try {
    words = plainLines(call, { controller, labels });
  } catch (e) {
    words = [e.message];
  }
  return [head, ...words, callLines(call, labels).map((line) => line.trim()).join(' > ')].join('\n  ');
};

// Names a module error (pallet.Error) when the runtime knows it.
const errorText = (api, error) => {
  if (!error.isModule) return error.toString();
  const { section, name, docs } = api.registry.findMetaError(error.asModule);
  return `${section}.${name} (${docs.join(' ').trim()})`;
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
  for (const { event } of mine) console.log(`${event.method} ${JSON.stringify(event.data.toHuman())}`);
  const failed = mine.find(({ event }) => api.events.multisig.MultisigExecuted.is(event) && event.data.result.isErr);
  if (failed) throw new Error(`vault call executed but FAILED: ${errorText(api, failed.event.data.result.asErr)}`);
  // A failed inner call still yields MultisigExecuted Ok; an Err result or a utility failure event carries the error.
  const failures = events.filter(({ phase, event }) =>
    phase.eq(mine[0].phase) && (event.data.some((field) => field.isErr === true) || (event.section === 'utility' && UTILITY_FAILURES.includes(event.method))));
  if (failures.length) throw new Error(`inner call FAILED: ${failures.map(({ event }) => failureText(api, event)).join('; ')}`);
  return mine.some(({ event }) => api.events.multisig.MultisigExecuted.is(event));
};

// Shows the summary, sends as_multi through the Trezor, then checks the result.
const signAsMulti = async (api, { from, signer, signers, threshold, reals, call, callSummary, mayOpen }) => {
  const controller = multisigAddress(signers, threshold);
  const { callHash, pending, asMulti } = await buildAsMulti(api, { signers, threshold, signer, call });
  if (!pending && !mayOpen) throw new Error(`call ${callHash} is no longer pending`);
  const approvals = pending ? pending.approvals.length : 0;
  const action = approvals + 1 >= threshold ? 'EXECUTE' : pending ? 'APPROVE' : 'OPEN';
  if (!pending) console.warn('warning: no open call found; the Trezor signer will open it and pay the deposit');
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
  ].filter(Boolean).join('\n');
  console.log(summary);
  const receipt = await send({ net: opt.net, from, to: PROXY_PRECOMPILE, data: proxyCallData(signer, asMulti), summary });
  const executed = await reportMultisig(api, receipt.blockNumber, { controller, signer, callHash });
  return { executed, receipt, approvals: approvals + 1 };
};

const commands = {
  mirror: async ([h160]) => console.log(mirrorOf(h160)),

  address: async () => console.log(multisigAddress(signersOpt(), thresholdOpt())),

  'create-signer': async () => {
    const from = need('from');
    const spawner = mirrorOf(from);
    const api = await connect(opt.net);
    try {
      const summary = `create trezor-signer (pure proxy, type Any, delay 0, index ${opt.index})\nspawner mirror ${spawner}`;
      console.log(summary);
      const receipt = await send({ net: opt.net, from, to: PROXY_PRECOMPILE, data: createPureProxyData(Number(opt.index)), summary });
      const pure = await findPureCreated(api, receipt.blockNumber, spawner, Number(opt.index));
      await assertAnyDelegate(api, pure.pure, spawner);
      console.log('\nRECORD THIS (needed to kill it later):');
      console.log(JSON.stringify({ trezorSigner: pure.pure, spawner, h160: from, ...pure }, null, 2));
    } finally {
      await api.disconnect();
    }
  },

  pending: async () => {
    const api = await connect(opt.net);
    try {
      const multisig = multisigAddress(signersOpt(), thresholdOpt());
      const open = await pendingCalls(api, multisig);
      console.log(`multisig ${multisig}: ${open.length} pending`);
      for (const { callHash, op } of open)
        console.log(`- hash ${callHash} opened at ${op.when.height}-${op.when.index} by ${encodeAddress(op.depositor, SS58)}, ${op.approvals.length} approvals`);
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
      console.log(`${real}: ${raoToTao(data.free)} TAO free, ${proxies.length} delegates`);
      for (const p of proxies) console.log(`- ${delegateLine(p)}`);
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
      const call = real ? api.tx.proxy.proxy(real, null, inner) : inner;
      const reals = await checkAccounts(api, { from, signer, controller, call: call.method });
      const callSummary = [
        `call       ${describeCall(inner)}`,
        kind === 'transfer-to' && `amount     ${raoToTao(taoToRao(opt.amount))} TAO`,
        ...[...unpinnedCalls(call.method)].map((c) => `WARNING    ${oneLine(callName(c))} is not a call this tool knows. Only the node says what it does`),
      ];
      const { executed, receipt } = await signAsMulti(api, { from, signer, signers, threshold, reals, call, callSummary, mayOpen: true });
      if (kind !== 'create-vault') return;
      if (!executed) return console.log('\nvault not created yet: RECORD THIS prints for the executing signer');
      const { pure: vault, ...created } = await findPureCreated(api, receipt.blockNumber, controller, Number(opt.index));
      await assertAnyDelegate(api, vault, controller);
      console.log('\nRECORD THIS (needed to kill it later):');
      console.log(JSON.stringify({ vault, controller, ...created }, null, 2));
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
      if (!open.length) return console.log(`multisig ${controller}: no pending calls`);
      const wanted = opt.hash ? open.filter((p) => p.callHash === opt.hash.toLowerCase()) : open;
      if (wanted.length !== 1) {
        console.log(`multisig ${controller}: ${open.length} pending`);
        for (const p of open) console.log(await pendingLine(api, p, { controller, labels }));
        throw new Error(wanted.length ? 'more than one pending call: run again with --hash <0x…>' : `no pending call with hash ${opt.hash}`);
      }
      const [{ callHash, op }] = wanted;
      const found = opt.call ? api.createType('Call', opt.call) : await findOpenedCall(api, op.when, callHash);
      if (!found) throw new Error(`the call data of ${callHash} was not found on chain (block ${op.when.height}, extrinsic ${op.when.index}).\nPossible causes: the call is older than this node keeps (about 10 hours on mainnet), the opener used the MEV shield, used approve_as_multi (hash only), or is a Trezor signer (the call is inside an EVM transaction).\nPass --call <0xhex>, or cancel the call and open it again with btcli and --no-mev-shield.`);
      if (found.hash.toHex() !== callHash) throw new Error(`--call has hash ${found.hash.toHex()}; the pending call is ${callHash}`);
      // Decode again with the current runtime: that is what executes.
      const call = api.tx(api.createType('Call', found.toHex()));
      const reals = await checkAccounts(api, { from, signer, controller, call: call.method });
      const [first, ...rest] = callLines(call.method, labels);
      const opener = `${labelled(encodeAddress(op.depositor, SS58), labels)} at ${op.when.height}-${op.when.index}`;
      const callSummary = [
        `source     ${opt.call ? '--call' : 'read from the chain'}: its hash equals the pending call hash (opened by ${opener})`,
        ...plainLines(call.method, { controller, labels }).map((line, i) => `${i ? '          ' : 'does      '} ${line}`),
        `call       ${first}`,
        ...rest.map((line) => `           ${line}`),
        ...callWarnings(call.method, { controller, vault, labels }).map((warning) => `WARNING    ${warning}`),
      ];
      const { executed, approvals } = await signAsMulti(api, { from, signer, signers, threshold, reals, call, callSummary });
      if (!executed) console.log(`\napproved, NOT executed: ${approvals}/${threshold} approvals. Another signer must approve.`);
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
      console.log(`vault ${vault}: ${raoToTao(data.free)} TAO free, ${raoToTao(data.reserved)} TAO reserved, ${proxies.length} delegates`);
      for (const p of proxies) console.log(`- ${labelled(p.delegate, labels)} (${p.type}, delay ${p.delay})`);
      const stakes = await api.call.stakeInfoRuntimeApi?.getStakeInfoForColdkey?.(vault);
      if (!stakes) console.log('stake: not available on this chain');
      else {
        const held = stakes.filter((s) => s.stake.toString() !== '0');
        console.log(`stake: ${held.length} positions`);
        for (const s of held) console.log(`- netuid ${s.netuid} hotkey ${labelled(encodeAddress(s.hotkey, SS58), labels)}: ${raoToTao(s.stake.toString())} ${Number(s.netuid) === 0 ? 'TAO' : 'alpha'}`);
      }
      const open = await pendingCalls(api, controller);
      console.log(`multisig ${controller}: ${open.length} pending`);
      for (const p of open) console.log(await pendingLine(api, p, { controller, labels }));
    } finally {
      await api.disconnect();
    }
  },

  guide: async () => {
    const page = fileURLToPath(new URL('./handbook.html', import.meta.url));
    console.log(`cheat sheet: ${page}`);
    const opener = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [page], { stdio: 'ignore', detached: true });
    await new Promise((done) => opener.once('spawn', () => done(opener.unref())).once('error', () => done(console.log('no browser opener found: open that file by hand'))));
  },

  check: async () => {
    const from = need('from');
    const signer = ss58Of(need('signer'));
    const signers = signersOpt();
    const threshold = thresholdOpt();
    const vault = ss58Of(need('proxy-for'));
    const mirror = mirrorOf(from);
    const controller = multisigAddress(signers, threshold);
    console.log([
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
      const found = (proxies) => `found: ${proxies.map(delegateLine).join(', ') || 'none'}`;
      const checks = [
        [signers.includes(signer), 'signer is one of signers', ''],
        [ofSigner.length === 1 && ofSigner[0].isAny && ofSigner[0].delegate === mirror, 'the only delegate of signer is the mirror (Any, delay 0)', found(ofSigner)],
        [ofVault.length === 1 && ofVault[0].isAny && ofVault[0].delegate === controller, 'the only delegate of vault is the multisig (Any, delay 0)', found(ofVault)],
        // A delegate here could act alone in place of the multisig or the Trezor.
        [!ofMultisig.length, 'multisig has no delegate', found(ofMultisig)],
        [!ofMirror.length, 'mirror has no delegate', found(ofMirror)],
      ];
      for (const [ok, what, detail] of checks) console.log(ok ? `OK    ${what}` : `FAIL  ${what} ${detail}`);
      for (const [label, account] of [['vault', vault], ['mirror', mirror], ['multisig', controller]]) {
        const { data } = await api.query.system.account(account);
        console.log(`${label.padEnd(10)} ${raoToTao(data.free)} TAO free, ${raoToTao(data.reserved)} TAO reserved`);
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
  console.log(`vault ${name} added to ${path}`);
  console.log(`multisig   ${multisig} (${checkedM ? 'equals M' : 'no M in the file: compare it yourself'})`);
  console.log(`next       vault check ${name}`);
};
commands['config-check'] = commands.check;
const VAULT_COMMANDS = ['approve', 'info', 'check', 'config-check'];

const [cmd, ...rest] = positionals;
const wantsHelp = opt.help || cmd === 'help' || !cmd;
if (wantsHelp || !commands[cmd]) {
  console.log(USAGE);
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
