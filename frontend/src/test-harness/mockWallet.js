import * as StellarSdk from "@stellar/stellar-sdk";
import { fixtures } from "./fixtures";

/** Freighter-shaped wallet with a real deterministic signing keypair. */
export function createMockWallet({ keypair = fixtures.wallet } = {}) {
  let current = keypair;
  let passphrase = fixtures.passphrase;
  let rejection = null;
  const signingRequests = [];

  return {
    signingRequests,
    rejectNext(message = "User rejected the transaction") { rejection = message; },
    switchAccount(next) { current = next; },
    setNetwork(next) { passphrase = next; },
    address() { return current.publicKey(); },
    api: {
      isConnected: async () => ({ isConnected: true }),
      setAllowed: async () => ({ isAllowed: true }),
      getAddress: async () => ({ address: current.publicKey() }),
      getNetwork: async () => ({ network: "TESTNET", networkPassphrase: passphrase }),
      getNetworkDetails: async () => ({ network: "TESTNET", networkPassphrase: passphrase }),
      signTransaction: async (xdr, options) => {
        signingRequests.push({ xdr, options, address: current.publicKey() });
        if (rejection) {
          const message = rejection;
          rejection = null;
          return { error: { message } };
        }
        if (options.address !== current.publicKey() || options.networkPassphrase !== passphrase) {
          return { error: { message: "Wallet account or network changed" } };
        }
        const transaction = StellarSdk.TransactionBuilder.fromXDR(xdr, passphrase);
        transaction.sign(current);
        return { signedTxXdr: transaction.toXDR() };
      },
      signAuthEntry: async () => ({ error: { message: "Auth entry signing is not scripted" } }),
    },
  };
}
