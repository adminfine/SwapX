// ==========================================
// 1. P2P ADD DEPOSIT (BEP-20 USDT -> P2P Wallet)
// ==========================================
app.post("/api/p2p/deposit", async (req, res) => {
  try {
    const { uid, txHash } = req.body;
    if (!uid || !/^0x([A-Fa-f0-9]{64})$/.test(txHash || "")) {
      return res.status(400).json({ error: "Valid uid and 0x txHash required" });
    }

    // Idempotency lock so the same txHash cannot be credited twice
    const lockRef = db.ref(`processed_tx_hashes/${txHash}`);
    const lockTx = await lockRef.transaction((cur) => {
      if (cur) return;
      return { uid, type: "P2P_DEPOSIT", status: "LOCKED", ts: Date.now() };
    });
    if (!lockTx.committed) {
      return res.status(409).json({ error: "This txHash has already been used" });
    }

    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) {
      await lockRef.remove();
      return res.status(400).json({ error: "Transaction failed or not confirmed yet" });
    }

    const latestBlock = await provider.getBlockNumber();
    if (latestBlock - receipt.blockNumber < 3) {
      await lockRef.remove();
      return res.status(202).json({ error: "Waiting for 3 BSC confirmations" });
    }

    const iface = new ethers.Interface(ERC20_ABI);
    const decimals = await usdtContract.decimals();
    let creditedUsdt = 0;

    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== USDT_CONTRACT) continue;
      try {
        const parsed = iface.parseLog(log);
        if (
          parsed?.name === "Transfer" &&
          parsed.args.to.toLowerCase() === TREASURY_ADDRESS
        ) {
          creditedUsdt += Number(ethers.formatUnits(parsed.args.value, decimals));
        }
      } catch {}
    }

    if (creditedUsdt <= 0) {
      await lockRef.remove();
      return res.status(400).json({ error: "No USDT transfer to treasury found in txHash" });
    }

    // Credit P2P wallet atomically
    const walletRef = db.ref(`p2p_wallets/${uid}/availableUsdt`);
    await walletRef.transaction((bal) =>
      Number((Number(bal || 0) + creditedUsdt).toFixed(6))
    );

    await lockRef.set({
      uid,
      type: "P2P_DEPOSIT",
      amountUsdt: Number(creditedUsdt.toFixed(6)),
      status: "COMPLETED",
      ts: Date.now()
    });

    await db.ref(`p2p_deposits/${uid}`).push({
      txHash,
      amountUsdt: Number(creditedUsdt.toFixed(6)),
      network: "BEP-20",
      status: "CREDITED",
      createdAt: Date.now()
    });

    res.json({ ok: true, creditedUsdt: Number(creditedUsdt.toFixed(6)) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 2. P2P CREATE ORDER (BUY / SELL with Escrow Lock)
// ==========================================
app.post("/api/p2p/orders/create", async (req, res) => {
  try {
    const { uid, side, amountUsdt, upiId, paymentMethod } = req.body;
    const amt = Number(amountUsdt);

    if (!uid || !["BUY", "SELL"].includes(side) || !Number.isFinite(amt) || amt < 1) {
      return res.status(400).json({ error: "Valid uid, side (BUY/SELL), and amountUsdt (>= 1) required" });
    }
    if (side === "SELL" && (!upiId || !upiId.includes("@"))) {
      return res.status(400).json({ error: "Valid UPI ID required to create a SELL order" });
    }

    // Fetch server-side rate & hidden spread rules (+10% buy, -3% sell)
    const cfgSnap = await db.ref("config/usdtInrRate").once("value");
    const baseRate = Number(cfgSnap.val() || 92.34);
    const effectiveRate =
      side === "BUY"
        ? Number((baseRate * 1.10).toFixed(2))
        : Number((baseRate * 0.97).toFixed(2));
    const totalInr = Number((amt * effectiveRate).toFixed(2));

    // If SELL order, lock USDT from seller's available P2P balance into escrow
    if (side === "SELL") {
      const walletRef = db.ref(`p2p_wallets/${uid}`);
      const lockRes = await walletRef.transaction((w) => {
        const current = w || { availableUsdt: 0, lockedUsdt: 0 };
        if (Number(current.availableUsdt || 0) < amt) return; // Abort if insufficient
        return {
          availableUsdt: Number((Number(current.availableUsdt) - amt).toFixed(6)),
          lockedUsdt: Number((Number(current.lockedUsdt || 0) + amt).toFixed(6))
        };
      });
      if (!lockRes.committed) {
        return res.status(400).json({ error: "Insufficient P2P USDT balance. Add deposit first." });
      }
    }

    const orderRef = db.ref("p2p_orders").push();
    const order = {
      orderId: orderRef.key,
      creatorUid: uid,
      side, // "BUY" or "SELL"
      asset: "USDT",
      amountUsdt: Number(amt.toFixed(6)),
      effectiveRate,
      totalInr,
      paymentMethod: paymentMethod || "UPI",
      upiId: side === "SELL" ? upiId.trim() : "",
      escrowLocked: side === "SELL",
      status: "OPEN",
      createdAt: Date.now()
    };

    await orderRef.set(order);
    res.json({ ok: true, order });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
