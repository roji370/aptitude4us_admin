import {
  doc,
  setDoc,
  serverTimestamp,
  query,
  collection,
  where,
  getDocs,
  writeBatch,
  getDoc,
} from "firebase/firestore";
import { db, messaging } from "../firebase/config";
import { getToken, onMessage, type MessagePayload } from "firebase/messaging";

// Types
export interface FCMToken {
  token: string;
  userId: string;
  deviceInfo?: {
    platform?: string;
    model?: string;
    appVersion?: string;
  };
  lastUpdated: Date;
}

const getFunctionsBaseUrl = (): string => {
  const projectId = import.meta.env.VITE_FIREBASE_PROJECT_ID || "apt4us-d93c0";
  return `https://us-central1-${projectId}.cloudfunctions.net`;
};

const getServiceWorkerRegistration = async (): Promise<ServiceWorkerRegistration | undefined> => {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return undefined;
  }
  try {
    const existing = await navigator.serviceWorker.getRegistration("/firebase-messaging-sw.js");
    if (existing) {
      return existing;
    }
    await navigator.serviceWorker.register("/firebase-messaging-sw.js");
    return await navigator.serviceWorker.ready;
  } catch (error) {
    console.warn("Could not retrieve FCM service worker registration:", error);
    return undefined;
  }
};

const fetchFcmToken = async (): Promise<string | null> => {
  if (!messaging) {
    console.log("Firebase messaging not available");
    return null;
  }
  const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY;
  if (!vapidKey) {
    console.warn("VAPID key not configured — skipping FCM token request");
    return null;
  }
  const serviceWorkerRegistration = await getServiceWorkerRegistration();
  const token = await getToken(messaging, {
    vapidKey,
    ...(serviceWorkerRegistration ? { serviceWorkerRegistration } : {}),
  });
  return token || null;
};

/**
 * Request permission for notifications and get the FCM token
 * @returns {Promise<string|null>} The FCM token or null if permission denied
 */
export const requestNotificationPermission = async (): Promise<string | null> => {
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      console.log("Notification permission denied");
      return null;
    }

    const token = await fetchFcmToken();
    if (token) {
      console.log("FCM Token obtained");
      return token;
    }
    console.log("No registration token available");
    return null;
  } catch (error) {
    console.error("Error requesting notification permission:", error);
    return null;
  }
};

/**
 * Save the FCM token to Firestore for the current user
 * @param {string} token - The FCM token
 * @param {string} userId - The user ID
 */
export const saveTokenToFirestore = async (token: string, userId: string): Promise<void> => {
  try {
    const deviceInfo = {
      platform: "web",
      model: navigator.userAgent,
      appVersion: "1.0.0",
    };

    await _cleanupOldTokens(userId);

    await setDoc(doc(db, "user_tokens", token), {
      token,
      userId,
      timestamp: serverTimestamp(),
      platform: "web",
      deviceInfo,
      lastUpdated: serverTimestamp(),
      isActive: true,
      appType: "admin",
    });
    console.log("FCM token saved to Firestore");
  } catch (error) {
    console.error("Error saving FCM token to Firestore:", error);
  }
};

/**
 * Clean up old tokens for a user when registering a new one
 * @param {string} userId - The user ID
 * @private
 */
const _cleanupOldTokens = async (userId: string): Promise<void> => {
  try {
    const q = query(
      collection(db, "user_tokens"),
      where("userId", "==", userId),
      where("appType", "==", "admin")
    );

    const querySnapshot = await getDocs(q);

    if (querySnapshot.size > 2) {
      console.log(`Found ${querySnapshot.size} tokens for user ${userId}, cleaning up old ones`);

      const tokens = querySnapshot.docs.map((tokenDoc) => {
        const data = tokenDoc.data();
        const ts =
          data.lastUpdated?.toDate?.() ||
          data.timestamp?.toDate?.() ||
          new Date(0);
        return {
          id: tokenDoc.id,
          timestamp: ts,
        };
      });

      tokens.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());

      const tokensToDeactivate = tokens.slice(2);
      const batch = writeBatch(db);
      tokensToDeactivate.forEach((token) => {
        batch.update(doc(db, "user_tokens", token.id), { isActive: false });
      });

      await batch.commit();
      console.log(`Marked ${tokensToDeactivate.length} old tokens as inactive`);
    }
  } catch (error) {
    console.error("Error cleaning up old tokens:", error);
  }
};

const _subscribeUserTopics = async (token: string, userId: string): Promise<void> => {
  try {
    const userDoc = await getDoc(doc(db, "users", userId));
    const role = userDoc.data()?.role || "student";

    if (role === "admin") {
      await Promise.all([
        subscribeTopic(token, "admin_chat"),
        subscribeTopic(token, "admin_notifications"),
        subscribeTopic(token, "community_chat"),
        subscribeTopic(token, "past_questions"),
      ]);
    } else {
      await Promise.all([
        subscribeTopic(token, "student_chat"),
        subscribeTopic(token, "community_chat"),
        subscribeTopic(token, "past_questions"),
        subscribeTopic(token, "notifications"),
      ]);
    }
  } catch (subscriptionError) {
    console.warn("Failed to subscribe to topics (non-fatal):", subscriptionError);
  }
};

/**
 * Clean up all tokens for a user except the current one
 * @param {string} currentToken - The current token to keep
 * @param {string} userId - The user ID
 */
export const cleanupAllTokensExceptCurrent = async (
  currentToken: string,
  userId: string
): Promise<void> => {
  try {
    console.log(`Cleaning up all tokens except current for user ${userId}`);

    const q = query(
      collection(db, "user_tokens"),
      where("userId", "==", userId),
      where("token", "!=", currentToken)
    );

    const querySnapshot = await getDocs(q);

    if (querySnapshot.size > 0) {
      const batch = writeBatch(db);
      querySnapshot.forEach((document) => {
        batch.update(doc(db, "user_tokens", document.id), {
          isActive: false,
          deletedAt: serverTimestamp(),
        });
      });

      await batch.commit();
      console.log(`Marked ${querySnapshot.size} tokens as inactive`);
    }
  } catch (error) {
    console.error("Error cleaning up all tokens except current:", error);
  }
};

/**
 * Subscribe to foreground FCM messages. Returns an unsubscribe function.
 * Unlike a one-shot Promise, this invokes the callback for every incoming foreground message.
 */
export const onForegroundMessage = (
  callback: (payload: MessagePayload) => void
): (() => void) => {
  try {
    if (!messaging) {
      console.log("Firebase messaging not available for foreground listener");
      return () => {};
    }
    if (typeof Notification === "undefined" || Notification.permission !== "granted") {
      console.log("Cannot listen for foreground messages: notifications not permitted");
      return () => {};
    }

    return onMessage(messaging, (payload) => {
      console.log("Foreground message received:", payload);
      callback(payload);
    });
  } catch (error) {
    console.error("Error setting up foreground message listener:", error);
    return () => {};
  }
};

/**
 * Initialize Firebase Cloud Messaging
 * @param {string} userId - The user ID
 * @returns {Promise<string|null>} The FCM token or null if initialization failed
 */
export const initializeMessaging = async (userId: string): Promise<string | null> => {
  try {
    if (!messaging) {
      console.log("Firebase messaging not available");
      return null;
    }

    if (typeof Notification === "undefined") {
      return null;
    }

    if (Notification.permission === "denied") {
      console.log("Notifications are blocked. Please enable them in your browser settings.");
      return null;
    }

    const token =
      Notification.permission === "granted"
        ? await fetchFcmToken()
        : await requestNotificationPermission();

    if (!token) {
      return null;
    }

    await saveTokenToFirestore(token, userId);
    await _subscribeUserTopics(token, userId);

    return token;
  } catch (error) {
    console.error("Error initializing FCM (non-fatal):", error);
    return null;
  }
};

/**
 * Delete the FCM token from Firestore
 * @param {string} token - The FCM token to delete
 */
export const deleteToken = async (token: string): Promise<void> => {
  try {
    const tokenDoc = await getDoc(doc(db, "user_tokens", token));

    if (tokenDoc.exists()) {
      await setDoc(
        doc(db, "user_tokens", token),
        {
          isActive: false,
          deletedAt: serverTimestamp(),
          logoutMethod: "normal",
        },
        { merge: true }
      );
      console.log(`FCM token ${token.substring(0, 10)}... marked as inactive`);
    }
  } catch (error) {
    console.error("Error marking FCM token as inactive:", error);
  }
};

/**
 * Emergency function to mark tokens as inactive without blocking logout
 * @param {string} userId - The user ID to mark tokens for
 */
export const emergencyMarkTokensInactive = (userId: string): void => {
  (async () => {
    try {
      const q = query(
        collection(db, "user_tokens"),
        where("userId", "==", userId),
        where("isActive", "==", true)
      );

      const querySnapshot = await getDocs(q);

      if (querySnapshot.size > 0) {
        for (const document of querySnapshot.docs) {
          try {
            await setDoc(
              doc(db, "user_tokens", document.id),
              {
                isActive: false,
                deletedAt: serverTimestamp(),
                logoutMethod: "emergency",
              },
              { merge: true }
            );
          } catch (tokenError) {
            console.error(
              `Error marking token ${document.id.substring(0, 10)}... as inactive:`,
              tokenError
            );
          }
        }
      }
    } catch (error) {
      console.error("Error in emergency token cleanup:", error);
    }
  })();
};

// Get all FCM tokens for a specific user
export const getUserFCMTokens = async (userId: string): Promise<FCMToken[]> => {
  try {
    const q = query(
      collection(db, "user_tokens"),
      where("userId", "==", userId),
      where("isActive", "==", true)
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map((tokenDoc) => {
      const data = tokenDoc.data();
      return {
        ...data,
        lastUpdated: data.lastUpdated?.toDate() || new Date(),
      } as FCMToken;
    });
  } catch (error) {
    console.error("Error getting user FCM tokens:", error);
    throw error;
  }
};

// Get all FCM tokens for all users
export const getAllFCMTokens = async (): Promise<FCMToken[]> => {
  try {
    const q = query(collection(db, "user_tokens"), where("isActive", "==", true));
    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map((tokenDoc) => {
      const data = tokenDoc.data();
      return {
        ...data,
        lastUpdated: data.lastUpdated?.toDate() || new Date(),
      } as FCMToken;
    });
  } catch (error) {
    console.error("Error getting all FCM tokens:", error);
    throw error;
  }
};

// Get all FCM tokens for specific users
export const getMultipleUsersFCMTokens = async (userIds: string[]): Promise<FCMToken[]> => {
  try {
    if (userIds.length === 0) {
      return [];
    }

    const q = query(
      collection(db, "user_tokens"),
      where("userId", "in", userIds),
      where("isActive", "==", true)
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map((tokenDoc) => {
      const data = tokenDoc.data();
      return {
        ...data,
        lastUpdated: data.lastUpdated?.toDate() || new Date(),
      } as FCMToken;
    });
  } catch (error) {
    console.error("Error getting multiple users FCM tokens:", error);
    throw error;
  }
};

const _updateTopicSubscription = async (
  endpoint: "subscribeToTopic" | "unsubscribeFromTopic",
  token: string,
  topic: string
): Promise<void> => {
  try {
    const functionBaseUrl = getFunctionsBaseUrl();
    const response = await fetch(`${functionBaseUrl}/${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      mode: "cors",
      body: JSON.stringify({ token, topic }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed ${endpoint}: ${response.statusText} - ${errorText}`);
    }

    console.log(`${endpoint} succeeded for topic: ${topic}`);
  } catch (error) {
    console.error(`Error in ${endpoint} for topic ${topic}:`, error);
  }
};

export const subscribeTopic = (token: string, topic: string): Promise<void> =>
  _updateTopicSubscription("subscribeToTopic", token, topic);

export const unsubscribeTopic = (token: string, topic: string): Promise<void> =>
  _updateTopicSubscription("unsubscribeFromTopic", token, topic);
