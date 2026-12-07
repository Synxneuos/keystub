import { useMemo, useState } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import App from "./App";
import { getNetwork, setNetwork, type Network } from "./lib/storage";

export const RPC: Record<Network, string> = {
  mainnet: import.meta.env.VITE_RPC_MAINNET || "https://api.mainnet-beta.solana.com",
  devnet: import.meta.env.VITE_RPC_DEVNET || "https://api.devnet.solana.com",
};

export default function Root() {
  const [network, setNet] = useState<Network>(getNetwork());
  const wallets = useMemo(() => [], []);
  const change = (n: Network) => {
    setNetwork(n);
    setNet(n);
  };
  return (
    <ConnectionProvider endpoint={RPC[network]} config={{ commitment: "confirmed" }}>
      <WalletProvider wallets={wallets} autoConnect>
        <App key={network} network={network} onNetwork={change} />
      </WalletProvider>
    </ConnectionProvider>
  );
}
