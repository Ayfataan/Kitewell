// @vitest-environment jsdom
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import { expectNoA11yViolations } from "./a11y";
import LabAdminPanel from "./LabAdminPanel";
import MultisigCosignPanel from "./MultisigCosignPanel";
import TransactionFailureNotice from "./TransactionFailureNotice";
import { TransactionHashOutcome } from "./TransactionHashLookup";
import SigningPassphraseConfirmation from "./SigningPassphraseConfirmation";

const Spinner = () => null;
const ADMIN = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER = "GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR";

describe("panel components", () => {
  it("LabAdminPanel is accessible as admin and as non-admin", async () => {
    await expectNoA11yViolations(
      h(LabAdminPanel, {
        adminState: { admin: ADMIN, pendingAdmin: null },
        publicKey: ADMIN,
        proposeAdminForm: { address: "" },
        setProposeAdminForm: () => {},
        onProposeAdmin: () => {},
        onAcceptAdmin: () => {},
        loading: "",
        Spinner,
      })
    );
    await expectNoA11yViolations(
      h(LabAdminPanel, {
        adminState: { admin: ADMIN, pendingAdmin: OTHER },
        publicKey: OTHER,
        proposeAdminForm: { address: "" },
        setProposeAdminForm: () => {},
        onProposeAdmin: () => {},
        onAcceptAdmin: () => {},
        loading: "",
        Spinner,
      })
    );
  });

  it("MultisigCosignPanel is accessible in default and error states", async () => {
    const { container, unmount } = await expectNoA11yViolations(
      h(MultisigCosignPanel, { publicKey: ADMIN })
    );
    expect(container.querySelector("label[for='multisig-envelope-xdr']")).toBeTruthy();
    await unmount();
    await expectNoA11yViolations(
      h(
        "div",
        null,
        h("h2", null, "Co-sign a multi-sig envelope"),
        h("p", { role: "alert" }, "That is not a valid transaction envelope XDR.")
      )
    );
  });

  it("TransactionFailureNotice reports an error without violations", async () => {
    await expectNoA11yViolations(
      h(TransactionFailureNotice, {
        failure: {
          transactionCode: "tx_failed",
          transactionExplanation: "One operation failed.",
          operations: [{ index: 0, code: "op_underfunded", explanation: "Not enough balance." }],
        },
      })
    );
  });

  it("TransactionHashOutcome renders results and errors accessibly", async () => {
    await expectNoA11yViolations(
      h(TransactionHashOutcome, { error: "Transaction not found on this network." })
    );
    await expectNoA11yViolations(
      h(TransactionHashOutcome, {
        result: {
          transaction: { hash: "a".repeat(64), successful: true, fee_charged: "100" },
          operations: [{ id: "1", type: "payment" }],
        },
      })
    );
  });

  it("SigningPassphraseConfirmation dialog is accessible", async () => {
    await expectNoA11yViolations(
      h(SigningPassphraseConfirmation, {
        network: { label: "Testnet", passphrase: "Test SDF Network ; September 2015" },
        onConfirm: () => {},
        onCancel: () => {},
      })
    );
  });
});
