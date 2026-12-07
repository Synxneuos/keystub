// The punch card is the signature itself: one column per Winternitz chain
// (22 message chains + 2 checksum chains). The hole in each column marks how
// far along its hash chain the one-time key revealed (byte value / 16 rows).

const ROWS = 16;

function withChecksum(digest: number[]) {
  const sum = digest.reduce((s, b) => s + (255 - b), 0);
  return [...digest, (sum >> 8) & 0xff, sum & 0xff];
}

export default function PunchCard({ digest, animate }: { digest: number[] | null; animate?: boolean }) {
  const cols = digest ? withChecksum(digest) : Array.from({ length: 24 }, () => -1);
  return (
    <figure className="punch">
      <div className={`punch-grid${animate ? " punching" : ""}`} role="img"
        aria-label={digest ? "Punch pattern of the last signature" : "Unpunched card"}>
        {cols.map((b, c) => {
          const hole = b < 0 ? -1 : ROWS - 1 - Math.floor(b / 16);
          return (
            <div key={c} className={`punch-col${c >= 22 ? " check" : ""}`}>
              {Array.from({ length: ROWS }, (_, r) => (
                <span key={r} className={r === hole ? "hole" : "dot"}
                  style={r === hole ? { animationDelay: `${c * 45}ms` } : undefined} />
              ))}
            </div>
          );
        })}
      </div>
      <figcaption>
        {digest
          ? "Last key used. Each hole is a hash-chain step it revealed. This key can never sign again."
          : "Your first send will punch this card. Each column is one hash chain of your one-time key."}
      </figcaption>
    </figure>
  );
}
