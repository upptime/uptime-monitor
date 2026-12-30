const mockNotifmeSend = jest.fn();
const mockNotifmeConstructor = jest.fn();

jest.mock("notifme-sdk", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation((config) => {
    mockNotifmeConstructor(config);
    return { send: mockNotifmeSend };
  }),
}));

jest.mock("axios", () => ({
  __esModule: true,
  default: {
    post: jest.fn(),
  },
}));

const originalEnv = process.env;

const loadNotifme = (secrets: Record<string, string>) => {
  jest.resetModules();
  mockNotifmeSend.mockResolvedValue({ status: "success" });
  process.env = { ...originalEnv, SECRETS_CONTEXT: JSON.stringify(secrets) };

  const axios = require("axios").default as { post: jest.Mock };
  axios.post.mockResolvedValue({});

  const notifme = require("./notifme") as typeof import("./notifme");
  return { axios, ...notifme };
};

afterEach(() => {
  process.env = originalEnv;
  jest.clearAllMocks();
});

describe("Slack notifications", () => {
  it("uses the webhook URL secret without requiring the legacy boolean webhook flag", async () => {
    const { sendNotification } = loadNotifme({
      NOTIFICATION_SLACK: "true",
      NOTIFICATION_SLACK_WEBHOOK_URL: "https://hooks.slack.example/services/T000/B000/secret",
    });

    await sendNotification("🟥 My Site is **down**");

    expect(mockNotifmeConstructor).toHaveBeenCalledWith({
      channels: {
        slack: {
          providers: [
            {
              type: "webhook",
              webhookUrl: "https://hooks.slack.example/services/T000/B000/secret",
            },
          ],
          multiProviderStrategy: "roundrobin",
        },
      },
    });
    expect(mockNotifmeSend).toHaveBeenCalledWith({
      slack: {
        text: "🟥 My Site is **down**",
      },
    });
  });
});

describe("Notifme result handling", () => {
  it("logs provider result errors instead of reporting successful email delivery", async () => {
    const { sendNotification } = loadNotifme({
      NOTIFICATION_EMAIL: "true",
      NOTIFICATION_EMAIL_FROM: "sender@example.com",
      NOTIFICATION_EMAIL_TO: "recipient@example.com",
      NOTIFICATION_EMAIL_SES: "true",
      NOTIFICATION_EMAIL_SES_ACCESS_KEY_ID: "aws-access-key-id",
      NOTIFICATION_EMAIL_SES_SECRET_ACCESS_KEY: "aws-secret-access-key",
      NOTIFICATION_EMAIL_SES_REGION: "eu-west-1",
    });
    mockNotifmeSend.mockResolvedValueOnce({
      status: "error",
      errors: {
        email: "403 - SignatureDoesNotMatch",
      },
    });
    const consoleSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);

    await sendNotification("🟩 My Site is back up");

    const logged = consoleSpy.mock.calls.map((call) => call.join("\n")).join("\n");
    expect(logged).toContain("Error sending email: 403 - SignatureDoesNotMatch");
    expect(logged).not.toContain("Success email");
    consoleSpy.mockRestore();
  });

  it("logs webhook errors without dumping axios request configuration", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_TELEGRAM: "true",
      NOTIFICATION_TELEGRAM_BOT_KEY: "telegram-bot-key",
      NOTIFICATION_TELEGRAM_CHAT_ID: "12345",
    });
    axios.post.mockRejectedValueOnce({
      message: "Request failed with status code 401",
      config: {
        url: "https://api.telegram.org/bottelegram-bot-key/sendMessage",
      },
    });
    const consoleSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);

    await sendNotification("🟥 My Site is **down**");

    const logged = consoleSpy.mock.calls.map((call) => call.join("\n")).join("\n");
    expect(logged).toContain("Error sending Telegram: Request failed with status code 401");
    expect(logged).not.toContain("bottelegram-bot-key");
    expect(logged).not.toContain("sendMessage");
    consoleSpy.mockRestore();
  });

  it("includes the provider response error body for diagnosability", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_GOTIFY: "true",
      NOTIFICATION_GOTIFY_URL: "https://gotify.example",
      NOTIFICATION_GOTIFY_TOKEN: "gotify-app-token",
    });
    axios.post.mockRejectedValueOnce({
      message: "Request failed with status code 403",
      response: {
        status: 403,
        data: {
          error: "Unauthorized",
          errorDescription: "you need to provide a valid access token",
        },
      },
    });
    const consoleSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);

    await sendNotification("🟥 My Site is **down**");

    const logged = consoleSpy.mock.calls.map((call) => call.join("\n")).join("\n");
    expect(logged).toContain(
      "Error sending Gotify: Request failed with status code 403 (you need to provide a valid access token)"
    );
    consoleSpy.mockRestore();
  });

  it("scrubs token query parameters echoed in error response bodies", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_GOTIFY: "true",
      NOTIFICATION_GOTIFY_URL: "https://gotify.example",
      NOTIFICATION_GOTIFY_TOKEN: "gotify-app-token",
    });
    axios.post.mockRejectedValueOnce({
      message: "Request failed with status code 403",
      response: {
        status: 403,
        data:
          "Rejected POST https://gotify.example/message?token=gotify-app-token: forbidden",
      },
    });
    const consoleSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);

    await sendNotification("🟥 My Site is **down**");

    const logged = consoleSpy.mock.calls.map((call) => call.join("\n")).join("\n");
    expect(logged).toContain("token=***");
    expect(logged).not.toContain("gotify-app-token");
    consoleSpy.mockRestore();
  });

  it("keeps the plain error message when no response body is available", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_GOTIFY: "true",
      NOTIFICATION_GOTIFY_URL: "https://gotify.example",
      NOTIFICATION_GOTIFY_TOKEN: "gotify-app-token",
    });
    axios.post.mockRejectedValueOnce({
      message: "Request failed with status code 403",
    });
    const consoleSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);

    await sendNotification("🟥 My Site is **down**");

    const logged = consoleSpy.mock.calls.map((call) => call.join("\n")).join("\n");
    expect(logged).toContain("Error sending Gotify: Request failed with status code 403");
    expect(logged).not.toMatch(/Error sending Gotify:.*\(/);
    consoleSpy.mockRestore();
  });
});

describe("Telegram notifications", () => {
  it("formats Upptime's default GitHub-flavored status message for Telegram HTML", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_TELEGRAM: "true",
      NOTIFICATION_TELEGRAM_BOT_KEY: "telegram-token",
      NOTIFICATION_TELEGRAM_CHAT_ID: "12345",
    });

    await sendNotification("🟥 My_Site (https://example.com/?a=1&b=2) is **down** : https://github.com/o/r/issues/1");

    expect(axios.post).toHaveBeenCalledWith("https://api.telegram.org/bottelegram-token/sendMessage", {
      parse_mode: "HTML",
      disable_web_page_preview: true,
      chat_id: "12345",
      text: "🟥 My_Site (https://example.com/?a=1&amp;b=2) is <b>down</b> : https://github.com/o/r/issues/1",
    }, expect.objectContaining({ timeout: expect.any(Number) }));
  });

  it("escapes Telegram HTML while preserving converted bold segments", () => {
    const { formatTelegramHtmlMessage } = loadNotifme({});

    expect(formatTelegramHtmlMessage("**down <again>** & needs attention")).toBe(
      "<b>down &lt;again&gt;</b> &amp; needs attention"
    );
  });
});

describe("Microsoft Teams notifications", () => {
  it("sends Adaptive Card payloads for Teams workflow webhooks", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_TEAMS: "true",
      NOTIFICATION_TEAMS_WEBHOOK_URL: "https://teams.example/webhook",
    });

    await sendNotification("🟥 My Site (https://example.com/) is **down** : https://github.com/o/r/issues/1");

    expect(axios.post).toHaveBeenCalledWith("https://teams.example/webhook", {
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          contentUrl: null,
          content: {
            $schema: "https://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.2",
            body: [
              {
                type: "TextBlock",
                text: "🟥 My Site (https://example.com/) is **down** : https://github.com/o/r/issues/1",
                wrap: true,
              },
            ],
          },
        },
      ],
    }, expect.objectContaining({ timeout: expect.any(Number) }));
  });
});

describe("request timeouts", () => {
  it("passes a finite timeout to every HTTP notification provider", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_DISCORD_WEBHOOK_URL: "https://discord.example/hook",
      NOTIFICATION_GOOGLE_CHAT_WEBHOOK_URL: "https://chat.example/hook",
      NOTIFICATION_TELEGRAM: "true",
      NOTIFICATION_TELEGRAM_BOT_KEY: "key",
      NOTIFICATION_TELEGRAM_CHAT_ID: "1",
      NOTIFICATION_LARK: "true",
      NOTIFICATION_LARK_BOT_WEBHOOK: "https://lark.example/hook",
      NOTIFICATION_TEAMS: "true",
      NOTIFICATION_TEAMS_WEBHOOK_URL: "https://teams.example/hook",
      NOTIFICATION_CUSTOM_WEBHOOK: "true",
      NOTIFICATION_CUSTOM_WEBHOOK_URL: "https://custom.example/hook",
      NOTIFICATION_GOTIFY: "true",
      NOTIFICATION_GOTIFY_URL: "https://gotify.example",
      NOTIFICATION_GOTIFY_TOKEN: "t",
      NOTIFICATION_MASTODON: "true",
      NOTIFICATION_MASTODON_INSTANCE_URL: "https://mastodon.example",
      NOTIFICATION_MASTODON_API_KEY: "k",
      NOTIFICATION_MISSKEY: "true",
      NOTIFICATION_MISSKEY_INSTANCE_URL: "https://misskey.example",
      NOTIFICATION_MISSKEY_API_KEY: "k",
      NOTIFICATION_MISSKEY_CHAT: "true",
      NOTIFICATION_MISSKEY_CHAT_USER_ID: "u",
      NOTIFICATION_MISSKEY_NOTE: "true",
    });

    await sendNotification("hello");

    expect(axios.post).toHaveBeenCalledTimes(10);
    for (const call of axios.post.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ timeout: expect.any(Number) }));
      expect(call[2].timeout).toBeGreaterThan(0);
    }
  });
});
