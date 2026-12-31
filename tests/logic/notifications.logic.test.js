/**
 * Unit tests for Cloud Functions notification & content update triggers.
 * Uses virtual mocks for firebase-admin and firebase-functions/v2 so the real
 * handlers run in-memory without touching live Firebase or requiring emulators.
 */

const createMockFirestore = (seed = {}) => {
  const collections = new Map();

  const ensureCollection = (name) => {
    if (!collections.has(name)) {
      collections.set(name, new Map());
    }
    return collections.get(name);
  };

  Object.entries(seed).forEach(([colName, docs]) => {
    const colMap = ensureCollection(colName);
    Object.entries(docs).forEach(([docId, data]) => {
      colMap.set(docId, { ...data });
    });
  });

  const makeDocSnapshot = (colName, id, data) => ({
    id,
    exists: data !== undefined,
    data: () => (data ? { ...data } : undefined),
    ref: makeDocRef(colName, id),
  });

  const makeDocRef = (colName, id) => ({
    id,
    get: async () => {
      const data = ensureCollection(colName).get(id);
      return makeDocSnapshot(colName, id, data);
    },
    update: async (patch) => {
      const col = ensureCollection(colName);
      const current = col.get(id) || {};
      col.set(id, { ...current, ...patch });
    },
    delete: async () => {
      ensureCollection(colName).delete(id);
    },
    collection: (subName) => makeCollectionRef(`${colName}/${id}/${subName}`),
  });

  const makeQuery = (colName, filters = []) => ({
    where: (field, op, value) => makeQuery(colName, [...filters, { field, op, value }]),
    get: async () => {
      const col = ensureCollection(colName);
      const matched = [];
      for (const [id, data] of col.entries()) {
        const matches = filters.every(({ field, op, value }) => {
          if (op === "==") return data[field] === value;
          if (op === "array-contains") {
            return Array.isArray(data[field]) && data[field].includes(value);
          }
          return false;
        });
        if (matches) {
          matched.push(makeDocSnapshot(colName, id, data));
        }
      }
      return {
        empty: matched.length === 0,
        size: matched.length,
        docs: matched,
        forEach: (cb) => matched.forEach(cb),
      };
    },
  });

  let autoCounter = 0;
  const makeCollectionRef = (colName) => ({
    where: (field, op, value) => makeQuery(colName, [{ field, op, value }]),
    doc: (id) => makeDocRef(colName, id),
    add: async (data) => {
      autoCounter += 1;
      const id = `auto_${autoCounter}`;
      ensureCollection(colName).set(id, { ...data });
      return { id };
    },
    get: async () => makeQuery(colName).get(),
  });

  return {
    collections,
    firestore: () => ({
      collection: (name) => makeCollectionRef(name),
    }),
  };
};

let mockDb;
let mockMessaging;

jest.mock(
  "firebase-admin",
  () => {
    const firestoreFn = () => mockDb.firestore();
    firestoreFn.FieldValue = {
      serverTimestamp: () => ({ _serverTimestamp: true }),
    };
    return {
      firestore: firestoreFn,
      messaging: () => mockMessaging,
    };
  },
  { virtual: true }
);

jest.mock(
  "firebase-functions/v2/firestore",
  () => ({
    onDocumentCreated: (opts, handler) => {
      const fn = (event) => handler(event);
      fn.__options = opts;
      fn.run = handler;
      return fn;
    },
    onDocumentWritten: (opts, handler) => {
      const fn = (event) => handler(event);
      fn.__options = opts;
      fn.run = handler;
      return fn;
    },
  }),
  { virtual: true }
);

jest.mock(
  "firebase-functions/v2/https",
  () => {
    class HttpsError extends Error {
      constructor(code, message) {
        super(message);
        this.code = code;
      }
    }
    return {
      onCall: (opts, handler) => {
        const fn = (req) => handler(req);
        fn.__options = opts;
        fn.run = handler;
        return fn;
      },
      HttpsError,
    };
  },
  { virtual: true }
);

jest.mock(
  "firebase-functions/v2/scheduler",
  () => ({
    onSchedule: (opts, handler) => {
      const fn = (event) => handler(event);
      fn.__options = opts;
      fn.run = handler;
      return fn;
    },
  }),
  { virtual: true }
);

jest.mock(
  "firebase-functions/logger",
  () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
  { virtual: true }
);

const notifications = require("../../functions/src/notifications");
const contentUpdates = require("../../functions/src/contentUpdates");

const ts = (ms) => ({ toDate: () => new Date(ms) });

beforeEach(() => {
  mockDb = createMockFirestore();
  mockMessaging = {
    send: jest.fn().mockResolvedValue("msg_id"),
    sendEachForMulticast: jest.fn().mockImplementation(async ({ tokens }) => ({
      successCount: tokens.length,
      failureCount: 0,
      responses: tokens.map((_, i) => ({ success: true, messageId: `id_${i}` })),
    })),
  };
});

describe("Firestore trigger regions match us-east1", () => {
  test("notification and content update triggers specify us-east1", () => {
    expect(notifications.sendChatNotification.__options.region).toBe("us-east1");
    expect(notifications.sendPushNotification.__options.region).toBe("us-east1");
    expect(notifications.sendCommunityNotification.__options.region).toBe("us-east1");
    expect(notifications.sendPastQuestionsNotification.__options.region).toBe("us-east1");
    expect(contentUpdates.notifyCourseUpdate.__options.region).toBe("us-east1");
    expect(contentUpdates.notifyModuleUpdate.__options.region).toBe("us-east1");
    expect(contentUpdates.notifyContentUpdate.__options.region).toBe("us-east1");
    expect(contentUpdates.notifyContentItemUpdate.__options.region).toBe("us-east1");
  });
});

describe("cleanupInvalidTokens", () => {
  test("uses token field (not auto doc ID), dryRun=true, and preserves valid + transient-error tokens", async () => {
    mockDb = createMockFirestore({
      user_tokens: {
        autoDocValid: { userId: "u1", token: "valid_fcm_token", isActive: true },
        autoDocUnregistered: { userId: "u2", token: "dead_fcm_token", isActive: true },
        autoDocTransient: { userId: "u3", token: "apns_err_token", isActive: true },
      },
    });

    mockMessaging.sendEachForMulticast.mockResolvedValueOnce({
      successCount: 1,
      failureCount: 2,
      responses: [
        { success: true, messageId: "ok" },
        { success: false, error: { code: "messaging/registration-token-not-registered", message: "Requested entity was not found." } },
        { success: false, error: { code: "messaging/third-party-auth-error", message: "APNS auth error" } },
      ],
    });

    const result = await notifications.cleanupInvalidTokens.run();

    expect(result).toEqual({ success: true, totalRemoved: 1 });
    expect(mockMessaging.sendEachForMulticast).toHaveBeenCalledWith(
      { data: { test: "true" }, tokens: ["valid_fcm_token", "dead_fcm_token", "apns_err_token"] },
      true
    );

    const remaining = mockDb.collections.get("user_tokens");
    expect(remaining.has("autoDocValid")).toBe(true);
    expect(remaining.has("autoDocUnregistered")).toBe(false);
    expect(remaining.has("autoDocTransient")).toBe(true);
  });
});

describe("sendChatNotification", () => {
  test("delivers lowercase receiverId='admin' to newest active admin token without duplicate topic send", async () => {
    mockDb = createMockFirestore({
      users: {
        admin1: { role: "admin" },
        student1: { role: "student" },
      },
      user_tokens: {
        a_old_token: { userId: "admin1", appType: "admin", platform: "web", isActive: true, token: "old_tok", lastUpdated: ts(1000) },
        z_new_token: { userId: "admin1", appType: "admin", platform: "web", isActive: true, token: "new_tok", lastUpdated: ts(5000) },
      },
    });

    await notifications.sendChatNotification.run({
      params: { messageId: "msg1" },
      data: {
        data: () => ({
          senderId: "student1",
          senderName: "Student One",
          receiverId: "admin",
          text: "Need help with module 1",
        }),
      },
    });

    expect(mockMessaging.sendEachForMulticast).toHaveBeenCalledTimes(1);
    expect(mockMessaging.sendEachForMulticast.mock.calls[0][0].tokens).toEqual(["new_tok"]);
    expect(mockMessaging.send).not.toHaveBeenCalled();
  });

  test("delivers direct messages addressed to a specific admin UID", async () => {
    mockDb = createMockFirestore({
      users: {
        admin1: { role: "admin" },
      },
      user_tokens: {
        admin_tok: { userId: "admin1", appType: "admin", platform: "web", isActive: true, token: "admin_web_tok", lastUpdated: ts(2000) },
      },
    });

    await notifications.sendChatNotification.run({
      params: { messageId: "msg2" },
      data: {
        data: () => ({
          senderId: "student1",
          senderName: "Student One",
          receiverId: "admin1",
          text: "Hello admin",
        }),
      },
    });

    expect(mockMessaging.sendEachForMulticast).toHaveBeenCalledTimes(1);
    expect(mockMessaging.sendEachForMulticast.mock.calls[0][0].tokens).toEqual(["admin_web_tok"]);
  });

  test("marks unregistered student tokens inactive during broadcast", async () => {
    mockDb = createMockFirestore({
      users: {
        s1: { role: "student" },
        s2: { role: "student" },
      },
      user_tokens: {
        t1: { userId: "s1", appType: "student", platform: "android", isActive: true, token: "tok_s1", lastUpdated: ts(2000) },
        t2: { userId: "s2", appType: "student", platform: "ios", isActive: true, token: "tok_s2", lastUpdated: ts(2000) },
      },
    });

    mockMessaging.sendEachForMulticast.mockResolvedValueOnce({
      successCount: 1,
      failureCount: 1,
      responses: [
        { success: true, messageId: "m1" },
        { success: false, error: { code: "messaging/registration-token-not-registered", message: "Not registered" } },
      ],
    });

    await notifications.sendChatNotification.run({
      params: { messageId: "msg3" },
      data: {
        data: () => ({
          senderId: "admin1",
          senderName: "Admin",
          receiverId: "ALL",
          isBroadcast: true,
          text: "Class starts at 5pm",
        }),
      },
    });

    expect(mockDb.collections.get("user_tokens").get("t1").isActive).toBe(true);
    expect(mockDb.collections.get("user_tokens").get("t2").isActive).toBe(false);
  });
});

describe("sendCommunityNotification and sendPastQuestionsNotification", () => {
  test("notifies both student and admin tokens while excluding sender", async () => {
    mockDb = createMockFirestore({
      users: {
        admin1: { role: "admin" },
        student1: { role: "student" },
        student2: { role: "student" },
      },
      user_tokens: {
        tokAdmin: { userId: "admin1", appType: "admin", platform: "web", isActive: true, token: "admin_tok", lastUpdated: ts(3000) },
        tokS1: { userId: "student1", appType: "student", platform: "android", isActive: true, token: "s1_tok", lastUpdated: ts(3000) },
        tokS2: { userId: "student2", appType: "student", platform: "ios", isActive: true, token: "s2_tok", lastUpdated: ts(3000) },
      },
    });

    await notifications.sendCommunityNotification.run({
      params: { messageId: "comm1" },
      data: {
        data: () => ({ senderId: "student1", senderName: "Student 1", text: "Hi everyone" }),
      },
    });

    expect(mockMessaging.sendEachForMulticast).toHaveBeenCalledTimes(1);
    expect(mockMessaging.sendEachForMulticast.mock.calls[0][0].tokens.sort()).toEqual(["admin_tok", "s2_tok"]);

    mockMessaging.sendEachForMulticast.mockClear();

    await notifications.sendPastQuestionsNotification.run({
      params: { messageId: "pq1" },
      data: {
        data: () => ({ senderId: "student2", senderName: "Student 2", text: "2024 OSCE question" }),
      },
    });

    expect(mockMessaging.sendEachForMulticast).toHaveBeenCalledTimes(1);
    expect(mockMessaging.sendEachForMulticast.mock.calls[0][0].tokens.sort()).toEqual(["admin_tok", "s1_tok"]);
  });
});

describe("sendPushNotification", () => {
  test("resolves targetApp='admin' and recipients=['admin'] to admin tokens", async () => {
    mockDb = createMockFirestore({
      users: {
        admin1: { role: "admin" },
      },
      user_tokens: {
        tokAdmin: { userId: "admin1", appType: "admin", platform: "web", isActive: true, token: "admin_tok", lastUpdated: ts(1000) },
      },
    });

    await notifications.sendPushNotification.run({
      params: { notificationId: "notif1" },
      data: {
        data: () => ({
          title: "Subscription Expiring Soon",
          body: "Student expires in 3 days",
          type: "subscription_expiry",
          recipients: ["admin"],
          targetApp: "admin",
        }),
      },
    });

    expect(mockMessaging.sendEachForMulticast).toHaveBeenCalledTimes(1);
    expect(mockMessaging.sendEachForMulticast.mock.calls[0][0].tokens).toEqual(["admin_tok"]);
    expect(mockMessaging.send).not.toHaveBeenCalled();
  });

  test("skips when skipPush is true", async () => {
    await notifications.sendPushNotification.run({
      params: { notificationId: "notif2" },
      data: {
        data: () => ({
          title: "New Course",
          body: "Assigned",
          type: "course_assignment",
          recipients: ["s1"],
          skipPush: true,
        }),
      },
    });

    expect(mockMessaging.sendEachForMulticast).not.toHaveBeenCalled();
    expect(mockMessaging.send).not.toHaveBeenCalled();
  });
});

describe("notifyCourseUpdate", () => {
  test("detects isPublished transitions and skips isPinned-only edits", async () => {
    mockDb = createMockFirestore({
      users: {
        s1: { role: "student", assignedCourseIds: ["COURSE-1"] },
      },
      user_tokens: {
        t1: { userId: "s1", appType: "student", platform: "android", isActive: true, token: "s1_tok", lastUpdated: ts(1000) },
      },
    });

    await contentUpdates.notifyCourseUpdate.run({
      params: { courseId: "COURSE-1" },
      data: {
        before: { data: () => ({ title: "Course A", isPublished: true, isPinned: false }) },
        after: { data: () => ({ title: "Course A", isPublished: false, isPinned: false }) },
      },
    });

    expect(mockMessaging.sendEachForMulticast).toHaveBeenCalledTimes(1);
    expect(mockMessaging.sendEachForMulticast.mock.calls[0][0].data.updateType).toBe("course_unpublished");

    mockMessaging.sendEachForMulticast.mockClear();

    await contentUpdates.notifyCourseUpdate.run({
      params: { courseId: "COURSE-1" },
      data: {
        before: { data: () => ({ title: "Course A", isPublished: true, isPinned: false }) },
        after: { data: () => ({ title: "Course A", isPublished: true, isPinned: true }) },
      },
    });

    expect(mockMessaging.sendEachForMulticast).not.toHaveBeenCalled();
  });
});

describe("sendConsolidatedCourseAssignmentNotification", () => {
  test("creates in-app notifications with skipPush=true and sends consolidated push once", async () => {
    mockDb = createMockFirestore({
      users: {
        admin1: { role: "admin", displayName: "Dr. Admin" },
        s1: { role: "student" },
        s2: { role: "student" },
      },
      user_tokens: {
        tok1: { userId: "s1", appType: "student", platform: "android", isActive: true, token: "s1_tok", lastUpdated: ts(3000) },
      },
    });

    const result = await notifications.sendConsolidatedCourseAssignmentNotification(
      [
        { id: "C1", title: "Course One" },
        { id: "C2", title: "Course Two" },
      ],
      ["s1", "s2"],
      "admin1"
    );

    expect(result.summary.totalSuccess).toBe(1);
    expect(result.summary.totalFailed).toBe(1);
    expect(mockMessaging.sendEachForMulticast).toHaveBeenCalledTimes(1);
    expect(mockMessaging.sendEachForMulticast.mock.calls[0][0].tokens).toEqual(["s1_tok"]);

    // s1 (2 courses) + s2 without token (2 courses) = 4 in-app notification docs with skipPush: true
    const notifDocs = Array.from(mockDb.collections.get("notifications").values());
    expect(notifDocs).toHaveLength(4);
    expect(notifDocs.every((n) => n.skipPush === true && n.targetApp === "student")).toBe(true);
  });
});

