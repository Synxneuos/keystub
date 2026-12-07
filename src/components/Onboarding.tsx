import { useMemo, useState } from "react";
import { generateMnemonic, normalizeMnemonic, validateMnemonic } from "../lib/wots";
import { VaultKeys } from "../lib/vault";
import { encryptWords, saveVault, type SavedVault } from "../lib/storage";

type Step = "choose" | "words" | "check" | "import" | "password";

export default function Onboarding({ onDone, onCancel }: { onDone: (v: SavedVault, keys: VaultKeys) => void; onCancel?: () => void }) {
  const [step, setStep] = useState<Step>("choose");
  const [words, setWords] = useState("");
  const [wrote, setWrote] = useState(false);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [importText, setImportText] = useState("");
  const [name, setName] = useState("My vault");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const list = words ? words.split(" ") : [];
  const checks = useMemo(() => {
    if (!list.length) return [];
    const idx = new Set<number>();
    const r = new Uint32Array(8);
    crypto.getRandomValues(r);
    for (const x of r) {
      idx.add(x % 24);
      if (idx.size === 3) break;
    }
    return [...idx].sort((a, b) => a - b);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [words]);

  const startNew = () => {
    setWords(generateMnemonic());
    setStep("words");
  };

  const verifyCheck = () => {
    const ok = checks.every((i) => (answers[i] ?? "").trim().toLowerCase() === list[i]);
    if (!ok) return setErr("One of the words doesn't match. Look at your paper copy again.");
    setErr("");
    setStep("password");
  };

  const verifyImport = () => {
    const m = normalizeMnemonic(importText);
    if (!validateMnemonic(m)) return setErr("These words aren't a valid recovery phrase. Check spelling and order.");
    setErr("");
    setWords(m);
    setStep("password");
  };

  const finish = async () => {
    if (pw.length < 8) return setErr("Use at least 8 characters.");
    if (pw !== pw2) return setErr("The two passwords don't match.");
    setBusy(true);
    setErr("");
    try {
      const keys = new VaultKeys(words);
      const v: SavedVault = {
        id: keys.idHex,
        pda: keys.pda.toBase58(),
        name: name.trim() || "My vault",
        createdAt: Date.now(),
        enc: await encryptWords(words, pw),
      };
      saveVault(v);
      onDone(v, keys);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="onboard">
      {step === "choose" && (
        <div className="intro">
          <h1 className="intro-title">
            A Solana vault that a quantum computer can't open.
          </h1>
          <p className="lede">
            Normal wallets sign with one elliptic-curve key, and a large quantum computer could work that key out.
            Keystub keeps your SOL and tokens behind hash-based one-time keys instead. Every send uses a fresh key,
            like tearing one ticket off a roll.
          </p>
          <div className="choose">
            <button className="btn-paper" onClick={startNew}>Create a new vault</button>
            <button className="btn-ghost" onClick={() => setStep("import")}>I already have recovery words</button>
            {onCancel && <button className="btn-ghost" onClick={onCancel}>Back</button>}
          </div>
          <ul className="facts">
            <li><strong>Your keys stay here.</strong> Words are made and kept in this browser, encrypted with your password.</li>
            <li><strong>Works with Blueshift's Winterwallet.</strong> Vaults run on its open-source program on Solana.</li>
            <li><strong>Early software.</strong> The program is not audited yet. Store only what you can afford to lose.</li>
          </ul>
        </div>
      )}

      {step === "words" && (
        <div className="paper-card">
          <h2>Write these 24 words on paper</h2>
          <p>They are the only way back into your vault. Anyone who sees them can take your funds. Don't screenshot them.</p>
          <ol className="words">
            {list.map((w, i) => (
              <li key={i}><span>{i + 1}</span>{w}</li>
            ))}
          </ol>
          <label className="check">
            <input type="checkbox" checked={wrote} onChange={(e) => setWrote(e.target.checked)} />
            I wrote all 24 words down, in order.
          </label>
          <div className="row">
            <button className="btn-ghost dark" onClick={() => setStep("choose")}>Back</button>
            <button className="btn-ink" disabled={!wrote} onClick={() => setStep("check")}>Continue</button>
          </div>
        </div>
      )}

      {step === "check" && (
        <div className="paper-card">
          <h2>Check your paper copy</h2>
          <p>Type these words from what you wrote down.</p>
          {checks.map((i) => (
            <label key={i} className="field">
              <span>Word {i + 1}</span>
              <input autoComplete="off" spellCheck={false} value={answers[i] ?? ""}
                onChange={(e) => setAnswers({ ...answers, [i]: e.target.value })} />
            </label>
          ))}
          {err && <p className="error">{err}</p>}
          <div className="row">
            <button className="btn-ghost dark" onClick={() => setStep("words")}>Show words again</button>
            <button className="btn-ink" onClick={verifyCheck}>Words match</button>
          </div>
        </div>
      )}

      {step === "import" && (
        <div className="paper-card">
          <h2>Enter your recovery words</h2>
          <p>12 or 24 words, separated by spaces. Vaults made with the Winterwallet CLI work here too.</p>
          <textarea rows={4} autoComplete="off" spellCheck={false} value={importText}
            onChange={(e) => setImportText(e.target.value)} />
          {err && <p className="error">{err}</p>}
          <div className="row">
            <button className="btn-ghost dark" onClick={() => setStep("choose")}>Back</button>
            <button className="btn-ink" onClick={verifyImport}>Continue</button>
          </div>
        </div>
      )}

      {step === "password" && (
        <div className="paper-card">
          <h2>Lock it on this device</h2>
          <p>This password encrypts your words in this browser. It can't recover anything; your paper copy can.</p>
          <label className="field"><span>Vault name</span>
            <input value={name} maxLength={32} onChange={(e) => setName(e.target.value)} /></label>
          <label className="field"><span>Password</span>
            <input type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} /></label>
          <label className="field"><span>Password again</span>
            <input type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} /></label>
          {err && <p className="error">{err}</p>}
          <div className="row">
            <button className="btn-ink" disabled={busy} onClick={finish}>{busy ? "Encrypting…" : "Save vault"}</button>
          </div>
        </div>
      )}
    </section>
  );
}
