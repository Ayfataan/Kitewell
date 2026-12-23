import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "node:buffer";

// Fixed seeds make addresses and signatures repeatable. These are test-only keys.
const pair = (byte) => StellarSdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, byte));

export const fixtures = Object.freeze({
  wallet: pair(1),
  destination: pair(2),
  issuer: pair(3),
  alternate: pair(4),
  contractId: "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X",
  passphrase: StellarSdk.Networks.TESTNET,
  asset: { code: "USDC", issuer: pair(3).publicKey() },
});
