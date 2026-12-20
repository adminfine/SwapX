import express from "express";
import admin from "firebase-admin";
import { ethers } from "ethers";

const app = express();
app.use(express.json({ limit: "1mb" }));

// CORS for GitHub Pages (adminfine.github.io) and local dev
const ALLOWED_ORIGINS = new Set([
  "https://adminfine.github.io",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
  "http://localhost:8080",
]);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin || ALLOWED_ORIGINS.has(origin)) {
    if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

// Required environment variables
const {
  FIREBASE_PROJECT_ID,
  FIREBASE_CLIENT_EMAIL,
  FIREBASE_PRIVATE_KEY,
  FIREBASE_DB_URL,
  BSC_RPC_URL,
  CUSTODY_ADDRESS,
} = process.env;

if (
  !FIREBASE_PROJECT_ID ||
  !FIREBASE_CLIENT_EMAIL ||
  !FIREBASE_PRIVATE_KEY ||
  !FIREBASE_DB_URL ||
  !BSC_RPC_URL ||
  !CUSTODY_ADDRESS
) {
  console.error("Missing one or more required environment variables.");
  process.exit(1);
}

const normalizedKey = FIREBASE_PRIVATE_KEY.replace(/^"|"$/g, "").replace(/\\n/g, "\n");

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: FIREBASE_PROJECT_ID,
      clientEmail: FIREBASE_CLIENT_EMAIL,
      privateKey: normalizedKey,
    }),
    databaseURL: FIREBASE_DB_URL,
  });
}

const db = admin.database();
const provider = new ethers.JsonRpcProvider(BSC_RPC_URL);

const CUSTODY_LOWER = CUSTODY_ADDRESS.trim().toLowerCase();
const BSC_USDT_CONTRACT = (process.env.BSC_USDT_CONTRACT || "0x55d398326f99059fF775485246999027B3197955").toLowerCase();
const BSC_CONFIRMATIONS = Math.max(1, Number(process.env.BSC_CONFIRMATIONS || 3));
const USDT_INR_REF = Number(process.env.USDT_INR_REF || 92.32);
const BUY_SPREAD = 1.1; // +10%
const SELL_SPREAD = 0.97; // -3%

const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");
const UTR_REGEX = /^[0-9]{12}$/;

// Firebase ID token auth middleware
async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({ error: "missing_bearer_token" });
    }
    const decoded = await admin.auth().verifyIdToken(match[1]);
    req.user = decoded;
    next();
  } catch {
    return res.status(401).json({ error: "invalid_token" });
  }
}

// Health check for Render
app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "swapx-backend" });
});

// List orders where caller is buyer or seller
app.get("/api/p2p/orders", requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const snap = await db.ref("p2p_orders").once("value");
    const orders = [];
    snap.forEach((child) => {
      const val = child.val() || {};
      if (val.buyerUid === uid || val.sellerUid === uid) {
        orders.push({ id: child.key, ...val });
      }
    });
    orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json({ orders });
  } catch (err) {
    console.error("GET /api/p2p/orders error:", err);
    return res.status(500).json({ error: "orders_fetch_failed" });
  }
});

// Create a P2P order from an active ad
app.post("/api/p2p/orders", requireAuth, async (req, res) => {
  try {
    const buyerUid = req.user.uid;
    const { adId, amountInr, method } = req.body || {};
    const inr = Number(amountInr);

    if (!adId || !Number.isFinite(inr) || inr <= 0) {
      return res.status(400).json({ error: "invalid_order_payload" });
    }

    const adSnap = await db.ref(`p2p_ads/${adId}`).once("value");
    if (!adSnap.exists()) {
      return res.status(404).json({ error: "ad_not_found" });
    }

    const ad = adSnap.val();
    if (!ad.active || !ad.sellerUid) {
      return res.status(400).json({ error: "ad_inactive" });
    }
    if (ad.sellerUid === buyerUid) {
      return res.status(400).json({ error: "cannot_buy_own_ad" });
    }
    if (inr < Number(ad.minInr || 0) || inr > Number(ad.maxInr || Number.MAX_SAFE_INTEGER)) {
      return res.status(400).json({ error: "amount_out_of_limits" });
    }

    const buyRate = Number((USDT_INR_REF * BUY_SPREAD).toFixed(2));
    const usdtAmount = Number((inr / buyRate).toFixed(6));
    const now = Date.now();
    const orderRef = db.ref("p2p_orders").push();

    const orderData = {
      orderId: orderRef.key,
      adId,
      coin: ad.coin || "USDT",
      buyerUid,
      sellerUid: ad.sellerUid,
      method: method || (Array.isArray(ad.methods) && ad.methods[0]) || "UPI",
      amountInr: inr,
      rateInr: buyRate,
      amountUsdt: usdtAmount,
      status: "PENDING_PAYMENT",
      createdAt: now,
      updatedAt: now,
    };

    await orderRef.set(orderData);
    return res.status(201).json({ order: orderData });
  } catch (err) {
    console.error("POST /api/p2p/orders error:", err);
    return res.status(500).json({ error: "order_create_failed" });
  }
});

// Submit 12-digit UTR and screenshot proof (buyer only, idempotent on UTR)
app.post("/api/p2p/orders/:orderId/proof", requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { orderId } = req.params;
    const utr = String(req.body?.utr || "").trim();
    const screenshotUrl = String(req.body?.screenshotUrl || "").trim();

    if (!UTR_REGEX.test(utr)) {
      return res.status(400).json({ error: "invalid_utr_format" });
    }
    if (!/^https:\/\/.+/.test(screenshotUrl)) {
      return res.status(400).json({ error: "invalid_screenshot_url" });
    }

    const orderRef = db.ref(`p2p_orders/${orderId}`);
    const orderSnap = await orderRef.once("value");
    if (!orderSnap.exists()) {
      return res.status(404).json({ error: "order_not_found" });
    }

    const order = orderSnap.val();
    if (order.buyerUid !== uid) {
      return res.status(403).json({ error: "buyer_only" });
    }
    if (order.status !== "PENDING_PAYMENT") {
      return res.status(409).json({ error: "invalid_order_status", status: order.status });
    }

    // Reserve UTR atomically to block duplicates
    const utrRef = db.ref(`used_utrs/${utr}`);
    const utrTx = await utrRef.transaction((current) => {
      if (current !== null) return; // abort
      return { orderId, buyerUid: uid, createdAt: Date.now() };
    });

    if (!utrTx.committed) {
      return res.status(409).json({ error: "duplicate_utr" });
    }

    const now = Date.now();
    await orderRef.update({
      status: "PAID_AWAITING_SELLER",
      proof: { utr, screenshotUrl, submittedAt: now },
      updatedAt: now,
    });

    return res.json({ ok: true, orderId, status: "PAID_AWAITING_SELLER" });
  } catch (err) {
    console.error("POST /proof error:", err);
    return res.status(500).json({ error: "proof_submit_failed" });
  }
});

// Seller-only escrow release -> credits buyer USDT wallet
app.post("/api/p2p/orders/:orderId/release", requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { orderId } = req.params;

    const orderRef = db.ref(`p2p_orders/${orderId}`);
    const orderSnap = await orderRef.once("value");
    if (!orderSnap.exists()) {
      return res.status(404).json({ error: "order_not_found" });
    }

    const order = orderSnap.val();
    if (order.sellerUid !== uid) {
      return res.status(403).json({ error: "seller_only" });
    }
    if (order.status !== "PAID_AWAITING_SELLER") {
      return res.status(409).json({ error: "order_not_ready_to_release", status: order.status });
    }

    const releaseTx = await orderRef.transaction((current) => {
      if (!current || current.status !== "PAID_AWAITING_SELLER") return;
      return {
        ...current,
        status: "COMPLETED",
        releasedBy: uid,
        releasedAt: Date.now(),
        updatedAt: Date.now(),
      };
    });

    if (!releaseTx.committed) {
      return res.status(409).json({ error: "already_released_or_changed" });
    }

    const creditUsdt = Number(order.amountUsdt || 0);
    await db.ref(`wallets/${order.buyerUid}/usdt`).transaction((bal) => {
      const current = Number(bal || 0);
      return Number((current + creditUsdt).toFixed(6));
    });

    return res.json({ ok: true, orderId, status: "COMPLETED", creditedUsdt: creditUsdt });
  } catch (err) {
    console.error("POST /release error:", err);
    return res.status(500).json({ error: "release_failed" });
  }
});

// Verify BEP-20 USDT deposit txHash with confirmations + idempotency
app.post("/api/crypto/verify-deposit", requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const txHash = String(req.body?.txHash || "").trim().toLowerCase();
    if (!/^0x[a-f0-9]{64}$/.test(txHash)) {
      return res.status(400).json({ error: "invalid_tx_hash" });
    }

    const txLockRef = db.ref(`processed_tx_hashes/${txHash}`);
    const lockResult = await txLockRef.transaction((current) => {
      if (current !== null) return;
      return { uid, status: "PROCESSING", createdAt: Date.now() };
    });

    if (!lockResult.committed) {
      return res.status(409).json({ error: "tx_already_processed" });
    }

    const [receipt, latestBlock] = await Promise.all([
      provider.getTransactionReceipt(txHash),
      provider.getBlockNumber(),
    ]);

    if (!receipt || receipt.status !== 1) {
      await txLockRef.remove();
      return res.status(400).json({ error: "tx_not_confirmed_or_failed" });
    }

    const confirmations = latestBlock - receipt.blockNumber + 1;
    if (confirmations < BSC_CONFIRMATIONS) {
      await txLockRef.remove();
      return res.status(409).json({
        error: "insufficient_confirmations",
        confirmations,
        required: BSC_CONFIRMATIONS,
      });
    }

    let matchedAmount = 0n;
    for (const log of receipt.logs || []) {
      if (
        log.address?.toLowerCase() === BSC_USDT_CONTRACT &&
        log.topics?.[0] === TRANSFER_TOPIC &&
        log.topics.length >= 3
      ) {
        const toAddr = ("0x" + log.topics[2].slice(26)).toLowerCase();
        if (toAddr === CUSTODY_LOWER) {
          matchedAmount += BigInt(log.data);
        }
      }
    }

    if (matchedAmount <= 0n) {
      await txLockRef.remove();
      return res.status(400).json({ error: "no_usdt_transfer_to_custody" });
    }

    const usdtAmount = Number(ethers.formatUnits(matchedAmount, 18));
    await db.ref(`wallets/${uid}/usdt`).transaction((bal) => {
      const current = Number(bal || 0);
      return Number((current + usdtAmount).toFixed(6));
    });

    await txLockRef.set({
      uid,
      status: "CREDITED",
      usdtAmount,
      confirmations,
      blockNumber: receipt.blockNumber,
      verifiedAt: Date.now(),
    });

    return res.json({
      ok: true,
      txHash,
      usdtAmount,
      confirmations,
      sellRateRef: Number((USDT_INR_REF * SELL_SPREAD).toFixed(2)),
    });
  } catch (err) {
    console.error("POST /api/crypto/verify-deposit error:", err);
    return res.status(500).json({ error: "deposit_verification_failed" });
  }
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  console.log(`SwapX backend listening on port ${port}`);
});
