import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { multisigAddress, ss58Of } from './chain.mjs';

export const configPath = () => process.env.TREZOR_VAULT_CONFIG || join(homedir(), '.trezor-vault', 'vaults.json');

const validVault = (v, where) => {
  const fail = (why) => {
    throw new Error(`${where}: ${why}`);
  };
  const address = (field, value) => {
    try {
      return ss58Of(value);
    } catch (e) {
      fail(`${field} is not a valid ss58 address: ${e.message}`);
    }
  };
  if (!v || typeof v !== 'object') fail('must be an object');
  if (v.net !== undefined && v.net !== 'test' && v.net !== 'main') fail('net must be test or main');
  if (!/^0x[0-9a-fA-F]{40}$/.test(v.trezor)) fail('trezor must be a 0x address with 40 hex digits');
  if (!Array.isArray(v.signers) || v.signers.length < 2) fail('signers must list at least 2 addresses');
  v.signers.forEach((s, i) => address(`signers[${i}]`, s));
  if (new Set(v.signers).size !== v.signers.length) fail('signers must be different addresses');
  address('signer', v.signer);
  address('vault', v.vault);
  if (!v.signers.includes(v.signer)) fail('signer is not in signers');
  const threshold = v.threshold ?? 2;
  if (!Number.isInteger(threshold) || threshold < 2 || threshold > v.signers.length) fail(`threshold must be an integer from 2 to ${v.signers.length}`);
  return { ...v, net: v.net ?? 'main', threshold };
};

const BUILT_IN_LABEL = /^\s*(vault|multisig|your trezor signer|signer \d+)\s*$/i;

// "names" at the top level: your own labels for addresses, shared by every vault.
const validNames = (names = {}, where) => {
  if (!names || typeof names !== 'object' || Array.isArray(names)) throw new Error(`${where}: must be an object of name: address`);
  for (const [name, address] of Object.entries(names)) {
    if (/\p{C}/u.test(name)) throw new Error(`${where}: a name has a hidden or control character`);
    if (BUILT_IN_LABEL.test(name)) throw new Error(`${where}: "${name}" is a label the tool uses itself: choose a different name`);
    try {
      ss58Of(address);
    } catch (e) {
      throw new Error(`${where}: "${name}" is not a valid ss58 address: ${e.message}`);
    }
  }
  return names;
};

const readVaults = (path) => {
  let vaults;
  try {
    vaults = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`cannot read vault config ${path}: ${e.message}`);
  }
  if (!vaults || typeof vaults !== 'object' || Array.isArray(vaults)) throw new Error(`vault config ${path} must be a JSON object of vaults`);
  return vaults;
};

export const loadVault = (name) => {
  const path = configPath();
  const { names, ...byName } = readVaults(path);
  if (!Object.hasOwn(byName, name)) throw new Error(`no vault "${name}" in ${path} (found: ${Object.keys(byName).join(', ') || 'none'})`);
  return { ...validVault(byName[name], `vault "${name}" in ${path}`), names: validNames(names, `names in ${path}`) };
};

// KEY=value lines of an env file; "export", quotes and comments are ignored.
const envOf = (path) => {
  const env = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const [, key, value] = line.match(/^\s*(?:export\s+)?(\w+)\s*=\s*["']?([^"'\s#]*)/) ?? [];
    if (key && Object.hasOwn(env, key)) throw new Error(`${path}: ${key} is set more than once`);
    if (key) env[key] = value;
  }
  return env;
};

// Adds vault `name` to the config from an env file: H trezor, T signer, R and B the other signers, V vault, M (optional) multisig.
export const importVault = (name, envPath, net) => {
  if (!name || !envPath) throw new Error('usage: vault import N <file.env>');
  if (name === 'names') throw new Error('"names" is not a vault name');
  const env = envOf(envPath);
  const missing = ['H', 'T', 'R', 'B', 'V'].filter((key) => !env[key]);
  if (missing.length) throw new Error(`${envPath}: no value for ${missing.join(', ')}`);
  const vault = { ...(net === 'test' && { net }), trezor: env.H, signer: env.T, signers: [env.R, env.T, env.B], vault: env.V };
  const { signers, threshold } = validVault(vault, `vault "${name}" from ${envPath}`);
  const multisig = multisigAddress(signers, threshold);
  if (env.M && env.M !== multisig) throw new Error(`${envPath}: M is ${env.M} but R, T, B give multisig ${multisig}`);
  const path = configPath();
  const vaults = existsSync(path) ? readVaults(path) : {};
  if (Object.hasOwn(vaults, name)) throw new Error(`vault "${name}" is already in ${path}: remove it there first`);
  const twin = Object.keys(vaults).find((other) => vaults[other]?.vault === vault.vault);
  if (twin) throw new Error(`${envPath}: V is already vault "${twin}" in ${path}. Is this the right file?`);
  mkdirSync(dirname(path), { recursive: true });
  // Write a new file, then swap it in: a crash cannot leave half a config.
  writeFileSync(`${path}.tmp`, `${JSON.stringify({ ...vaults, [name]: vault }, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
  return { path, multisig, checkedM: Boolean(env.M) };
};

// The flags that --vault fills.
export const vaultFlags = (v) => ({
  net: v.net, from: v.trezor, signer: v.signer, signers: v.signers.join(','), threshold: String(v.threshold), 'proxy-for': v.vault,
});
