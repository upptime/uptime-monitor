"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const fs_1 = require("fs");
const http_1 = require("http");
const net_1 = require("net");
const os_1 = require("os");
const path_1 = require("path");
const mockCreateMeasurement = jest.fn();
const mockAwaitMeasurement = jest.fn();
jest.mock("globalping", () => ({
    Globalping: jest.fn().mockImplementation(() => ({
        createMeasurement: mockCreateMeasurement,
        awaitMeasurement: mockAwaitMeasurement,
    })),
    HttpProtocol: { HTTP: "http", HTTPS: "https" },
    HttpRequestMethod: { GET: "GET" },
    IpVersion: { 4: 4, 6: 6 },
}));
jest.mock("./helpers/config", () => ({
    getConfig: jest.fn(),
}));
jest.mock("./helpers/github", () => ({
    ...jest.requireActual("./helpers/github"),
    getOctokit: jest.fn(),
}));
jest.mock("./helpers/init-check", () => ({
    shouldContinue: jest.fn(),
}));
jest.mock("./helpers/git", () => ({
    commit: jest.fn(),
    lastCommit: jest.fn(() => "abc1234"),
    push: jest.fn(),
}));
jest.mock("./helpers/secrets", () => ({
    getOwnerRepo: jest.fn(),
    getSecret: jest.fn(),
}));
jest.mock("./helpers/notifme", () => ({
    sendNotification: jest.fn(),
}));
jest.mock("./helpers/ping", () => ({
    ping: jest.fn(),
}));
jest.mock("./summary", () => ({
    generateSummary: jest.fn(),
}));
const { update } = require("./update");
const { getConfig } = require("./helpers/config");
const { getOctokit } = require("./helpers/github");
const { shouldContinue } = require("./helpers/init-check");
const { commit, push } = require("./helpers/git");
const { ping } = require("./helpers/ping");
const { getOwnerRepo, getSecret } = require("./helpers/secrets");
const { sendNotification } = require("./helpers/notifme");
const { generateSummary } = require("./summary");
describe("update globalping handling", () => {
    const originalCwd = process.cwd();
    let testCwd;
    let issueApi;
    beforeEach(() => {
        jest.clearAllMocks();
        testCwd = (0, fs_1.mkdtempSync)((0, path_1.join)((0, os_1.tmpdir)(), "upptime-update-test-"));
        process.chdir(testCwd);
        shouldContinue.mockResolvedValue(true);
        getOwnerRepo.mockReturnValue(["owner", "repo"]);
        getSecret.mockReturnValue("globalping-token");
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [
                {
                    name: "Blocked by Globalping",
                    url: "https://blocked.example",
                    type: "globalping",
                },
            ],
            assignees: [],
            workflowSchedule: {},
        });
        issueApi = {
            listForRepo: jest.fn().mockResolvedValue({ data: [] }),
            create: jest.fn().mockResolvedValue({ data: { number: 1, html_url: "https://example.test/1" } }),
            addAssignees: jest.fn().mockResolvedValue({}),
            lock: jest.fn().mockResolvedValue({}),
            unlock: jest.fn().mockResolvedValue({}),
            createComment: jest.fn().mockResolvedValue({}),
            update: jest.fn().mockResolvedValue({}),
        };
        getOctokit.mockResolvedValue({ issues: issueApi });
    });
    afterEach(() => {
        process.chdir(originalCwd);
        (0, fs_1.rmSync)(testCwd, { recursive: true, force: true });
    });
    describe("globalpingTimeout", () => {
        beforeEach(() => {
            mockCreateMeasurement.mockResolvedValue({
                ok: true,
                data: { id: "measurement-id" },
            });
            mockAwaitMeasurement.mockResolvedValue({
                ok: true,
                data: {
                    results: [
                        {
                            result: {
                                status: "finished",
                                statusCode: 200,
                                timings: { total: 123 },
                                stats: { avg: 12 },
                                tls: { expiresAt: "2999-01-01T00:00:00.000Z" },
                                rawBody: "",
                            },
                        },
                    ],
                },
            });
        });
        describe.each([undefined, "http", "ssl", "tcp-ping"])("check %s", (check) => {
            it.each([undefined, 15, 20, 30])("forwards only an explicit timeout (%s)", async (timeout) => {
                getConfig.mockResolvedValue({
                    owner: "owner",
                    repo: "repo",
                    sites: [
                        {
                            name: "Timeout target",
                            url: "https://example.com",
                            type: "globalping",
                            check,
                            globalpingTimeout: timeout,
                        },
                    ],
                    assignees: [],
                    workflowSchedule: {},
                });
                await update(true);
                expect(mockCreateMeasurement).toHaveBeenCalledTimes(1);
                const request = mockCreateMeasurement.mock.calls[0][0];
                expect(request.type).toBe(check === "tcp-ping" ? "ping" : "http");
                if (timeout === undefined) {
                    expect(request).not.toHaveProperty("timeout");
                }
                else {
                    expect(request.timeout).toBe(timeout);
                }
                expect(request.measurementOptions).not.toHaveProperty("timeout");
                expect((0, fs_1.readFileSync)((0, path_1.join)(testCwd, "history", "timeout-target.yml"), "utf8")).toContain("status: up");
            });
        });
        it.each([0, -1, 5, 10, 16, 31, 15.5, NaN, Infinity, "30", null, true, {}])("rejects an invalid timeout (%s) without recording downtime", async (timeout) => {
            getConfig.mockResolvedValue({
                owner: "owner",
                repo: "repo",
                sites: [
                    {
                        name: "Invalid timeout",
                        url: "https://example.com",
                        type: "globalping",
                        globalpingTimeout: timeout,
                    },
                ],
                assignees: [],
                workflowSchedule: {},
            });
            await expect(update(true)).rejects.toThrow("globalpingTimeout must be 15, 20, or 30 seconds for site Invalid timeout");
            expect(mockCreateMeasurement).not.toHaveBeenCalled();
            expect((0, fs_1.existsSync)((0, path_1.join)(testCwd, "history", "invalid-timeout.yml"))).toBe(false);
            expect(issueApi.create).not.toHaveBeenCalled();
            expect(commit).not.toHaveBeenCalled();
            expect(push).not.toHaveBeenCalled();
        });
        it("does not apply the timeout to local checks", async () => {
            getConfig.mockResolvedValue({
                owner: "owner",
                repo: "repo",
                sites: [
                    {
                        name: "Local target",
                        url: "198.51.100.42",
                        type: "local",
                        check: "tcp-ping",
                        port: 443,
                        globalpingTimeout: 30,
                    },
                ],
                assignees: [],
                workflowSchedule: {},
            });
            ping.mockResolvedValue({
                avg: 12,
                results: [{ seq: 1, time: 12 }],
            });
            await update(true);
            expect(ping).toHaveBeenCalledTimes(1);
            expect(mockCreateMeasurement).not.toHaveBeenCalled();
            expect((0, fs_1.readFileSync)((0, path_1.join)(testCwd, "history", "local-target.yml"), "utf8")).toContain("status: up");
        });
    });
    it("retries transient GitHub API failures while loading maintenance events", async () => {
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [],
            assignees: [],
            workflowSchedule: {},
        });
        issueApi.listForRepo
            .mockRejectedValueOnce({ status: 503 })
            .mockResolvedValueOnce({ data: [] });
        await update(false);
        expect(issueApi.listForRepo).toHaveBeenCalledTimes(2);
        expect(push).toHaveBeenCalled();
    });
    it("fails the action instead of recording downtime when Globalping rejects a measurement", async () => {
        mockCreateMeasurement.mockResolvedValue({
            ok: false,
            response: { status: 403 },
            data: { message: "Security Reasons" },
        });
        await expect(update(true)).rejects.toThrow(/Globalping create measurement failed with HTTP 403.*Security Reasons/);
        expect(commit).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
    });
    it("fails the action instead of recording downtime when Globalping rejects measurement results", async () => {
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement.mockResolvedValue({
            ok: false,
            response: { status: 500 },
            data: "measurement failed",
        });
        await expect(update(true)).rejects.toThrow(/Globalping get measurement failed with HTTP 500.*measurement failed/);
        expect(commit).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
    });
    it.each([undefined, 30])("retries a failed Globalping HTTP probe with timeout %s", async (timeout) => {
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [
                {
                    name: "Blocked by Globalping",
                    url: "https://blocked.example",
                    type: "globalping",
                    globalpingTimeout: timeout,
                },
            ],
            assignees: [],
            workflowSchedule: {},
        });
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement
            .mockResolvedValueOnce({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            status: "failed",
                            rawHeaders: "",
                            rawBody: "",
                            rawOutput: "The measurement timed out.",
                            failureSource: "internal",
                        },
                    },
                ],
            },
        })
            .mockResolvedValueOnce({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            status: "finished",
                            statusCode: 200,
                            timings: { total: 123 },
                            rawBody: "",
                        },
                    },
                ],
            },
        });
        await update(true);
        expect(mockCreateMeasurement).toHaveBeenCalledTimes(2);
        expect(mockAwaitMeasurement).toHaveBeenCalledTimes(2);
        for (const [request] of mockCreateMeasurement.mock.calls) {
            if (timeout === undefined) {
                expect(request).not.toHaveProperty("timeout");
            }
            else {
                expect(request.timeout).toBe(timeout);
            }
        }
        expect((0, fs_1.readFileSync)((0, path_1.join)(testCwd, "history", "blocked-by-globalping.yml"), "utf8")).toContain("status: up");
    });
    it("retries a failed Globalping ping probe result", async () => {
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [
                {
                    name: "Ping target",
                    url: "example.com",
                    type: "globalping",
                    check: "tcp-ping",
                },
            ],
            assignees: [],
            workflowSchedule: {},
        });
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement
            .mockResolvedValueOnce({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            status: "offline",
                            rawOutput: "Probe disconnected.",
                        },
                    },
                ],
            },
        })
            .mockResolvedValueOnce({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            status: "finished",
                            stats: { avg: 12 },
                        },
                    },
                ],
            },
        });
        await update(true);
        expect(mockCreateMeasurement).toHaveBeenCalledTimes(2);
        expect(mockAwaitMeasurement).toHaveBeenCalledTimes(2);
        expect((0, fs_1.readFileSync)((0, path_1.join)(testCwd, "history", "ping-target.yml"), "utf8")).toContain("status: up");
    });
    describe("unfinished Globalping results", () => {
        const historyFile = () => (0, path_1.join)(testCwd, "history", "blocked-by-globalping.yml");
        const failedResult = (failureSource) => ({
            ok: true,
            data: {
                results: [{ result: { status: "failed", rawOutput: "The test failed.", failureSource } }],
            },
        });
        const offlineResult = {
            ok: true,
            data: { results: [{ result: { status: "offline", rawOutput: "Probe disconnected." } }] },
        };
        beforeEach(() => {
            mockCreateMeasurement.mockResolvedValue({
                ok: true,
                data: { id: "measurement-id" },
            });
        });
        it.each([
            { check: "http", source: "an internal", measurement: failedResult("internal") },
            { check: "http", source: "a resolver", measurement: failedResult("resolver") },
            { check: "http", source: "an offline", measurement: offlineResult },
            { check: "tcp-ping", source: "an internal", measurement: failedResult("internal") },
        ])("skips a $check site when every attempt returns $source result", async ({ check, measurement }) => {
            getConfig.mockResolvedValue({
                owner: "owner",
                repo: "repo",
                sites: [
                    {
                        name: "Blocked by Globalping",
                        url: "https://blocked.example",
                        type: "globalping",
                        check,
                    },
                ],
                assignees: [],
                workflowSchedule: {},
            });
            mockAwaitMeasurement.mockResolvedValue(measurement);
            await update(true);
            expect(mockAwaitMeasurement).toHaveBeenCalledTimes(3);
            expect((0, fs_1.existsSync)(historyFile())).toBe(false);
            expect(commit).not.toHaveBeenCalled();
            expect(issueApi.create).not.toHaveBeenCalled();
        }, 20000);
        it.each([
            { source: "a target", measurement: failedResult("target") },
            { source: "an unattributed", measurement: failedResult() },
        ])("records downtime when every attempt returns $source failure", async ({ measurement }) => {
            mockAwaitMeasurement.mockResolvedValue(measurement);
            await update(true);
            expect(mockAwaitMeasurement).toHaveBeenCalledTimes(3);
            expect((0, fs_1.readFileSync)(historyFile(), "utf8")).toContain("status: down");
            expect(issueApi.create).toHaveBeenCalledTimes(1);
        }, 20000);
    });
    it("omits ipVersion when a Globalping ping target is an IP address", async () => {
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [
                {
                    name: "IP target",
                    url: "198.51.100.42",
                    type: "globalping",
                    check: "tcp-ping",
                    location: "Singapore",
                },
            ],
            assignees: [],
            workflowSchedule: {},
        });
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement.mockResolvedValue({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            stats: { avg: 12 },
                        },
                    },
                ],
            },
        });
        await update(true);
        expect(mockCreateMeasurement).toHaveBeenCalledTimes(1);
        const request = mockCreateMeasurement.mock.calls[0][0];
        expect(request.target).toBe("198.51.100.42");
        expect(request).not.toHaveProperty("measurementOptions.ipVersion");
    });
    it("writes history for Unicode-only site names when no explicit slug is set", async () => {
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [
                {
                    name: "鸭鸭梨",
                    url: "https://example.com",
                    type: "globalping",
                },
            ],
            assignees: [],
            workflowSchedule: {},
        });
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement.mockResolvedValue({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            statusCode: 200,
                            timings: { total: 123 },
                            rawBody: "",
                        },
                    },
                ],
            },
        });
        await update(true);
        const historyPath = (0, path_1.join)(testCwd, "history", "鸭鸭梨.yml");
        expect((0, fs_1.existsSync)(historyPath)).toBe(true);
        expect((0, fs_1.readFileSync)(historyPath, "utf8")).toContain("url: https://example.com");
        expect(commit).toHaveBeenCalledWith(expect.stringContaining("鸭鸭梨 is up (200 in 123 ms)"), undefined, undefined, undefined);
    });
    it("waits for summary generation and surfaces its failures", async () => {
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement.mockResolvedValue({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            statusCode: 200,
                            timings: { total: 123 },
                            rawBody: "",
                        },
                    },
                ],
            },
        });
        generateSummary.mockRejectedValueOnce(new Error("summary failed"));
        await expect(update(true)).rejects.toThrow("summary failed");
        expect(generateSummary).toHaveBeenCalledTimes(1);
    });
    it("supports $EMOJI in custom status change commit messages", async () => {
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [
                {
                    name: "Custom Commit Site",
                    url: "https://example.com",
                    type: "globalping",
                },
            ],
            assignees: [],
            workflowSchedule: {},
            commitMessages: {
                statusChange: "$EMOJI $SITE_NAME is $STATUS ($RESPONSE_CODE in $RESPONSE_TIME ms) [skip ci] [upptime]\n\nSigned-off-by: Upptime Bot <73812536+upptime-bot@users.noreply.github.com>",
            },
        });
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement.mockResolvedValue({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            statusCode: 200,
                            timings: { total: 123 },
                            rawBody: "",
                        },
                    },
                ],
            },
        });
        await update(true);
        expect(commit).toHaveBeenCalledWith("🟩 Custom Commit Site is up (200 in 123 ms) [skip ci] [upptime]\n\nSigned-off-by: Upptime Bot <73812536+upptime-bot@users.noreply.github.com>", undefined, undefined, undefined);
    });
    it("redacts secret-backed site URLs in notifications", async () => {
        const oldPrivateUrl = process.env.PRIVATE_STATUS_URL;
        process.env.PRIVATE_STATUS_URL = "https://private.example/path?session=abc123";
        (0, fs_1.mkdirSync)((0, path_1.join)(testCwd, "history"));
        (0, fs_1.writeFileSync)((0, path_1.join)(testCwd, "history", "secret-url.yml"), [
            "url: $PRIVATE_STATUS_URL",
            "status: down",
            "code: 500",
            "responseTime: 0",
            "lastUpdated: 2026-01-01T00:00:00.000Z",
            "startTime: 2026-01-01T00:00:00.000Z",
            "generator: Upptime <https://github.com/upptime/upptime>",
        ].join("\n"));
        getSecret.mockImplementation((key) => key === "GLOBALPING_TOKEN" ? "globalping-token" : undefined);
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [
                {
                    name: "Secret URL",
                    url: "$PRIVATE_STATUS_URL",
                    type: "globalping",
                },
            ],
            assignees: [],
            workflowSchedule: {},
        });
        issueApi.listForRepo
            .mockResolvedValueOnce({ data: [] })
            .mockResolvedValueOnce({
            data: [
                {
                    number: 42,
                    title: "🛑 Secret URL is down",
                    created_at: "2026-01-01T00:00:00.000Z",
                },
            ],
        });
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement.mockResolvedValue({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            statusCode: 200,
                            timings: { total: 123 },
                            rawBody: "",
                        },
                    },
                ],
            },
        });
        try {
            await update(true);
        }
        finally {
            if (oldPrivateUrl === undefined)
                delete process.env.PRIVATE_STATUS_URL;
            else
                process.env.PRIVATE_STATUS_URL = oldPrivateUrl;
        }
        expect(sendNotification).toHaveBeenCalledWith("🟩 Secret URL ([redacted]) is back up");
        expect(JSON.stringify(sendNotification.mock.calls)).not.toContain("https://private.example/path?session=abc123");
        expect(JSON.stringify(sendNotification.mock.calls)).not.toContain("$PRIVATE_STATUS_URL");
    });
    it("does not log raw tcp-ping endpoints when URL and port come from secrets", async () => {
        const oldSecretHost = process.env.SECRET_TCP_HOST;
        const oldSecretPort = process.env.SECRET_TCP_PORT;
        process.env.SECRET_TCP_HOST = "10.0.0.10";
        process.env.SECRET_TCP_PORT = "8443";
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [
                {
                    name: "Secret TCP",
                    url: "$SECRET_TCP_HOST",
                    check: "tcp-ping",
                    port: "$SECRET_TCP_PORT",
                },
            ],
            assignees: [],
            workflowSchedule: {},
        });
        ping.mockResolvedValue({
            address: "10.0.0.10",
            port: 8443,
            attempts: 5,
            avg: 12.4,
            max: 15,
            min: 10,
            results: [{ seq: 1, time: 12.4 }],
        });
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => { });
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => { });
        let serializedLogs = "";
        try {
            await update(false);
            serializedLogs = [...logSpy.mock.calls, ...errorSpy.mock.calls]
                .map((args) => args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "))
                .join("\n");
        }
        finally {
            logSpy.mockRestore();
            errorSpy.mockRestore();
            if (oldSecretHost === undefined)
                delete process.env.SECRET_TCP_HOST;
            else
                process.env.SECRET_TCP_HOST = oldSecretHost;
            if (oldSecretPort === undefined)
                delete process.env.SECRET_TCP_PORT;
            else
                process.env.SECRET_TCP_PORT = oldSecretPort;
        }
        expect(serializedLogs).not.toContain("10.0.0.10");
        expect(serializedLogs).not.toContain("8443");
    });
    it("passes commitMessages.signoff to status change commits", async () => {
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [
                {
                    name: "DCO Site",
                    url: "https://example.com",
                    type: "globalping",
                },
            ],
            assignees: [],
            workflowSchedule: {},
            commitMessages: {
                commitAuthorName: "DCO Bot",
                commitAuthorEmail: "dco@example.com",
                signoff: true,
            },
        });
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement.mockResolvedValue({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            statusCode: 200,
                            timings: { total: 123 },
                            rawBody: "",
                        },
                    },
                ],
            },
        });
        await update(true);
        expect(commit).toHaveBeenCalledWith(expect.stringContaining("DCO Site is up (200 in 123 ms)"), "DCO Bot", "dco@example.com", true);
    });
    it("does not open an incident for expected degraded maintenance", async () => {
        getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [
                {
                    name: "Slow Site",
                    url: "https://example.com",
                    type: "globalping",
                    maxResponseTime: 50,
                },
            ],
            assignees: [],
            workflowSchedule: {},
        });
        issueApi.listForRepo
            .mockResolvedValueOnce({
            data: [
                {
                    number: 99,
                    body: [
                        "Scheduled maintenance",
                        "<!--",
                        "start: 2000-01-01T00:00:00.000Z",
                        "end: 2999-01-01T00:00:00.000Z",
                        "expectedDegraded: slow-site",
                        "-->",
                    ].join("\n"),
                },
            ],
        })
            .mockResolvedValueOnce({ data: [] });
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement.mockResolvedValue({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            statusCode: 200,
                            timings: { total: 123 },
                            rawBody: "",
                        },
                    },
                ],
            },
        });
        await update(true);
        const history = (0, fs_1.readFileSync)((0, path_1.join)(testCwd, "history", "slow-site.yml"), "utf8");
        expect(history).toContain("status: degraded");
        expect(history).toContain("responseTime: 123");
        expect(issueApi.create).not.toHaveBeenCalled();
    }, 15000);
    it("only closes Upptime-created status incidents for a recovered site", async () => {
        (0, fs_1.mkdirSync)((0, path_1.join)(testCwd, "history"));
        (0, fs_1.writeFileSync)((0, path_1.join)(testCwd, "history", "blocked-by-globalping.yml"), [
            "url: https://blocked.example",
            "status: down",
            "code: 0",
            "responseTime: 0",
            "lastUpdated: 2026-03-26T00:00:00Z",
            "startTime: 2026-03-26T00:00:00Z",
            "generator: Upptime <https://github.com/upptime/upptime>",
        ].join("\n"));
        issueApi.listForRepo
            .mockResolvedValueOnce({ data: [] })
            .mockResolvedValueOnce({
            data: [
                {
                    number: 42,
                    title: "🛑 Blocked by Globalping is down",
                    created_at: "2026-03-26T00:00:00Z",
                },
            ],
        });
        mockCreateMeasurement.mockResolvedValue({
            ok: true,
            data: { id: "measurement-id" },
        });
        mockAwaitMeasurement.mockResolvedValue({
            ok: true,
            data: {
                results: [
                    {
                        result: {
                            statusCode: 200,
                            timings: { total: 123 },
                            rawBody: "",
                        },
                    },
                ],
            },
        });
        await update(true);
        expect(issueApi.listForRepo).toHaveBeenNthCalledWith(2, {
            owner: "owner",
            repo: "repo",
            labels: "status,blocked-by-globalping",
            filter: "all",
            state: "open",
            sort: "created",
            direction: "desc",
            per_page: 1,
        });
        expect(issueApi.create).not.toHaveBeenCalled();
        expect(issueApi.unlock).toHaveBeenCalledWith({
            owner: "owner",
            repo: "repo",
            issue_number: 42,
        });
        expect(issueApi.update).toHaveBeenCalledWith({
            owner: "owner",
            repo: "repo",
            issue_number: 42,
            state: "closed",
        });
    });
    describe("tcp check", () => {
        let server;
        const sockets = [];
        const listen = (onConnection) => new Promise((resolve) => {
            server = (0, net_1.createServer)((socket) => {
                sockets.push(socket);
                socket.on("error", () => undefined);
                onConnection(socket);
            });
            server.listen(0, "127.0.0.1", () => resolve(server.address().port));
        });
        const useTcpSite = (port, site) => getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [{ name: "Gateway", url: "127.0.0.1", check: "tcp", port, requestTimeout: 0.2, ...site }],
            assignees: [],
            workflowSchedule: {},
        });
        const history = () => (0, fs_1.readFileSync)((0, path_1.join)(testCwd, "history", "gateway.yml"), "utf8");
        afterEach(async () => {
            sockets.forEach((socket) => socket.destroy());
            sockets.length = 0;
            await new Promise((resolve) => server.close(resolve));
        });
        it("is up when the banner matches the regex", async () => {
            const port = await listen((socket) => socket.write("SSH-2.0-OpenSSH_9.9\r\n"));
            useTcpSite(port, { __dangerous__body_down_if_regex_missing: "^SSH-2\\.0-" });
            await update(true);
            expect(history()).toContain("status: up");
        });
        it("is down when the port accepts the connection but sends no banner", async () => {
            const port = await listen(() => undefined);
            useTcpSite(port, { __dangerous__body_down_if_regex_missing: "^SSH-2\\.0-" });
            await update(true);
            expect(history()).toContain("status: down");
        }, 20000);
        it("is down when the reply does not match the regex", async () => {
            const port = await listen((socket) => socket.on("data", () => socket.write('{"status":"starting"}')));
            useTcpSite(port, {
                body: "GET /health\r\n",
                __dangerous__body_down_if_regex_missing: '"status":\\s*"healthy"',
            });
            await update(true);
            expect(history()).toContain("status: down");
        }, 20000);
        it("sends the body and supports the substring rules", async () => {
            const port = await listen((socket) => socket.on("data", (data) => {
                if (data.toString() === "PING\r\n")
                    socket.write("+PONG\r\n");
            }));
            useTcpSite(port, { body: "PING\r\n", __dangerous__body_down_if_text_missing: "PONG" });
            await update(true);
            expect(history()).toContain("status: up");
        });
        it("is down when the down marker arrives in a later chunk", async () => {
            // Regression: the read previously stopped on the first chunk because the
            // status-up predicate returned true before the down marker arrived.
            const port = await listen((socket) => {
                socket.write("READY\n");
                setTimeout(() => socket.end("DOWN\n"), 80);
            });
            useTcpSite(port, { __dangerous__body_down: "DOWN" });
            await update(true);
            expect(history()).toContain("status: down");
        }, 20000);
        it("is down when a degraded marker arrives in a later chunk", async () => {
            const port = await listen((socket) => {
                socket.write("OK\n");
                setTimeout(() => socket.end("WARNING\n"), 80);
            });
            useTcpSite(port, { __dangerous__body_degraded: "WARNING" });
            await update(true);
            expect(history()).toContain("status: degraded");
        }, 20000);
        it("waits for the full stream before deciding when presence-marker rules are set", async () => {
            // A positive-match rule confirms "up" early, but a presence-marker rule
            // can still flip the status down — the read must not exit before EOF.
            const port = await listen((socket) => {
                socket.write("+PONG\r\n");
                setTimeout(() => socket.end("ERR down\n"), 80);
            });
            useTcpSite(port, {
                __dangerous__body_down_if_text_missing: "PONG",
                __dangerous__body_down: "ERR down",
            });
            await update(true);
            expect(history()).toContain("status: down");
        }, 20000);
        it("fails the action when the regex is not valid", async () => {
            const port = await listen(() => undefined);
            useTcpSite(port, { __dangerous__body_down_if_regex_missing: "(" });
            await expect(update(true)).rejects.toThrow(SyntaxError);
            expect(commit).not.toHaveBeenCalled();
        });
    });
    describe("http body rules", () => {
        let server;
        let body;
        const listen = (responseBody) => new Promise((resolve) => {
            body = responseBody;
            server = (0, http_1.createServer)((_req, res) => {
                res.writeHead(200, { "X-Upptime-Test": "header-sentinel", "Content-Type": "text/plain" });
                res.end(body);
            });
            server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}/health`));
        });
        const useHttpSite = (url, site) => getConfig.mockResolvedValue({
            owner: "owner",
            repo: "repo",
            sites: [{ name: "Health endpoint", url, check: "http", maxRetries: 1, ...site }],
            assignees: [],
            workflowSchedule: {},
        });
        const history = () => (0, fs_1.readFileSync)((0, path_1.join)(testCwd, "history", "health-endpoint.yml"), "utf8");
        afterEach(() => new Promise((resolve) => {
            if (!server?.listening)
                return resolve();
            server.close(() => resolve());
        }));
        it("is up when an anchored regex matches the body", async () => {
            useHttpSite(await listen("ok"), { __dangerous__body_down_if_regex_missing: "^ok$" });
            await update(true);
            expect(history()).toContain("status: up");
        }, 20000);
        it("is down when the body does not match the anchored regex", async () => {
            useHttpSite(await listen("not ok"), { __dangerous__body_down_if_regex_missing: "^ok$" });
            await update(true);
            expect(history()).toContain("status: down");
        }, 20000);
    });
});
//# sourceMappingURL=update.spec.js.map