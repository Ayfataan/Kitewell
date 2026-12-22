import { useState } from "react";
import { describePendingAction, pendingActionRowState } from "./pendingActionRow";

const ROLE_OPTIONS = ["Admin", "Pauser", "Moderator"];

export default function LabAdminPanel({
  adminState,
  publicKey,
  paused,
  proposeAdminForm,
  setProposeAdminForm,
  onProposeAdmin,
  onAcceptAdmin,
  onSetPaused,
  onGrantRole,
  onRevokeRole,
  onExecuteAction,
  onCancelAction,
  loading,
  Spinner,
}) {
  const [grantForm, setGrantForm] = useState({ address: "", role: "Pauser" });
  const [revokeForm, setRevokeForm] = useState({ address: "", role: "Pauser" });

  if (!adminState) return null;

  const roles = Array.isArray(adminState.roles) ? adminState.roles : [];
  const isAdmin = Boolean(
    publicKey &&
      (roles.includes("Admin") ||
        (adminState.admin && publicKey === adminState.admin))
  );
  const isPauser = Boolean(publicKey && (isAdmin || roles.includes("Pauser")));
  const pendingActions = Array.isArray(adminState.pendingActions)
    ? adminState.pendingActions
    : [];
  const ledgerSeq = adminState.ledgerSeq;

  return (
    <div className="info-box">
      <span className="eyebrow">Admin</span>
      <div style={{ marginBottom: 12 }}>
        <span className="metadata-label">Current admin</span>
        <code style={{ display: "block", marginTop: 4, overflowWrap: "anywhere" }}>
          {adminState.admin || "Unset"}
        </code>
      </div>
      <p className="muted">
        {!adminState.admin
          ? "The contract admin is unset."
          : !publicKey
            ? "Connect a wallet to check whether it is the admin."
            : isAdmin
              ? "Connected wallet is the contract admin."
              : "Connected wallet is not the contract admin."}
      </p>
      {publicKey && (
        <div style={{ marginBottom: 12 }}>
          <span className="metadata-label">Connected wallet roles</span>
          <p className="muted" style={{ marginTop: 4 }}>
            {roles.length > 0 ? roles.join(", ") : "None"}
          </p>
        </div>
      )}
      {pendingActions.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <span className="metadata-label">Pending actions</span>
          {pendingActions.map((action) => {
            const row = pendingActionRowState(action, ledgerSeq);
            return (
              <div key={action.id} style={{ marginTop: 8 }}>
                <p className="muted" style={{ marginBottom: 4 }}>
                  #{action.id} {describePendingAction(action)} · {row.ledgersLeft}{" "}
                  ledgers left
                </p>
                <button
                  className="btn btn--primary"
                  type="button"
                  onClick={() => onExecuteAction?.(action.id)}
                  disabled={!row.canExecute || loading === `execute-${action.id}`}
                >
                  Execute
                </button>{" "}
                <button
                  className="btn btn--secondary"
                  type="button"
                  onClick={() => onCancelAction?.(action.id)}
                  disabled={
                    !isAdmin || !row.canCancel || loading === `cancel-${action.id}`
                  }
                >
                  Cancel
                </button>
              </div>
            );
          })}
        </div>
      )}
      {adminState.pendingAdmin && (
        <div style={{ marginBottom: 12 }}>
          <span className="metadata-label">Pending admin</span>
          <code style={{ display: "block", marginTop: 4, overflowWrap: "anywhere" }}>
            {adminState.pendingAdmin}
          </code>
        </div>
      )}
      {isPauser && (
        <div style={{ marginTop: 12 }}>
          <p className="muted" style={{ marginBottom: 8 }}>
            {paused
              ? "Registration is paused."
              : "Registration is open. Pausers can pause it."}
          </p>
          <button
            className="btn btn--secondary"
            type="button"
            onClick={() => onSetPaused?.(!paused)}
            disabled={loading === "set-paused"}
          >
            {loading === "set-paused" ? (
              <>
                <Spinner /> Updating…
              </>
            ) : paused ? (
              "Unpause registration"
            ) : (
              "Pause registration"
            )}
          </button>
        </div>
      )}
      {isAdmin && (
        <form onSubmit={onProposeAdmin} style={{ marginTop: 12 }}>
          <label className="label" htmlFor="propose-admin-address">
            Propose successor admin
          </label>
          <input
            id="propose-admin-address"
            className="input"
            placeholder="G… address"
            value={proposeAdminForm.address}
            onChange={(event) =>
              setProposeAdminForm({ address: event.target.value })
            }
          />
          <button
            className="btn btn--primary"
            type="submit"
            disabled={loading === "propose-admin"}
          >
            {loading === "propose-admin" ? (
              <>
                <Spinner /> Proposing…
              </>
            ) : (
              "Propose admin"
            )}
          </button>
        </form>
      )}
      {isAdmin && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onGrantRole?.(grantForm.address, grantForm.role);
          }}
          style={{ marginTop: 12 }}
        >
          <label className="label" htmlFor="grant-role-address">
            Grant role
          </label>
          <input
            id="grant-role-address"
            className="input"
            placeholder="G… or C… address"
            value={grantForm.address}
            onChange={(event) =>
              setGrantForm({ ...grantForm, address: event.target.value })
            }
          />
          <select
            className="input"
            aria-label="Role to grant"
            value={grantForm.role}
            onChange={(event) =>
              setGrantForm({ ...grantForm, role: event.target.value })
            }
          >
            {ROLE_OPTIONS.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </select>
          <button
            className="btn btn--primary"
            type="submit"
            disabled={loading === "grant-role"}
          >
            {loading === "grant-role" ? (
              <>
                <Spinner /> Granting…
              </>
            ) : (
              "Grant role"
            )}
          </button>
        </form>
      )}
      {isAdmin && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onRevokeRole?.(revokeForm.address, revokeForm.role);
          }}
          style={{ marginTop: 12 }}
        >
          <label className="label" htmlFor="revoke-role-address">
            Revoke role
          </label>
          <input
            id="revoke-role-address"
            className="input"
            placeholder="G… or C… address"
            value={revokeForm.address}
            onChange={(event) =>
              setRevokeForm({ ...revokeForm, address: event.target.value })
            }
          />
          <select
            className="input"
            aria-label="Role to revoke"
            value={revokeForm.role}
            onChange={(event) =>
              setRevokeForm({ ...revokeForm, role: event.target.value })
            }
          >
            {ROLE_OPTIONS.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </select>
          <button
            className="btn btn--secondary"
            type="submit"
            disabled={loading === "revoke-role"}
          >
            {loading === "revoke-role" ? (
              <>
                <Spinner /> Revoking…
              </>
            ) : (
              "Revoke role"
            )}
          </button>
        </form>
      )}
      {publicKey && publicKey === adminState.pendingAdmin && (
        <div style={{ marginTop: 12 }}>
          <p className="muted" style={{ marginBottom: 8 }}>
            You are the pending admin. Accept to become the live admin.
          </p>
          <button
            className="btn btn--primary"
            type="button"
            onClick={onAcceptAdmin}
            disabled={loading === "accept-admin"}
          >
            {loading === "accept-admin" ? (
              <>
                <Spinner /> Accepting…
              </>
            ) : (
              "Accept admin"
            )}
          </button>
        </div>
      )}
    </div>
  );
}
