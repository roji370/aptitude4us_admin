import React, { useEffect, useState } from "react";
import { useAuth } from "../context/AuthContext";
import {
  initializeMessaging,
  onForegroundMessage,
} from "../services/fcmService";
import { Snackbar, Alert, Button, Box, Typography } from "@mui/material";
import { useNavigate } from "react-router-dom";

interface NotificationMessage {
  title: string;
  body: string;
  link?: string;
  type?: string;
  chatId?: string;
  senderId?: string;
  senderName?: string;
}

const resolveNotificationTarget = (
  type?: string,
  url?: string,
  link?: string
): string | undefined => {
  if (url) return url;
  if (link) return link;
  if (type === "chat") return "/chat";
  if (type === "community_chat") return "/chat?mode=community";
  if (type === "past_questions") return "/chat?mode=pastQuestions";
  return undefined;
};

const NotificationHandler: React.FC = () => {
  const { currentUser } = useAuth();
  const [notification, setNotification] = useState<NotificationMessage | null>(null);
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const [permissionDenied, setPermissionDenied] = useState(false);

  const userId = currentUser?.uid;

  useEffect(() => {
    if (!userId) return;

    let isMounted = true;
    let unsubscribeForeground: (() => void) | undefined;

    const setupMessaging = async () => {
      try {
        if (!("Notification" in window)) {
          console.log("This browser does not support notifications");
          return;
        }

        if (Notification.permission === "denied") {
          setPermissionDenied(true);
          return;
        }

        let permission: NotificationPermission = Notification.permission;
        if (permission === "default") {
          permission = await Notification.requestPermission();
        }

        if (!isMounted) return;

        if (permission !== "granted") {
          setPermissionDenied(true);
          return;
        }

        try {
          await initializeMessaging(userId);
        } catch (fcmError) {
          console.error("FCM initialization error (non-fatal):", fcmError);
        }

        if (!isMounted) return;

        unsubscribeForeground = onForegroundMessage((payload) => {
          const type = payload.data?.type || "system";
          const title = payload.notification?.title || "New Notification";
          const body = payload.notification?.body || "";
          const icon = payload.notification?.icon || "/logo192.png";
          const targetLink = resolveNotificationTarget(
            type,
            payload.data?.url,
            payload.data?.link
          );

          if ("Notification" in window && Notification.permission === "granted") {
            try {
              const browserNotification = new Notification(title, {
                body,
                icon,
              });
              browserNotification.onclick = () => {
                window.focus();
                browserNotification.close();
                if (targetLink) {
                  navigate(targetLink);
                }
              };
            } catch (notifErr) {
              // Some browsers disallow `new Notification` when a ServiceWorker is required
              console.debug("Native foreground Notification skipped:", notifErr);
            }
          }

          setNotification({
            title,
            body,
            type,
            chatId: payload.data?.chatId || payload.data?.messageId,
            senderId: payload.data?.senderId,
            senderName: payload.data?.senderName,
            link: targetLink,
          });
          setOpen(true);
        });
      } catch (error) {
        console.error("Error setting up messaging:", error);
      }
    };

    setupMessaging();

    return () => {
      isMounted = false;
      if (unsubscribeForeground) {
        unsubscribeForeground();
      }
    };
  }, [userId, navigate]);

  const handleClose = (_event?: React.SyntheticEvent | Event, reason?: string) => {
    if (reason === "clickaway") {
      return;
    }
    setOpen(false);
  };

  const handlePermissionSnackbarClose = () => {
    setPermissionDenied(false);
  };

  const handleNotificationClick = () => {
    if (!notification) return;

    setOpen(false);

    if (notification.link) {
      navigate(notification.link);
    } else if (
      notification.type === "chat" ||
      notification.type === "community_chat" ||
      notification.type === "past_questions"
    ) {
      navigate("/chat");
    }
  };

  const isChatNotification =
    notification?.type === "chat" ||
    notification?.type === "community_chat" ||
    notification?.type === "past_questions";

  return (
    <>
      <Snackbar
        open={open}
        autoHideDuration={6000}
        onClose={handleClose}
        anchorOrigin={{ vertical: "top", horizontal: "right" }}
      >
        <Alert
          onClose={handleClose}
          severity={isChatNotification ? "info" : "success"}
          sx={{ width: "100%", cursor: "pointer" }}
          onClick={handleNotificationClick}
          action={
            <Button color="inherit" size="small" onClick={handleNotificationClick}>
              {isChatNotification ? "VIEW CHAT" : "OPEN"}
            </Button>
          }
        >
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: "bold" }}>
              {notification?.title}
            </Typography>
            <Typography variant="body2">{notification?.body}</Typography>
          </Box>
        </Alert>
      </Snackbar>

      <Snackbar
        open={permissionDenied}
        autoHideDuration={10000}
        onClose={handlePermissionSnackbarClose}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
      >
        <Alert
          onClose={handlePermissionSnackbarClose}
          severity="warning"
          sx={{ width: "100%" }}
        >
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: "bold" }}>
              Notifications Blocked
            </Typography>
            <Typography variant="body2">
              Please enable notifications in your browser settings to receive important alerts.
            </Typography>
          </Box>
        </Alert>
      </Snackbar>
    </>
  );
};

export default NotificationHandler;
