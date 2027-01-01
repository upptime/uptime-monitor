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
    });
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
    });
  });
});

describe("Taskade notifications", () => {
  it("creates a task at the top of the chosen Taskade project", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_TASKADE: "true",
      NOTIFICATION_TASKADE_TOKEN: "taskade-token",
      NOTIFICATION_TASKADE_PROJECT_ID: "abc123XYZ",
    });

    await sendNotification("🟥 My Site (https://example.com/) is **down** : https://github.com/o/r/issues/1");

    expect(axios.post).toHaveBeenCalledWith(
      "https://www.taskade.com/api/v1/projects/abc123XYZ/tasks/",
      {
        tasks: [
          {
            contentType: "text/markdown",
            content: "🟥 My Site (https://example.com/) is **down** : https://github.com/o/r/issues/1",
            placement: "afterbegin",
          },
        ],
      },
      {
        headers: {
          Authorization: "Bearer taskade-token",
        },
      }
    );
  });

  it("posts to the project's documented task URL", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_TASKADE: "true",
      NOTIFICATION_TASKADE_TOKEN: "taskade-token",
      NOTIFICATION_TASKADE_PROJECT_ID: "Proj-1_ab",
    });

    await sendNotification("My Site is **down**");

    expect(axios.post.mock.calls[0][0]).toBe(
      "https://www.taskade.com/api/v1/projects/Proj-1_ab/tasks/"
    );
  });

  it("keeps the task within the 2,000 character limit of the Taskade API", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_TASKADE: "true",
      NOTIFICATION_TASKADE_TOKEN: "taskade-token",
      NOTIFICATION_TASKADE_PROJECT_ID: "abc123XYZ",
    });

    await sendNotification("x".repeat(2500));

    const body = axios.post.mock.calls[0][1] as { tasks: { content: string }[] };
    expect(body.tasks[0].content).toHaveLength(2000);
  });

  it("does not split an emoji at the 2,000 character limit", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_TASKADE: "true",
      NOTIFICATION_TASKADE_TOKEN: "taskade-token",
      NOTIFICATION_TASKADE_PROJECT_ID: "abc123XYZ",
    });

    await sendNotification("x".repeat(1999) + "🟥");

    const body = axios.post.mock.calls[0][1] as { tasks: { content: string }[] };
    expect(body.tasks[0].content).toBe("x".repeat(1999));
  });

  it("does not send without a token and a project ID", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_TASKADE: "true",
      NOTIFICATION_TASKADE_TOKEN: "taskade-token",
    });

    await sendNotification("🟥 My Site is **down**");

    expect(axios.post).not.toHaveBeenCalled();
  });

  it("logs the Taskade API error message without the token", async () => {
    const { axios, sendNotification } = loadNotifme({
      NOTIFICATION_TASKADE: "true",
      NOTIFICATION_TASKADE_TOKEN: "taskade-token",
      NOTIFICATION_TASKADE_PROJECT_ID: "abc123XYZ",
    });
    axios.post.mockRejectedValueOnce({
      message: "Request failed with status code 404",
      response: {
        status: 404,
        data: { ok: false, message: "Document not found" },
      },
      config: {
        headers: { Authorization: "Bearer taskade-token" },
      },
    });
    const consoleSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);

    await sendNotification("🟥 My Site is **down**");

    const logged = consoleSpy.mock.calls.map((call) => call.join("\n")).join("\n");
    expect(logged).toContain(
      "Error sending Taskade: Request failed with status code 404 (Document not found)"
    );
    expect(logged).not.toContain("Success Taskade");
    expect(logged).not.toContain("taskade-token");
    consoleSpy.mockRestore();
  });
});
