import { useState } from "react";
import PunchCard from "./PunchCard";
import { fmtSol } from "../lib/vault";

export type VaultStatus = "loading" | "new" | "active" | "closed";

export default function Ticket(props: {
  name: string;
  pda: string;
  status: VaultStatus;
  lamports: number;
  rent: number;
  position: number | null;
  tokenCount: number;
  punch: number[] | null;
  punching: boolean;
  scanning: number | null;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(props.pda);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const spendable = Math.max(0, props.lamports - (props.status === "active" ? props.rent : 0));
  const stamp = { loading: "Reading…", new: "Not activated", active: "Active", closed: "Closed" }[props.status];
  return (
    <article className="ticket" aria-label="Vault ticket">
      <div className="ticket-stub">
        <span className="stub-label">Key</span>
        <span className={`stub-no${props.position == null ? " none" : ""}`}>
          {props.position == null ? "··" : String(props.position).padStart(4, "0")}
        </span>
        <span className="stub-sub">next to use</span>
        <span className="foil foil-v" aria-hidden />
      </div>
      <div className="ticket-face">
        <header className="ticket-head">
          <h2>{props.name}</h2>
          <span className={`stamp stamp-${props.status}`}>{stamp}</span>
        </header>
        <div className="balance">
          <span className="balance-num">{fmtSol(spendable)}</span>
          <span className="balance-unit">SOL</span>
        </div>
        <p className="balance-note">
          {props.status === "active"
            ? `Spendable. ${fmtSol(props.rent)} SOL stays as the vault's rent.` +
              (props.tokenCount ? ` Plus ${props.tokenCount} token${props.tokenCount > 1 ? "s" : ""}.` : "")
            : props.status === "new"
              ? "Activate the vault before you deposit anything."
              : props.status === "closed"
                ? "This vault was closed. Its words can't open a new one."
                : props.scanning != null
                  ? `Finding your key position… checked ${props.scanning}`
                  : "Reading the vault from Solana…"}
        </p>
        <div className="addr">
          <span className="addr-label">Vault address (quantum-safe, no private key exists for it)</span>
          <code className="addr-value">{props.pda}</code>
          <button className="btn-ghost" onClick={copy}>{copied ? "Copied" : "Copy address"}</button>
        </div>
        <PunchCard digest={props.punch} animate={props.punching} />
        <div className="foil foil-h" aria-hidden />
      </div>
    </article>
  );
}
