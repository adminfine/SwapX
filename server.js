import express from "express";
import admin from "firebase-admin";
import { ethers } from "ethers";

const app = express();

const ALLOWED_ORIGINS = new Set([
  "https://adminfine.github.io",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
]);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  next();
});

app.use(express.json({ limit: "1mb" }));

const requiredEnv = [
  "FIREBASE_PROJECT_ID",
  "FIREBASE_CLIENT_EMAIL",
  "FIREBASE_PRIVATE_KEY",
  "FIREBASE_DB_URL",
  "BSC_RPC_URL",
  "CUSTODY_ADDRESS",
];

const missingEnv = requiredEnv.filter((k) => !process.env[k] || !String(process.env[k]).trim());
if (missingEnv.length) {
  console.error("Missing required env vars:", missingEnv.join(", "));
  process.exit(1);
}

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
    }),
    databaseURL: process.env.FIREBASE_DB_URL,
  });
}

const db = admin.database();
const provider = new ethers.JsonRpcProvider(process.env.BSC_RPC_URL);
const USDT_BSC = "0x55d398326f99059fF775485246999027B3197955";
const ERC20_TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");
const USDT_REF_INR = Number(process.env.USDT_INR_REF || 92.34);

async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: "missing_bearer_token" });
    const decoded = await admin.auth().verifyIdToken(match[1]);
    req.user = decoded;
    return next();
  } catch {
    return res.status(401).json({ error: "invalid_token" });
  }
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "swapx-backend" });
});

app.get("/api/p2p/orders", requireAuth, async (req, res, next) => {
  try {
    const uid = req.user.uid;
    const [sellerSnap, buyerSnap] = await Promise.all([
      db.ref("p2p_orders").orderByChild("sellerUid").equalTo(uid).once("value").catch(() => null),
      db.ref("p2p_orders").orderByChild("buyerUid").equalTo(uid).once("value").catch(() => null),
    ]);

    const merged = new Map();
    if (sellerSnap && buyerSnap) {
      for (const snap of [sellerSnap, buyerSnap]) {
        const val = snap.val() || {};
        for (const [orderId, data] of Object.entries(val)) {
          merged.set(orderId, { orderId, ...(data || {}) });
        }
      }
    } else {
      const fallbackSnap = await db.ref("p2p_orders").once("value");
      const raw = fallbackSnap.val() || {};
      for (const [orderId, data] of Object.entries(raw)) {
        if (data?.buyerUid === uid || data?.sellerUid === uid) {
          merged.set(orderId, { orderId, ...(data || {}) });
        }
      }
    }

    res.json({ orders: Array.from(merged.values()) });
  } catch (err) {
    next(err);
  }
});

app.post("/api/p2p/orders", requireAuth, async (req, res, next) => {
  try {
    const buyerUid = req.user.uid;
    const { adId, amountInr, method = "UPI" } = req.body || {};
    const numericInr = Number(amountInr);
    if (!adId || !Number.isFinite(numericInr) || numericInr <= 0) {
      return res.status(400).json({ error: "invalid_order_payload" });
    }

    const adSnap = await db.ref(`p2p_ads/${adId}`).once("value");
    const ad = adSnap.val();
    if (!ad || !ad.active) return res.status(404).json({ error: "ad_not_found" });
    if (ad.sellerUid === buyerUid) return res.status(400).json({ error: "cannot_buy_own_ad" });
    if (numericInr < Number(ad.minInr || 0) || numericInr > Number(ad.maxInr || Infinity)) {
      return res.status(400).json({ error: "amount_out_of_range" });
    }

    const rateInr = Number((USDT_REF_INR * 1.1).toFixed(2));
    const amountUsdt = Number((numericInr / rateInr).toFixed(6));
    const orderRef = db.ref("p2p_orders").push();
    const order = {
      orderId: orderRef.key,
      adId,
      buyerUid,
      sellerUid: ad.sellerUid,
      amountInr: numericInr,
      rateInr,
      amountUsdt,
      method,
      status: "PENDING_PAYMENT",
      createdAt: Date.now(),
    };
    await orderRef.set(order);
    res.status(201).json({ order });
  } catch (err) {
    next(err);
  }
});

app.post("/api/p2p/orders/:orderId/proof", requireAuth, async (req, res, next) => {
  let reservedUtr = null;
  try {
    const uid = req.user.uid;
    const { orderId } = req.params;
    const { utr, screenshotUrl } = req.body || {};
    if (!/^[0-9]{12}$/.test(String(utr || ""))) {
      return res.status(400).json({ error: "invalid_utr" });
    }
    if (!/^https:\/\/.+/.test(String(screenshotUrl || ""))) {
      return res.status(400).json({ error: "invalid_screenshot_url" });
    }

    const orderRef = db.ref(`p2p_orders/${orderId}`);
    const orderSnap = await orderRef.once("value");
    const order = orderSnap.val();
    if (!order) return res.status(404).json({ error: "order_not_found" });
    if (order.buyerUid !== uid) return res.status(403).json({ error: "forbidden" });
    if (order.status !== "PENDING_PAYMENT") {
      return res.status(409).json({ error: "invalid_order_status" });
    }

    const utrTx = await db.ref(`used_utrs/${utr}`).transaction((curr) => {
      if (curr) return;
      return { orderId, buyerUid: uid, usedAt: Date.now() };
    });
    if (!utrTx.committed) {
      return res.status(409).json({ error: "utr_already_used" });
    }
    reservedUtr = utr;

    const claimTx = await orderRef.transaction((curr) => {
      if (!curr) return curr;
      if (curr.buyerUid !== uid || curr.status !== "PENDING_PAYMENT") return;
      return {
        ...curr,
        status: "PAID_AWAITING_SELLER",
        proof: { utr, screenshotUrl, submittedAt: Date.now() },
      };
    });
    if (!claimTx.committed) {
      await db.ref(`used_utrs/${utr}`).remove().catch(() => {});
      return res.status(409).json({ error: "invalid_order_status" });
    }

    res.json({ ok: true, orderId, status: "PAID_AWAITING_SELLER" });
  } catch (err) {
    if (reservedUtr) {
      await db.ref(`used_utrs/${reservedUtr}`).remove().catch(() => {});
    }
    next(err);
  }
});

app.post("/api/p2p/orders/:orderId/release", requireAuth, async (req, res, next) => {
  const { orderId } = req.params;
  const orderRef = db.ref(`p2p_orders/${orderId}`);
  let claimed = false;

  try {
    const uid = req.user.uid;
    const orderSnap = await orderRef.once("value");
    const order = orderSnap.val();
    if (!order) return res.status(404).json({ error: "order_not_found" });
    if (order.sellerUid !== uid) return res.status(403).json({ error: "seller_only" });
    if (order.status !== "PAID_AWAITING_SELLER") {
      return res.status(409).json({ error: "order_not_ready_for_release" });
    }

    const claimTx = await orderRef.transaction((curr) => {
      if (!curr) return curr;
      if (curr.sellerUid !== uid || curr.status !== "PAID_AWAITING_SELLER") return;
      return { ...curr, status: "RELEASING", releasingAt: Date.now() };
    });
    if (!claimTx.committed) {
      return res.status(409).json({ error: "order_not_ready_for_release" });
    }
    claimed = true;

    const creditAmount = Number(order.amountUsdt || 0);
    await db.ref(`wallets/${order.buyerUid}/usdt`).transaction((curr) => {
      return Number(((Number(curr) || 0) + creditAmount).toFixed(6));
    });
    await orderRef.update({ status: "COMPLETED", releasedAt: Date.now() });

    res.json({ ok: true, orderId, status: "COMPLETED", creditedUsdt: creditAmount });
  } catch (err) {
    if (claimed) {
      await orderRef.update({ status: "PAID_AWAITING_SELLER" }).catch(() => {});
    }
    next(err);
  }
});

app.post("/api/crypto/verify-deposit", requireAuth, async (req, res, next) => {
  const uid = req.user.uid;
  const txHash = String(req.body?.txHash || "").trim().toLowerCase();
  let markerCreated = false;

  try {
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
      return res.status(400).json({ error: "invalid_tx_hash" });
    }

    const markerRef = db.ref(`processed_tx_hashes/${txHash}`);
    const markerTx = await markerRef.transaction((curr) => {
      if (curr) return;
      return { uid, status: "pending", createdAt: Date.now() };
    });
    if (!markerTx.committed) {
      return res.status(409).json({ error: "tx_already_processed" });
    }
    markerCreated = true;

    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) {
      await markerRef.remove().catch(() => {});
      return res.status(400).json({ error: "tx_not_confirmed" });
    }

    const latestBlock = await provider.getBlockNumber();
    const confirmations = latestBlock - receipt.blockNumber + 1;
    if (confirmations < 3) {
      await markerRef.remove().catch(() => {});
      return res.status(409).json({ error: "insufficient_confirmations", confirmations });
    }

    const custodyLower = process.env.CUSTODY_ADDRESS.trim().toLowerCase();
    let totalUsdt = 0;
    for (const log of receipt.logs || []) {
      if (
        log.address?.toLowerCase() === USDT_BSC.toLowerCase() &&
        log.topics?.[0] === ERC20_TRANSFER_TOPIC &&
        log.topics?.length >= 3
      ) {
        const toAddr = "0x" + log.topics[2].slice(26).toLowerCase();
        if (toAddr === custodyLower) {
          totalUsdt += Number(ethers.formatUnits(log.data, 18));
        }
      }
    }

    if (totalUsdt <= 0) {
      await markerRef.remove().catch(() => {});
      return res.status(400).json({ error: "no_custody_usdt_transfer" });
    }

    const creditedUsdt = Number(totalUsdt.toFixed(6));
    await db.ref(`wallets/${uid}/usdt`).transaction((curr) => {
      return Number(((Number(curr) || 0) + creditedUsdt).toFixed(6));
    });
    await markerRef.update({
      status: "credited",
      creditedUsdt,
      verifiedAt: Date.now(),
    });

    res.json({ ok: true, txHash, confirmations, creditedUsdt });
  } catch (err) {
    if (markerCreated) {
      await db.ref(`processed_tx_hashes/${txHash}`).remove().catch(() => {});
    }
    next(err);
  }
});

app.use((err, _req, res, next) => {
  console.error("Unhandled backend error:", err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: err?.message || "internal_error" });
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`SwapX backend listening on port ${PORT}`);
});
