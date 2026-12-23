const jwt = require("jsonwebtoken");
const User = require("../models/usersModel");
const Purchase = require("../models/purchaseModel");
const { verifyOneTimePurchase } = require("../services/storePurchaseVerification");
const { verifyIapPurchase } = require("../services/iapVerificationService");

const BUNDLE = () => process.env.APPLE_BUNDLE_ID || "com.speckpro.facenivo.aiscan.skinanalysis.detector.app";

/**
 * MathSprint one-time purchases: Apple tells us a transaction changed (refund,
 * reversal, ...). The payload is only used to find the purchase; the new state
 * always comes from asking the App Store Server API again, so a forged or
 * replayed notification cannot revoke or grant anything.
 *
 * Returns "handled" (answer 200), "retry" (answer 500 so Apple resends) or
 * "unknown" (not a MathSprint purchase).
 */
async function applyPurchaseNotification(notificationType, transaction, deps) {
  if (!transaction || (transaction.bundleId && transaction.bundleId !== BUNDLE())) {
    return "unknown";
  }
  const id = transaction.originalTransactionId || transaction.transactionId;
  if (!id) return "unknown";
  const purchase = await Purchase.findOne({ key: `ios:${id}` });
  if (!purchase) return "unknown";

  const res = await verifyOneTimePurchase(
    { platform: "ios", productId: purchase.productId, token: purchase.token },
    deps
  );
  if (res.ok) {
    // E.g. REFUND_REVERSED: Apple took the refund back.
    if (purchase.status === "revoked") {
      purchase.status = "active";
      purchase.verifiedAt = new Date();
      await purchase.save();
    }
    return "handled";
  }
  if (res.retryable) return "retry";
  if (purchase.status !== "revoked") {
    purchase.status = "revoked";
    await purchase.save();
    console.warn(`[apple] ${notificationType}: revoked ${purchase.productId} (${purchase.key})`);
  }
  return "handled";
}

async function handleAppleNotification(req, res) {
  try {
    const { signedPayload } = req.body;
    if (!signedPayload) {
      return res.status(400).send("Missing signedPayload");
    }

    // Decode the notification payload (JWS format)
    const decodedPayload = jwt.decode(signedPayload);
    if (!decodedPayload) {
      return res.status(400).send("Invalid signedPayload");
    }

    const notificationType = decodedPayload.notificationType;
    const data = decodedPayload.data;

    if (!data || !data.signedTransactionInfo) {
      // Not all notifications have transaction info (e.g., TEST notifications)
      return res.status(200).send("OK");
    }

    const transaction = jwt.decode(data.signedTransactionInfo);
    if (!transaction) return res.status(200).send("OK");

    const mine = await applyPurchaseNotification(notificationType, transaction);
    if (mine === "retry") return res.status(500).send("Try again");
    if (mine === "handled") return res.status(200).send("OK");

    const originalTransactionId = transaction.originalTransactionId;
    if (!originalTransactionId) return res.status(200).send("OK");

    const user = await User.findOne({
      "subscription.platform": "ios",
      $or: [
        { "subscription.originalTransactionId": String(originalTransactionId) },
        { "subscription.purchaseToken": String(originalTransactionId) },
      ],
    });
    if (!user) {
      // Not one of our subscribers: 200 so Apple does not retry.
      return res.status(200).send("OK");
    }

    // The payload is decoded, not signature-checked, so it is only a hint that
    // something changed. The subscription's real state comes from Apple's
    // App Store Server API, applied exactly like a purchase verification.
    const verification = await verifyIapPurchase({
      platform: "ios",
      productId: user.subscription.productId || transaction.productId,
      purchaseToken: String(originalTransactionId),
    });
    if (!verification.ok && verification.retryable) {
      // Apple API unreachable: ask Apple to resend later.
      return res.status(500).send("Try again");
    }
    // Lazy require: chatController pulls in the chat stack.
    const { applyStoreVerification } = require("./chatController");
    await applyStoreVerification(user, verification);
    console.log(`[apple] ${notificationType}: user ${user._id} -> ${verification.ok ? "active" : verification.status}`);

    res.status(200).send("OK");
  } catch (error) {
    console.error("[Apple Webhook Error]:", error);
    res.status(500).send("Internal Server Error");
  }
}

module.exports = { handleAppleNotification, applyPurchaseNotification };
