const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const admin = require("firebase-admin");

const FIRESTORE_TRIGGER_REGION = "us-east1";
const FCM_MULTICAST_BATCH_SIZE = 500;
const TOKEN_QUERY_CONCURRENCY = 25;
const INVALID_TOKEN_ERROR_CODES = new Set([
  "messaging/invalid-registration-token",
  "messaging/registration-token-not-registered",
]);

/**
 * Checks whether an FCM send error indicates a permanently invalid/unregistered token.
 * @param {Error|Object} err - Error returned by Firebase Admin Messaging
 * @return {boolean} True if token should be deactivated or removed
 */
function isInvalidTokenError(err) {
  return Boolean(err && INVALID_TOKEN_ERROR_CODES.has(err.code));
}

/**
 * Converts Firestore timestamps, Dates, or date-like values to epoch milliseconds.
 * @param {*} value - Candidate timestamp value
 * @return {number} Milliseconds since epoch, or 0 if invalid
 */
function toMillis(value) {
  if (!value) return 0;
  if (typeof value.toDate === "function") {
    return value.toDate().getTime();
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Extracts the freshest update timestamp from a user_tokens document.
 * Checks lastUpdated and timestamp (written by web/modern clients) as well as
 * lastUsed and createdAt (legacy/mobile schemas).
 * @param {Object} tokenData - Firestore user_tokens document data
 * @return {number} Milliseconds since epoch
 */
function getTokenTimestampMs(tokenData) {
  return Math.max(
    toMillis(tokenData.lastUpdated),
    toMillis(tokenData.lastUsed),
    toMillis(tokenData.timestamp),
    toMillis(tokenData.createdAt)
  );
}

/**
 * Marks matching user_tokens documents as inactive for invalid/expired FCM tokens.
 * Queries by token field (for auto-generated doc IDs) and also checks doc ID directly.
 * @param {Array<string>} tokens - Invalid FCM registration tokens
 * @return {Promise<void>}
 */
async function deactivateTokens(tokens) {
  const uniqueTokens = [...new Set((tokens || []).filter(Boolean))];
  if (uniqueTokens.length === 0) return;

  const db = admin.firestore();
  for (const token of uniqueTokens) {
    try {
      const snap = await db
        .collection("user_tokens")
        .where("token", "==", token)
        .get();

      const deactivatedPayload = {
        isActive: false,
        deactivatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      if (!snap.empty) {
        await Promise.all(snap.docs.map((doc) => doc.ref.update(deactivatedPayload)));
      } else {
        const directRef = db.collection("user_tokens").doc(token);
        const directSnap = await directRef.get();
        if (directSnap.exists) {
          await directRef.update(deactivatedPayload);
        }
      }
      console.log(`Marked stale token inactive: ${token.substring(0, 15)}...`);
    } catch (err) {
      console.error(`Error marking token inactive (${token.substring(0, 15)}...):`, err.message);
    }
  }
}

/**
 * Collects active, per-user+platform deduplicated FCM tokens for target user IDs.
 * Keeps the most recently updated token per (userId, platform) pair.
 * @param {Array<string>} userIds - Target user UIDs
 * @param {Array<string>} allowedAppTypes - Allowed appType values ("student", "admin")
 * @param {string|null} excludeUserId - Optional sender UID to exclude
 * @return {Promise<{tokens: Array<string>, tokenMetaMap: Object, usersWithTokens: Set<string>}>}
 */
async function collectUserTokens(userIds, allowedAppTypes = ["student"], excludeUserId = null) {
  const uniqueUserIds = [...new Set((userIds || []).filter((id) => id && id !== excludeUserId))];
  const platformTokensMap = new Map();
  const tokenMetaMap = {};
  const usersWithTokens = new Set();

  if (uniqueUserIds.length === 0) {
    return { tokens: [], tokenMetaMap, usersWithTokens };
  }

  const db = admin.firestore();

  for (let i = 0; i < uniqueUserIds.length; i += TOKEN_QUERY_CONCURRENCY) {
    const chunk = uniqueUserIds.slice(i, i + TOKEN_QUERY_CONCURRENCY);
    await Promise.all(
      chunk.map(async (uid) => {
        try {
          const snapshot = await db
            .collection("user_tokens")
            .where("userId", "==", uid)
            .where("isActive", "==", true)
            .get();

          if (snapshot.empty) return;

          const userPlatforms = {};
          snapshot.forEach((doc) => {
            const tokenData = doc.data();
            const tokenAppType = tokenData.appType || "student";
            if (!allowedAppTypes.includes(tokenAppType)) return;

            const token = tokenData.token || doc.id;
            if (!token || typeof token !== "string") return;

            const platform = tokenData.platform || "unknown";
            const ts = getTokenTimestampMs(tokenData);

            if (!userPlatforms[platform] || ts >= userPlatforms[platform].ts) {
              userPlatforms[platform] = {
                token,
                ts,
                appType: tokenAppType,
              };
            }
          });

          const platformEntries = Object.entries(userPlatforms);
          if (platformEntries.length > 0) {
            usersWithTokens.add(uid);
          }

          platformEntries.forEach(([platform, info]) => {
            const key = `${uid}_${platform}_${info.appType}`;
            platformTokensMap.set(key, info.token);
            tokenMetaMap[info.token] = {
              userId: uid,
              platform,
              appType: info.appType,
            };
          });
        } catch (err) {
          console.error(`Error fetching tokens for user ${uid}:`, err.message);
        }
      })
    );
  }

  const tokens = [...new Set(platformTokensMap.values())];
  return { tokens, tokenMetaMap, usersWithTokens };
}

/**
 * Sends a payload to a list of tokens in 500-token multicast batches and deactivates invalid tokens.
 * @param {Array<string>} tokens - Target FCM tokens
 * @param {Object} payload - FCM payload without tokens/token/topic
 * @param {Object} tokenMetaMap - Optional debug metadata keyed by token
 * @return {Promise<{totalTokens: number, successCount: number, failureCount: number, results: Array<Object>}>}
 */
async function sendMulticastWithCleanup(tokens, payload, tokenMetaMap = {}) {
  const uniqueTokens = [...new Set((tokens || []).filter(Boolean))];
  if (uniqueTokens.length === 0) {
    return { totalTokens: 0, successCount: 0, failureCount: 0, results: [] };
  }

  let successCount = 0;
  let failureCount = 0;
  const results = [];
  const tokensToDeactivate = [];

  for (let i = 0; i < uniqueTokens.length; i += FCM_MULTICAST_BATCH_SIZE) {
    const tokenBatch = uniqueTokens.slice(i, i + FCM_MULTICAST_BATCH_SIZE);
    const response = await admin.messaging().sendEachForMulticast({
      ...payload,
      tokens: tokenBatch,
    });

    successCount += response.successCount;
    failureCount += response.failureCount;

    response.responses.forEach((resp, idx) => {
      const token = tokenBatch[idx];
      const meta = tokenMetaMap[token] || {};

      if (resp.success) {
        results.push({
          token,
          platform: meta.platform || "unknown",
          success: true,
          messageId: resp.messageId,
        });
      } else {
        const errorCode = resp.error?.code;
        const errorMessage = resp.error?.message || "Unknown error";
        console.error(
          `FCM send failed (${meta.userId || "unknown"} / ${meta.platform || "unknown"}) token=${token.substring(0, 15)}...: ${errorMessage} [${errorCode}]`
        );
        if (errorCode === "messaging/third-party-auth-error") {
          console.error("APNS authentication error - check Firebase Console Apple app APNs configuration");
        }
        if (isInvalidTokenError(resp.error)) {
          tokensToDeactivate.push(token);
        }
        results.push({
          token,
          platform: meta.platform || "unknown",
          success: false,
          error: errorMessage,
          code: errorCode,
        });
      }
    });
  }

  if (tokensToDeactivate.length > 0) {
    await deactivateTokens(tokensToDeactivate);
  }

  return {
    totalTokens: uniqueTokens.length,
    successCount,
    failureCount,
    results,
  };
}

/**
 * Fetches all user IDs matching a Firestore role (or all users if role is omitted).
 * @param {string|null} role - "student", "admin", or null for all users
 * @return {Promise<Array<string>>}
 */
async function getUserIdsByRole(role = null) {
  const usersRef = admin.firestore().collection("users");
  const snapshot = role ? await usersRef.where("role", "==", role).get() : await usersRef.get();
  return snapshot.docs.map((doc) => doc.id);
}

/**
 * Formats chat message preview text cleanly for push notification bodies.
 * @param {Object} messageData - Chat message document data
 * @param {string} emptyFallback - Default body text when message has no text/attachments
 * @return {string}
 */
function formatMessagePreview(messageData, emptyFallback = "New message") {
  const text = typeof messageData.text === "string" ? messageData.text.trim() : "";
  if (text) {
    return text.length > 100 ? `${text.substring(0, 97)}...` : text;
  }
  if (messageData.type === "voice" || messageData.voiceMessage) {
    return "Sent a voice message";
  }
  if (Array.isArray(messageData.attachments) && messageData.attachments.length > 0) {
    return "Sent an attachment";
  }
  return emptyFallback;
}

// Send push notification when a new message is created
exports.sendChatNotification = onDocumentCreated({
  document: "messages/{messageId}",
  region: FIRESTORE_TRIGGER_REGION,
  cpu: 0.5,
  memory: "256MiB",
}, async (event) => {
  try {
    const snapshot = event.data;
    if (!snapshot) {
      console.log("No data associated with the event");
      return null;
    }

    const messageData = snapshot.data();
    const { senderId, senderName, receiverId, isGroup, isBroadcast } = messageData;

    const payload = {
      notification: {
        title: `New message from ${senderName || "Someone"}`,
        body: formatMessagePreview(messageData, "New message"),
      },
      data: {
        type: "chat",
        messageId: event.params.messageId,
        chatId: event.params.messageId,
        senderId: senderId || "",
        senderName: senderName || "",
        url: "/chat",
        click_action: "FLUTTER_NOTIFICATION_CLICK",
      },
      android: {
        priority: "high",
        notification: {
          channel_id: "chat_channel",
        },
      },
      apns: {
        headers: {
          "apns-priority": "10",
        },
        payload: {
          aps: {
            badge: 1,
            sound: "default",
            category: "CHAT_MESSAGE",
          },
        },
      },
    };

    if (!receiverId && isBroadcast !== true) {
      console.error("Message has no receiverId - cannot deliver notification");
      return null;
    }

    // 1. Messages addressed to ADMIN (handles "ADMIN", "admin", "Admin")
    if (typeof receiverId === "string" && receiverId.toUpperCase() === "ADMIN") {
      const adminIds = await getUserIdsByRole("admin");
      const { tokens, tokenMetaMap } = await collectUserTokens(adminIds, ["admin"], senderId);

      if (tokens.length > 0) {
        const sendSummary = await sendMulticastWithCleanup(tokens, payload, tokenMetaMap);
        console.log(`Admin chat send summary: ${sendSummary.successCount}/${sendSummary.totalTokens} sent`);
        if (sendSummary.successCount > 0) {
          return null;
        }
      }

      // Fall back to admin_chat topic only when no direct admin token succeeded
      await admin.messaging().send({
        topic: "admin_chat",
        ...payload,
      });
      console.log("Sent fallback notification to admin_chat topic");
      return null;
    }

    // 2. Broadcast messages to all students
    if (receiverId === "ALL" || (typeof receiverId === "string" && receiverId.toUpperCase() === "ALL") || isBroadcast === true) {
      const studentIds = await getUserIdsByRole("student");
      const { tokens, tokenMetaMap } = await collectUserTokens(studentIds, ["student"], senderId);
      const sendSummary = await sendMulticastWithCleanup(tokens, payload, tokenMetaMap);
      console.log(`Broadcast chat send summary: ${sendSummary.successCount}/${sendSummary.totalTokens} sent`);
      return null;
    }

    // 3. Group messages (array of recipient UIDs)
    if (isGroup && Array.isArray(receiverId)) {
      const { tokens, tokenMetaMap } = await collectUserTokens(receiverId, ["student"], senderId);
      const sendSummary = await sendMulticastWithCleanup(tokens, payload, tokenMetaMap);
      console.log(`Group chat send summary: ${sendSummary.successCount}/${sendSummary.totalTokens} sent`);
      return null;
    }

    // 4. Direct message to a specific user UID (supports both student and admin UIDs)
    if (typeof receiverId === "string") {
      const recipientDoc = await admin.firestore().collection("users").doc(receiverId).get();
      const recipientRole = recipientDoc.exists ? recipientDoc.data().role : "student";
      const allowedAppTypes = recipientRole === "admin" ? ["admin"] : ["student"];

      const { tokens, tokenMetaMap } = await collectUserTokens([receiverId], allowedAppTypes);
      if (tokens.length === 0) {
        console.log(`No active ${allowedAppTypes.join("/")} FCM tokens found for user ${receiverId}`);
        return null;
      }

      const sendSummary = await sendMulticastWithCleanup(tokens, payload, tokenMetaMap);
      console.log(`Direct chat send summary for ${receiverId}: ${sendSummary.successCount}/${sendSummary.totalTokens} sent`);
    }

    return null;
  } catch (error) {
    console.error("Error sending chat notification:", error.message);
    return null;
  }
});

// Send push notification when a new notification is created
exports.sendPushNotification = onDocumentCreated({
  document: "notifications/{notificationId}",
  region: FIRESTORE_TRIGGER_REGION,
  cpu: 0.5,
  memory: "256MiB",
}, async (event) => {
  try {
    const snapshot = event.data;
    if (!snapshot) {
      console.log("No data associated with the event");
      return null;
    }

    const notificationData = snapshot.data();
    const { title, body, type, recipients, sender, courseId, link, targetApp, skipPush } = notificationData;

    // Skip content update types and consolidated assignment records that send FCM directly
    if (type === "content_update" || type === "content_item_update" || skipPush === true) {
      console.log(`Skipping FCM for ${type} notification ${event.params.notificationId} — handled directly`);
      return null;
    }

    const allowedAppTypes =
      targetApp === "admin" ? ["admin"] :
      targetApp === "student" ? ["student"] :
      ["student", "admin"];

    const payload = {
      notification: {
        title: title || "Notification",
        body: body && body.length > 100 ? `${body.substring(0, 97)}...` : (body || ""),
      },
      data: {
        type: type || "notification",
        notificationId: event.params.notificationId,
        senderId: sender || "",
        courseId: courseId || "",
        link: link || "",
        url: link || "",
        click_action: "FLUTTER_NOTIFICATION_CLICK",
      },
      android: {
        priority: "high",
        ttl: 86400000,
        notification: {
          channel_id: type === "chat" ? "chat_channel" : "general_channel",
        },
      },
      apns: {
        headers: {
          "apns-priority": "10",
        },
        payload: {
          aps: {
            badge: 1,
            sound: "default",
          },
        },
      },
    };

    if (Array.isArray(recipients) && recipients.length > 0) {
      // Expand role placeholder "admin" to real admin UIDs
      let resolvedRecipientIds = recipients.filter((id) => id && id !== "admin");
      if (recipients.includes("admin")) {
        const adminIds = await getUserIdsByRole("admin");
        resolvedRecipientIds = [...new Set([...resolvedRecipientIds, ...adminIds])];
      }

      const { tokens, tokenMetaMap, usersWithTokens } = await collectUserTokens(
        resolvedRecipientIds,
        allowedAppTypes
      );

      if (tokens.length > 0) {
        const sendSummary = await sendMulticastWithCleanup(tokens, payload, tokenMetaMap);
        console.log(`Targeted push summary: ${sendSummary.successCount}/${sendSummary.totalTokens} sent`);
      }

      // Preserve user_${uid} topic fallback only for student users without any registered token
      if (allowedAppTypes.includes("student")) {
        const topicFallbackUsers = recipients.filter(
          (id) => id && id !== "admin" && !usersWithTokens.has(id)
        );
        await Promise.all(
          topicFallbackUsers.map((uid) =>
            admin.messaging().send({
              topic: `user_${uid}`,
              ...payload,
            }).catch((err) => {
              console.warn(`Topic fallback failed for user_${uid}:`, err.message);
            })
          )
        );
      }
    } else {
      // Broadcast notification: send directly to active tokens matching targetApp
      const targetRole =
        targetApp === "admin" ? "admin" :
        targetApp === "student" ? "student" :
        null;

      const userIds = await getUserIdsByRole(targetRole);
      const { tokens, tokenMetaMap } = await collectUserTokens(userIds, allowedAppTypes);

      if (tokens.length > 0) {
        const sendSummary = await sendMulticastWithCleanup(tokens, payload, tokenMetaMap);
        console.log(`Broadcast push summary: ${sendSummary.successCount}/${sendSummary.totalTokens} sent`);
      } else {
        const fallbackTopic = targetApp === "admin" ? "admin_notifications" : "notifications";
        await admin.messaging().send({
          topic: fallbackTopic,
          ...payload,
        });
        console.log(`No active tokens found; sent broadcast to topic ${fallbackTopic}`);
      }
    }

    return null;
  } catch (error) {
    console.error("Error sending notification:", error);
    return null;
  }
});

// Mark notification as read
exports.markNotificationRead = onCall({
  cpu: 0.5,
  memory: "256MiB",
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "You must be logged in to mark notifications as read"
    );
  }

  const { notificationId } = request.data || {};
  if (!notificationId) {
    throw new HttpsError(
      "invalid-argument",
      "Notification ID is required"
    );
  }

  try {
    await admin.firestore()
      .collection("notifications")
      .doc(notificationId)
      .update({
        read: true,
        readTimestamp: admin.firestore.FieldValue.serverTimestamp(),
      });

    return { success: true };
  } catch (error) {
    console.error("Error marking notification as read:", error);
    throw new HttpsError(
      "internal",
      "Failed to mark notification as read"
    );
  }
});

// Send course assignment notification (called by triggerCourseAssignmentNotification)
exports.sendCourseAssignmentNotification = async (courseData, assignedUserIds, assignedByAdminId) => {
  try {
    console.log(`Sending course assignment notifications for course ${courseData.id} to ${assignedUserIds.length} users`);

    const notificationResults = [];
    const errors = [];

    let adminName = "Admin";
    try {
      const adminDoc = await admin.firestore().collection("users").doc(assignedByAdminId).get();
      if (adminDoc.exists) {
        adminName = adminDoc.data().displayName || "Admin";
      }
    } catch (error) {
      console.warn("Could not fetch admin name:", error.message);
    }

    for (const userId of assignedUserIds) {
      try {
        const notificationData = {
          title: "New Course Assigned",
          body: `You have been assigned to "${courseData.title}"`,
          type: "course_assignment",
          sender: assignedByAdminId,
          recipients: [userId],
          courseId: courseData.id,
          link: `/course/${courseData.id}`,
          targetApp: "student",
          timestamp: admin.firestore.FieldValue.serverTimestamp(),
          read: false,
          metadata: {
            courseTitle: courseData.title,
            assignedBy: adminName,
            assignmentDate: new Date().toISOString(),
          },
        };

        const notificationRef = await admin.firestore()
          .collection("notifications")
          .add(notificationData);

        notificationResults.push({
          userId,
          notificationId: notificationRef.id,
          status: "success",
          pushNotificationHandledBy: "sendPushNotification_trigger",
        });
      } catch (error) {
        console.error(`Failed to send notification to user ${userId}:`, error.message);
        errors.push({
          userId,
          error: error.message,
        });
      }
    }

    console.log(`Course assignment notification summary: ${notificationResults.length} successful, ${errors.length} failed`);

    return {
      success: true,
      results: notificationResults,
      errors,
      summary: {
        totalUsers: assignedUserIds.length,
        successful: notificationResults.length,
        failed: errors.length,
      },
    };
  } catch (error) {
    console.error("Error in sendCourseAssignmentNotification:", error);
    throw error;
  }
};

// Send consolidated course assignment notification for multiple courses
exports.sendConsolidatedCourseAssignmentNotification = async (courseDataArray, assignedUserIds, assignedByAdminId) => {
  try {
    console.log(`Sending consolidated course assignment notifications for ${courseDataArray.length} courses to ${assignedUserIds.length} users`);

    const notificationResults = [];
    const errors = [];

    let adminName = "Admin";
    try {
      const adminDoc = await admin.firestore().collection("users").doc(assignedByAdminId).get();
      if (adminDoc.exists) {
        const adminData = adminDoc.data();
        adminName = adminData.displayName || adminData.email || "Admin";
      }
    } catch (adminError) {
      console.warn("Could not fetch admin details:", adminError.message);
    }

    const courseCount = courseDataArray.length;
    const title = courseCount === 1 ? "New Course Assigned" : "New Courses Assigned";
    const body = courseCount === 1 ?
      `You have been assigned to "${courseDataArray[0].title}" by ${adminName}` :
      `You have been assigned to ${courseCount} new courses by ${adminName}`;

    const deepLink = courseCount === 1 ? `/course/${courseDataArray[0].id}` : "/courses";
    const notificationPayload = {
      notification: { title, body },
      data: {
        type: "consolidated_course_assignment",
        courseCount: courseCount.toString(),
        courseIds: JSON.stringify(courseDataArray.map((c) => c.id)),
        courseTitles: JSON.stringify(courseDataArray.map((c) => c.title)),
        assignedBy: adminName,
        assignedAt: new Date().toISOString(),
        deepLink,
        url: deepLink,
        click_action: "FLUTTER_NOTIFICATION_CLICK",
      },
      android: {
        priority: "high",
        notification: {
          channel_id: "general_channel",
        },
      },
      apns: {
        headers: {
          "apns-priority": "10",
        },
        payload: {
          aps: {
            badge: 1,
            sound: "default",
          },
        },
      },
    };

    if (courseCount === 1) {
      notificationPayload.data.courseId = courseDataArray[0].id;
      notificationPayload.data.courseName = courseDataArray[0].title;
    }

    for (const userId of assignedUserIds) {
      try {
        // Always record in-app notifications even if the student currently has no registered device token.
        // Mark skipPush so sendPushNotification does not double-send per course.
        for (const courseData of courseDataArray) {
          await admin.firestore().collection("notifications").add({
            id: `course_assignment_${courseData.id}_${userId}_${Date.now()}`,
            userId,
            type: "course_assignment",
            title: `New Course: ${courseData.title}`,
            body: `You have been assigned to "${courseData.title}" by ${adminName}`,
            recipients: [userId],
            sender: assignedByAdminId,
            courseId: courseData.id,
            link: `/course/${courseData.id}`,
            targetApp: "student",
            skipPush: true,
            metadata: {
              courseName: courseData.title,
              assignedBy: adminName,
              assignedAt: new Date().toISOString(),
              deepLink: `/course/${courseData.id}`,
            },
            read: false,
            timestamp: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        const { tokens, tokenMetaMap } = await collectUserTokens([userId], ["student"]);
        if (tokens.length === 0) {
          notificationResults.push({
            userId,
            success: false,
            message: "No active FCM tokens found (in-app notification created)",
          });
          continue;
        }

        const sendSummary = await sendMulticastWithCleanup(tokens, notificationPayload, tokenMetaMap);
        const tokenErrors = sendSummary.results
          .filter((r) => !r.success)
          .map((r) => ({ token: r.token, error: r.error }));

        notificationResults.push({
          userId,
          success: sendSummary.successCount > 0,
          tokensAttempted: sendSummary.totalTokens,
          tokensSuccessful: sendSummary.successCount,
          tokenErrors,
          message: sendSummary.successCount > 0 ?
            `Notification sent successfully to ${sendSummary.successCount}/${sendSummary.totalTokens} devices` :
            "Failed to send notification to any device",
        });
      } catch (userError) {
        console.error(`Error sending notification to user ${userId}:`, userError);
        errors.push({
          userId,
          error: userError.message,
        });
      }
    }

    const totalSuccess = notificationResults.filter((r) => r.success).length;
    const totalFailed = notificationResults.filter((r) => !r.success).length + errors.length;

    return {
      success: totalSuccess > 0,
      results: notificationResults,
      errors,
      summary: {
        totalUsers: assignedUserIds.length,
        totalSuccess,
        totalFailed,
        coursesAssigned: courseDataArray.length,
      },
    };
  } catch (error) {
    console.error("Error in sendConsolidatedCourseAssignmentNotification:", error);
    throw error;
  }
};

// Send push notification when a new community chat message is created
exports.sendCommunityNotification = onDocumentCreated({
  document: "communityChat/{messageId}",
  region: FIRESTORE_TRIGGER_REGION,
  cpu: 0.5,
  memory: "256MiB",
}, async (event) => {
  try {
    const snapshot = event.data;
    if (!snapshot) {
      console.log("No data associated with the community chat event");
      return null;
    }

    const messageData = snapshot.data();
    const { text, senderId, senderName } = messageData;

    if (text && text.includes("Welcome to the Community Chat!")) {
      console.log("Skipping notification for welcome message");
      return null;
    }

    const payload = {
      notification: {
        title: `New community message from ${senderName || "Someone"}`,
        body: formatMessagePreview(messageData, "New message"),
      },
      data: {
        type: "community_chat",
        messageId: event.params.messageId,
        senderId: senderId || "",
        senderName: senderName || "",
        url: "/chat?mode=community",
        click_action: "FLUTTER_NOTIFICATION_CLICK",
      },
      android: {
        priority: "high",
        notification: {
          channel_id: "community_channel",
        },
      },
      apns: {
        headers: {
          "apns-priority": "10",
        },
        payload: {
          aps: {
            badge: 1,
            sound: "default",
            category: "COMMUNITY_MESSAGE",
          },
        },
      },
    };

    const userIds = await getUserIdsByRole(null);
    const { tokens, tokenMetaMap } = await collectUserTokens(userIds, ["student", "admin"], senderId);
    const sendSummary = await sendMulticastWithCleanup(tokens, payload, tokenMetaMap);
    console.log(`Community chat send summary: ${sendSummary.successCount}/${sendSummary.totalTokens} sent`);

    return null;
  } catch (err) {
    console.error("Error in sendCommunityNotification:", err);
    return null;
  }
});

// Send push notification when a new past questions message is created
exports.sendPastQuestionsNotification = onDocumentCreated({
  document: "pastQuestions/{messageId}",
  region: FIRESTORE_TRIGGER_REGION,
  cpu: 0.5,
  memory: "256MiB",
}, async (event) => {
  try {
    const snapshot = event.data;
    if (!snapshot) {
      console.log("No data associated with the past questions event");
      return null;
    }

    const messageData = snapshot.data();
    const { text, senderId, senderName } = messageData;

    if (text && text.includes("Welcome to Past Questions!")) {
      console.log("Skipping notification for welcome message");
      return null;
    }

    const payload = {
      notification: {
        title: `New past question from ${senderName || "Someone"}`,
        body: formatMessagePreview(messageData, "New question"),
      },
      data: {
        type: "past_questions",
        messageId: event.params.messageId,
        senderId: senderId || "",
        senderName: senderName || "",
        url: "/chat?mode=pastQuestions",
        click_action: "FLUTTER_NOTIFICATION_CLICK",
      },
      android: {
        priority: "high",
        notification: {
          channel_id: "past_questions_channel",
        },
      },
      apns: {
        headers: {
          "apns-priority": "10",
        },
        payload: {
          aps: {
            badge: 1,
            sound: "default",
            category: "PAST_QUESTION",
          },
        },
      },
    };

    const userIds = await getUserIdsByRole(null);
    const { tokens, tokenMetaMap } = await collectUserTokens(userIds, ["student", "admin"], senderId);
    const sendSummary = await sendMulticastWithCleanup(tokens, payload, tokenMetaMap);
    console.log(`Past questions send summary: ${sendSummary.successCount}/${sendSummary.totalTokens} sent`);

    return null;
  } catch (err) {
    console.error("Error in sendPastQuestionsNotification:", err);
    return null;
  }
});

// ============================================================================
// TOKEN CLEANUP
// ============================================================================

/**
 * Validates active FCM tokens using dry-run multicast and removes permanently unregistered tokens.
 * Runs daily.
 */
exports.cleanupInvalidTokens = onSchedule("every 24 hours", async () => {
  try {
    const db = admin.firestore();
    const tokensSnapshot = await db.collection("user_tokens").get();

    if (tokensSnapshot.empty) {
      console.log("No tokens to clean up");
      return null;
    }

    const tokenEntries = [];
    const docsWithoutToken = [];

    tokensSnapshot.docs.forEach((doc) => {
      const data = doc.data();
      if (data.isActive === false) {
        return;
      }
      const token = data.token || doc.id;
      if (!token || typeof token !== "string") {
        docsWithoutToken.push(doc.ref);
        return;
      }
      tokenEntries.push({
        docRef: doc.ref,
        token,
        userId: data.userId || null,
      });
    });

    if (docsWithoutToken.length > 0) {
      await Promise.all(docsWithoutToken.map((ref) => ref.delete()));
    }

    let totalRemoved = 0;

    for (let i = 0; i < tokenEntries.length; i += FCM_MULTICAST_BATCH_SIZE) {
      const batch = tokenEntries.slice(i, i + FCM_MULTICAST_BATCH_SIZE);
      const tokenValues = batch.map((item) => item.token);

      try {
        // dryRun = true validates tokens against FCM without delivering a notification
        const response = await admin.messaging().sendEachForMulticast(
          {
            data: { test: "true" },
            tokens: tokenValues,
          },
          true
        );

        if (response.failureCount > 0) {
          const invalidEntries = [];
          response.responses.forEach((resp, idx) => {
            if (!resp.success && isInvalidTokenError(resp.error)) {
              invalidEntries.push(batch[idx]);
            }
          });

          await Promise.all(
            invalidEntries.map(async (entry) => {
              await entry.docRef.delete();
              if (entry.userId) {
                await db
                  .collection("users")
                  .doc(entry.userId)
                  .collection("tokens")
                  .doc(entry.token)
                  .delete()
                  .catch(() => {});
              }
            })
          );

          totalRemoved += invalidEntries.length;
          console.log(`Deleted ${invalidEntries.length} invalid tokens in batch ${Math.floor(i / FCM_MULTICAST_BATCH_SIZE) + 1}`);
        }
      } catch (error) {
        console.error(`Error validating token batch ${i}-${i + FCM_MULTICAST_BATCH_SIZE}:`, error);
      }
    }

    return { success: true, totalRemoved };
  } catch (error) {
    console.error("Error cleaning up tokens:", error);
    return { error: error.message };
  }
});
