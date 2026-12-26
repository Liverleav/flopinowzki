// Create ONE disposable FLOP testnet wallet inside the Railway container.
// Run manually from Railway Console AFTER setting sealed variable
// FLOP_KEYSTORE_PASSWORD. The mnemonic is generated in memory and never
// printed; only the public address is shown. Refuses to overwrite.
import { existsSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, mnemonicGenerate } from '@polkadot/util-crypto';

const password = process.env.FLOP_KEYSTORE_PASSWORD || '';
if (password.length < 12) {
  console.error('STOP: set sealed variable FLOP_KEYSTORE_PASSWORD (min 12 chars) in Railway first.');
  process.exit(1);
}

const dataDir = resolve(process.env.FLOP_DATA_DIR || '/data');
const walletDir = join(dataDir, 'wallets');
const keystorePath = join(walletDir, 'wallet.json');

if (existsSync(keystorePath)) {
  console.error(`STOP: ${keystorePath} already exists. Not overwriting.`);
  process.exit(1);
}

await cryptoWaitReady();
const mnemonic = mnemonicGenerate(12);
const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 });
const pair = keyring.addFromUri(mnemonic, { name: 'flopinowzki-testnet' }, 'ed25519');
const json = pair.toJson(password);

mkdirSync(walletDir, { recursive: true, mode: 0o700 });
chmodSync(walletDir, 0o700);
writeFileSync(keystorePath, JSON.stringify(json), { mode: 0o600 });
chmodSync(keystorePath, 0o600);

console.log('Wallet testnet created.');
console.log(`Address: ${pair.address}`);
console.log(`Keystore: ${keystorePath} (encrypted, chmod 600)`);
console.log('Mnemonic was NOT printed. Backup = encrypted keystore file + your passphrase.');
